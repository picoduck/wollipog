import { expect, test } from "@playwright/test";

const PROJECT = `/projects/~${Buffer.from("alpha", "utf16le").toString("base64url")}`;

/** A reconnect delivers the sessions in pages; what is half-typed must outlive the wait (#5563). */
test("an unsaved project name survives a reconnect whose inventory arrives in pages", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/command-inbox-projects-e2e.html?fullShell=1&sessionSummaries=1&path=${encodeURIComponent(PROJECT)}`);
  const name = page.getByLabel("Name", { exact: true });
  await name.fill("Half-Typed");
  await name.evaluate((element) => { element.setAttribute("data-same", ""); });
  await page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.reconnectSessionSummaries());
  await page.waitForTimeout(500);
  await expect(name).toHaveValue("Half-Typed");
  await expect(name, "the field was never replaced").toHaveAttribute("data-same", "");
});
