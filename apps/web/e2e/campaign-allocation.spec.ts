import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** An Orchestrator stopped at its own allocation, recovered by its owner from either surface. */
const requests = (page: Page) => page.evaluate(() =>
  (window as unknown as { allocationRequests: Array<{ kind: string; body: unknown }> }).allocationRequests);

async function capture(page: Page, name: string) {
  const directory = process.env.CAMPAIGN_ALLOCATION_EVIDENCE_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  // Past the sheet's opening animation; the attention dot animates forever, so there is no end to wait for.
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(directory, `${name}.png`) });
}

for (const theme of ["dark", "light"]) {
  for (const [device, width] of [["desktop", 1440], ["phone", 390]] as const) {
    for (const surface of ["guardrails", "status"] as const) {
      test(`the owner recovers a used-up allocation from ${surface} on ${device} ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`/campaign-status-e2e.html?scenario=campaign&allocation=exhausted&surface=${surface}&theme=${theme}`);
        const scope = surface === "guardrails" ? page.getByRole("dialog", { name: "Guardrails" }) : page.locator(".campaign-status");
        await expect(scope.getByText("Campaign Allocation Used Up")).toBeVisible();
        const facts = scope.locator("dl.facts", { hasText: "Unallocated" }).first();
        await expect(facts).toContainText("$30.00, 500 tool calls");
        await expect(facts).toContainText("$90.00, 2000 tool calls");
        if (surface === "guardrails") {
          await expect(scope.getByLabel("Recurring Cost Threshold")).toHaveCount(0);
          await expect(scope.getByLabel("Cost Checkpoints")).toHaveCount(0);
          await expect(scope.getByLabel("Live Child Limit")).toBeEditable();
        }
        await capture(page, `${surface}-${device}-${theme}-used-up`);

        await scope.getByRole("button", { name: "Change Allocation" }).click();
        const cost = scope.getByLabel("Cost Allocation");
        await expect(cost).toBeFocused();
        await cost.fill("75");
        await cost.press("Enter");
        await expect(scope.getByText("Enter more than $30.00 and at most $60.00.")).toBeVisible();
        expect(await requests(page)).toHaveLength(0);
        await cost.fill("50");
        await capture(page, `${surface}-${device}-${theme}-change`);
        // Nothing overflows the narrow surface while the form is open.
        const box = await scope.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }));
        expect(box.scroll).toBeLessThanOrEqual(box.client + 1);
        await scope.getByRole("button", { name: "Save Allocation" }).click();

        const restart = scope.getByRole("button", { name: "Restart Session" });
        await expect(restart).toBeFocused();
        await expect(scope.getByText("Campaign Allocation Used Up")).toHaveCount(0);
        await expect(facts).toContainText("$50.00, 500 tool calls");
        await expect(facts).toContainText("$10.00, 500 tool calls");
        await capture(page, `${surface}-${device}-${theme}-changed`);
        expect((await requests(page)).map((request) => request.kind)).toEqual(["allocation"]);
        await restart.click();
        await expect(restart).toHaveCount(0);
        expect(await requests(page)).toEqual([
          { kind: "allocation", body: { costUsd: 50, basis: { generation: "gen-1", policyRevision: expect.any(Number), costUsd: 30, toolCalls: 500 } } },
          { kind: "restart", body: { expectedCampaignGeneration: "gen-1" } },
        ]);
      });
    }
  }
}

test("a refused change keeps the reason and offers the current amounts again", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/campaign-status-e2e.html?scenario=campaign&allocation=exhausted&surface=guardrails&allocationRefusal=1");
  const dialog = page.getByRole("dialog", { name: "Guardrails" });
  await dialog.getByRole("button", { name: "Change Allocation" }).click();
  await dialog.getByLabel("Cost Allocation").fill("50");
  await dialog.getByRole("button", { name: "Save Allocation" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Review the current amounts and try again.");
  await expect(dialog.getByRole("button", { name: "Restart Session" })).toHaveCount(0);
  await expect(dialog.getByLabel("Cost Allocation")).toBeVisible();
});
