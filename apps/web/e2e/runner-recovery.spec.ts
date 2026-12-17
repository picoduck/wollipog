import { expect, test } from "@playwright/test";
import { waitForSessionPreview } from "./session-readiness.js";

for (const [name, viewport] of [["Desktop", { width: 1440, height: 1000 }], ["Phone", { width: 390, height: 844 }]] as const) {
  test.describe(name, () => {
    test.use({ viewport });
    test("Inbox submits the owner relaunch action once", async ({ page }) => {
      await page.goto("/command-inbox-projects-e2e.html?scenario=runner-recovery&fullShell=1");
      if (name === "Phone") await page.getByText("Orchestrator Recovery", { exact: true }).first().click();
      const relaunch = page.getByRole("button", { name: "Relaunch Orchestrator", exact: true });
      await expect(relaunch).toHaveCount(1);
      await expect(page.getByText("The runner restarted, so this Orchestrator needs a fresh connection for its tools.", { exact: false })).toBeVisible();
      if (name === "Phone") {
        await expect(page.getByText("Orchestrator Recovery", { exact: true })).toBeVisible();
        expect(await page.locator(".session-detail").evaluate((element) => element.scrollTop)).toBe(0);
      }
      await relaunch.click();
      await expect(relaunch).toHaveCount(0);
      expect(await page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.approvalRequests())).toEqual([
        { sessionId: "session-recovery", requestId: "runner-recovery:fixture", optionId: "relaunch" },
      ]);
    });
    test("Inbox and Session Status reflect refused and restored Orchestrator access (#5188)", async ({ page }) => {
      await page.goto("/command-inbox-projects-e2e.html?scenario=git-visibility&sessionShell=1");
      const inbox = page.locator(".inbox-row").filter({ hasText: "Alpha Session" });
      await expect(inbox).toBeVisible();
      await page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.replaceSessionSnapshot("session-alpha", {
        role: "orchestrator", status: "idle", pendingApproval: null, agentControlRefused: true,
      }));
      await expect(inbox.getByLabel("Status: Access Refused")).toBeVisible();
      await inbox.click();
      await waitForSessionPreview(page);
      const expand = page.getByRole("button", { name: "Open Session", exact: true });
      if (await expand.isVisible()) await expand.click();
      await page.locator(".session-bar .session-status-button").click();
      const dialog = page.getByRole("dialog", { name: "Session Status" });
      await expect(dialog).toContainText("Access Refused");
      await expect(dialog).toContainText("Wollipog refused this session’s credential.");
      await page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.replaceSessionSnapshot("session-alpha", {
        status: "running", agentControlRefused: undefined,
      }));
      await expect(dialog).toContainText("Running");
      await expect(dialog).not.toContainText("Access Refused");
    });
    test("Campaign Status lists one root recovery under Waiting for You", async ({ page }) => {
      await page.goto("/campaign-status-e2e.html?runnerRecovery=1");
      await page.getByRole("button", { name: "Expand All", exact: true }).click();
      const waiting = page.getByRole("region", { name: "Waiting for You", exact: true });
      await expect(waiting.getByRole("button", { name: "Open Request: Relaunch Orchestrator After Runner Restart", exact: true })).toHaveCount(1);
      await expect(waiting).toContainText("restore its tools and continue its pending work");
    });
  });
}
