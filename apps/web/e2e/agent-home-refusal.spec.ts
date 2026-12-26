import { expect, test } from "@playwright/test";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow } from "./layout-invariants.js";

// An agent whose provider HOME discovery was refused says why, and whether it returns by itself (#3760).
const RETURNS = "becomes available again by itself once that work finishes.";
const IN_USE = "Provider HOME ownership blocked discovery. A program started by an earlier Wollipog runner is still using this account. " +
  `Wait for that work to finish, then try again, or choose another account. This agent ${RETURNS}`;
const NEEDS_PERSON = "Provider HOME ownership blocked discovery. Wollipog can't read or verify this account's recovery records. " +
  "Choose another account and ask the person who manages this machine to check the recovery details.";

for (const [width, height] of [[1280, 800], [390, 844]] as const) {
  test(`a refused Restart says whether waiting helps, and stays in reach at ${width}px (#3760)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    for (const [reason, says] of [[IN_USE, RETURNS], [NEEDS_PERSON, "Its agent is unavailable. Show Details says why."]] as const) {
      await page.goto(`/session-usage-e2e.html?driver=claude-code&width=${width}&height=${height}&lease-refusal=busy&agent-unavailable=${encodeURIComponent(reason)}`);
      const restart = page.getByRole("button", { name: "Restart Session", exact: true }).first();
      await restart.click();
      const refused = page.locator(".notice").filter({ hasText: "Session Not Restarted" });
      await expect(refused).toContainText(says);
      await refused.getByRole("button", { name: "Show Details" }).click();
      await expect(refused).toContainText(reason);
      await expectNoHorizontalOverflow(refused, "The refused restart");
      await expectPageNoHorizontalOverflow(page);
    }
  });

  test(`Agent Details gives the whole refusal without pushing Done away at ${width}px (#3760)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/machine-management-e2e.html?machine=native-t14s");
    await expect(page.getByRole("heading", { name: "Design Workstation" })).toBeVisible();
    await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("home-refusals"));
    const agents = page.getByRole("region", { name: /^Agents/ });
    await expect(agents.locator("button.row .status").filter({ hasText: /^Unavailable$/ })).toHaveCount(3);
    await expectPageNoHorizontalOverflow(page);
    for (const [name, says] of [["Regional Platform Engineering", RETURNS], ["Qwen Code", "do not remove individual records."]] as const) {
      await agents.getByRole("button", { name }).click();
      const details = page.getByRole("dialog");
      await expect(details.locator(".notice")).toContainText(says);
      await expectNoHorizontalOverflow(details, "Agent Details");
      const done = details.getByRole("button", { name: "Done", exact: true });
      await expectFullyInViewport(done, "Done");
      await done.click();
    }
  });
}
