import { expect, test, type Page } from "@playwright/test";
import { dialogMotionSettled } from "./dialog-motion.js";
import { waitForSessionPreview } from "./session-readiness.js";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectTextContrast } from "./layout-invariants.js";
import type { HistoricalPolicy } from "@wollipog/protocol";

const route = encodeURIComponent("/automations/~" + Buffer.from("automation-nightly-sweep", "utf16le").toString("base64url"));
const directory = process.env.CAPTURE_5303;

async function capture(page: Page, state: string) {
  const { width, height } = page.viewportSize()!;
  await dialogMotionSettled(page);
  const root = state === "launch" ? page.locator(".session-options-body .setting-row").last() :
    state === "run" ? page.locator(".history-run") :
      state === "session" || state === "schedule" ? page.locator(".history-access-open") : page.locator(".history-settings");
  await expectNoHorizontalOverflow(root);
  await expectTextContrast(root);
  const metrics = await root.evaluate(element => {
    const all = [element, ...element.querySelectorAll("*")].filter(el => el.getClientRects().length);
    const controls = all.filter(el => el.matches(".btn, .ui-select-trigger, .ui-select-option, input"));
    const box = element.closest(".modal")?.getBoundingClientRect();
    const targets = controls.flatMap(el => [el.getBoundingClientRect().width, el.getBoundingClientRect().height]);
    const buttons = element.querySelectorAll(".history-access-actions .btn");
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const luminance = (layers: string[]) => {
      canvas.clearRect(0, 0, 1, 1);
      for (const color of layers) { canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); }
      const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data, value => {
        const v = value / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
    };
    const edges = all.filter(el => el.matches(".btn:enabled, .ui-select-trigger, input, .ui-select-caret")).map(el => {
      const bg = [];
      for (let parent = el.parentElement; parent; parent = parent.parentElement) bg.unshift(getComputedStyle(parent).backgroundColor);
      const ink = el.matches(".ui-select-caret") ? getComputedStyle(el).color : getComputedStyle(el).borderTopColor;
      const a = luminance(bg), b = luminance([...bg, ink]);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    const text = all.filter(el => [...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()));
    return {
      target: targets.length ? Math.min(...targets) : null,
      gap: buttons.length > 1 ? buttons[1]!.getBoundingClientRect().left - buttons[0]!.getBoundingClientRect().right : null,
      font: Math.min(...text.map(el => parseFloat(getComputedStyle(el).fontSize))),
      center: box ? Math.abs(box.left + box.width / 2 - innerWidth / 2) : null,
      edge: edges.length ? Math.min(...edges) : null,
    };
  });
  if (directory) console.log(width, state, JSON.stringify(metrics));
  expect(metrics.target ?? 44).toBeGreaterThanOrEqual(width < 760 ? 44 : 24);
  expect(metrics.gap ?? 8).toBeGreaterThanOrEqual(8);
  expect(metrics.font).toBeGreaterThanOrEqual(12);
  expect(metrics.center ?? 0).toBeLessThanOrEqual(2);
  expect(metrics.edge ?? 3).toBeGreaterThanOrEqual(3);
  if (!directory) return;
  await page.screenshot({ path: directory + "/" + width + "x" + height + "-" + state + ".png", animations: "disabled" });
}

for (const [width, height, theme] of [[1440, 900, "dark"], [390, 844, "light"], [360, 640, "dark"]] as const) {
  test.describe("historical settings " + width, () => {
    test.use({ hasTouch: width < 760, viewport: { width, height } });
    test.beforeEach(async ({ page }) => {
      const projects = Array.from({ length: 8 }, (_, i) => ({ id: "proj-" + i, name: "Workspace " + i + " · " + "Long name ".repeat(6) }));
      await page.route("**/api/projects", route => route.fulfill({ json: { projects } }));
      const grant: HistoricalPolicy = { mode: "allow", repository: "example/tracker", projectId: "proj-1",
        archived: true, children: false, requests: true, evidence: "screenshots" };
      let policy: HistoricalPolicy = { mode: "ask" };
      await page.route("**/api/historical-evidence-settings/*/*", async route => {
        const request = route.request();
        const run = request.url().endsWith("s_axe_scheduled");
        if (request.method() === "POST") {
          const body = request.postDataJSON();
          expect(body.digest).toEqual("current");
          policy = body.policy;
        }
        await route.fulfill({ json: { policy, digest: "current", effective: policy, inherited: false, blocked: false,
          recipient: run ? null : { driver: "codex-app-server", model: "gpt-6", runnerId: "studio", agentId: "codex", audience: "Personal" },
          ...(run ? { scheduled: grant, scheduledRecipient: { driver: "codex-app-server", model: "gpt-6", runnerId: "studio" } } : {}) } });
      });
    });
    test("session launch and Guardrails", async ({ page }) => {
      await page.goto("/new-session-choices-e2e.html?theme=" + theme);
      await dialogMotionSettled(page);
      const options = page.getByRole("button", { name: "Options", exact: true });
      if ((await options.getAttribute("aria-expanded")) !== "true") await options.click();
      await page.locator(".session-options-body .setting-row").last().scrollIntoViewIfNeeded();
      await capture(page, "launch");
      await page.goto("/command-inbox-projects-e2e.html?scenario=live-child-limit");
      await page.getByRole("button", { name: /Alpha Session/ }).click();
      await waitForSessionPreview(page);
      const expand = page.getByRole("button", { name: "Open Session", exact: true });
      if (await expand.isVisible()) await expand.click();
      await page.getByRole("button", { name: "Attach and Settings" }).click();
      await page.getByRole("menuitem", { name: "Guardrails…" }).click();
      const dialog = page.getByRole("dialog", { name: "Guardrails" });
      await expect(dialog).toBeVisible();
      await page.evaluate(t => document.documentElement.dataset.theme = t, theme);
      await dialog.locator(".modal-body").evaluate(el => el.scrollTop = el.scrollHeight);
      await capture(page, "session");
      const trigger = dialog.getByRole("button", { name: "Historical Evidence Access…" });
      await expectFullyInViewport(trigger);
      await trigger.click();
      const panel = page.locator(".history-settings");
      await expect(panel).toContainText("Ask Every Time");
      if (width === 1440) await capture(page, "default");
      await select(page, "Access", "Never Allow");
      if (width === 390) await capture(page, "never");
      await panel.getByRole("button", { name: "Save Access" }).click();
      await expect(panel).toContainText("Access saved. Never Allow");
      await panel.getByRole("button", { name: "Done" }).click();
      await page.route("**/api/historical-evidence-settings/*/*", r => r.fulfill({ status: 403, json: {} }));
      await trigger.click();
      await expect(panel).toContainText("Settings unavailable");
      if (width === 360) await capture(page, "unavailable");
    });
    test("schedule and scheduled run", async ({ page }) => {
      await page.goto("/automations-e2e.html?theme=" + theme + "&route=" + route + "&run-history");
      await expect(page.locator(".automation-detail .glance")).toBeVisible();
      const open = page.getByRole("button", { name: "Historical Evidence Access…" });
      await open.scrollIntoViewIfNeeded();
      await expectFullyInViewport(open);
      await capture(page, "schedule");
      await open.click();
      const panel = page.locator(".history-settings");
      await select(page, "Access", "Allow Within Scope");
      await expect(panel.getByRole("button", { name: "Save Access" })).toBeDisabled();
      await panel.getByRole("textbox", { name: "Source Repository" }).fill("example/tracker");
      await select(page, "Archived Sources", "Include Archives");
      await select(page, "Child Access", "New Matching Direct Children");
      await panel.locator(".modal-body").evaluate(el => el.scrollTop = 0);
      await expectNoHorizontalOverflow(panel.locator(".modal-body"));
      await expectFullyInViewport(panel.getByRole("button", { name: "Save Access" }));
      await capture(page, "scope");
      await panel.getByRole("button", { name: /^Source Project:/ }).click();
      const list = page.getByRole("listbox");
      await expect(list.getByRole("option")).toHaveCount(9);
      await expectNoHorizontalOverflow(list);
      if (width === 360) await capture(page, "projects");
      await list.getByRole("option", { name: /Workspace 1/ }).click();
      await panel.getByRole("button", { name: "Save Access" }).click();
      await expect(panel).toContainText("example/tracker · Workspace 1");
      await expect(panel).toContainText("(proj-1) · Screenshots · Includes Archives · Includes Matching Direct Children");
      if (width === 390) await capture(page, "saved");
      await panel.getByRole("button", { name: "Done" }).click();
      await open.click();
      await expect(panel).toContainText("Next Scheduled Run · example/tracker · Workspace 1");
      await capture(page, "next");
      await panel.getByRole("button", { name: "Revoke Standing Access" }).click();
      await expect(panel).toContainText("Access saved. Ask Every Time");
      if (width === 1440) await capture(page, "revoked");
      await panel.getByRole("button", { name: "Done" }).click();
      await page.locator('tr[data-execution-id="axe_scheduled"] .actions-cell button[aria-haspopup="menu"]').click();
      await page.getByRole("menuitem", { name: "Run Details…" }).click();
      const dialog = page.locator(".automation-run-details");
      await expect(dialog).toBeVisible();
      await dialogMotionSettled(page);
      await expectNoHorizontalOverflow(dialog, "scheduled session");
      await expect(dialog).toContainText("Scheduled scope · example/tracker · Workspace 1");
      await dialog.locator(".modal-body").evaluate(el => el.scrollTop = el.scrollHeight);
      await expectFullyInViewport(dialog.locator(".history-run dd"));
      await capture(page, "run");
    });
  });
}

async function select(page: Page, label: string, value: string) {
  await page.getByRole("button", { name: new RegExp("^" + label + ":") }).click();
  await page.getByRole("option", { name: value, exact: true }).click();
}
