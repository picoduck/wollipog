import { expect, test, type Page } from "@playwright/test";

/** docs/design-system.md §12.5 and §15.4, in the real Shell over the store's own socket lifecycle. */

const encoded = (id: string) => Buffer.from(id, "utf16le").toString("base64url");
const SESSION = `/sessions/~${encoded("session-alpha")}`;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

async function open(page: Page, path: string, theme = "dark") {
  await page.addInitScript((value) => localStorage.setItem("wollipog.theme", value), theme);
  await page.goto(`/command-inbox-projects-e2e.html?fullShell=1&path=${encodeURIComponent(path)}`);
  await expect(page.locator("header #page-title")).toBeAttached();
  await expect(page.locator("[data-route-loading]")).toHaveCount(0);
  await expect(page.locator(".app-rail")).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

const fixture = (page: Page, action: "loseConnection" | "failAttempt" | "restoreConnection") =>
  page.evaluate((name) => window.__WOLLIPOG_PROJECT_INBOX_E2E__[name](), action);
const attempts = (page: Page) => page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.connectionAttempts());
const line = (page: Page) => page.locator(".connection-line");
const tryNow = (page: Page) => page.getByRole("button", { name: "Try Now" });

async function capture(page: Page, name: string) {
  if (process.env.EVIDENCE_DIR) await page.screenshot({ path: `${process.env.EVIDENCE_DIR}/${name}.png` });
}

/** Lost for longer than ten seconds, with the clock held so nothing changes unless a test says so. */
async function goOffline(page: Page) {
  await page.clock.install();
  await fixture(page, "loseConnection");
  await page.clock.runFor(1_000);
  await fixture(page, "failAttempt");
  await page.clock.runFor(1_500);
  await expect(line(page)).toHaveText("Reconnecting…");
  await expect(tryNow(page)).toHaveCount(0);
  await fixture(page, "failAttempt");
  await page.clock.runFor(8_000);
  await fixture(page, "failAttempt");
  await expect(line(page)).toHaveText(/^Offline since \d+:\d\d [AP]M$/u);
}

/** Every box in the page outside its header, and the header's own, rounded to a tenth of a pixel. */
const layout = (page: Page) => page.evaluate(() => {
  const header = document.querySelector("#page-title")!.closest("header")!;
  const boxes: Record<string, string> = {};
  const read = (element: Element, key: string) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    boxes[key] = [x, y, width, height].map((value) => value.toFixed(1)).join(" ");
  };
  read(header, "header");
  // The live region is a clipped pixel that nothing sees.
  const all = [...document.querySelectorAll(".main *")].filter((element) =>
    !header.contains(element) && !element.closest(".sr-only") && !element.closest("svg"));
  all.forEach((element, index) => read(element,
    `${index} ${element.tagName} ${element.contains(header) ? "page" : (element.textContent ?? "").slice(0, 24)}`));
  return boxes;
});

/** The layout once the page has finished loading: the same twice in a row, half a second apart. */
async function settledLayout(page: Page) {
  let last = "";
  await expect.poll(async () => {
    const previous = last;
    last = JSON.stringify(await layout(page));
    return last === previous;
  }, { intervals: [500] }).toBe(true);
  return JSON.parse(last) as Record<string, string>;
}

const PAGES = [
  { name: "sessions", path: "/sessions" },
  { name: "settings", path: "/settings" },
  { name: "projects", path: "/projects" },
  { name: "usage", path: "/usage" },
  { name: "machines", path: "/connections/machines" },
  { name: "session", path: SESSION },
];

for (const [device, viewport] of [["phone", PHONE], ["desktop", DESKTOP]] as const) {
  test.describe(device, () => {
    test.use({ viewport, ...(device === "phone" ? { hasTouch: true, isMobile: true } : {}) });

    for (const { name, path } of PAGES) {
      test(`${name}: the line fits in the header and moves nothing outside it`, async ({ page }) => {
        await open(page, path);
        const before = await settledLayout(page);
        await goOffline(page);
        await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))));
        expect(await layout(page)).toEqual(before);
        await expect(page.locator(".notice.page-banner")).toHaveCount(0);
        const geometry = await page.evaluate(() => {
          const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().toJSON() as DOMRect;
          const header = document.querySelector("#page-title")!.closest("header")!.getBoundingClientRect();
          const visibleTitle = document.querySelector(".sessions-group-picker") ? ".sessions-group-picker > :first-child" : "#page-title";
          return { header: header.toJSON() as DOMRect, line: box(".connection-line"), title: box(visibleTitle),
            button: box(".connection-try-now"), overflow: document.documentElement.scrollWidth - innerWidth };
        });
        expect(geometry.line.top).toBeGreaterThanOrEqual(geometry.header.top);
        expect(geometry.line.bottom).toBeLessThanOrEqual(geometry.header.bottom);
        if (device === "phone") expect(geometry.line.top, "under the title").toBeGreaterThanOrEqual(geometry.title.bottom - 1);
        else expect(geometry.line.left, "beside the title").toBeGreaterThanOrEqual(geometry.title.right);
        expect(geometry.button.left, "never under the line").toBeGreaterThanOrEqual(geometry.line.right);
        expect(geometry.overflow).toBe(0);
        await capture(page, `after-${device}-${name}-offline`);
      });
    }
  });
}

test.describe("on a phone", () => {
  test.use({ viewport: PHONE, hasTouch: true, isMobile: true });

  test("Try Now has a 44px target everywhere, retries once and reports how it went", async ({ page }) => {
    for (const path of ["/sessions", SESSION]) {
      await open(page, path);
      await goOffline(page);
      const target = await tryNow(page).evaluate((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        const hits = (dx: number, dy: number) =>
          button.contains(document.elementFromPoint(x + width / 2 + dx, y + height / 2 + dy));
        return [hits(-21, 0), hits(21, 0), hits(0, -21), hits(0, 21)];
      });
      expect(target).toEqual([true, true, true, true]);
      const before = await attempts(page);
      await tryNow(page).focus();
      await page.keyboard.press("Enter");
      await expect(line(page)).toHaveText("Connecting…");
      await expect(tryNow(page)).toHaveAttribute("aria-busy", "true");
      await page.keyboard.press("Enter");
      expect(await attempts(page)).toBe(before + 1);
      await expect(tryNow(page)).toBeFocused();
      await page.clock.runFor(10_000);
      await expect(line(page)).toHaveText("Still can't connect");
      await page.clock.runFor(2_500);
      await expect(line(page)).toHaveText(/^Offline since/u);
    }
  });

  test("Search Sessions keeps its words and still says what the connection is doing", async ({ page }) => {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await open(page, "/sessions");
      await page.getByRole("button", { name: "Search Sessions" }).tap();
      const field = page.locator(".sessions-app-bar .inbox-search input");
      await field.fill("alpha");
      await goOffline(page);
      const [bar, status, button, cancel, input] = await Promise.all([
        page.locator(".sessions-app-bar"), line(page), tryNow(page), page.getByRole("button", { name: "Cancel" }), field,
      ].map(async (locator) => (await locator.boundingBox())!));
      expect(bar!.height).toBe(48);
      expect(status!.width).toBeGreaterThan(0);
      expect(await line(page).locator("> span").first().evaluate((word) => word.scrollWidth <= word.clientWidth),
        "the word Offline is whole").toBe(true);
      expect(status!.x).toBeGreaterThanOrEqual(input!.x + input!.width);
      expect(button!.x).toBeGreaterThanOrEqual(status!.x + status!.width);
      expect(cancel!.x + cancel!.width).toBeLessThanOrEqual(width);
      expect(input!.width, "room to read what was typed").toBeGreaterThanOrEqual(60);
      await capture(page, `after-phone-${width}-search-offline`);
      await tryNow(page).click();
      await expect(line(page)).toHaveText("Connecting…");
      await fixture(page, "failAttempt");
      await expect(line(page)).toHaveText("Still can't connect");
      await expect(field).toHaveValue("alpha");
    }
  });

  test("a narrow header drops the time before the title, and never the button", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, SESSION);
    await goOffline(page);
    const box = (await line(page).boundingBox())!;
    expect(box.height).toBeCloseTo(16);
    const button = (await tryNow(page).boundingBox())!;
    expect(button.x + button.width).toBeLessThanOrEqual(320);
    await capture(page, "after-phone-320-session-offline");
  });
});

for (const theme of ["light", "dark"] as const) {
  for (const [device, viewport] of [["phone", PHONE], ["desktop", DESKTOP]] as const) {
    test(`the tones are readable on a ${device} in ${theme}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await open(page, "/sessions", theme);
      await goOffline(page);
      const contrast = () => line(page).evaluate((element) => {
        const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
        const luminance = (color: string) => {
          canvas.fillStyle = color;
          canvas.fillRect(0, 0, 1, 1);
          const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((value) => {
            const channel = value / 255;
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const text = luminance(getComputedStyle(element).color);
        const back = luminance(getComputedStyle(element.closest("header")!).backgroundColor);
        return (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05);
      });
      expect(await contrast()).toBeGreaterThanOrEqual(4.5);
      await capture(page, `after-${device}-sessions-offline-${theme}`);
      await fixture(page, "restoreConnection");
      await tryNow(page).click();
      await expect(line(page)).toHaveText("Connected");
      expect(await contrast()).toBeGreaterThanOrEqual(4.5);
      await expect(page.locator("#page-title")).toBeFocused();
      await page.clock.runFor(2_000);
      await expect(line(page)).toHaveCount(0);
    });
  }
}
