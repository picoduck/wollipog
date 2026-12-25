import { expect, test, type Locator, type Page } from "@playwright/test";
import { answered, ATTENTION_FIXTURE_NOW, ATTENTION_IDS, ATTENTION_TITLES, attentionFixture, urgentArrival } from "../src/e2e/palette-attention-fixture.js";
import { instanceStorageKey } from "../src/instance-storage.js";
import { pinWidestFace } from "./font-geometry.js";
import {
  expectFullyInViewport,
  expectNoHorizontalOverflow,
  expectPageNoHorizontalOverflow,
  expectTextContrast,
  expectTouchTargets,
} from "./layout-invariants.js";

/**
 * The palette's sessions waiting for the person (#5362) in the real shell, over ten waiting sessions
 * and five results: what only a browser can show is that the rows fit, that the chords reach the page
 * while the field has focus, and that nothing under a still pointer changes. The groups themselves
 * are unit and DOM tested (palette.test.ts, CommandPalette.dom.test.tsx).
 */

const RECENT = [ATTENTION_IDS.quiet, ATTENTION_IDS.east, ATTENTION_IDS.secondQuiet, ATTENTION_IDS.running];
const palette = (page: Page) => page.getByRole("dialog", { name: "Search" });
const combobox = (page: Page) => palette(page).getByRole("combobox", { name: "Search" });
const group = (page: Page, name: string) => palette(page).getByRole("group", { name });
const titles = (within: Locator) => within.locator(".palette-label");

async function open(page: Page, { theme = "dark", path = "/" }: { theme?: "dark" | "light"; path?: string } = {}) {
  await page.clock.setFixedTime(ATTENTION_FIXTURE_NOW);
  await page.addInitScript(([key, recent, value]) => {
    window.localStorage.setItem(key!, recent!);
    window.localStorage.setItem("wollipog.theme", value!);
  }, [instanceStorageKey("wollipog.palette.recentSessions", "sessions-board-e2e"), JSON.stringify(RECENT), theme]);
  await page.route("**/api/sessions?archived=true", (route) => route.fulfill({ json: { sessions: [] } }));
  await page.route("**/api/search?*", (route) => route.fulfill({ json: { results: [] } }));
  await page.goto(`/sessions-board-e2e.html?full-shell=1&attention=1&path=${encodeURIComponent(path)}`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  if (path === "/") await expect(page.locator(".inbox-row-title").first()).toBeVisible();
  else await expect(page.locator("[data-route-loading]")).toBeHidden();
}

async function openPalette(page: Page) {
  await page.keyboard.press("ControlOrMeta+k");
  await expect(combobox(page)).toBeFocused();
}

/** No text of a session row is hidden except by its own ellipsis, and its status is always readable. */
async function expectStatusReadable(row: Locator, status: string) {
  const visible = await row.locator(".palette-detail").evaluate((detail, text) => {
    const range = document.createRange();
    range.setStart(detail.firstChild!, 0);
    range.setEnd(detail.firstChild!, text.length);
    return range.getBoundingClientRect().right <= detail.getBoundingClientRect().right + 0.5 && detail.textContent!.startsWith(text);
  }, status);
  expect(visible, `${status} is readable`).toBe(true);
}

test.describe("at 1440×900 with a mouse", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  for (const theme of ["dark", "light"] as const) {
    test(`ten waiting sessions leave every group within reach in the ${theme} theme`, async ({ page }) => {
      await open(page, { theme });
      await openPalette(page);
      await expect(palette(page).locator(".palette-section-label")).toHaveText(["Needs Your Input", "Ready for Review", "Recent", "Go To", "Actions"]);
      await expect(titles(group(page, "Needs Your Input"))).toHaveText(
        [ATTENTION_TITLES.east, ATTENTION_TITLES.west, ATTENTION_TITLES.manifests, "Rotate the depot label templates", "6 More in Sessions"]);
      // Recent is whole on the first screen, and Go To has started.
      await expectFullyInViewport(group(page, "Recent"), "Recent");
      const results = (await palette(page).locator(".palette-results").boundingBox())!;
      for (const row of await group(page, "Recent").getByRole("option").all()) {
        const box = (await row.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(results.y + results.height);
      }
      const goTo = (await palette(page).locator(".palette-section-label", { hasText: "Go To" }).boundingBox())!;
      expect(goTo.y + goTo.height, "Go To starts above the fold").toBeLessThanOrEqual(results.y + results.height);
      await expectStatusReadable(group(page, "Needs Your Input").getByRole("option").nth(2), "Answer Required");
      await expectNoHorizontalOverflow(palette(page), "The palette");
      await expectPageNoHorizontalOverflow(page);
      await expectTextContrast(palette(page));
      const short = await palette(page).locator(".palette-item").evaluateAll((rows) => rows.filter((row) => row.getBoundingClientRect().height < 32).length);
      expect(short, "rows at least 32px tall").toBe(0);
    });
  }

  test("the keycaps are the first six sessions', whole and in one column", async ({ page }) => {
    await open(page);
    await openPalette(page);
    const caps = palette(page).locator("[aria-keyshortcuts] kbd");
    await expect(caps).toHaveText([1, 2, 3, 4, 5, 6].map((digit) => `Ctrl+Shift+${digit}`));
    const boxes = await caps.evaluateAll((all) => all.map((cap) => {
      const box = cap.getBoundingClientRect();
      return { right: Math.round(box.right), height: box.height, whole: cap.scrollWidth <= cap.clientWidth + 1 };
    }));
    expect(new Set(boxes.map((box) => box.right)).size).toBe(1);
    expect(boxes.every((box) => box.whole && box.height === 18)).toBe(true);
    // The times stay one column too, whether or not a row has a keycap, and every session row is as tall.
    const rows = await palette(page).locator(".palette-item:has(time)").evaluateAll((all) => all.map((row) => ({
      height: row.getBoundingClientRect().height, time: Math.round(row.querySelector("time")!.getBoundingClientRect().right) })));
    expect(rows).toHaveLength(10);
    expect(new Set(rows.map((row) => row.time))).toEqual(new Set([boxes[0]!.right]));
    expect(new Set(rows.map((row) => row.height))).toEqual(new Set([48]));
  });

  test("a chord opens its session while the field has focus, and a bare digit is typed", async ({ page }) => {
    await open(page);
    await openPalette(page);
    await page.keyboard.press("Digit3");
    await expect(combobox(page)).toHaveValue("3");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Control+Shift+Digit3");
    await expect(palette(page)).toBeHidden();
    await expect(page.locator("#page-title")).toHaveText(ATTENTION_TITLES.manifests);
  });

  test("arriving, answered and removed sessions change nothing under a still pointer", async ({ page }) => {
    await open(page);
    await openPalette(page);
    const row = group(page, "Needs Your Input").getByRole("option").nth(1);
    await row.hover();
    const place = () => palette(page).locator(".palette-item").evaluateAll((rows) => rows.map((each) => {
      const box = each.getBoundingClientRect();
      return [each.id, each.getAttribute("aria-keyshortcuts"), Math.round(box.top), Math.round(box.height)];
    }));
    const before = await place();
    const sessions = new Map(attentionFixture().map((session) => [session.id, session]));
    await page.evaluate(([arrival, settled, removed]) => {
      window.__addSession(arrival as never);
      const { id, ...change } = settled as { id: string };
      window.__updateSession(id, change);
      window.__removeSession(removed as string);
    }, [urgentArrival(), answered(sessions.get(ATTENTION_IDS.east)!), ATTENTION_IDS.manifests] as const);
    await expect(group(page, "Needs Your Input").getByRole("option").first()).toContainText("Running");
    const unavailable = group(page, "Needs Your Input").getByRole("option", { name: /Session Unavailable/ });
    await expect(unavailable).toBeDisabled();
    const removedRow = await unavailable.getAttribute("id");
    expect(await place(), "only the row that opens nothing stops offering its chord")
      .toEqual(before.map(([id, chord, ...box]) => [id, id === removedRow ? null : chord, ...box]));
    await expect(row).toHaveAttribute("aria-selected", "true");
    await expect(row).toContainText(ATTENTION_TITLES.west);
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.locator("#page-title")).toHaveText(ATTENTION_TITLES.west);
  });

  test("a removed session's row takes the unavailable ink in forced colors too", async ({ page }) => {
    await open(page);
    await openPalette(page);
    await page.evaluate((id) => window.__removeSession(id), ATTENTION_IDS.west);
    const row = group(page, "Needs Your Input").getByRole("option", { name: /Session Unavailable/ });
    await expect(row).toHaveCSS("cursor", "not-allowed");
    // The row's ink is its reason's, --text-dim, which expectTextContrast measures on the other rows.
    const reason = await row.locator(".palette-detail").evaluate((element) => getComputedStyle(element).color);
    await expect(row.locator(".palette-label")).toHaveCSS("color", reason);
    await page.emulateMedia({ forcedColors: "active" });
    const grayText = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.style.color = "GrayText";
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    // Retried: a colour still in transition reads as ButtonText in Chromium (button-forced-colors.spec.ts).
    await expect(row.locator(".palette-label")).toHaveCSS("color", grayText);
    await expect(row.locator(".palette-detail")).toHaveCSS("color", grayText);
    await expect(group(page, "Needs Your Input").getByRole("option").first().locator(".palette-label")).not.toHaveCSS("color", grayText);
  });

  test("the rest of a group is in Sessions, and Escape returns focus", async ({ page }) => {
    await open(page);
    const field = page.getByRole("textbox", { name: "Search Sessions" });
    await field.focus();
    await openPalette(page);
    await page.keyboard.press("Escape");
    await expect(field).toBeFocused();
    await openPalette(page);
    await palette(page).getByRole("option", { name: "6 More in Sessions" }).click();
    await expect(palette(page)).toBeHidden();
    await expect(page.locator(".inbox-row-title").first()).toBeVisible();
  });

  test("the Keyboard Shortcuts reference lists the chord", async ({ page }) => {
    await open(page);
    await page.keyboard.press("Shift+?");
    const reference = page.getByRole("dialog", { name: "Keyboard Shortcuts" });
    await reference.getByRole("searchbox", { name: "Filter Shortcuts" }).fill("numbered");
    await expect(reference.locator(".shortcut-row")).toHaveCount(1);
    await expect(reference.locator(".shortcut-row")).toContainText("Open Numbered Session in Search");
    await expect(reference.locator(".shortcut-row kbd")).toHaveText("Ctrl+Shift+1–6");
  });
});

test.describe("at 390×844 on a touch phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the same groups open by touch, with no keycaps", async ({ page }) => {
    // The Sessions page's own Search filters its list; every other page's opens the palette.
    await open(page, { path: "/projects" });
    await page.locator(".page-header").getByRole("button", { name: "Search", exact: true }).tap();
    await expect(palette(page).locator(".palette-section-label")).toHaveText(["Needs Your Input", "Ready for Review", "Recent", "Go To", "Actions"]);
    await expect(palette(page).locator("kbd:visible")).toHaveCount(0);
    await expectFullyInViewport(palette(page).locator(".palette-section-label", { hasText: "Recent" }), "Recent");
    await expectFullyInViewport(group(page, "Recent").getByRole("option").first(), "The first recent session");
    await expectStatusReadable(group(page, "Needs Your Input").getByRole("option").nth(2), "Answer Required");
    // The word that tells near-identical titles apart comes last, so it must fit in any system font.
    await pinWidestFace(page, palette(page));
    for (const row of [0, 1]) {
      const label = titles(group(page, "Needs Your Input")).nth(row);
      expect(await label.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    }
    await expectNoHorizontalOverflow(palette(page), "The palette");
    await expectTouchTargets(palette(page), ".palette-item");
    await group(page, "Ready for Review").getByRole("option", { name: /cold start/ }).tap();
    await expect(page.locator("#page-title")).toHaveText("Profile the route planner's cold start");
  });
});
