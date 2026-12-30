import { expect, test, type Page } from "@playwright/test";

/** Pull to refresh (docs/design-system.md §15.4) with real touches, in the real Shell. */

const encoded = (id: string) => Buffer.from(id, "utf16le").toString("base64url");
const SESSION = `/sessions/~${encoded("session-alpha")}`;

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

async function open(page: Page, path: string) {
  // The gesture loads after the shell.
  const gesture = page.waitForResponse(/\/PullToRefresh\b/);
  await page.goto(`/command-inbox-projects-e2e.html?fullShell=1&targetedStreams=1&path=${encodeURIComponent(path)}`);
  await expect(page.locator("header #page-title")).toBeAttached();
  await expect(page.locator("[data-route-loading]")).toHaveCount(0);
  await (await gesture).finished();
  await frame(page);
  await frame(page);
}

const frame = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
const row = (page: Page) => page.locator(".pull-row");
/** Connections opened, and questions put to the live one. */
const asked = (page: Page) => page.evaluate(() => [
  window.__WOLLIPOG_PROJECT_INBOX_E2E__.connectionAttempts(), window.__WOLLIPOG_PROJECT_INBOX_E2E__.streamSelections()]);

/** One finger, in steps, from the middle of `selector`; `end` runs before the finger lifts. */
async function drag(page: Page, selector: string, dx: number, dy: number, end = async () => {}) {
  const box = (await page.locator(selector).first().boundingBox())!;
  const x = Math.round(box.x + Math.min(box.width / 2, 120));
  const y = Math.round(box.y + Math.min(box.height / 2, 60));
  const client = await page.context().newCDPSession(page);
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (let step = 1; step <= 10; step += 1) {
    await client.send("Input.dispatchTouchEvent",
      { type: "touchMove", touchPoints: [{ x: x + (dx * step) / 10, y: y + (dy * step) / 10 }] });
    await frame(page);
  }
  await end();
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

async function capture(page: Page, name: string) {
  if (process.env.EVIDENCE_DIR) await page.screenshot({ path: `${process.env.EVIDENCE_DIR}/${name}.png` });
}

for (const [name, path, surface, result] of [
  ["Sessions", "/sessions", ".inbox-list", "Updated just now"],
  ["Settings", "/settings", ".main-body .page", "Updated just now"],
  ["Machines", "/connections/machines", ".main-body .page", "Updated just now"],
  // The fixture serves no usage, so the page can't read its data again, and the row says so.
  ["Usage", "/usage", ".main-body .page", "Couldn't refresh"],
] as const) {
  test(`${name}: a pull from the top opens the row under the header, refreshes and closes`, async ({ page }) => {
    await open(page, path);
    await expect(page.locator(surface).first()).toBeVisible();
    const before = await asked(page);
    const url = page.url();
    // The page as it is once loaded: the same twice in a row, half a second apart.
    let pageBox = await page.locator(surface).first().boundingBox();
    await expect.poll(async () => {
      const previous = JSON.stringify(pageBox);
      pageBox = await page.locator(surface).first().boundingBox();
      return JSON.stringify(pageBox) === previous;
    }, { intervals: [500] }).toBe(true);
    await drag(page, surface, 0, 70, async () => { await expect(row(page)).toHaveText("Pull to Refresh"); });
    await expect(row(page)).toHaveCount(0);
    expect(await asked(page), "a short pull does nothing").toEqual(before);
    await drag(page, surface, 0, 180, async () => {
      await expect(row(page)).toHaveText("Release to Refresh");
      const [header, pull] = [
        (await page.locator("#page-title").locator("xpath=ancestor::header").boundingBox())!, (await row(page).boundingBox())!];
      expect(Math.abs(pull.y - header.y - header.height), "right under the header").toBeLessThanOrEqual(1);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      await capture(page, `after-phone-pull-${name.toLowerCase()}`);
    });
    await expect(row(page)).toHaveText(result);
    await expect(row(page)).toHaveCount(0);
    expect(await asked(page), "one question, on the same connection").toEqual([before[0], before[1]! + 1]);
    expect(page.url()).toBe(url);
    expect(await page.locator(surface).first().boundingBox(), "everything is back where it was").toEqual(pageBox);
  });
}

test("a sideways drag, an upward swipe, a scrolled page and an open session do not refresh", async ({ page }) => {
  await open(page, "/settings");
  const before = await asked(page);
  await drag(page, ".main-body .page", 200, 40);
  await drag(page, ".main-body .page", 0, -200);
  await expect.poll(() => page.locator(".main-body").evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await drag(page, ".main-body .page > :nth-child(2)", 0, 30);
  await expect(row(page)).toHaveCount(0);
  expect(await asked(page)).toEqual(before);

  await open(page, SESSION);
  await expect(page.locator(".composer")).toBeVisible();
  const inSession = await asked(page);
  for (const surface of [".topbar", ".session-bar", ".detail-scroll"]) {
    await drag(page, surface, 0, 200, async () => { await expect(row(page)).toHaveCount(0); });
  }
  expect(await asked(page)).toEqual(inSession);
});

test("a sideways swipe on a tab strip scrolls it, even when it starts a pixel downwards", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await open(page, "/usage");
  const tabs = page.locator(".page-tabs .tabs");
  // Wider than the strip, whatever the tabs are called.
  await tabs.evaluate((element) => { (element.lastElementChild as HTMLElement).style.marginRight = "300px"; });
  const box = (await tabs.boundingBox())!;
  const [x, y] = [Math.round(box.x + 200), Math.round(box.y + box.height / 2)];
  const client = await page.context().newCDPSession(page);
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + 1 }] });
  for (let step = 1; step <= 10; step += 1) {
    await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - 15 * step, y: y + 1 }] });
    await frame(page);
  }
  await expect(row(page)).toHaveCount(0);
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => tabs.evaluate((element) => element.scrollLeft)).toBeGreaterThan(50);
});

test("a disconnected pull reconnects, and with reduced motion nothing animates", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, "/sessions");
  await expect(page.locator(".inbox-row").first()).toBeVisible();
  await page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.loseConnection());
  await drag(page, ".inbox-list", 0, 180, async () => { await expect(row(page)).toHaveText("Release to Reconnect"); });
  await expect(row(page)).toHaveText("Connecting…");
  expect(await page.evaluate(() => [...document.querySelectorAll(".pull-row, .pull-row *, .connection-line")]
    .map((element) => [element.getAttribute("class"), getComputedStyle(element)] as const)
    .filter(([, style]) => style.animationName !== "none" || style.transitionDuration.split(", ").some((value) => parseFloat(value) > 0.001))
    .map(([name, style]) => `${name}: ${style.animationName} ${style.transitionDuration}`))).toEqual([]);
  await page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.failAttempt());
  await expect(row(page)).toHaveText("Still can't connect");
  await expect(row(page)).toHaveCount(0);
  // The next automatic retry is answered. Two failures have backed it off to at most six seconds.
  await page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.restoreConnection());
  await expect(page.locator(".is-stale")).toHaveCount(0, { timeout: 10_000 });
});
