import { expect, test } from "@playwright/test";
import type { WorkflowDecisionView } from "@wollipog/protocol";
import { installInboxFixture } from "./inbox-production-fixture.js";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow } from "./layout-invariants.js";

/** A one-action approval (#5377): an Owner Approval, or a child's kind-less implementation_question,
 * names one action. Its buttons are always Approve and Do Not Proceed; the action, however long, is
 * read in the card's body. */
const ACTION = "Roll the heartbeat change out to every runner now, restarting each one in turn while its sessions are idle so no turn is interrupted";
const DETAILS = "Each runner restarts once. Sessions that are mid-turn wait for their next idle moment, and a runner that fails to come back stops the rollout.";

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
  { name: "narrow-phone", width: 320, height: 740 },
];

for (const set of ["owner-approval", "child-approval"] as const) {
  for (const viewport of VIEWPORTS) {
    test(`a long ${set} reads its action in the body and offers only Approve and Do Not Proceed (${viewport.name})`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.goto(`/agent-questions-e2e.html?set=${set}`);
      const card = page.locator(".request-card");
      await expect(card).toBeVisible();

      const approve = card.getByRole("button", { name: "Approve", exact: true });
      const decline = card.getByRole("button", { name: "Do Not Proceed", exact: true });
      await expect(approve).toBeVisible();
      await expect(decline).toBeVisible();
      await expect(card.getByRole("button", { name: /heartbeat/u })).toHaveCount(0);
      // Focusing Approve still says what it authorizes: its description is the action.
      await expect(approve).toHaveAccessibleName("Approve");
      await expect(approve).toHaveAccessibleDescription(`${ACTION} ${DETAILS}`);
      await expect(decline).not.toHaveAccessibleDescription(/heartbeat/u);
      await expect(card.getByRole("button", { name: "More Choices" })).toHaveCount(0);

      const action = card.getByLabel("Action to Approve");
      await expect(action.getByRole("term")).toHaveText(["Action", "Details"]);
      await expect(action.getByRole("definition")).toHaveText([ACTION, DETAILS]);

      await expectNoHorizontalOverflow(card, "The approval card");
      await expectPageNoHorizontalOverflow(page);
      await expectFullyInViewport(approve, "Approve");
      await expectFullyInViewport(decline, "Do Not Proceed");
      if (process.env.WOLLIPOG_CAPTURE_APPROVALS) {
        await page.screenshot({ path: testInfo.outputPath(`${set}-${viewport.name}.png`) });
      }

      await approve.click();
      await expect(card).toHaveCount(0);
      expect(await page.evaluate(() => window.agentDecisionCalls)).toEqual([
        expect.objectContaining({ optionId: "rollout" }),
      ]);
    });
  }
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test.describe(`Inbox at ${viewport.width}`, () => {
    test.use({ viewport, hasTouch: viewport.width < 500, isMobile: viewport.width < 500 });
    test("a one-action Owner Approval is approved from the Inbox with its action in the body (#5377)", async ({ page }) => {
      const fixture = await installInboxFixture(page);
      await page.goto("/index.html");
      await expect(page.locator(".inbox-row").first()).toBeVisible();
      const decision = {
        requestId: "rollout", occurrenceId: "workflow_rollout", sessionId: "synthetic-1",
        controllingSessionId: "synthetic-1", category: "owner_decision", resourceKey: "rollout",
        resourceDigest: "synthetic", authority: "human", policyRevision: 1, status: "pending", createdAt: Date.now(),
        resourceSnapshot: { category: "owner_decision", question: "May the campaign roll out the heartbeat change?",
          options: [{ optionId: "rollout", label: ACTION, description: DETAILS }] },
      } satisfies WorkflowDecisionView;
      // The card as the control plane builds it (#5377).
      fixture.updateSession("synthetic-1", { title: "Owner Approval Regression", status: "running",
        pendingApproval: { requestId: "workflow_rollout", occurrenceId: "workflow_rollout", kind: "workflow_decision",
          title: "Owner Decision Required", async: true, workflowDecision: decision,
          options: [{ optionId: "rollout", name: "Approve", kind: "allow_once" },
            { optionId: "__workflow_deny__", name: "Do Not Proceed", kind: "reject_once" }] },
        attention: { version: 1, revision: 1, meaningfulAt: Date.now(), result: null,
          humanActions: [{ requestId: "workflow_rollout", rank: 3, requestedAt: Date.now() }] },
      });
      const bodies: unknown[] = [];
      const approvedSession = await page.evaluate(async () => (await (await fetch("/api/sessions/synthetic-1")).json()).session);
      await page.route("**/api/sessions/synthetic-1/approve", async (route) => {
        bodies.push(route.request().postDataJSON());
        await route.fulfill({ json: { ...approvedSession, pendingApproval: null, status: "running" } });
      });
      await page.locator(".inbox-row-shell", { hasText: "Owner Approval Regression" }).click();
      if (viewport.width > 500) {
        await page.getByRole("grid").focus();
        await page.keyboard.press("Enter");
      }
      const card = page.locator(".request-card");
      await expect(card.getByLabel("Action to Approve").getByRole("definition")).toHaveText([ACTION, DETAILS]);
      await expect(card.getByRole("button", { name: /heartbeat/u })).toHaveCount(0);
      await expect(card.getByRole("button", { name: "Do Not Proceed", exact: true })).toBeVisible();
      await expectNoHorizontalOverflow(card, "The approval card");
      await expect(card.getByRole("button", { name: "Approve", exact: true })).toHaveAccessibleDescription(`${ACTION} ${DETAILS}`);
      await card.getByRole("button", { name: "Approve", exact: true }).click();
      await expect.poll(() => bodies).toEqual([expect.objectContaining({ requestId: "workflow_rollout", optionId: "rollout" })]);
    });
  });
}

test("Do Not Proceed declines a one-action approval without selecting its action (#5377)", async ({ page }) => {
  await page.goto("/agent-questions-e2e.html?set=owner-approval");
  const card = page.locator(".request-card");
  await card.getByRole("button", { name: "Do Not Proceed", exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(await page.evaluate(() => window.agentDecisionCalls)).toEqual([
    expect.objectContaining({ optionId: "__workflow_deny__" }),
  ]);
});
