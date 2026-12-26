import { expect, test, type Page } from "@playwright/test";
import { archivedSessionIdFixture, SESSION_ID_FIXTURE_NOW, SESSION_IDS } from "../src/e2e/session-id-fixture.js";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTouchTargets } from "./layout-invariants.js";

/**
 * Finding a session by its ID (#4240) in the real shell, over near-identical campaign roots and
 * children: the Sessions field, the phone's Search mode and the command palette, whose lookup goes
 * through the real API client to the answers given here.
 */

const WEST = "Fix the dispatch retry timeout for region west";
const CENTRAL = "Fix the dispatch retry timeout for region central";
const field = (page: Page) => page.getByRole("textbox", { name: "Search Sessions" });
const rowTitles = (page: Page) => page.locator(".inbox-row-title");
const palette = (page: Page) => page.getByRole("dialog", { name: "Search" });
const combobox = (page: Page) => palette(page).getByRole("combobox", { name: "Search" });

async function open(page: Page, { hits = [] as unknown[] } = {}) {
  await page.clock.setFixedTime(SESSION_ID_FIXTURE_NOW);
  const lookups: string[] = [];
  await page.route("**/api/sessions?archived=true", (route) => route.fulfill({ json: { sessions: [] } }));
  await page.route("**/api/search?*", (route) => route.fulfill({ json: { results: hits } }));
  await page.route("**/api/sessions/lookup/by-id?*", (route) => {
    const id = new URL(route.request().url()).searchParams.get("id")!;
    lookups.push(id);
    return id === SESSION_IDS.archived
      ? route.fulfill({ json: { session: archivedSessionIdFixture() } })
      : route.fulfill({ status: 404, json: { error: "session not found" } });
  });
  await page.goto(`/sessions-board-e2e.html?full-shell=1&session-ids=1&path=${encodeURIComponent("/")}`);
  await expect(rowTitles(page).first()).toBeVisible();
  return lookups;
}

/** The missing-ID sentence sits over its two actions as the ordinary no-results sentence does (§12.2). */
async function expectCenteredTogether(page: Page) {
  const offsets = () => palette(page).evaluate((dialog) => {
    const results = dialog.querySelector(".palette-results")!.getBoundingClientRect();
    const sentence = dialog.querySelector(".palette-note, .palette-empty p")!;
    const icon = sentence.querySelector("svg")!.getBoundingClientRect();
    const text = sentence.querySelector("span")!.getBoundingClientRect();
    const actions = dialog.querySelector(".palette-empty-actions")!.getBoundingClientRect();
    return {
      offCentre: Math.round(Math.abs((icon.left + text.right) / 2 - (results.left + results.width / 2))),
      top: Math.round(text.top - results.top),
      gap: Math.round(actions.top - text.bottom),
    };
  });
  const missing = await offsets();
  await combobox(page).fill("zebra crossing");
  await expect(palette(page).getByText("No sessions, transcripts or pages match “zebra crossing”.")).toBeVisible();
  const ordinary = await offsets();
  expect(missing).toEqual(ordinary);
  expect(missing.offCentre).toBeLessThanOrEqual(1);
  await combobox(page).fill(SESSION_IDS.missing);
  await expect(palette(page).getByRole("status").first()).toHaveText("No session with this ID.");
}

async function openPalette(page: Page) {
  await page.keyboard.press("ControlOrMeta+k");
  await expect(combobox(page)).toBeFocused();
}

test.describe("at 1440×900 with a mouse", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the Sessions field finds a pasted ID, leads with its session and counts it in the tabs", async ({ page }) => {
    await open(page);
    await expect(field(page)).toHaveAttribute("title", "Searches titles, agents, projects, session IDs and the latest message.");
    // The campaign root's latest message names the child; the child still comes first.
    await field(page).fill(SESSION_IDS.child);
    await expect(rowTitles(page)).toHaveText([WEST, "Dispatch Reliability Campaign: Wave 2"]);
    // Selected too, although the root was selected and is still listed: the row, the preview and Enter agree.
    await expect(page.locator('.inbox-row-shell[aria-selected="true"] .inbox-row-title')).toHaveText(WEST);
    await expect(page.locator(".session-preview-bar .detail-bar-title")).toHaveText(WEST);
    await field(page).fill(`\`${SESSION_IDS.child.toUpperCase()}\``);
    await expect(rowTitles(page)).toHaveText([WEST]);
    const tabs = page.getByRole("tablist", { name: "Session Groups" }).getByRole("tab");
    await expect(tabs.locator(":scope > .count")).toHaveText(["1", "1", "0"]);
    await field(page).fill(SESSION_IDS.reviewer.slice(0, 8));
    await expect(rowTitles(page), "a reviewer, although its requester does not match").toHaveText([`Review: ${WEST}`]);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("grid", { name: "Sessions", exact: true })).toBeFocused();
    await field(page).fill("facade");
    await expect(rowTitles(page)).toHaveText(["Repaint the facade of the booking page"]);
    await expectPageNoHorizontalOverflow(page);
  });

  test("a pasted ID opens its session from the keyboard alone", async ({ page }) => {
    await open(page);
    await field(page).fill(SESSION_IDS.child);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("grid", { name: "Sessions", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#page-title")).toHaveText(WEST);
  });

  test("the same ID pasted in another case selects its session again", async ({ page }) => {
    await open(page);
    await field(page).fill(SESSION_IDS.child);
    await rowTitles(page).filter({ hasText: "Dispatch Reliability Campaign: Wave 2" }).click();
    await expect(page.locator(".session-preview-bar .detail-bar-title")).toHaveText("Dispatch Reliability Campaign: Wave 2");
    await field(page).fill(SESSION_IDS.child.toUpperCase());
    await expect(page.locator('.inbox-row-shell[aria-selected="true"] .inbox-row-title')).toHaveText(WEST);
    await expect(page.locator(".session-preview-bar .detail-bar-title")).toHaveText(WEST);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("grid", { name: "Sessions", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#page-title")).toHaveText(WEST);
  });

  test("the palette opens a session only the server holds, from the keyboard alone", async ({ page }) => {
    const lookups = await open(page, {
      hits: [{ sessionId: SESSION_IDS.root, seq: 1, title: "Dispatch Reliability Campaign: Wave 2", snippet: "stopped s_⟪b6a07e5f41c9⟫ after review" }],
    });
    await openPalette(page);
    await combobox(page).fill(`"${SESSION_IDS.archived}"`);
    await expect(palette(page).getByRole("group", { name: "In Transcripts" })).toBeVisible();
    const option = palette(page).getByRole("group", { name: "Sessions" }).getByRole("option");
    await expect(option).toHaveCount(1);
    await expect(option).toContainText(CENTRAL);
    await expect(option).toContainText("Archived");
    await expect(option).toContainText("Open Session");
    await expect(option).toHaveAttribute("aria-selected", "true");
    await expect(combobox(page)).toHaveAttribute("aria-activedescendant", (await option.getAttribute("id"))!);
    await expect(palette(page).getByRole("status").first()).toHaveText(`Session found: ${CENTRAL}`);
    expect(lookups).toEqual([SESSION_IDS.archived]);
    await page.keyboard.press("Enter");
    await expect(palette(page)).toBeHidden();
    await expect(page.locator("#page-title")).toHaveText(CENTRAL);
  });

  test("an ID nobody here can open says so once, and Escape returns focus", async ({ page }) => {
    await open(page);
    await field(page).focus();
    await openPalette(page);
    await combobox(page).fill(SESSION_IDS.missing);
    await expect(palette(page).getByRole("status").first()).toHaveText("No session with this ID.");
    await expect(palette(page).getByText(/No session/)).toHaveCount(1);
    await expect(palette(page).getByRole("button", { name: "Search Archived Sessions" })).toBeVisible();
    await expectCenteredTogether(page);
    await expectNoHorizontalOverflow(palette(page), "The palette");
    await page.keyboard.press("Escape");
    await expect(field(page)).toBeFocused();
  });
});

test.describe("at 390×844 on a touch phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("Search mode finds a pasted ID, and the palette offers one only the server holds", async ({ page }) => {
    const lookups = await open(page);
    const bar = page.locator(".page-header");
    await bar.getByRole("button", { name: "Search Sessions" }).tap();
    await bar.locator(".inbox-search input").fill(`'${SESSION_IDS.child}'`);
    await expect(rowTitles(page)).toHaveText([WEST]);
    await expectPageNoHorizontalOverflow(page);

    await bar.locator(".inbox-search input").fill(SESSION_IDS.archived);
    await page.getByRole("button", { name: "Search Transcripts" }).tap();
    const option = palette(page).getByRole("option");
    await expect(option).toHaveCount(1);
    await expect(option).toContainText(CENTRAL);
    expect(lookups).toEqual([SESSION_IDS.archived]);
    await expectFullyInViewport(option.locator(".palette-cue"), "Open Session");
    // The word that tells near-identical titles apart comes last, so the title keeps the row's width.
    expect(await option.locator(".palette-label").evaluate((label) => label.scrollWidth - label.clientWidth)).toBe(0);
    await expectNoHorizontalOverflow(palette(page), "The palette");
    await expectTouchTargets(palette(page), ".palette-item");
    await combobox(page).fill(SESSION_IDS.missing);
    await expect(palette(page).getByRole("status").first()).toHaveText("No session with this ID.");
    await expectFullyInViewport(palette(page).getByRole("button", { name: "Search Archived Sessions" }), "Search Archived Sessions");
    await expectCenteredTogether(page);
    await expectTouchTargets(palette(page));
  });
});
