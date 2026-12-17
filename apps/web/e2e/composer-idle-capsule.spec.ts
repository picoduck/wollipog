import { expect, test, type Page } from "@playwright/test";
import { openMobileQuestion } from "./open-mobile-question.js";

const EVIDENCE = "test-results/composer-idle-capsule-evidence";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    class FixtureSpeechRecognition {
      continuous = false;
      interimResults = false;
      lang = "";
      onresult = null;
      onend = null;
      onerror = null;
      start() {}
      stop() {}
      abort() {}
    }
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: FixtureSpeechRecognition,
    });
  });
});

async function openComposer(page: Page, width: number, extra = "") {
  await page.setViewportSize({ width, height: 844 });
  await page.goto(`/session-usage-e2e.html?width=${width}&height=804&composer=codex${extra}`);
  await expect(page.locator(".composer-box")).toBeVisible();
}

for (const width of [320, 360, 393, 430]) {
  test(`${width}px: an empty idle composer is one contained capsule row`, async ({ page }) => {
    await openComposer(page, width);
    const composer = page.locator(".composer-box");
    await expect(composer).toHaveClass(/idle-collapsed/);
    await expect(page.getByRole("button", { name: "Message Codex" })).toHaveText("Message Codex");

    const geometry = await composer.evaluate((element) => {
      const outer = element.getBoundingClientRect();
      const bounds = (selector: string) => {
        const inner = element.querySelector(selector)!.getBoundingClientRect();
        return { left: inner.left, right: inner.right, top: inner.top, bottom: inner.bottom };
      };
      return {
        outer: { left: outer.left, right: outer.right, top: outer.top, bottom: outer.bottom },
        bar: bounds(".composer-bar"),
        plus: bounds(".plus-btn"),
        preview: bounds(".composer-idle-preview"),
        dictation: bounds('button[aria-label="Dictate"]'),
        action: bounds(".composer-btn.primary"),
        horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });

    for (const child of [geometry.bar, geometry.plus, geometry.preview, geometry.dictation, geometry.action]) {
      expect(child.left).toBeGreaterThanOrEqual(geometry.outer.left - 0.5);
      expect(child.right).toBeLessThanOrEqual(geometry.outer.right + 0.5);
      expect(child.top).toBeGreaterThanOrEqual(geometry.outer.top - 0.5);
      expect(child.bottom).toBeLessThanOrEqual(geometry.outer.bottom + 0.5);
    }
    expect(geometry.horizontalOverflow).toBe(false);
    expect(geometry.outer.bottom - geometry.outer.top).toBeLessThanOrEqual(44);
    if (width === 320) await page.screenshot({ path: `${EVIDENCE}/after-320-empty-capsule.png` });
  });
}

test("a single-line preview truncates visually while expansion preserves and focuses the full draft", async ({ page }) => {
  const draft = "Keep this complete single-line draft while its compact preview becomes deliberately much wider than a phone";
  await openComposer(page, 320, `&draft=${encodeURIComponent(draft)}`);
  const composer = page.locator(".composer-box");
  const preview = page.getByRole("button", { name: `Edit Draft: ${draft}` });
  await expect(composer).toHaveClass(/idle-collapsed/);
  await expect(preview).toHaveText(draft);
  const clipping = await preview.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    whiteSpace: getComputedStyle(element).whiteSpace,
    textOverflow: getComputedStyle(element).textOverflow,
  }));
  expect(clipping.scrollWidth).toBeGreaterThan(clipping.clientWidth);
  expect(clipping.whiteSpace).toBe("nowrap");
  expect(clipping.textOverflow).toBe("ellipsis");

  await preview.focus();
  await page.keyboard.press("Enter");
  const textarea = page.locator(".composer-input");
  await expect(textarea).toBeVisible();
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue(draft);
  await expect(page.getByRole("button", { name: /^Permission Mode:/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Model Settings:/ })).toBeVisible();
  await page.screenshot({ path: `${EVIDENCE}/after-320-expanded-draft.png` });

  await page.locator(".detail-reader").click({ position: { x: 4, y: 4 } });
  await expect(composer).toHaveClass(/idle-collapsed/);
  await expect(textarea).toHaveValue(draft);
});

for (const exception of [
  { name: "multi-line draft", query: "&draft=Line%20one%5CnLine%20two", visible: ".composer-input" },
  { name: "attachment", query: "&attachment=1", visible: ".composer-attachments" },
  { name: "pending approval", query: "&approval=checkpoint", visible: ".request-dock .request-card" },
  { name: "pending question", query: "&approval=question&draft=Preserved", visible: ".request-dock .dock-strip" },
  { name: "recovery notice", query: "&quarantine=1", visible: '[aria-label="Conversation Quarantined"]' },
]) {
  test(`${exception.name} keeps the phone composer expanded`, async ({ page }) => {
    await openComposer(page, 393, exception.query);
    await expect(page.locator(".composer-box")).not.toHaveClass(/idle-collapsed/);
    await expect(page.locator(".composer-input")).toBeVisible();
    await expect(page.locator(exception.visible)).toBeVisible();
    await expect(page.locator(".composer-idle-preview")).toBeHidden();
  });
}

test("Answer Mode keeps the phone composer expanded", async ({ page }) => {
  await openComposer(page, 393, "&approval=question&draft=Preserved");
  await openMobileQuestion(page);
  await page.locator(".request-dock").getByRole("button", { name: "Answer", exact: true }).click();
  await expect(page.locator(".composer-box")).toHaveClass(/answer-mode/);
  await expect(page.locator(".composer-box")).not.toHaveClass(/idle-collapsed/);
  await expect(page.locator(".composer-answer")).toBeVisible();
});

test("resolving a focused phone request reveals and returns focus to the composer", async ({ page }) => {
  await openComposer(page, 393, "&approval=checkpoint");
  await page.locator(".request-dock .request-card-foot").getByRole("button", { name: "Stop" }).focus();
  await page.evaluate(() => window.resolveSessionUsageQuestion());

  const composer = page.locator(".composer-box");
  const textarea = page.locator(".composer-input");
  await expect(composer).not.toHaveClass(/idle-collapsed/);
  await expect(textarea).toBeVisible();
  await expect(textarea).toBeFocused();
});

test("a focused phone request keeps focus and says why when the runner goes offline and the composer is disabled", async ({ page }) => {
  await openComposer(page, 393, "&approval=permission");
  await expect(page.locator(".composer-input")).toBeEnabled();
  // The card's heading is where a new request lands (#2179); it stays focusable when the runner goes.
  const heading = page.locator(".request-dock .request-card").getByRole("heading");
  await heading.focus();
  await page.evaluate(() => window.setSessionUsageRunnerOnline(false));

  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(page.locator(".request-dock .request-card-reasons")).toHaveText("Decisions are unavailable until the runner reconnects.");
  await expect(page.locator(".composer-input")).toBeDisabled();
});

test("active dictation expands the capsule on the initial press", async ({ page }) => {
  await openComposer(page, 393);
  const composer = page.locator(".composer-box");
  const dictation = page.getByRole("button", { name: "Dictate" });
  await expect(composer).toHaveClass(/idle-collapsed/);
  await dictation.dispatchEvent("pointerdown", {
    button: 0,
    isPrimary: true,
    pointerId: 1,
    pointerType: "touch",
  });
  // Listening renames the mic (#2193).
  await expect(page.getByRole("button", { name: "Stop Dictating" })).toHaveAttribute("aria-pressed", "true");
  await expect(composer).not.toHaveClass(/idle-collapsed/);
});

test.describe("a touch capsule (#2174)", () => {
  test.use({ hasTouch: true });

  for (const theme of ["dark", "light"] as const) {
    test(`${theme}: +, the mic and Send are 36px with 44px hit areas, and the corners match the open card`, async ({ page }) => {
      await openComposer(page, 390);
      await page.evaluate((nextTheme) => { document.documentElement.dataset.theme = nextTheme; }, theme);
      const composer = page.locator(".composer-box");
      await expect(composer).toHaveClass(/idle-collapsed/);
      const capsule = await composer.evaluate((card) => {
        const cardBox = card.getBoundingClientRect();
        const controls = ["Attach and Settings", "Dictate", "Send"].map((name) => {
          const control = card.querySelector<HTMLElement>(`button[aria-label="${name}"]`)!;
          const box = control.getBoundingClientRect();
          const centerX = box.left + box.width / 2;
          const centerY = box.top + box.height / 2;
          // 3px past each visible edge, inside the last pixel of the 4px each side borrows.
          const hits = (x: number, y: number) => {
            const target = document.elementFromPoint(x, y);
            return target !== null && (target === control || control.contains(target));
          };
          return {
            name,
            width: box.width,
            height: box.height,
            hitArea: [hits(centerX, box.top - 3), hits(centerX, box.bottom + 3), hits(box.left - 3, centerY), hits(box.right + 3, centerY)],
          };
        });
        return { height: cardBox.height, radius: getComputedStyle(card).borderTopLeftRadius, controls };
      });
      expect(capsule.height).toBeLessThanOrEqual(44);
      for (const control of capsule.controls) {
        expect(control.width, `${control.name} is square`).toBeCloseTo(36, 0);
        expect(control.height, `${control.name} is 36px`).toBeCloseTo(36, 0);
        expect(control.hitArea, `${control.name} has a 44px hit area`).toEqual([true, true, true, true]);
      }
      await page.locator(".composer").screenshot({ path: `${EVIDENCE}/after-390-${theme}-touch-capsule.png` });

      // Expanding changes only the height: the card keeps its corners.
      await page.locator(".composer-idle-preview").tap();
      await expect(composer).not.toHaveClass(/idle-collapsed/);
      expect(await composer.evaluate((card) => getComputedStyle(card).borderTopLeftRadius)).toBe(capsule.radius);
    });
  }
});

test.describe("touch dismissal", () => {
  test.use({ hasTouch: true });

  test("outside taps and canceled scroll gestures collapse after relinquishing focus", async ({ page }) => {
    await openComposer(page, 393);
    const composer = page.locator(".composer-box");
    const preview = page.getByRole("button", { name: "Message Codex" });
    await preview.tap();
    await expect(page.locator(".composer-input")).toBeFocused();
    await page.locator(".detail-reader").tap({ position: { x: 8, y: 8 } });
    await expect(composer).toHaveClass(/idle-collapsed/);

    await preview.tap();
    const reader = page.locator(".detail-reader");
    await reader.dispatchEvent("pointerdown", {
      button: 0,
      isPrimary: true,
      pointerId: 4,
      pointerType: "touch",
    });
    await reader.dispatchEvent("pointercancel", {
      button: 0,
      isPrimary: true,
      pointerId: 4,
      pointerType: "touch",
    });
    await expect(composer).toHaveClass(/idle-collapsed/);
  });
});

test("Plus and every primary capsule action work with one activation", async ({ page }) => {
  await openComposer(page, 393);
  const plus = page.getByRole("button", { name: "Attach and Settings" });
  await plus.click();
  await expect(plus).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('.menu[aria-label="Attach and Settings"]')).toBeVisible();

  await openComposer(page, 393, "&draft=Ship%20it");
  await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
  await page.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => page.locator("body").getAttribute("data-composer-action")).toBe("send");

  await openComposer(page, 393, "&action=stop");
  await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
  await page.getByRole("button", { name: "Stop Turn" }).click();
  await expect.poll(() => page.locator("body").getAttribute("data-composer-action")).toBe("stop");

  await openComposer(page, 393, "&action=restart");
  await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
  await page.getByRole("button", { name: "Restart Session" }).click();
  await expect.poll(() => page.locator("body").getAttribute("data-composer-action")).toBe("restart");
});

test("desktop keeps the expanded composer", async ({ page }) => {
  await openComposer(page, 900, "&draft=Desktop%20draft");
  await expect(page.locator(".composer-box")).not.toHaveClass(/idle-collapsed/);
  await expect(page.locator(".composer-input")).toBeVisible();
  await expect(page.locator(".composer-idle-preview")).toBeHidden();
});

test("desktop request and Answer Mode resolution preserve composer focus (#5083)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/session-usage-e2e.html?width=1280&height=760&composer=codex&approval=checkpoint");
  await expect(page.locator(".request-dock .request-card")).toBeVisible();
  await page.locator(".request-dock .request-card-foot").getByRole("button", { name: "Stop" }).focus();
  await page.evaluate(() => window.resolveSessionUsageQuestion());
  await expect(page.locator(".composer-box")).not.toHaveClass(/idle-collapsed/);
  await expect(page.locator(".composer-idle-preview")).toBeHidden();
  await expect(page.locator(".composer-input")).toBeVisible();
  await expect(page.locator(".composer-input")).toBeFocused();

  await page.goto("/session-usage-e2e.html?width=1280&height=760&composer=codex&approval=question&other=1&answerDelay=manual&draft=Preserved");
  await page.locator(".request-dock").getByRole("button", { name: "Answer", exact: true }).click();
  const field = page.locator(".composer-answer-input");
  await expect(field).toBeFocused();
  await field.fill("Ship to canary");
  await page.keyboard.press("Enter");
  await expect(page.locator(".composer-answer")).toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => window.finishSessionUsageAnswer());
  await expect(page.locator(".composer-box")).not.toHaveClass(/idle-collapsed/);
  await expect(page.locator(".composer-input")).toBeVisible();
  await expect(page.locator(".composer-input")).toBeFocused();
});

test.describe("touch phone request resolution focuses the transcript (#5083)", () => {
  test.use({ viewport: { width: 393, height: 844 }, hasTouch: true, isMobile: true });

  test("resolving a dock request focuses Session Activity and keeps the composer collapsed", async ({ page }) => {
    await openComposer(page, 393, "&approval=checkpoint");
    await expect(page.locator(".request-dock .request-card")).toBeVisible();
    await page.locator(".request-dock .request-card-foot").getByRole("button", { name: "Stop" }).focus();
    await page.evaluate(() => window.resolveSessionUsageQuestion());

    await expect(page.locator(".detail-scroll")).toBeFocused();
    await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
    await expect(page.locator(".composer-idle-preview")).toBeVisible();
    await expect(page.locator(".composer-input")).toBeHidden();
    await expect(page.locator(".composer-input")).not.toBeFocused();
  });

  test("resolving a question in Answer Mode via deferred Submit and Dismiss focuses Session Activity and leaves the composer collapsed", async ({ page }) => {
    // 1. Real Submit Answers (Something Else + Enter) through a delayed API response while busy disables the input.
    await openComposer(page, 393, "&approval=question&other=1&answerDelay=manual&draft=Preserved");
    await openMobileQuestion(page);
    await page.locator(".request-dock").getByRole("button", { name: "Answer", exact: true }).tap();
    await page.locator(".composer-answer").getByText("Something Else…", { exact: true }).tap();
    const field = page.locator(".composer-answer-input");
    await expect(field).toBeFocused();
    await field.fill("Run on staging first");
    await page.keyboard.press("Enter");
    await expect(page.locator(".composer-answer")).toHaveAttribute("aria-busy", "true");
    await expect(field).toBeDisabled();
    await page.evaluate(() => window.finishSessionUsageAnswer());

    await expect(page.locator(".detail-scroll")).toBeFocused();
    await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
    await expect(page.locator(".composer-idle-preview")).toBeVisible();
    await expect(page.locator(".composer-input")).toBeHidden();
    await expect(page.locator(".composer-input")).not.toBeFocused();

    // 2. Real Dismiss through a delayed API response while the answer field holds focus.
    await openComposer(page, 393, "&approval=question&other=1&answerDelay=manual&draft=Preserved");
    await openMobileQuestion(page);
    await page.locator(".request-dock").getByRole("button", { name: "Answer", exact: true }).tap();
    const dismissField = page.locator(".composer-answer-input");
    await expect(dismissField).toBeFocused();
    await page.locator(".composer-answer").getByRole("button", { name: "Dismiss", exact: true }).tap();
    await expect(page.locator(".composer-answer")).toHaveAttribute("aria-busy", "true");
    await expect(dismissField).toBeDisabled();
    await page.evaluate(() => window.finishSessionUsageAnswer());

    await expect(page.locator(".detail-scroll")).toBeFocused();
    await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
    await expect(page.locator(".composer-idle-preview")).toBeVisible();
    await expect(page.locator(".composer-input")).toBeHidden();
    await expect(page.locator(".composer-input")).not.toBeFocused();

    // 3. Explicit Exit Answer Mode still returns focus to the ordinary composer.
    await openComposer(page, 393, "&approval=question&other=1&answerDelay=manual&draft=Preserved");
    await openMobileQuestion(page);
    await page.locator(".request-dock").getByRole("button", { name: "Answer", exact: true }).tap();
    await page.locator(".composer-answer").getByRole("button", { name: "Exit Answer Mode" }).tap();
    await expect(page.locator(".composer-input")).toBeVisible();
    await expect(page.locator(".composer-input")).toBeFocused();

    // 4. Deliberate focus moved outside Answer Mode while the response is in flight is preserved.
    await openComposer(page, 393, "&approval=question&other=1&answerDelay=manual&draft=Preserved");
    await openMobileQuestion(page);
    await page.locator(".request-dock").getByRole("button", { name: "Answer", exact: true }).tap();
    await page.locator(".composer-answer").getByText("Something Else…", { exact: true }).tap();
    const inFlightField = page.locator(".composer-answer-input");
    await expect(inFlightField).toBeFocused();
    await inFlightField.fill("Canary");
    await page.keyboard.press("Enter");
    await expect(page.locator(".composer-answer")).toHaveAttribute("aria-busy", "true");
    const statusButton = page.locator("header.session-bar .session-status-button");
    await statusButton.focus();
    await page.evaluate(() => window.finishSessionUsageAnswer());
    await expect(statusButton).toBeFocused();
    await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
    // 5. Live session update removing the question while busy has dropped focus to body before the API resolves.
    await openComposer(page, 393, "&approval=question&other=1&answerDelay=manual&draft=Preserved");
    await openMobileQuestion(page);
    await page.locator(".request-dock").getByRole("button", { name: "Answer", exact: true }).tap();
    await page.locator(".composer-answer").getByText("Something Else…", { exact: true }).tap();
    const liveField = page.locator(".composer-answer-input");
    await expect(liveField).toBeFocused();
    await liveField.fill("Run canary first");
    await page.keyboard.press("Enter");
    await expect(page.locator(".composer-answer")).toHaveAttribute("aria-busy", "true");
    await expect(liveField).toBeDisabled();
    await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true);
    await page.evaluate(() => window.resolveSessionUsageQuestion());

    await expect(page.locator(".detail-scroll")).toBeFocused();
    await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
    await expect(page.locator(".composer-idle-preview")).toBeVisible();
    await expect(page.locator(".composer-input")).toBeHidden();
    await expect(page.locator(".composer-input")).not.toBeFocused();

    // Settling the superseded API response afterward must keep focus on Session Activity.
    await page.evaluate(() => window.finishSessionUsageAnswer());
    await expect(page.locator(".detail-scroll")).toBeFocused();
    await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
  });

  test("resolving a dock request on a landscape touch phone focuses Session Activity and collapses the composer", async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto("/session-usage-e2e.html?width=844&height=350&composer=codex&approval=checkpoint");
    await expect(page.locator(".request-dock .request-card")).toBeVisible();
    await page.locator(".request-dock .request-card-foot").getByRole("button", { name: "Stop" }).focus();
    await page.evaluate(() => window.resolveSessionUsageQuestion());

    await expect(page.locator(".detail-scroll")).toBeFocused();
    await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
    await expect(page.locator(".composer-idle-preview")).toBeVisible();
    await expect(page.locator(".composer-input")).toBeHidden();
    await expect(page.locator(".composer-input")).not.toBeFocused();
  });
});
