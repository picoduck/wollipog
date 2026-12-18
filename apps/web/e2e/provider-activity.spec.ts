import { expect, test, type Locator } from "@playwright/test";
import { waitForSessionPreview } from "./session-readiness.js";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTextContrast,
  expectWithinWidth } from "./layout-invariants.js";

const running = "Background Work Running";
const compact = "In Background";
const ready = "Ready for Review";
for (const width of [1280, 390]) for (const theme of ["dark", "light"] as const) {
  test(`provider activity across session surfaces at ${width}px in ${theme}`, async ({ page }) => {
    const mobile = width === 390;
    await page.setViewportSize({ width, height: mobile ? 844 : 800 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    const open = async (path: string) => {
      await page.goto(`/sessions-board-e2e.html?providerActivity&path=${path}`);
      await expect(page.locator(".inbox-row, .board .card")).toHaveCount(6);
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    };
    const project = (active: boolean) => page.evaluate(active => {
      for (let index = 0; index < 6; index++) window.__updateSession("migration-" + index, {
        ...(index % 2 ? { driver: "acp", agentId: "agy", agentName: "Google Antigravity" } : {}),
        backgroundWorkTracking: "untracked", backgroundWorkState: active ? "provider_running" : undefined,
      });
    }, active);
    const check = async (surface: string, state: string, target: Locator) => {
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() => Promise.allSettled(document.getAnimations()
        .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
        .map(animation => animation.finished)).then(() => undefined));
      await expectPageNoHorizontalOverflow(page);
      await expectFullyInViewport(target);
      await expectWithinWidth(target, target.locator(".."));
      await expectNoHorizontalOverflow(target);
      await expectTextContrast(target);
      if (process.env.CAPTURE_5291) {
        console.log(surface, width, theme, state, await target.evaluate(element => {
          const box = element.getBoundingClientRect();
          return [box.x, box.y, box.width, box.height, element.scrollWidth - element.clientWidth].join(" ");
        }));
        await page.screenshot({ path: `.evidence/5291/${surface}-${width}-${theme}-${state}.png`, animations: "disabled" });
      }
    };
    const row = page.locator(".inbox-row", { hasText: "Check the migration" });
    const preview = page.locator(".session-preview-bar .detail-bar-status");
    const header = page.locator(".session-bar .session-status-button");
    await open("/");
    await page.evaluate(() => {
      const at = Date.now() - 60_000;
      window.__updateSession("migration-2", { reviewRuns: { count: 2, active: 1, pending: 1, updatedAt: 10 } });
      window.__updateSession("migration-3", { reviewRuns: { count: 1, active: 0, pending: 1, updatedAt: 10 } });
      window.__updateSession("migration-4", { status: "running" });
      window.__updateSession("migration-5", {
        pendingApproval: { requestId: "q", kind: "question", title: "Continue?", options: [] },
        attention: { version: 1, meaningfulAt: at, humanActions: [{ requestId: "q", rank: 3, requestedAt: at }],
          acknowledgedRevision: null },
      });
    });
    await project(false);
    if (!mobile) {
      await page.getByRole("radio", { name: "Preview Right" }).click();
      await row.locator(".inbox-row-title").click();
      await expect(preview).toContainText(ready);
    }
    for (const active of [false, true]) {
      await project(active);
      await expect(row).toContainText(active ? compact : ready);
      const statuses = page.locator(".inbox-row .row-status");
      for (const label of ["Review in Progress", "Review Result Pending", "Answer Required"]) {
        await expect(statuses.filter({ hasText: label })).toHaveCount(1);
      }
      await expect(page.locator(".inbox-row", { hasText: "Audit browser tests" }).locator(".status").first()).toHaveText("Running");
      await expect(statuses.filter({ hasText: compact })).toHaveCount(active ? 5 : 0);
      for (const status of await statuses.all()) {
        await expectWithinWidth(status, status.locator(".."));
        await expectNoHorizontalOverflow(status);
        await expectTextContrast(status);
      }
      for (const line of await page.locator(".inbox-row-status-line").all()) {
        await expectNoHorizontalOverflow(line);
        if (!mobile) {
          await expectWithinWidth(line.locator(".inbox-row-time"), line);
          const sender = line.locator(".inbox-row-sender");
          await expectWithinWidth(sender.locator("svg").first(), sender);
          if (active) await expectWithinWidth(line.locator(".inbox-row-activity"), line);
        }
      }
      if (!mobile) {
        await expect(preview).toContainText(active ? running : ready);
        await expectFullyInViewport(preview);
        await expectWithinWidth(preview, preview.locator(".."));
        await expectTextContrast(preview);
        await expectFullyInViewport(page.getByRole("button", { name: "Open Session", exact: true }));
      }
      await check(mobile ? "sessions" : "sessions-preview", active ? "active" : "before", row.locator(".row-status"));
    }
    if (mobile) await row.locator(".inbox-row-title").click();
    else await page.getByRole("button", { name: "Open Session", exact: true }).click();
    await expect(header).toHaveAccessibleName(/Background Work Running/);
    const composer = mobile ? page.getByRole("button", { name: "Message Codex" }) : page.locator(".composer-input");
    await expectFullyInViewport(composer);
    for (const active of [true, false]) {
      await project(active);
      await expect(header).toHaveAccessibleName(active ? /Background Work Running/ : /Ready for Review/);
      await check("header", active ? "active" : "before", header);
      await header.click();
      const dialog = page.getByRole("dialog", { name: "Session Status" });
      await expect(dialog).toContainText(active ? running : ready);
      if (active) {
        const action = dialog.getByRole("button", { name: /Open/ });
        await expectFullyInViewport(action);
        const box = (await action.boundingBox())!;
        const badge = (await dialog.locator(".status", { hasText: running }).boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(24);
        expect(box.height).toBeGreaterThanOrEqual(24);
        expect(box.x - badge.x - badge.width).toBeGreaterThanOrEqual(0);
        if (process.env.CAPTURE_5291) console.log("Open", width, theme, box.width, box.height, box.x - badge.x - badge.width);
      }
      await check("status", active ? "active" : "before", dialog);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    }
    await page.goto("/command-inbox-projects-e2e.html?scenario=git-visibility&sessionShell=1");
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    const terminal = (active: boolean) => page.evaluate(active => {
      window.__WOLLIPOG_PROJECT_INBOX_E2E__.replaceSessionSnapshot("session-alpha", {
        driver: "codex-app-server", status: "idle", backgroundWorkTracking: "untracked",
        createdAt: Date.now() - 120_000, updatedAt: Date.now() - 60_000, lastEventAt: Date.now() - 60_000,
        backgroundWorkState: active ? "provider_running" : undefined,
      });
    }, active);
    await terminal(false);
    await page.locator(".inbox-row", { hasText: "Alpha Session" }).click();
    await waitForSessionPreview(page);
    const expand = page.getByRole("button", { name: "Open Session", exact: true });
    if (await expand.isVisible()) await expand.click();
    const work = page.locator(".ps-body").getByRole("button").filter({ hasText: "Background Work" });
    if (!await work.isVisible()) await page.getByRole("button", { name: "Pinned Summary", exact: true }).click();
    await expect(work).toContainText("Not Tracked");
    await check("summary", "before", work);
    await terminal(true);
    await expect(work).toContainText("Running");
    await check("summary", "active", work);
    await work.click();
    const panel = page.locator("#right-panel .background-work-panel");
    const about = async (state: string) => {
      const name = "About Background Work";
      await page.getByRole("button", { name }).click();
      const info = page.getByRole("dialog", { name });
      await expect(info).toContainText("without a job list or a guaranteed follow-up");
      await check("about", state, info);
      await page.keyboard.press("Escape");
      await expect(info).toBeHidden();
    };
    await expect(panel).toContainText(running);
    await expectFullyInViewport(panel.getByRole("button", { name: "Open Terminal" }));
    await expect(panel.getByRole("button", { name: /Stop|Cancel/ })).toHaveCount(0);
    await check("background", "active", panel);
    await about("active");
    await terminal(false);
    await expect(panel).toContainText("Background Work Isn't Tracked");
    await check("background", "before", panel);
    await about("before");
    await page.locator("#right-panel .rpanel-switcher").click();
    await page.getByRole("menuitemradio", { name: "Session Tools" }).click();
    const tool = page.locator('#right-panel [data-tool="background"]');
    await expect(tool).toContainText("isn't tracked");
    await check("tools", "before", tool);
    await terminal(true);
    await expect(tool).toContainText("The runner reports background work");
    await check("tools", "active", tool);
    await open("/board");
    const card = page.locator(".board .card", { hasText: "Check the migration" });
    for (const active of [false, true]) {
      await project(active);
      if (mobile) await page.getByRole("tab", { name: active ? /^Running,/ : /^Review,/ }).click();
      await expect(card).toContainText(active ? compact : ready);
      await check("board", active ? "active" : "before", card.locator(".row-status"));
    }
  });
}
