import { expect, test, type Page } from "@playwright/test";

const encoded = (id: string) => Buffer.from(id, "utf16le").toString("base64url");
const sessionPath = `/sessions/~${encoded("session-alpha")}`;

/**
 * An installed Android app can be laid out taller than its window, by about the height of the 56px
 * toolbar it hides. No browser automation reproduces that, so this makes the document
 * taller by the same amount. The shell must stay put whatever makes the document too tall.
 */
const EXTRA_DOCUMENT_PX = 56;

async function openSession(page: Page) {
  await page.goto(`/command-inbox-projects-e2e.html?fullShell=1&path=${encodeURIComponent(sessionPath)}`);
  await expect(page.locator(".session-bar")).toBeVisible();
  await expect(page.locator(".composer")).toBeVisible();
  await page.addStyleTag({ content: `html::after { content: ""; display: block; height: ${EXTRA_DOCUMENT_PX}px; }` });
}

/** Raw touch events: headless Chromium does not scroll for `Input.synthesizeScrollGesture`. */
async function swipeUp(page: Page, selector: string) {
  const box = (await page.locator(selector).first().boundingBox())!;
  const height = page.viewportSize()!.height;
  const x = Math.round(box.x + box.width / 2);
  const from = Math.round((box.y + Math.min(box.y + box.height, height)) / 2);
  const client = await page.context().newCDPSession(page);
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: from }] });
  for (let step = 1; step <= 10; step += 1) {
    await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: from - step * 15 }] });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  }
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

const shellEdges = (page: Page) => page.evaluate(() => {
  const app = document.querySelector(".app")!.getBoundingClientRect();
  const rail = document.querySelector(".app-rail")!.getBoundingClientRect();
  return { top: Math.round(app.top), bottom: Math.round(app.bottom), railBottom: Math.round(rail.bottom), width: Math.round(app.width) };
});

const PORTRAIT = { width: 390, height: 844 };
const LANDSCAPE = { width: 844, height: 390 };

for (const viewport of [PORTRAIT, LANDSCAPE]) {
  const pinned = { top: 0, bottom: viewport.height, railBottom: viewport.height, width: viewport.width };

  test.describe(`a document taller than the window at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test("a swipe on the session does not scroll the shell off the screen", async ({ page }) => {
      await openSession(page);
      expect(await shellEdges(page)).toEqual(pinned);
      const surfaces = viewport === PORTRAIT ? [".topbar", ".session-bar", ".composer"] : [".session-bar", ".composer"];
      for (const selector of surfaces) {
        await swipeUp(page, selector);
        expect(await page.evaluate(() => window.scrollY), `a swipe on ${selector} scrolled the document`).toBe(0);
        expect(await shellEdges(page)).toEqual(pinned);
      }
    });

    // Focus and `scrollIntoView` scroll a root whose overflow is hidden, and no swipe could undo it.
    test("a script scrolling the document does not move the shell", async ({ page }) => {
      await openSession(page);
      await page.evaluate(() => window.scrollTo(0, 9_999));
      expect(await shellEdges(page)).toEqual(pinned);
    });
  });
}

test.describe("the desktop rail on a phone in landscape", () => {
  test.use({ viewport: LANDSCAPE, hasTouch: true, isMobile: true });

  test("scrolls itself to reach Settings, since the document does not scroll", async ({ page }) => {
    await openSession(page);
    const settings = page.locator(".app-rail .rail-settings .rail-item").first();
    await expect(settings).not.toBeInViewport();
    for (let swipes = 0; swipes < 4; swipes += 1) await swipeUp(page, ".app-rail");
    await expect(settings).toBeInViewport({ ratio: 1 });
    expect(await shellEdges(page)).toMatchObject({ top: 0, bottom: LANDSCAPE.height });
  });
});
