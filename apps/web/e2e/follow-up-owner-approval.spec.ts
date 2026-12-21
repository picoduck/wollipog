import { expect, test } from "@playwright/test";

for (const [device, viewport] of [["desktop", { width: 1440, height: 1000 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`one Owner Approval shows and approves mixed follow-up payloads on ${device} (#4537)`, async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-11-13T06:30:00Z"));
    await page.setViewportSize(viewport);
    await page.goto("/request-surfaces-e2e.html?scenario=follow-up-batch");
    const activity = page.getByRole("region", { name: "Session Activity", exact: true });
    await activity.hover();
    await page.mouse.wheel(0, -10000);
    await expect.poll(() => activity.evaluate(node => node.scrollTop)).toBe(0);
    await page.getByRole("button", { name: "Review 2 Follow-Up Approvals", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Owner Approval", exact: true });
    await expect(dialog).toContainText("Retry the Merge Group When Main Is Red");
    await expect(dialog).toContainText("Show Runner Contention in Campaign Status");
    await expect(dialog).toContainText("Issue Publication");
    await expect(dialog).toContainText("picoduck/wollipog");
    await expect(dialog.locator("pre")).toHaveText("## Problem\n\nA merge retry can wait after main recovers.\n\n## Expected Behavior\n\nRetry the unchanged reviewed head after verifying main and the exact approval.");
    const body = dialog.locator(".modal-body");
    await body.hover();
    await page.mouse.wheel(0, -10000);
    await expect.poll(() => body.evaluate(node => node.scrollTop)).toBe(0);
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    if (process.env.FOLLOW_UP_APPROVAL_EVIDENCE_DIR) await page.screenshot({ path: `${process.env.FOLLOW_UP_APPROVAL_EVIDENCE_DIR}/owner-approval-${device}.png` });
    if (device === "phone") {
      await page.mouse.wheel(0, 10000);
      await expect.poll(() => body.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
      if (process.env.FOLLOW_UP_APPROVAL_EVIDENCE_DIR) await page.screenshot({ path: `${process.env.FOLLOW_UP_APPROVAL_EVIDENCE_DIR}/owner-approval-phone-body.png` });
    }
    await dialog.getByRole("button", { name: "Approve All 2 Payloads", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => window.__WOLLIPOG_REQUEST_SURFACES_E2E__.submissions())).toEqual([
      { requestId: "follow-up-admission", optionId: "approve" }, { requestId: "follow-up-publication", optionId: "approve" },
    ]);
  });

  test(`follow-up recovery names the limit on ${device} (#4537)`, async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-11-13T06:30:00Z"));
    await page.setViewportSize(viewport);
    await page.goto("/campaign-status-e2e.html?scenario=campaign&recovery=follow_up_limit");
    await page.getByRole("button", { name: "Expand All", exact: true }).click();
    const notice = page.locator(".notice").filter({ hasText: "This follow-up needs your approval because it is past the follow-up limit you set" });
    await expect(notice).toBeVisible();
    await expect(notice).not.toContainText("Human Required rule");
    await notice.hover();
    await page.mouse.wheel(0, -10000);
    if (process.env.FOLLOW_UP_APPROVAL_EVIDENCE_DIR) await notice.screenshot({ path: `${process.env.FOLLOW_UP_APPROVAL_EVIDENCE_DIR}/limit-recovery-${device}.png` });
  });

  test(`the limit editor explains preserved approvals on ${device} (#4537)`, async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-11-13T06:30:00Z"));
    await page.setViewportSize(viewport);
    await page.goto("/campaign-status-e2e.html?scenario=campaign&budget=1");
    await page.getByRole("button", { name: "Expand All", exact: true }).click();
    const section = page.getByRole("region", { name: "Follow-Ups", exact: true });
    await section.getByRole("button", { name: "Change Limit", exact: true }).click();
    await expect(section).toContainText("Raising the limit keeps exact approved follow-up admissions that still fit.");
    await section.hover();
    await page.mouse.wheel(0, -10000);
    if (process.env.FOLLOW_UP_APPROVAL_EVIDENCE_DIR) await section.screenshot({ path: `${process.env.FOLLOW_UP_APPROVAL_EVIDENCE_DIR}/limit-editor-${device}.png` });
  });
}

for (const width of [360, 1440]) for (const theme of ["light", "dark"]) {
  test(`GitLab owner approval shows the verified project and publisher at ${width}px in ${theme} mode (#5358)`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 360 ? 800 : 900 });
    for (const single of [true, false]) {
      await page.goto(`/request-surfaces-e2e.html?scenario=follow-up-batch&theme=${theme}&stress=1&gitlab=1&single=${Number(single)}`);
      if (!single) await page.getByRole("button", { name: "Review 8 Follow-Up Approvals" }).click();
      const surface = single ? page.locator("body") : page.getByRole("dialog", { name: "Owner Approval" });
      const facts = surface.locator(".facts").filter({ hasText: "GitLab Host" }).first();
      for (const value of ["gitlab.example.com", "Engineering/Platform/Build-Systems/Continuous-Integration",
        "5731", "@example-publishing-account-long-name (ID 42)", "integration-regression-8",
        "After Checking All Required Jobs", "A merge retry can wait after main recovers."]) {
        await expect(facts).toContainText(value);
      }
      await facts.getByText("Project ID", { exact: true }).evaluate(node => node.scrollIntoView({ block: "center" }));
      await expect(facts.getByText("5731")).toBeInViewport();
      expect(await facts.evaluate(node => [node, ...node.querySelectorAll("dd, pre"), document.documentElement]
        .every(el => el.scrollWidth <= el.clientWidth + 1))).toBe(true);
      const approve = surface.getByRole("button", { name: single ? "Approve" : "Approve All 8 Payloads", exact: true });
      await expect(approve).toBeInViewport({ ratio: 1 });
      if (single) {
        await surface.getByRole("button", { name: "Expand Decision" }).click();
        await expect(page.locator(".request-dock")).toHaveAttribute("data-reading", "");
      }
      const account = facts.getByText("@example-publishing-account-long-name", { exact: false });
      await account.evaluate(node => node.scrollIntoView({ block: "center" }));
      await expect(account).toBeInViewport({ ratio: 1 });
      await expect(approve).toBeInViewport({ ratio: 1 });
      if (process.env.FOLLOW_UP_APPROVAL_EVIDENCE_DIR) await page.screenshot({
        path: `${process.env.FOLLOW_UP_APPROVAL_EVIDENCE_DIR}/gitlab-${single ? "single" : "batch"}-${width}-${theme}.png`,
      });
    }
  });

  test(`publication identity and eight approvals fit at ${width}px in ${theme} mode (#5353)`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 360 ? 800 : 900 });
    await page.goto(`/request-surfaces-e2e.html?scenario=follow-up-batch&theme=${theme}&stress=1`);
    await page.getByRole("button", { name: "Review 8 Follow-Up Approvals" }).click();
    const dialog = page.getByRole("dialog", { name: "Owner Approval" });
    const account = dialog.getByText("@example-publishing-account-long-name", { exact: false }).first();
    await account.scrollIntoViewIfNeeded();
    await expect(account).toBeInViewport({ ratio: 1 });
    await expect(dialog).toContainText("Campaign access stays unchanged.");
    await expect(dialog.locator("section")).toHaveCount(8);
    const approve = dialog.getByRole("button", { name: "Approve All 8 Payloads" });
    await expect(approve).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate(node => [node, ...node.querySelectorAll(".modal-body, .facts, dd, pre")].every(
      el => el.scrollWidth <= el.clientWidth + 1))).toBe(true);
    await dialog.locator("pre").last().scrollIntoViewIfNeeded();
    await expect(dialog.locator("pre").last()).toBeInViewport();
    await expect(approve).toBeInViewport({ ratio: 1 });
  });
}
