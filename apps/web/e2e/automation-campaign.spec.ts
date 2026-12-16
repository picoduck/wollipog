import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTextContrast } from "./layout-invariants.js";

for (const width of [390, 1440]) for (const surface of ["dashboard", "session"]) {
  test(`${surface} shows effective campaign owners and restrictions at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const id = Buffer.from("automation-nightly-sweep", "utf16le").toString("base64url");
    const url = surface === "dashboard" ? `/automations-e2e.html?campaign&authority&route=/automations/~${id}`
      : "/request-surfaces-e2e.html?scenario=automation-creation&campaign";
    if (surface === "session") {
      await page.goto(url + "&ended");
      await expect(page.getByText("Only the session owner can preview a pending proposal.")).toBeVisible();
    }
    await page.goto(url + "&previewError");
    const toggle = page.getByRole("button", { name: "Campaign Authority" });
    if (surface === "dashboard") await toggle.click();
    await expect(page.getByText("Decision Preview Unavailable")).toBeVisible();
    await expect(page.getByText("Effective Decision Owners")).toHaveCount(0);
    await page.goto(url + "&dense");
    if (surface === "dashboard") {
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByText("Tool Call Limit", { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("button", { name: "Add Trigger" })).toBeInViewport({ ratio: 1 });
      if (width === 1440) await expect(page.getByRole("heading", { name: "Run History" })).toBeInViewport();
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
    }
    const facts = page.locator("dl.facts").filter({ hasText: "Effective Decision Owners" });
    await expect(facts).toContainText("PR Merge Approval: Human (configured as Orchestrator)");
    await expect(facts).toContainText("Follow-Up Issue Publication: Orchestrator (configured as Human)");
    await expect(facts).toContainText("A human handles excluded operations.");
    await expectNoHorizontalOverflow(facts);
    await expectPageNoHorizontalOverflow(page);
    await expectTextContrast(facts);
    if (surface === "session") {
      await facts.getByText("Full Control Rules").scrollIntoViewIfNeeded();
      for (const name of [/^Approve/, /^Deny/]) {
        await expect(page.locator(".request-card-foot").getByRole("button", { name })).toBeInViewport({ ratio: 1 });
      }
    } else {
      await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("heading", { name: "What It Does" })).toBeInViewport({ ratio: 1 });
    }
  });
}

for (const width of [1440, 390]) for (const theme of ["dark", "light"]) {
  test(`scheduled campaign settings and recurring child tasks survive editing at ${width}px in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    // Non-secure remote HTTP installations do not expose crypto.randomUUID.
    await page.addInitScript(() => Object.defineProperty(crypto, "randomUUID", { value: undefined }));
    const route = `/automations/~${Buffer.from("automation-nightly-sweep", "utf16le").toString("base64url")}/edit`;
    await page.goto(`/automations-e2e.html?campaign&theme=${theme}&route=${encodeURIComponent(route)}`);
    await expect(page.getByRole("heading", { name: /^Edit Nightly/ })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Campaign Repository" })).toHaveValue("example/project");
    await expect(page.getByRole("button", { name: "Session Role" })).toContainText("Orchestrator");
    await expect(page.getByRole("textbox", { name: "Task Title" }).first()).toHaveValue("Maintenance Review");
    const summary = page.locator(".field").filter({ has: page.locator(".field-label", { hasText: /^Orchestrator Policy$/ }) });
    expect((await summary.boundingBox())!.width).toBeGreaterThan(width === 390 ? 300 : 400);
    await page.getByRole("button", { name: "Customize…" }).click();
    const dialog = page.getByRole("dialog", { name: "Orchestrator Policy" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: /^Child Model:/ })).toContainText("Child Model");
    if (process.env.WOLLIPOG_EVIDENCE_DIR) await page.screenshot({ path: join(process.env.WOLLIPOG_EVIDENCE_DIR, `campaign-policy-${width}-${theme}.png`) });
    await dialog.getByRole("button", { name: "Apply Policy" }).click();
    await page.getByRole("textbox", { name: "Task Prompt" }).first().fill("Investigate stale flags, deduplicate findings, and report recommendations.");
    await page.getByRole("button", { name: "Add Child Task", exact: true }).click();
    await page.getByRole("textbox", { name: "Task Title" }).last().fill("Documentation Review");
    await page.getByRole("textbox", { name: "Task Prompt" }).last().fill("Find outdated public documentation.");
    await page.getByRole("button", { name: "Save Changes", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { savedCampaignAutomation?: unknown }).savedCampaignAutomation)).toMatchObject({
      action: { kind: "create_session", request: { role: "orchestrator", config: { model: "parent-model", effort: "high" },
        orchestrator: { behavior: { childModel: "child-model", childEffort: "high", childHarness: { driver: "codex-app-server" } } },
        campaign: { controlMode: "full_control", repository: "example/project", tasks: [
          { key: "maintenance", title: "Maintenance Review", prompt: "Investigate stale flags, deduplicate findings, and report recommendations." },
          { key: "coverage", title: "Coverage Review" }, { title: "Documentation Review" },
        ] },
      } },
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("restricted operations survive unrelated edits, cancellation and confirmed expansion", async ({ page }) => {
  const id = Buffer.from("automation-nightly-sweep", "utf16le").toString("base64url");
  await page.goto(`/automations-e2e.html?campaign&authority&route=/automations/~${id}/edit`);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const open = async () => {
    await button("Customize…").click();
    await page.getByRole("tab", { name: /Decisions/ }).click();
  };
  const operations = () => page.evaluate(() => (window as unknown as {
    savedCampaignAutomation?: { action: { request: { campaign: { fullControl: { operations: string[] } } } } }
  }).savedCampaignAutomation?.action.request.campaign.fullControl.operations);
  await open();
  const merge = page.getByRole("checkbox", { name: "PR Merge" });
  await expect(merge).not.toBeChecked();
  await button("Restore All Operations").click();
  await expect(merge).toBeChecked();
  await button("Cancel").click();
  await open();
  await expect(merge).not.toBeChecked();
  await page.getByRole("tab", { name: /Behavior/ }).click();
  await page.getByRole("button", { name: /^Follow-Ups:/ }).click();
  await page.getByRole("option", { name: /Recommend Only/ }).click();
  await button("Apply Policy").click();
  await page.getByRole("textbox", { name: "Task Title" }).first().fill("Updated Review");
  await button("Save Changes").click();
  const original = ["implementation_question", "follow_up_issue_publication"];
  await expect.poll(operations).toEqual(original);
  await button("Customize…").click();
  await page.getByRole("button", { name: /^Follow-Ups:/ }).click();
  await page.getByRole("option", { name: /Execute Approved/ }).click();
  await page.getByRole("tab", { name: /Decisions/ }).click();
  await expect(page.getByRole("dialog")).toContainText("admitting follow-ups for implementation");
  await expect(page.getByRole("dialog")).toContainText("merging PRs");
  await merge.check();
  await button("Apply Policy").click();
  await open();
  await expect(page.getByRole("dialog")).toContainText("Saving adds PR Merge.");
  await button("Cancel").click();
  await button("Save Changes").click();
  const confirm = page.getByRole("dialog", { name: "Save Expanded Authority" });
  await expect(confirm).toContainText("PR Merge");
  await expect(confirm).toContainText("Execute Approved Follow-Ups");
  await expect(confirm).not.toContainText("Implementation Questions");
  await button("Cancel").click();
  expect(await operations()).toEqual(original);
  await button("Save Changes").click();
  await button("Save Authority").click();
  await expect.poll(operations).toEqual([...original, "pr_merge"]);
  await open();
  await expect(merge).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "CI Rerun" })).not.toBeChecked();
});

test("new schedules omit CI until explicitly restored and cannot save an empty operation list", async ({ page }) => {
  await page.goto("/automations-e2e.html?campaign&route=/automations/new");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByRole("textbox", { name: "Name" }).fill("Review Issues");
  await page.getByRole("textbox", { name: "Prompt" }).fill("Review outstanding issues.");
  await page.getByRole("button", { name: "Session Role" }).click();
  await page.getByRole("option", { name: /Orchestrator/ }).click();
  await page.getByRole("textbox", { name: "Campaign Repository" }).fill("example/project");
  await button("Customize…").click();
  await page.getByRole("tab", { name: /Decisions/ }).click();
  await page.getByRole("radio", { name: "Full Control", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("checkbox", { name: "CI Rerun" })).not.toBeChecked();
  for (const checkbox of await dialog.getByRole("checkbox").all()) await checkbox.uncheck();
  await expect(button("Apply Policy")).toBeDisabled();
  await button("Restore All Operations").click();
  await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(11);
  await button("Apply Policy").click();
  await button("Create Automation").click();
  await expect(dialog).toContainText("CI Rerun");
  await button("Save Authority").click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { savedCampaignAutomation?: unknown }).savedCampaignAutomation))
    .toMatchObject({ action: { request: { campaign: { controlMode: "full_control", fullControl: {
      operations: ["implementation_question", "pr_merge", "merged_branch_deletion", "follow_up_issue_publication",
        "ui_evidence_approval", "issue_closure", "campaign_issue_scope", "ci_rerun", "question", "tool_approval", "policy_ask"],
    } } } } });
});

test("switching modes preserves saved restrictions until Custom is confirmed", async ({ page }) => {
  const id = Buffer.from("automation-nightly-sweep", "utf16le").toString("base64url");
  await page.goto(`/automations-e2e.html?campaign&authority&route=/automations/~${id}/edit`);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const switchTo = async (name: string) => {
    await button("Customize…").click();
    await page.getByRole("tab", { name: /Decisions/ }).click();
    await page.getByRole("radio", { name, exact: true }).click();
  };
  await switchTo("Custom");
  await expect(page.locator(".setting-row-desc").filter({ hasText: /Saving Custom removes/ })).toBeVisible();
  await button("Apply Policy").click();
  await button("Save Changes").click();
  await button("Cancel").click();
  await button("Customize…").click();
  await page.getByRole("tab", { name: /Decisions/ }).click();
  await expect(page.locator(".setting-row-desc").filter({ hasText: /Saving Custom removes/ })).toBeVisible();
  await page.getByRole("radio", { name: "Full Control", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toContainText("Saving adds");
  await expect(page.getByRole("checkbox", { name: "PR Merge" })).not.toBeChecked();
  await expect(page.getByRole("dialog").getByRole("checkbox", { checked: true })).toHaveCount(2);
  await button("Cancel").click();
  await button("Save Changes").click();
  await button("Remove Full Control").click();
  const saved = await page.evaluate(() => (window as unknown as {
    savedCampaignAutomation: { action: { request: { campaign: unknown } } }
  }).savedCampaignAutomation.action.request.campaign);
  expect(saved).toMatchObject({ controlMode: "custom" });
  expect(saved).not.toHaveProperty("fullControl");
});

test("confirmation compares effective scheduled limits when switching to and from Automatic", async ({ page }) => {
  const id = Buffer.from("automation-nightly-sweep", "utf16le").toString("base64url");
  await page.goto(`/automations-e2e.html?campaign&authority&route=/automations/~${id}/edit`);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const max = page.getByRole("spinbutton", { name: "Maximum Issues" });
  const allowance = page.getByRole("spinbutton", { name: "Follow-Ups Without Approval" });
  const confirmation = page.getByRole("dialog", { name: "Save Expanded Authority" });
  await max.fill("5");
  await button("Save Changes").click();
  await expect(confirmation).toContainText("Maximum Issues · 5");
  await button("Cancel").click();
  await max.fill("");
  await allowance.fill("2");
  await button("Save Changes").click();
  await expect(confirmation).toContainText("Follow-Ups Without Approval · 2");
  await expect(confirmation).toContainText("Maximum Issues · 2");
  await button("Save Authority").click();
  await expect(confirmation).toBeHidden();
  await allowance.fill("");
  await button("Save Changes").click();
  await expect.poll(() => page.evaluate(() => (window as unknown as {
    savedCampaignAutomation: { action: { request: { campaign: { fullControl: { budget: { acceptedFollowUps?: number } } } } } }
  }).savedCampaignAutomation.action.request.campaign.fullControl.budget.acceptedFollowUps)).toBeUndefined();
  await expect(confirmation).toBeHidden();
});

for (const width of [390, 1440]) test(`all Custom decisions survive save rejection, retry and reopen at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  const id = Buffer.from("automation-nightly-sweep", "utf16le").toString("base64url");
  await page.goto(`/automations-e2e.html?campaign&authority&rejectCampaign&dense&route=/automations/~${id}/edit`);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const decisions = async () => {
    await button("Customize…").click();
    await page.getByRole("tab", { name: /Decisions/ }).click();
  };
  const owners = page.getByRole("radio", { name: "Orchestrator", exact: true });
  await decisions();
  await page.getByRole("radio", { name: "Custom", exact: true }).click();
  await expect(owners).toHaveCount(6);
  for (const owner of await owners.all()) await owner.click();
  await button("Apply Policy").click();
  const task = page.getByRole("textbox", { name: "Task Title" }).first();
  await task.fill("Edited maintenance");
  await button("Save Changes").click();
  await button("Remove Full Control").click();
  const notice = page.locator(".automation-editor-form .notice.t-danger");
  await expect(notice).toContainText("Child Effort high is unavailable");
  await expect(notice).toBeFocused();
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expectNoHorizontalOverflow(notice);
  await expectPageNoHorizontalOverflow(page);
  await expect(button("Try Again")).toBeInViewport({ ratio: 1 });
  await expect(task).toHaveValue("Edited maintenance");
  await button("Try Again").click();
  await button("Remove Full Control").click();
  await expect(page.getByText("Changes saved.")).toBeVisible();
  await expect(notice).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { savedCampaignAutomation: unknown }).savedCampaignAutomation))
    .toMatchObject({
      cron: "0 2 * * *", timezone: "America/Chicago", enabled: true, limits: { maxCostUsd: 5, maxToolCalls: 50 },
      runnerPolicy: { kind: "wait" }, notifications: { pushEvents: [] },
      action: { request: {
        config: { model: "parent-model", effort: "high", permissionMode: "default" },
        orchestrator: { behavior: { childModel: "child-model", childEffort: "high", maximumConcurrentChildren: 3 } },
        campaign: { controlMode: "custom", repository: "example/project", tasks: [
          { key: "maintenance", title: "Edited maintenance" }, { key: "coverage", title: "Coverage Review" },
        ] },
      } },
    });
  await page.getByRole("button", { name: /^Back to Nightly/ }).click();
  await button("Edit").click();
  await expect(task).toHaveValue("Edited maintenance");
  await decisions();
  await expect(page.getByRole("radio", { name: "Custom", exact: true })).toBeChecked();
  await expect(owners).toHaveCount(6);
  for (const owner of await owners.all()) await expect(owner).toBeChecked();
});

for (const [scenario, machine] of [["limited", "build-box"], ["alternate-installation", "backup-box"]] as const)
test(`Custom checks the Child Effort on ${machine} before confirmation`, async ({ page }) => {
  const id = Buffer.from("automation-nightly-sweep", "utf16le").toString("base64url");
  await page.goto(`/automations-e2e.html?campaign&authority&${scenario}&route=/automations/~${id}/edit`);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Customize…").click();
  await page.getByRole("tab", { name: /Decisions/ }).click();
  await page.getByRole("radio", { name: "Custom", exact: true }).click();
  await button("Apply Policy").click();
  await button("Save Changes").click();
  await expect(page.locator(".automation-editor-form .notice.t-danger")).toContainText(new RegExp(`${machine}.*Child Effort.*Automatic`));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => "savedCampaignAutomation" in window)).toBe(false);
  await button("Customize…").click();
  await page.getByRole("button", { name: /^Child Effort:/ }).click();
  await page.getByRole("option", { name: /^Automatic/ }).click();
  await button("Apply Policy").click();
  await button("Try Again").click();
  await button("Remove Full Control").click();
  await expect(page.getByText("Changes saved.")).toBeVisible();
});
