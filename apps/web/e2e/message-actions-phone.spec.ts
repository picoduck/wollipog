import { expect, test, type Page } from "@playwright/test";

/**
 * Message actions on phones (#5138): the last prompt of a dense transcript is long and wrapped, and
 * every message and turn action must stay whole inside the transcript.
 */
async function openTimeline(page: Page) {
  await page.goto("/checkpoint-rewind-e2e.html?surface=session&dense");
  await expect(page.locator(".tl-row.user").last()).toContainText("SessionNoticeSlot.tsx");
}

/** Every mounted message and turn action with its icon, against the transcript's content box, in CSS px. */
async function measure(page: Page) {
  return page.locator(".detail-scroll").evaluate((scroller) => {
    const style = getComputedStyle(scroller);
    const start = scroller.getBoundingClientRect().left;
    const rect = (element: Element) => {
      const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
      return { left, top, right, bottom, width, height };
    };
    const groups = [...scroller.querySelectorAll(".tl-message-actions")].map((group) => ({
      name: group.getAttribute("aria-label"),
      buttons: [...group.querySelectorAll("button")].map((button) => ({
        label: button.getAttribute("aria-label"),
        ...rect(button),
        icon: rect(button.querySelector("svg")!),
      })),
      bubble: group.classList.contains("tl-turn-actions")
        ? null
        : rect(group.closest(".tl-message-stack")!.querySelector(".tl-bubble")!),
    }));
    return {
      left: start + Number.parseFloat(style.paddingLeft),
      right: start + scroller.clientWidth - Number.parseFloat(style.paddingRight),
      scrollLeft: scroller.scrollLeft,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      groups,
    };
  });
}

function expectInside(result: Awaited<ReturnType<typeof measure>>) {
  expect(result.pageOverflow).toBeLessThanOrEqual(0);
  expect(result.scrollLeft).toBe(0);
  expect(result.groups.map((group) => group.name)).toEqual(expect.arrayContaining(["Message Actions", "Turn Actions"]));
  for (const group of result.groups) {
    group.buttons.forEach((button, index) => {
      const at = `${group.name} ${button.label}`;
      for (const inner of [button, button.icon]) {
        expect(inner.left, at).toBeGreaterThanOrEqual(result.left - 0.5);
        expect(inner.right, at).toBeLessThanOrEqual(result.right + 0.5);
      }
      expect(button.width, at).toBeGreaterThanOrEqual(24);
      expect(button.height, at).toBeGreaterThanOrEqual(24);
      if (index > 0) expect(button.left - group.buttons[index - 1]!.right, at).toBeGreaterThanOrEqual(0);
      const bubble = group.bubble;
      if (bubble) {
        const overlaps = button.left < bubble.right && button.right > bubble.left
          && button.top < bubble.bottom && button.bottom > bubble.top;
        expect(overlaps, `${at} overlaps its bubble`).toBe(false);
      }
    });
  }
}

for (const viewport of [{ width: 390, height: 844 }, { width: 320, height: 640 }, { width: 1280, height: 800 }]) {
  for (const touch of [false, true]) {
    const pointer = touch ? "touch" : "fine pointer";
    test(`message actions of a long last message stay inside the transcript at ${viewport.width}px with a ${pointer}`, async ({ browser }, testInfo) => {
      const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch && viewport.width < 760 });
      const page = await context.newPage();
      await openTimeline(page);
      const copy = page.getByRole("button", { name: "Copy Message", exact: true }).last();
      await copy.scrollIntoViewIfNeeded();
      const result = await measure(page);
      await testInfo.attach("message-action-rects", { body: JSON.stringify(result), contentType: "application/json" });
      expectInside(result);
      await expect(copy).toBeInViewport({ ratio: 1 });

      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
          writeText: async (text: string) => { document.body.dataset.copied = text; },
        } });
      });
      if (touch) await copy.tap();
      else {
        await copy.focus();
        await expect(copy.locator("..")).toHaveCSS("opacity", "1");
        await page.keyboard.press("Enter");
      }
      await expect.poll(() => page.evaluate(() => document.body.dataset.copied)).toContain("SessionNoticeSlot.tsx");
      await context.close();
    });
  }
}
