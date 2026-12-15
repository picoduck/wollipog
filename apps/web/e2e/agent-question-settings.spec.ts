import { expect, test } from "@playwright/test";

test.use({ reducedMotion: "reduce" });

/** Settings › Behavior › Questions (#5197): the Agent Questions row, its three choices and its copy. */
for (const theme of ["dark", "light"]) {
  for (const [width, height] of [[1440, 900], [360, 800]] as const) {
    test(`Agent Questions defaults to Structured Questions and saves each choice at ${width}px in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto(`/settings-rows-e2e.html?theme=${theme}&section=behavior`);
      await expect(page.locator("#settings-panel-heading")).toHaveText("Behavior");
      const picker = page.getByRole("button", { name: /^Agent Questions:/ });
      await expect(picker).toHaveAccessibleName("Agent Questions: Structured Questions");
      await expect(picker).not.toHaveAttribute("aria-disabled", "true");
      const group = page.locator(".settings-group", { has: picker });
      await expect(group.locator(".settings-group-title")).toHaveText("Questions");
      await expect(group.locator(".settings-group-scope")).toHaveText("Your Account");
      await expect(group).toContainText("Adds instructions when a session starts telling agents to ask with their question tool");
      // Visible before any change, outside the closed disclosure.
      const notice = group.locator(".settings-group-foot > p");
      await expect(notice).toBeVisible();
      await expect(notice).toHaveText("Structured Questions and Text Questions add instructions to what Wollipog sends agents when a session starts or resumes. " +
        "With Text Questions, nothing alerts you when an agent is waiting for your answer. Changes apply at the next session launch or resume.");

      await picker.click();
      const options = page.getByRole("option");
      await expect(options).toHaveText(["Structured Questions", "Text Questions", "No Guidance"]);
      await page.keyboard.press("Escape");

      for (const [label, sentence] of [
        ["Text Questions", "Adds instructions when a session starts telling agents to ask in chat. Nothing alerts you that an answer is needed."],
        ["No Guidance", "Adds nothing. Agents follow only their own instruction files."],
        ["Structured Questions", "Adds instructions when a session starts telling agents to ask with their question tool, so you get a question card and a notification."],
      ] as const) {
        await picker.click();
        await page.getByRole("option", { name: new RegExp(`^${label}`) }).click();
        await expect(picker).toHaveAccessibleName(`Agent Questions: ${label}`);
        await expect(page.getByRole("status").filter({ hasText: "Agent Questions saved" })).toHaveText("Agent Questions saved");
        await expect(group.getByText(sentence, { exact: true })).toBeVisible();
      }

      await group.getByText("About Agent Questions", { exact: true }).click();
      await expect(group).toContainText("With Text Questions, a question creates no question card or notification, so nothing tells you that a response is needed.");
      await expect(group).toContainText("Review sessions, Orchestrators and campaign sessions keep their own question rules.");
      // Every text in the group, open disclosure included, is at least 12 CSS px.
      const sizes = await group.evaluate((element) => [...element.querySelectorAll("*")]
        .filter((node) => [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent!.trim()))
        .filter((node) => !node.closest(".sr-only") && (node as HTMLElement).getBoundingClientRect().width > 0)
        .map((node) => parseFloat(getComputedStyle(node).fontSize)));
      expect(Math.min(...sizes)).toBeGreaterThanOrEqual(12);

      // Inside the panel's gutters, with no horizontal overflow, and the picker a full-size target.
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      const [groupBox, pickerBox, panelBox] = await Promise.all([
        group.boundingBox(), picker.boundingBox(), page.locator(".settings-panel").boundingBox(),
      ]);
      expect(groupBox!.x).toBeGreaterThanOrEqual(panelBox!.x - 0.5);
      expect(groupBox!.x + groupBox!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width + 0.5);
      expect(pickerBox!.x + pickerBox!.width).toBeLessThanOrEqual(groupBox!.x + groupBox!.width + 0.5);
      expect(pickerBox!.height).toBeGreaterThanOrEqual(24);
      expect(pickerBox!.width).toBeGreaterThanOrEqual(24);
    });
  }
}
