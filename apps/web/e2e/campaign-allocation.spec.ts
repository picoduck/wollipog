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
          { kind: "allocation", body: { costUsd: 50, basis: { generation: "gen-1", revision: 3, policyRevision: expect.any(Number) } } },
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

for (const theme of ["dark", "light"]) {
  for (const [device, width] of [["desktop", 1440], ["phone", 390]] as const) {
    for (const surface of ["guardrails", "status"] as const) {
      test(`the owner confirms higher campaign limits for a larger allocation from ${surface} on ${device} ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`/campaign-status-e2e.html?scenario=campaign&allocation=increase&surface=${surface}&theme=${theme}`);
        const scope = surface === "guardrails" ? page.getByRole("dialog", { name: "Guardrails" }) : page.locator(".campaign-status");
        await scope.getByRole("button", { name: "Change Allocation" }).click();
        await scope.getByLabel("Cost Allocation", { exact: true }).fill("200");
        await scope.getByLabel("Tool-Call Allocation", { exact: true }).fill("10000");
        await scope.getByRole("button", { name: "Save Allocation" }).click();

        // Nothing is sent until the owner confirms the campaign's new totals, already worked out.
        const form = scope.getByRole("form", { name: "Increase Campaign Limits" });
        const cost = form.getByLabel("New Campaign Cost Limit");
        await expect(cost).toBeFocused();
        await expect(cost).toHaveValue("230");
        await expect(form.getByLabel("New Campaign Tool-Call Limit")).toHaveValue("11000");
        await expect(form).toContainText("$90.00 to $230.00");
        await expect(form).toContainText("2000 tool calls to 11000 tool calls");
        await expect(form).toContainText("$200.00 for the Orchestrator, and $11.20 used and $18.80 reserved by other sessions.");
        await expect(form).toContainText("leave room for new workers and reviews");
        expect(await requests(page)).toHaveLength(0);
        await form.scrollIntoViewIfNeeded();
        await capture(page, `${surface}-${device}-${theme}-increase`);
        const box = await scope.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }));
        expect(box.scroll).toBeLessThanOrEqual(box.client + 1);
        await cost.fill("229.99");
        await cost.press("Enter");
        await expect(form.getByText("Enter at least $230.00 to cover what is used and reserved.")).toBeVisible();
        await cost.fill("250");
        await expect(form).toContainText("$20.00, 0 tool calls");
        await form.getByRole("button", { name: "Increase Campaign Limits" }).click();

        const restart = scope.getByRole("button", { name: "Restart Session" });
        await expect(restart).toBeFocused();
        await expect(scope.getByRole("status").filter({ hasText: "Campaign Limits Increased" })).toBeVisible();
        await expect(scope.locator("dl.facts", { hasText: "Unallocated" }).first()).toContainText("$90.00 to $250.00, 2000 to 11000 tool calls by Sam Owner");
        await capture(page, `${surface}-${device}-${theme}-increased`);
        expect((await requests(page)).map((request) => request.kind)).toEqual(["increase"]);
        await restart.click();
        await expect(restart).toHaveCount(0);
        expect(await requests(page)).toEqual([
          { kind: "increase", body: { costUsd: 250, toolCalls: 11000, rootAllocation: { costUsd: 200, toolCalls: 10000 },
            basis: { generation: "gen-1", revision: 3, policyRevision: expect.any(Number), ceilingRevision: 0 } } },
          { kind: "restart", body: { expectedCampaignGeneration: "gen-1" } },
        ]);
      });
    }

    test(`a campaign that used up its own limits is resumed on ${device} ${theme} by confirming higher ones`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/campaign-status-e2e.html?scenario=campaign&allocation=campaign-used-up&surface=status&theme=${theme}`);
      const scope = page.locator(".campaign-status");
      await expect(scope.getByText("Campaign Limits Used Up")).toBeVisible();
      await capture(page, `status-${device}-${theme}-campaign-used-up`);
      await scope.getByRole("button", { name: "Change Allocation" }).click();
      await scope.getByLabel("Cost Allocation", { exact: true }).fill("60");
      await scope.getByRole("button", { name: "Save Allocation" }).click();
      const form = scope.getByRole("form", { name: "Increase Campaign Limits" });
      await expect(form.getByLabel("New Campaign Cost Limit")).toHaveValue("71.2");
      await form.getByRole("button", { name: "Increase Campaign Limits" }).click();
      await expect(scope.getByText("Campaign Limits Used Up")).toHaveCount(0);
      await expect(scope.getByRole("button", { name: "Restart Session" })).toBeFocused();
      expect((await requests(page)).map((request) => request.body)).toEqual([
        { costUsd: 71.2, rootAllocation: { costUsd: 60 }, basis: { generation: "gen-1", revision: 3, policyRevision: expect.any(Number), ceilingRevision: 0 } }]);
    });
  }
}

test("a refused increase keeps the reason, changes nothing and starts again from the current limits", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/campaign-status-e2e.html?scenario=campaign&allocation=increase&surface=guardrails&allocationRefusal=1");
  const dialog = page.getByRole("dialog", { name: "Guardrails" });
  await dialog.getByRole("button", { name: "Increase Campaign Limits" }).click();
  await dialog.getByLabel("New Campaign Cost Limit").fill("120");
  await dialog.getByRole("form", { name: "Increase Campaign Limits" }).getByRole("button", { name: "Increase Campaign Limits" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Review the current amounts and try again.");
  await expect(dialog.getByRole("button", { name: "Restart Session" })).toHaveCount(0);
  expect(await requests(page)).toHaveLength(0);
});
