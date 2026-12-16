import { expect, test } from "@playwright/test";
import { contrast } from "../src/palettes.js";

const rgbToHex = (color: string) => "#" + color.match(/\d+/g)!
  .map(channel => Number(channel).toString(16).padStart(2, "0")).join("");

for (const [width, height] of [[1440, 900], [390, 844]] as const) for (const theme of ["light", "dark"]) {
  test(`campaign automation Deny has a visible resting outline at ${width}px in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const url = `/request-surfaces-e2e.html?scenario=automation-creation&theme=${theme}`;
    const foot = page.locator(".request-dock .request-card-foot");
    const deny = foot.getByRole("button", { name: "Deny" });
    const approve = foot.getByRole("button", { name: "Approve" });
    const appearance = () => deny.evaluate(button => {
      const { borderTopColor, backgroundColor } = getComputedStyle(button);
      return { borderTopColor, backgroundColor };
    });
    await page.goto(url);
    await page.mouse.move(1, 1);
    await expect(deny).toBeEnabled();
    await page.evaluate(() => document.fonts.ready);
    const baseline = await appearance();
    const baselineWidth = (await deny.boundingBox())!.width;

    await page.goto(url + "&campaign");
    await expect(deny).toBeEnabled();
    await expect(deny).toBeInViewport({ ratio: 1 });
    await expect(approve).toBeInViewport({ ratio: 1 });
    await expect(deny).not.toBeFocused();
    await page.evaluate(() => document.fonts.ready);
    const { borderTopColor, backgroundColor } = await appearance();
    expect(contrast(rgbToHex(borderTopColor), rgbToHex(backgroundColor))).toBeGreaterThanOrEqual(3);
    expect(borderTopColor).not.toBe(baseline.borderTopColor);
    expect(backgroundColor).toBe(baseline.backgroundColor);
    const denyBox = (await deny.boundingBox())!;
    const approveBox = (await approve.boundingBox())!;
    // Label widths vary with the browser's installed fonts.
    expect(denyBox.width).toBe(baselineWidth);
    expect(denyBox.height).toBe(32);
    expect(approveBox.x - (denyBox.x + denyBox.width)).toBe(8);

    await deny.hover();
    await expect(deny).toHaveCSS("border-top-color", baseline.borderTopColor);
    await page.mouse.move(1, 1);
    await deny.focus();
    await expect(deny).toHaveCSS("border-top-color", baseline.borderTopColor);
  });
}

for (const width of [1440, 390]) {
  for (const outcome of ["approve", "deny"]) {
    test(`automation creation exposes the exact human decision and ${outcome} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/request-surfaces-e2e.html?scenario=automation-creation");
      const details = page.getByRole("region", { name: "Create Automation Details" });
      await expect(details).toBeVisible();
      for (const text of ["Daily CI Reliability Review", "0 6 * * *", "UTC", "example-model", "example-machine", "$5", "50",
        "Inspect CI outcomes and report reliability.", "Keep all repository protections unchanged."]) await expect(details).toContainText(text);
      await details.getByText("Full Configuration", { exact: true }).click();
      for (const text of ["example-installation", "example-location", "notifications", "misfirePolicy", "concurrencyPolicy"]) await expect(details).toContainText(text);
      const foot = page.locator(".request-dock .request-card-foot");
      await foot.getByRole("button", { name: outcome === "approve" ? /^Approve/ : /^Deny/ }).click();
      await expect.poll(() => page.evaluate(() => window.__WOLLIPOG_REQUEST_SURFACES_E2E__.submissions())).toEqual([
        { requestId: "evidence-occurrence", optionId: outcome },
      ]);
      await expect(page.locator("details.tl-decision .tl-decision-outcome")).toHaveText(outcome === "approve" ? "Allowed" : "Rejected");
    });
  }
}

for (const width of [1440, 390]) {
  test(`automation prompt identity and inheritance remain visible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/request-surfaces-e2e.html?scenario=automation-creation&action=prompt`);
    const details = page.getByRole("region", { name: "Create Automation Details" });
    await expect(details).toContainText("Inherit at Run Time");
    await expect(details).toContainText("does not override future session settings");
    await expect(details).toContainText("/inspect-ci");
    await expect(details).toContainText("example-target-session");
    await expect(details).toContainText("read-only");
    await expect(details.locator("details")).not.toHaveAttribute("open");
  });
}
