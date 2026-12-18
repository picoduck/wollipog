import { expect, test } from "@playwright/test";
import { dialogMotionSettled } from "./dialog-motion.js";
import { expectFullyInViewport, expectNoHorizontalOverflow } from "./layout-invariants.js";

for (const [width, height, theme] of [[1440, 900, "dark"], [390, 844, "light"], [360, 640, "dark"]] as const) {
  test.describe(`historical evidence permission in Inbox at ${width} × ${height}`, () => {
    test.use({ hasTouch: width < 760 });
    test("only the selected decision is submitted", async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.addInitScript(color => localStorage.setItem("wollipog.theme", color), theme);
      await page.route("**/api/campaign-closure-reports", route => route.fulfill({ json: { reports: [] } }));
      const capture = async (state: string) => {
        await dialogMotionSettled(page);
        const metrics = await page.evaluate(() => {
          const panel = document.querySelector(".history-access");
          const root = panel ?? document.querySelector(".history-access-open")!;
          const rect = root.getBoundingClientRect();
          const actions = root.querySelector(".history-access-actions");
          const buttons = Array.from(actions?.children ?? [], el => el.getBoundingClientRect());
          const controls = panel ? [...panel.querySelectorAll(".btn, .ui-select-trigger, .ui-select-option, summary")] : [root];
          const context = document.createElement("canvas").getContext("2d")!;
          function luminance(colors: string[]) {
            context.clearRect(0, 0, 1, 1);
            for (const color of colors) {
              context.fillStyle = color;
              context.fillRect(0, 0, 1, 1);
            }
            const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, c => {
              const n = c / 255;
              return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
          }
          function contrast(a: string, b: string[]) {
            const x = luminance([...b, a]), y = luminance(b);
            return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
          }
          function background(element: Element): string[] {
            // Selected options tint their opaque menu with a translucent accent.
            return [...(element.parentElement ? background(element.parentElement) : []), getComputedStyle(element).backgroundColor];
          }
          const labels = [root, ...root.querySelectorAll("dt, dd, p, span, summary, .btn, .ui-select-trigger, .history-access-record")];
          const sizes = controls.map(el => el.getBoundingClientRect());
          return {
            target: Math.min(...sizes.flatMap(box => [box.width, box.height])),
            gap: buttons.length > 1 ? buttons[1]!.left - buttons[0]!.right : null,
            rowGap: buttons.length > 2 ? buttons[2]!.top - buttons[0]!.bottom : null,
            font: Math.min(...labels.map(el => parseFloat(getComputedStyle(el).fontSize))),
            offset: panel ? Math.abs(rect.x + rect.width / 2 - innerWidth / 2) : null,
            text: Math.min(...labels.map(el => contrast(getComputedStyle(el).color, background(el)))),
            edge: Math.min(...controls.filter(el => !el.matches("summary, .ui-select-option")).map(el =>
              contrast(getComputedStyle(el).borderTopColor, background(el.parentElement!)))),
          };
        });
        if (process.env.CAPTURE_5302) console.log(width, state, JSON.stringify(metrics));
        expect(metrics.target).toBeGreaterThanOrEqual(width < 760 ? 44 : 24);
        expect(metrics.gap ?? 8).toBeGreaterThanOrEqual(8);
        expect(metrics.rowGap ?? 8).toBeGreaterThanOrEqual(8);
        expect(metrics.font).toBeGreaterThanOrEqual(12);
        expect(metrics.offset ?? 0).toBeLessThanOrEqual(2);
        expect(metrics.text).toBeGreaterThanOrEqual(4.5);
        expect(metrics.edge).toBeGreaterThanOrEqual(3);
        if (process.env.CAPTURE_5302) await page.screenshot({ path: `${process.env.CAPTURE_5302}/${width}-${state}.png`, animations: "disabled" });
      };
      const entries = Array.from({ length: 8 }, (_, index) => ({
        id: "read-" + index, state: index === 7 ? "session" : "pending", expiresAt: Date.now() + 900_000,
        requesterId: index === 3 ? "Long-".repeat(32) : "s_audit_" + index,
      }));
      const evidence = { evidenceId: "phone-layout", artifactId: "art_8199", mediaType: "image/png", sha256: "1234abcd".repeat(8) };
      const image = { ...evidence, occurrenceId: "decision-1" };
      const decisions: unknown[] = [];
      let releaseRefresh!: () => void;
      const refresh = new Promise<void>(resolve => { releaseRefresh = resolve; });
      await page.route("**/api/historical-evidence-access", async route => {
        if (!entries.length) await refresh;
        await route.fulfill({ json: { entries } });
      });
      await page.route("**/api/historical-evidence-access/*", route => {
        const request = route.request();
        if (request.method() === "POST") {
          const decision = request.postDataJSON();
          decisions.push(decision);
          if (decision.choice === "revoke") entries.length = 0;
          return route.fulfill({ json: { ok: true } });
        }
        const id = request.url().split("/").at(-1);
        const entry = entries.find(item => item.id === id)!;
        const stress = id === "read-3";
        const selected = id === "read-1" || stress;
        return route.fulfill({ json: { ...entry, decisionDigest: "exact-" + id,
          request: { target: { kind: "issue", repository: "example/project", number: 5199 }, image: selected ? image : undefined },
          purpose: stress ? "Check-archived-approval-".repeat(10) : "Check the archived layout review.",
          sessionExpiresAt: Date.now() + 86400_000,
          scope: id === "read-2" ? null : {
            audience: "Personal", driver: "codex-app-server", model: "gpt-6", runnerId: "studio",
            campaignId: selected ? "s_campaign" : undefined, ambiguous: false,
            records: Array.from({ length: selected ? 1 : 8 }, (_, i) => ({
              occurrenceId: "decision-" + (i + 1), archived: true, sourceSessionId: "s_design", evidence: [evidence],
            })),
          },
        } });
      });
      await page.goto("/command-inbox-projects-e2e.html?fullShell=1");
      const pane = page.locator(".inbox-list-pane");
      const opener = page.getByRole("button", { name: "Historical Evidence 7 Pending" });
      const dialog = page.getByRole("dialog", { name: "Historical Evidence" });
      const select = async (index: number) => {
        await dialog.getByRole("button", { name: /Evidence Request/ }).click();
        const option = page.getByRole("option", { name: new RegExp("^" + index + " of 8") });
        await expect(option).toBeVisible();
        if (index === 2) await capture("picker");
        await option.click();
      };
      await expectFullyInViewport(opener);
      await expectFullyInViewport(pane.getByText("Alpha Session", { exact: true }).first());
      await expectNoHorizontalOverflow(pane);
      await capture("after");
      await opener.click();
      await expect(dialog).toContainText("Verification Summary");
      await dialogMotionSettled(page);
      await expectNoHorizontalOverflow(dialog);
      await capture("summary");
      await dialog.locator("summary").click();
      await expect(dialog.locator(".history-access-record > strong")).toHaveCount(8);
      await expectNoHorizontalOverflow(dialog);
      await select(2);
      await expect(dialog).toContainText("Selected Screenshot");
      await expect(dialog).toContainText("OpenAI");
      await expect(dialog).toContainText(evidence.sha256);
      await capture("image");
      await select(4);
      await expect(dialog).toContainText("Check-archived-approval-");
      await expectNoHorizontalOverflow(dialog);
      for (const action of ["Allow Once", "Allow for This Session", "Deny", "Never Allow"]) {
        await expectFullyInViewport(dialog.getByRole("button", { name: action, exact: true }), action);
      }
      await capture("stress");
      if (width < 760) {
        await dialog.locator(".modal-body").evaluate(el => { el.scrollTop = el.scrollHeight; });
        await expectFullyInViewport(dialog.getByText(evidence.sha256, { exact: true }));
        await capture("records");
      }
      await select(3);
      await expect(dialog.getByRole("alert")).toContainText("unavailable");
      await expect(dialog.getByRole("button", { name: "Allow Once" })).toHaveCount(0);
      await capture("unavailable");
      await dialog.getByRole("button", { name: "Deny" }).click();
      await expect(dialog).toContainText("Request denied");
      await capture("denied");
      await dialog.getByRole("button", { name: "Done" }).click();
      await expect(opener).toBeFocused();
      await opener.click();
      await dialog.getByRole("button", { name: "Allow for This Session" }).click();
      await expect(dialog).toContainText("Access granted");
      await dialogMotionSettled(page);
      await capture("allowed");
      await dialog.getByRole("button", { name: "Done" }).click();
      await opener.click();
      await select(8);
      const revoke = dialog.getByRole("button", { name: "Revoke Access" });
      await expectFullyInViewport(revoke);
      await dialogMotionSettled(page);
      await capture("active");
      await revoke.click();
      await expect(dialog).toContainText("Access revoked");
      await capture("revoked");
      await dialog.getByRole("button", { name: "Done" }).click();
      // Return to the opener first, then simulate the poll removing the last entry.
      await expect(opener).toBeFocused();
      releaseRefresh();
      await expect(opener).toHaveCount(0);
      await expect(pane.getByRole("grid", { name: "Sessions", exact: true })).toBeFocused();
      expect(decisions).toEqual([{ choice: "deny", decisionDigest: "exact-read-2" },
        { choice: "session", decisionDigest: "exact-read-0" }, { choice: "revoke", decisionDigest: "exact-read-7" }]);
    });
  });
}
