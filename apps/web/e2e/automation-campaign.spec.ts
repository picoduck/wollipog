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
