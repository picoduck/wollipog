import { expect, test, type Page } from "@playwright/test";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectWithinWidth } from "./layout-invariants.js";

/** Settings › Behavior › Voice Dictation: the key, the models, the vocabulary and the test. */

const EVIDENCE = "test-results/dictation-settings-evidence";
const capture = process.env.CAPTURE_DICTATION === "1";

test.use({ reducedMotion: "reduce" });

const group = (page: Page) => page.locator(".settings-group").filter({ has: page.getByRole("heading", { name: "Voice Dictation" }) });

async function open(page: Page, extra = "", { width = 1440, theme = "dark" } = {}) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/settings-rows-e2e.html?theme=${theme}&section=behavior${extra}`);
  await expect(group(page)).toBeVisible();
}

test("a key saved for Only Me is used at once, and the test then runs", async ({ page }) => {
  await open(page);
  await expect(group(page)).toContainText("Voice dictation needs a key from OpenRouter.");
  await expect(group(page).getByRole("button", { name: /^Run Test/ })).toBeDisabled();
  await group(page).getByRole("button", { name: /^Add Key/ }).click();
  const dialog = page.getByRole("dialog", { name: "OpenRouter API Key" });
  await expect(dialog.getByRole("radio", { name: "Only Me" })).toBeChecked();
  await dialog.getByLabel("API Key", { exact: true }).fill("sk-or-test");
  await dialog.getByRole("button", { name: "Save Key" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(group(page)).toContainText("Using your key.");
  await group(page).getByRole("button", { name: /^Run Test/ }).click();
  await expect(group(page)).toContainText(/Heard "Ask not what your country can do for you\." in \d+\.\d seconds\./);
});

test("a chosen model is saved, and one OpenRouter dropped cannot be chosen", async ({ page }) => {
  await open(page, "&dictation=key");
  await group(page).getByRole("button", { name: /^Cleanup Model:/ }).click();
  await expect(page.getByRole("option", { name: /^Qwen4 35B/ })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("option", { name: /^DeepSeek V4\.1 Flash/ }).click();
  await expect(group(page).getByRole("button", { name: "Cleanup Model: DeepSeek V4.1 Flash" })).toBeVisible();
});

for (const width of [1440, 390]) {
  test(`${width}px: nothing in the group or its dialogs overflows`, async ({ page }) => {
    await open(page, "&dictation=key", { width });
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(await overflow()).toBe(false);
    for (const [button, dialog] of [[/^Manage/, "OpenRouter API Key"], [/^Edit/, "Vocabulary"]] as const) {
      await group(page).getByRole("button", { name: button }).click();
      const box = await page.getByRole("dialog", { name: dialog }).boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      expect(await overflow()).toBe(false);
      await page.getByRole("dialog", { name: dialog }).getByRole("button", { name: "Cancel" }).click();
    }
  });
}

for (const width of [1440, 390]) {
  test(`${width}px: the longest model ID, vocabulary and test result stay readable`, async ({ page }) => {
    await open(page, "&dictation=full", { width });
    await group(page).getByRole("button", { name: /^Run Test/ }).click();
    await expect(group(page)).toContainText("Heard");
    await expectPageNoHorizontalOverflow(page);
    await expectNoHorizontalOverflow(group(page), "The group");
    for (const name of [/^Manage/, /^Transcription Model:/, /^Cleanup Model:/, /^Language:/, /^Edit/, /^Run Test/]) {
      await expectWithinWidth(group(page).getByRole("button", { name }), group(page), `${name}`);
    }
    await group(page).getByRole("button", { name: /^Edit/ }).click();
    const dialog = page.getByRole("dialog", { name: "Vocabulary" });
    await expect(dialog.getByRole("textbox")).toHaveValue(/Project Term 100$/);
    await expectNoHorizontalOverflow(dialog, "The dialog");
    for (const name of ["Cancel", "Save"]) await expectFullyInViewport(dialog.getByRole("button", { name, exact: true }), name);
  });
}

test.describe("UI evidence", () => {
  test.skip(!capture, "set CAPTURE_DICTATION=1 to capture the evidence screenshots");
  for (const width of [1440, 390]) for (const theme of ["dark", "light"]) {
    test(`${width}px ${theme}`, async ({ page }) => {
      const shot = (name: string) => page.screenshot({ path: `${EVIDENCE}/${width}-${theme}-${name}.png`, animations: "disabled" });
      await open(page, "&dictation=key", { width, theme });
      await group(page).getByRole("button", { name: /^Run Test/ }).click();
      await expect(group(page)).toContainText("Heard");
      await group(page).screenshot({ path: `${EVIDENCE}/${width}-${theme}-group.png`, animations: "disabled" });
      await group(page).getByRole("button", { name: /^Transcription Model:/ }).click();
      await expect(page.getByRole("option").first()).toBeVisible();
      await shot("models");
      await page.keyboard.press("Escape");
      for (const [button, dialog] of [[/^Manage/, "OpenRouter API Key"], [/^Edit/, "Vocabulary"]] as const) {
        await group(page).getByRole("button", { name: button }).click();
        await expect(page.getByRole("dialog", { name: dialog })).toBeVisible();
        await shot(dialog === "Vocabulary" ? "vocabulary" : "key");
        await page.getByRole("dialog", { name: dialog }).getByRole("button", { name: "Cancel" }).click();
      }
      await open(page, "&dictation=full", { width, theme });
      await group(page).getByRole("button", { name: /^Run Test/ }).click();
      await expect(group(page)).toContainText("Heard");
      await group(page).screenshot({ path: `${EVIDENCE}/${width}-${theme}-group-full.png`, animations: "disabled" });
      await group(page).getByRole("button", { name: /^Transcription Model:/ }).click();
      await expect(page.getByRole("option").first()).toBeVisible();
      await shot("models-full");
      await page.keyboard.press("Escape");
      await group(page).getByRole("button", { name: /^Edit/ }).click();
      await expect(page.getByRole("dialog", { name: "Vocabulary" })).toBeVisible();
      await shot("vocabulary-full");
    });
  }
});
