import { expect, test, type Page } from "@playwright/test";
import { dialogMotionSettled } from "./dialog-motion.js";
import { viewPath } from "../src/navigation.js";

/**
 * The Sessions list/board merge (#499), pinned in a real browser (#527).
 *
 * The harness mounts the app's OWN mode glue — useSessionsViewToggleKey and
 * useSessionsViewModeMemory — plus the real Rail and InboxView against a fixture socket, so
 * these fail when the shipped behavior regresses, not when a fixture copy drifts. The SPA path
 * rides in `?path=` because the harness page is not the SPA (see sessions-board-main.tsx).
 */

const PAGE = "/sessions-board-e2e.html";

/** The Sessions header: the tab row on desktop, the app bar on a phone (#2211). */
const SESSIONS_HEADER = ".page-tabs .tabs-bar, .sessions-app-bar";

async function openHarness(page: Page, path = "/") {
  await page.goto(`${PAGE}?path=${encodeURIComponent(path)}`);
  await expect(page.locator(SESSIONS_HEADER)).toBeVisible();
}

test("the empty phone Board keeps the page gutter and offers New Session", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${PAGE}?full-shell&empty&path=/board`);
  const board = page.locator(".board-wrap");
  const title = board.getByText("No Sessions Yet", { exact: true });
  const action = board.getByRole("button", { name: "New Session", exact: true });
  await expect(title).toBeVisible();
  await expect(board.getByText("Click “New Session” to start an agent.", { exact: true })).toBeVisible();
  await expect(action).toBeVisible();
  expect((await title.boundingBox())!.x).toBeGreaterThanOrEqual(16);
  expect((await action.boundingBox())!.x).toBeGreaterThanOrEqual(16);
});

/** Switches List / Board: the header's view switch, or on a phone the app bar's ⋯ (#2211). */
async function chooseView(page: Page, view: "List" | "Board") {
  const bar = page.locator(".sessions-app-bar");
  // Read the viewport, not the DOM: right after a resize the old header can still be mounted.
  if (!await page.evaluate(() => matchMedia("(max-width: 760px)").matches)) {
    await page.getByRole("radiogroup", { name: "Sessions View" }).getByRole("radio", { name: view }).click();
    return;
  }
  await bar.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("menu", { name: "More Actions" }).getByRole("menuitemradio", { name: view, exact: true }).click();
}

function harnessPath(page: Page): string | null {
  return new URL(page.url()).searchParams.get("path");
}

/** The Sessions tab row's search field against its tabs, measured in the page. */
function toolbarGeometry(page: Page) {
  return page.locator(".page-tabs .tabs-bar").evaluate((toolbar) => {
    const input = toolbar.querySelector<HTMLInputElement>(".inbox-search input")!;
    const search = input.closest(".inbox-search")!.getBoundingClientRect();
    const tabs = toolbar.querySelector(".tabs")!.getBoundingClientRect();
    // An input's scrollWidth ignores its placeholder, so the placeholder is measured in the input's font.
    const style = getComputedStyle(input);
    const context = document.createElement("canvas").getContext("2d")!;
    context.font = style.font;
    return {
      // The content box: the placeholder cannot draw into the input's own padding.
      // input.clientWidth excludes padding in Chromium 158 but includes it in older browsers.
      inputWidth: input.getBoundingClientRect().width - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth)
        - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      placeholderWidth: context.measureText(input.placeholder).width,
      searchOwnRow: search.bottom <= tabs.top || search.top >= tabs.bottom,
      // Every part of the bar is inside it. A touch target's hit area (`::after`) may reach into
      // the page gutter, so the parts are measured rather than the bar's scrollWidth.
      contained: [...toolbar.children].every((child) => {
        const box = child.getBoundingClientRect();
        const bar = toolbar.getBoundingClientRect();
        return box.left >= bar.left - 0.5 && box.right <= bar.right + 0.5;
      }),
    };
  });
}

test("Inbox rows name their pending request and F2 opens the session on it without approving", async ({ page }) => {
  await openHarness(page);
  const row = page.locator(".inbox-row-shell", { hasText: "Approval Session" });
  // No disclosure under the card (#896): the pill says what is pending, and F2 goes to it.
  await expect(row.locator(".attention-requests")).toHaveCount(0);
  await expect(row.locator(".status.t-warning")).toHaveAttribute("aria-label", "Status: Approval Required");
  await row.locator(".inbox-row").click();
  const grid = page.getByRole("grid", { name: "Sessions", exact: true });
  await grid.focus();
  await grid.press("F2");
  expect(harnessPath(page)).toMatch(/\/attention\/~[^/]+\?epoch=0$/);
  expect(await page.evaluate(() => window.__approveCalls)).toEqual([]);
});

test.describe("with a touch pointer", () => {
  // The 44px option height at phone width is a touch size, keyed to the pointer (#1799).
  test.use({ hasTouch: true });

  test("the header's view switch and Snoozed are touch-sized, and a phone has them as 44px items in the app bar's ⋯", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openHarness(page);
    await expect(page.getByRole("radio", { name: "List" })).toHaveText("List");
    const snoozed = page.getByRole("button", { name: "Snoozed, 1", exact: true });
    await expect(snoozed).toHaveAttribute("aria-pressed", "false");
    expect((await snoozed.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // On a phone the 48px app bar replaces the header and its tab row (#2211): View and Show are
    // radio items in its ⋯ sheet, 44px tall, and Snoozed carries its count.
    await page.setViewportSize({ width: 390, height: 844 });
    const bar = page.locator(".sessions-app-bar");
    await expect(bar).toBeVisible();
    await expect(page.locator(".page-tabs")).toHaveCount(0);
    await expect(page.getByRole("radiogroup", { name: "Sessions View" })).toHaveCount(0);
    await expect(snoozed).toHaveCount(0);
    await bar.getByRole("button", { name: "More Actions" }).click();
    const more = page.getByRole("menu", { name: "More Actions" });
    await expect(more).toBeVisible();
    // The sheet slides up (`sheet-open`), and a box read mid-slide goes through the transform in
    // float32, a hair off 44 (43.99993896484375 failed CI, #2822). At rest the items are exactly 44.
    await dialogMotionSettled(page);
    for (const name of ["List", "Board", "Active Sessions", "Snoozed Sessions, 1"]) {
      const item = more.getByRole("menuitemradio", { name, exact: true });
      await expect(item).toBeVisible();
      expect((await item.boundingBox())!.height, name).toBeGreaterThanOrEqual(44);
    }
    await expect(more.getByRole("menuitemradio", { name: "List", exact: true })).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await expect(more).toHaveCount(0);

    // A search field sharing a row of controls was left 97px and cut its placeholder to "Sear"
    // (#2082). Search mode gives it the bar's whole width beside Cancel.
    await bar.getByRole("button", { name: "Search Sessions" }).click();
    const geometry = await bar.evaluate((header) => {
      const input = header.querySelector<HTMLInputElement>(".inbox-search input")!;
      const style = getComputedStyle(input);
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = style.font;
      const row = header.querySelector(".page-header-row")!;
      const rowBox = row.getBoundingClientRect();
      return {
        inputWidth: input.getBoundingClientRect().width - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth)
          - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        placeholderWidth: context.measureText(input.placeholder).width,
        contained: [...row.children].every((child) => {
          const box = child.getBoundingClientRect();
          return box.left >= rowBox.left - 0.5 && box.right <= rowBox.right + 0.5;
        }),
      };
    });
    expect(geometry.inputWidth).toBeGreaterThanOrEqual(160);
    expect(geometry.inputWidth, "the whole placeholder shows").toBeGreaterThanOrEqual(geometry.placeholderWidth);
    expect(geometry.contained).toBe(true);
    await bar.getByRole("button", { name: "Cancel" }).click();
    const create = (await bar.getByRole("button", { name: "New Session", exact: true }).boundingBox())!;
    expect(create.width).toBeGreaterThanOrEqual(44);
    expect(create.height).toBeGreaterThanOrEqual(44);

    // One pixel past the phone breakpoint the tab row is the desktop row again, search beside the tabs.
    await page.setViewportSize({ width: 761, height: 844 });
    expect((await toolbarGeometry(page)).searchOwnRow).toBe(false);
  });
});

test("pending snooze excludes attention from Active across list, board, search, and counts", async ({ page }) => {
  await openHarness(page);
  const snoozed = page.getByRole("button", { name: "Snoozed, 1", exact: true });
  await expect(page.locator(".inbox-row-shell", { hasText: "Snoozed Session" })).toHaveCount(0);

  const search = page.locator(".inbox-search input");
  await search.fill("Snoozed Session");
  await expect(page.locator(".inbox-row-shell", { hasText: "Snoozed Session" })).toHaveCount(0);

  await snoozed.click();
  const row = page.locator(".inbox-row-shell", { hasText: "Snoozed Session" });
  await expect(row).toBeVisible();
  await expect(row.locator('[aria-label^="Status: Approval Required"]')).toBeVisible();
  // #2209: a snoozed row says when it returns in its time cell, behind an alarm clock.
  await expect(row.locator(".inbox-row-time.snoozed svg")).toBeVisible();
  await expect(snoozed).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("radio", { name: "Board" }).click();
  const card = page.locator(".board .card", { hasText: "Snoozed Session" });
  await expect(card).toBeVisible();
  await expect(card.getByRole("button", { name: "Approve" })).toBeVisible();
  // #2222: a card's time says when it returns, as the row's does.
  await expect(card.locator(".card-time.snoozed svg")).toBeVisible();
});

test("the Sessions list runs to its pane's lower edge with no footer or shortcut rail at any width (#2214)", async ({ page }) => {
  await openHarness(page);
  for (const width of [1280, 834, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator(".inbox-row-shell").first()).toBeVisible();
    await expect(page.locator(".inbox-activity-footer, .inbox-shortcut-rail")).toHaveCount(0);
    const gap = await page.locator(".inbox-list-pane").evaluate((pane) => {
      const list = pane.querySelector<HTMLElement>(".inbox-list")!.getBoundingClientRect();
      return pane.getBoundingClientRect().bottom - list.bottom;
    });
    expect(gap, `at ${width}px nothing sits under the list`).toBeLessThanOrEqual(1);
  }
  await chooseView(page, "Board");
  await expect(page.locator(".inbox-activity-footer, .inbox-shortcut-rail")).toHaveCount(0);
});

test("a returned session explains its snooze and offers state-aware actions", async ({ page }) => {
  await openHarness(page);
  const row = page.locator(".inbox-row-shell", { hasText: "Review Session" });
  // A fired reminder is the row's one status when nothing outranks it (#2209), its instant in the tooltip.
  const reminder = row.locator(".status[aria-label=\"Status: Returned from Snooze\"]");
  await expect(reminder).toHaveText("Returned from Snooze");
  await expect(reminder).toHaveAttribute("title", /Snooze ended/);
  await expect(reminder).not.toContainText("Overdue");

  await row.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Session Actions for Review Session" });
  await expect(menu.getByRole("menuitem", { name: "Snooze Again…" })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Dismiss Reminder" }).click();
  await expect(reminder).toHaveCount(0);
});

test("the toggle switches modes, the URL follows, and archived sessions never reach the board", async ({ page }) => {
  await openHarness(page);
  await expect(page.locator(".inbox-list")).toBeVisible();

  await page.getByRole("radiogroup", { name: "Sessions View" }).getByRole("radio", { name: /Board/ }).click();
  await expect(page.locator(".board-wrap")).toBeVisible();
  expect(harnessPath(page)).toBe("/board");
  await expect(page.locator(".board .card")).toHaveCount(4);
  await expect(page.locator(".board .card", { hasText: "Archived Session" })).toHaveCount(0);

  await page.getByRole("radiogroup", { name: "Sessions View" }).getByRole("radio", { name: /List/ }).click();
  await expect(page.locator(".inbox-list")).toBeVisible();
  expect(harnessPath(page)).toBe("/");
});

test("bare b toggles the mode and stays inert while typing in the shared search", async ({ page }) => {
  await openHarness(page);
  await page.keyboard.press("b");
  await expect(page.locator(".board-wrap")).toBeVisible();
  await page.keyboard.press("b");
  await expect(page.locator(".inbox-list")).toBeVisible();

  await page.keyboard.press("b");
  await expect(page.locator(".board-wrap")).toBeVisible();
  const search = page.locator(".inbox-search input");
  await search.focus();
  await page.keyboard.press("b");
  await expect(search).toHaveValue("b");
  // Nothing here matches "b", so No Matches stands in for the board (#2200); the mode is unchanged.
  await expect(page.getByRole("radiogroup", { name: "Sessions View" }).getByRole("radio", { name: /Board/ }))
    .toHaveAttribute("aria-checked", "true");
  expect(harnessPath(page)).toBe("/board");
  await expect(page.locator(".inbox-list")).toHaveCount(0);
});

test("a reload keeps board mode and activating the Sessions rail item reopens it", async ({ page }) => {
  await openHarness(page);
  await page.getByRole("radiogroup", { name: "Sessions View" }).getByRole("radio", { name: /Board/ }).click();
  await expect(page.locator(".board-wrap")).toBeVisible();

  await page.reload();
  await expect(page.locator(".board-wrap")).toBeVisible();

  await page.locator('.rail-destinations a[href="/projects"]').click();
  await expect(page.locator(".fixture-projects")).toBeVisible();
  await page.locator('.rail-destinations a[href="/"]').click();
  await expect(page.locator(".board-wrap")).toBeVisible();
  expect(harnessPath(page)).toBe("/board");
});

test("history back returns to the mode the session was opened from, in both directions", async ({ page }) => {
  await openHarness(page, "/board");
  await expect(page.locator(".board-wrap")).toBeVisible();
  await page.locator(".board .card-title", { hasText: "Running Session" }).click();
  await expect(page.locator(".inbox-view.expanded")).toBeVisible();
  await page.goBack();
  await expect(page.locator(".board-wrap")).toBeVisible();

  await page.getByRole("radiogroup", { name: "Sessions View" }).getByRole("radio", { name: /List/ }).click();
  await expect(page.locator(".inbox-list")).toBeVisible();
  const row = page.locator(".inbox-row", { hasText: "Queued Session" });
  await row.click();
  await page.keyboard.press("Enter");
  await expect(page.locator(".inbox-view.expanded")).toBeVisible();
  await page.goBack();
  await expect(page.locator(".inbox-list")).toBeVisible();
  await expect(page.locator(".board-wrap")).toHaveCount(0);
});

/**
 * Drag a card onto a column the way a person does (#2201): press, start the drag, wait for the
 * empty strips to open to full width, then aim at the column where it now is and release.
 * `locator.dragTo` measures its target before the drag starts, so it aims at a 40px strip that
 * opens under the pointer mid-gesture.
 */
async function dragCardToColumn(page: Page, card: Locator, column: Locator) {
  const from = (await card.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + 16);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 12, from.y + 28, { steps: 2 });
  await expect(page.locator(".board")).toHaveClass(/is-dragging/);
  await column.scrollIntoViewIfNeeded();
  const to = (await column.boundingBox())!;
  await page.mouse.move(to.x + to.width / 2, to.y + Math.min(to.height / 2, 120), { steps: 4 });
  await page.mouse.up();
}

test("dragging a card to another column persists the move", async ({ page }) => {
  await openHarness(page, "/board");
  const card = page.locator(".board .card", { hasText: "Running Session" });
  await expect(card).toBeVisible();
  // An empty column is a strip (#2201) and the whole column is the drop target.
  await dragCardToColumn(page, card, page.locator(".column.col-done"));

  await expect
    .poll(() => page.evaluate(() => window.__setColumnCalls))
    .toEqual([{ sessionId: "s-running", column: "done" }]);
  await expect(page.locator(".column.col-done .card", { hasText: "Running Session" })).toBeVisible();
  await expect(page.locator(".column.col-running .card")).toHaveCount(0);
});

/**
 * The long-press gesture in a REAL browser (#540): CDP touch injection exercises Chromium's own
 * touch → pointer → synthetic-click pipeline, which is exactly the gap where every one of the
 * gesture's review findings lived — DOM tests dispatch pointer events, but only the browser
 * decides what clicks and drags a held finger actually produces.
 */
import type { CDPSession, Locator } from "@playwright/test";

async function touchSession(page: Page): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page);
  // Without touch emulation Chromium swallows injected touch points instead of promoting them
  // to pointer events — the exact pipeline this spec exists to exercise.
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  return cdp;
}

async function centerOf(target: Locator): Promise<{ x: number; y: number }> {
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Hold until the press's OBSERVABLE effect (the menu) before releasing: the 500ms timer runs
 * in the renderer, and a fixed cross-process sleep races it under CI load. */
async function longPressUntilMenu(cdp: CDPSession, page: Page, point: { x: number; y: number }) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await page.locator('[role="menu"]').waitFor({ timeout: 5000 });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

async function tapAt(cdp: CDPSession, point: { x: number; y: number }) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("a held finger on a row opens its menu, selecting the row on desktop but never opening it", async ({ page }) => {
  await openHarness(page);
  const cdp = await touchSession(page);
  const selectedBefore = await page.locator('.inbox-row-shell[aria-selected="true"] .inbox-row-title').textContent();

  await longPressUntilMenu(cdp, page, await centerOf(page.locator(".inbox-row-shell", { hasText: "Queued Session" })));
  await expect(page.locator('[role="menu"]')).toHaveAttribute("aria-label", "Session Actions for Queued Session");
  await expect(page.locator(".inbox-view.expanded")).toHaveCount(0, "a press is not an open");
  expect(harnessPath(page)).toBe("/");
  // A desktop row's menu selects its row first (#2214), so the menu, the preview and the keys share it.
  expect(selectedBefore).not.toBe("Queued Session");
  await expect(page.locator('.inbox-row-shell[aria-selected="true"] .inbox-row-title')).toHaveText("Queued Session");

  // Dismissal on touch is a tap on the backdrop — which must NOT be swallowed by the grace
  // that protected the menu from its own opening click.
  await tapAt(cdp, { x: 20, y: 500 });
  await expect(page.locator('[role="menu"]')).toHaveCount(0);
  await tapAt(cdp, await centerOf(page.locator(".inbox-row-shell", { hasText: "Running Session" }).locator(".inbox-row-title")));
  await expect(page.locator('.inbox-row-shell[aria-selected="true"] .inbox-row-title'))
    .toHaveText("Running Session", "the previous press's grace must not swallow the tap");
});

/** A viewport resize can return before useIsMobile has committed the row variant. */
async function sessionRowLayoutSettled(page: Page, width: number) {
  await page.waitForFunction((mobile) => {
    const rows = [...document.querySelectorAll(".inbox-row-shell")];
    return rows.length > 0 && rows.every((row) => row.classList.contains("stacked") === mobile);
  }, width <= 760);
}

test("pin row measurements wait for the responsive row variant", async ({ page }) => {
  // Hold media delivery (snapshot and notifications) across the real viewport switch.
  await page.addInitScript(() => {
    const gate = { held: false };
    Object.assign(window, { __rowLayoutGate: gate });
    const hold = (event: Event) => { if (gate.held) event.stopImmediatePropagation(); };
    window.addEventListener("resize", hold, true);
    const matchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      const list = matchMedia(query);
      const initial = list.matches;
      const matches = Object.getOwnPropertyDescriptor(MediaQueryList.prototype, "matches")!.get!;
      // Other React updates may also read the external store while notifications are held.
      Object.defineProperty(list, "matches", { get: () => gate.held ? initial : matches.call(list) });
      list.addEventListener("change", hold, true);
      return list;
    };
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openHarness(page);
  await sessionRowLayoutSettled(page, 1280);
  const queued = page.locator(".inbox-row-shell", { hasText: "Queued Session" });
  await queued.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Pin Session", exact: true }).click();
  await page.evaluate(() => {
    (window as unknown as { __rowLayoutGate: { held: boolean } }).__rowLayoutGate.held = true;
  });
  await page.setViewportSize({ width: 390, height: 900 });
  const desktopHeight = await queued.locator(".inbox-row").evaluate((row) => row.getBoundingClientRect().height);
  let measured = false;
  const measurement = sessionRowLayoutSettled(page, 390).then(() => { measured = true; });
  // A rendering opportunity with notifications still held must not admit stale desktop rows.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(measured, "measurement must wait for the phone row commit").toBe(false);
  await page.evaluate(() => {
    (window as unknown as { __rowLayoutGate: { held: boolean } }).__rowLayoutGate.held = false;
    window.dispatchEvent(new Event("resize"));
  });
  await measurement;
  const phoneHeight = await queued.locator(".inbox-row").evaluate((row) => row.getBoundingClientRect().height);
  const peerHeight = await page.locator(".inbox-row-shell", { hasText: "Running Session" })
    .locator(".inbox-row").evaluate((row) => row.getBoundingClientRect().height);
  expect(Math.abs(desktopHeight - phoneHeight), "the held notification crossed row variants").toBeGreaterThan(0.5);
  expect(Math.abs(phoneHeight - peerHeight), "settled pinned and peer rows have the same height").toBeLessThanOrEqual(0.5);
  test.info().annotations.push({ type: "row heights", description: `${desktopHeight} -> ${phoneHeight}; peer ${peerHeight}` });
  await expect(page.locator(".inbox-row-shell:not(.stacked)")).toHaveCount(0);
});

test("pin indicators keep their shape and card geometry across viewports, densities, and palettes", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openHarness(page);
  const queued = page.locator(".inbox-row-shell", { hasText: "Queued Session" });
  await queued.click({ button: "right" });
  await page.getByRole("menu", { name: "Session Actions for Queued Session" })
    .getByRole("menuitem", { name: "Pin Session" }).click();

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await sessionRowLayoutSettled(page, width);
    for (const density of ["compact", "comfortable"] as const) {
      for (const theme of ["dark", "light"] as const) {
        for (const scheme of ["wollipog", "github", "one-dark", "dracula", "monokai"] as const) {
          await page.evaluate(({ density, theme, scheme }) => {
            if (density === "comfortable") document.documentElement.dataset.density = density;
            else delete document.documentElement.dataset.density;
            document.documentElement.dataset.theme = theme;
            if (scheme === "wollipog") delete document.documentElement.dataset.scheme;
            else document.documentElement.dataset.scheme = scheme;
          }, { density, theme, scheme });
          const geometry = await queued.evaluate((shell) => {
            const row = shell.querySelector<HTMLElement>(".inbox-row")!;
            const pin = shell.querySelector<HTMLElement>('[aria-label="Pinned Session"]')!;
            const icon = pin.querySelector<SVGElement>("svg")!;
            const pinBox = pin.getBoundingClientRect();
            const iconBox = icon.getBoundingClientRect();
            const siblings = [...pin.parentElement!.children]
              .filter((node) => node !== pin)
              .map((node) => node.getBoundingClientRect());
            return {
              rowHeight: row.getBoundingClientRect().height,
              pinWidth: pinBox.width,
              pinHeight: pinBox.height,
              iconWidth: iconBox.width,
              iconHeight: iconBox.height,
              overlapsSignal: siblings.some((box) => pinBox.left < box.right && pinBox.right > box.left),
            };
          });
          const peerHeight = await page.locator(".inbox-row-shell", { hasText: "Running Session" })
            .locator(".inbox-row").evaluate((row) => row.getBoundingClientRect().height);
          const context = `${width}/${density}/${scheme}/${theme}`;
          expect(geometry.pinWidth, context).toBe(18);
          expect(geometry.pinHeight, context).toBe(18);
          expect(geometry.iconWidth, context).toBe(14);
          expect(geometry.iconHeight, context).toBe(14);
          expect(geometry.overlapsSignal, context).toBe(false);
          expect(Math.abs(geometry.rowHeight - peerHeight), `${context}: pin does not change row height`).toBeLessThanOrEqual(0.5);
        }
      }
    }
  }

  await chooseView(page, "Board");
  // A phone Board shows one column at a time (#2216).
  await page.getByRole("tab", { name: /^Queued, / }).click();
  const card = page.locator(".board .card", { hasText: "Queued Session" });
  await expect(card.getByLabel("Pinned Session")).toBeVisible();
  const cardHeight = await card.evaluate((node) => node.getBoundingClientRect().height);
  await page.getByRole("tab", { name: /^Running, / }).click();
  const peerCardHeight = await page.locator(".board .card", { hasText: "Running Session" })
    .evaluate((node) => node.getBoundingClientRect().height);
  expect(Math.abs(cardHeight - peerCardHeight), "the Board badge does not change card height").toBeLessThanOrEqual(0.5);
  await page.screenshot({ path: test.info().outputPath("pin-indicators-board.png"), fullPage: true });
});

test("a held finger over a card's approval button opens the menu and never approves", async ({ page }) => {
  await openHarness(page, "/board");
  const cdp = await touchSession(page);
  const allow = page.locator(".card-request button", { hasText: "Approve" });
  await expect(allow).toBeVisible();

  await longPressUntilMenu(cdp, page, await centerOf(allow));
  await expect(page.locator('[role="menu"]')).toHaveAttribute("aria-label", "Session Actions for Approval Session");
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__approveCalls)).toEqual([]);
  await expect(page.locator(".inbox-view.expanded")).toHaveCount(0, "and does not open the session either");
  await page.keyboard.press("Escape");
});

test("long-pressed rows and cards pin their target, persist the state, and expose Unpin Session", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await openHarness(page);
  let cdp = await touchSession(page);
  const runningRow = page.locator(".inbox-row-shell", { hasText: "Running Session" });

  await longPressUntilMenu(cdp, page, await centerOf(runningRow));
  let menu = page.getByRole("menu", { name: "Session Actions for Running Session" });
  const pinRow = menu.getByRole("menuitem", { name: "Pin Session" });
  await expect(pinRow).toBeVisible();
  // At 390px the menu is a bottom sheet that slides up; measure its resting position, not a frame.
  await dialogMotionSettled(page);
  const menuBox = (await menu.boundingBox())!;
  expect(menuBox.y).toBeGreaterThanOrEqual(0);
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(640);
  await pinRow.click();
  await expect(menu).toHaveCount(0, "the action dismisses the touch menu");
  await expect(runningRow.getByLabel("Pinned Session")).toBeVisible();
  await expect(runningRow.getByLabel("Pinned Session")).toHaveAttribute("title", "Pinned Session");
  await expect(page.locator('.inbox-row-shell[aria-rowindex="1"] .inbox-row-title')).toHaveText("Running Session",
    "the exact long-pressed row leads the list above human input and the returned reminder");
  await expect(page.locator('.inbox-row-shell[aria-rowindex="2"] .inbox-row-title')).toHaveText("Approval Session");
  await expect(page.locator('.inbox-row-shell[aria-rowindex="3"] .inbox-row-title')).toHaveText("Review Session");
  expect(harnessPath(page)).toBe("/");
  await expect(page.locator(".inbox-view.expanded")).toHaveCount(0);

  await page.reload();
  await expect(page.locator(SESSIONS_HEADER)).toBeVisible();
  const persistedRunningRow = page.locator(".inbox-row-shell", { hasText: "Running Session" });
  await expect(persistedRunningRow.getByLabel("Pinned Session")).toBeVisible();
  await expect(page.locator('.inbox-row-shell[aria-rowindex="1"] .inbox-row-title')).toHaveText("Running Session",
    "the persisted pin still leads the list after reloading");
  await persistedRunningRow.click({ button: "right" });
  menu = page.getByRole("menu", { name: "Session Actions for Running Session" });
  await expect(menu.getByRole("menuitem", { name: "Unpin Session" })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Unpin Session" }).click();
  await expect(persistedRunningRow.getByLabel("Pinned Session")).toHaveCount(0);
  await expect(page.locator('.inbox-row-shell[aria-rowindex="1"] .inbox-row-title')).toHaveText("Approval Session");
  await expect(page.locator('.inbox-row-shell[aria-rowindex="2"] .inbox-row-title')).toHaveText("Review Session");
  await expect(page.locator('.inbox-row-shell[aria-rowindex="3"] .inbox-row-title')).toHaveText("Queued Session",
    "unpinning restores the Working group's deterministic order without displacing input");

  await chooseView(page, "Board");
  // The phone Board opens on Needs Input and shows one column at a time (#2216).
  await page.getByRole("tab", { name: /^Running, / }).click();
  cdp = await touchSession(page);
  const running = page.locator(".board .card", { hasText: "Running Session" });
  await longPressUntilMenu(cdp, page, await centerOf(running));
  menu = page.getByRole("menu", { name: "Session Actions for Running Session" });
  await menu.getByRole("menuitem", { name: "Pin Session" }).click();
  await expect(menu).toHaveCount(0);
  await expect(running.getByLabel("Pinned Session")).toBeVisible();
  expect(harnessPath(page)).toBe("/board");
  await expect(page.locator(".inbox-view.expanded")).toHaveCount(0);

  await page.reload();
  await expect(page.locator(".board-wrap")).toBeVisible();
  await page.getByRole("tab", { name: /^Running, / }).click();
  const persistedRunning = page.locator(".board .card", { hasText: "Running Session" });
  await expect(persistedRunning.getByLabel("Pinned Session")).toBeVisible();
  await persistedRunning.click({ button: "right" });
  await expect(page.getByRole("menu", { name: "Session Actions for Running Session" })
    .getByRole("menuitem", { name: "Unpin Session" })).toBeVisible();
});

test("touch scrolling through the list never conjures a menu", async ({ page }) => {
  await openHarness(page);
  const cdp = await touchSession(page);
  const start = await centerOf(page.locator(".inbox-row-shell", { hasText: "Review Session" }));
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
  for (const dy of [15, 35, 60]) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: start.x, y: start.y - dy }] });
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  await new Promise((resolve) => setTimeout(resolve, 650));
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(page.locator('[role="menu"]')).toHaveCount(0,
    "movement past the slop is scrolling, not a menu request");
});

test("a drag begun from a card stands the pending press down", async ({ page }) => {
  await openHarness(page, "/board");
  const cdp = await touchSession(page);
  const card = page.locator(".board .card", { hasText: "Running Session" });
  const point = await centerOf(card);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  // Some platforms promote a held touch on a draggable straight into a drag; the press must
  // yield the moment the drag begins, whatever initiated it.
  await card.evaluate((element) => element.dispatchEvent(
    new DragEvent("dragstart", { bubbles: true, dataTransfer: new DataTransfer() }),
  ));
  await new Promise((resolve) => setTimeout(resolve, 700));
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(page.locator('[role="menu"]')).toHaveCount(0, "the drag owns the gesture");
});

test.describe("on a touch tablet at 834×1112 (#2214)", () => {
  test.use({ viewport: { width: 834, height: 1112 }, hasTouch: true });

  test("the selected session's request decisions are fully visible in the preview without scrolling", async ({ page }) => {
    await openHarness(page);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await page.locator(".inbox-row", { hasText: "Approval Session" }).click();
    const preview = page.locator(".inbox-preview-pane");
    await expect(preview.locator(".session-preview-bar")).toContainText("Approval Session");
    // The request card at the top of the preview (#2210) holds the decisions that left the rail:
    // its primary and the ⋯ with every other choice, all wholly on screen without scrolling.
    const foot = preview.locator(".request-card-foot");
    await expect(foot.getByRole("button", { name: /^Allow/u })).toBeVisible();
    const controls = await foot.getByRole("button").evaluateAll((buttons) => buttons.map((element) => {
      const box = element.getBoundingClientRect();
      const pane = element.closest(".inbox-preview-pane")!.getBoundingClientRect();
      return {
        name: element.getAttribute("aria-label") ?? element.textContent,
        inside: box.top >= pane.top && box.bottom <= pane.bottom && box.bottom <= window.innerHeight,
      };
    }));
    expect(controls.length, JSON.stringify(controls)).toBeGreaterThanOrEqual(2);
    for (const control of controls) expect(control.inside, `${control.name} sits wholly on screen`).toBe(true);
    expect(await preview.locator(".detail-scroll").evaluate((element) => element.scrollTop)).toBe(0);
    // Each row shows only its ⋯ on touch, at least 44px, and no rail or footer takes the list's height.
    const shell = page.locator(".inbox-row-shell", { hasText: "Approval Session" });
    const more = shell.locator(".inbox-row-more");
    await expect(more).toBeVisible();
    const size = await more.evaluate((element) => element.getBoundingClientRect());
    expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(44);
    await expect(shell.locator(".inbox-row-action:not(.inbox-row-more)")).toHaveCount(2);
    for (const hidden of await shell.locator(".inbox-row-action:not(.inbox-row-more)").all()) await expect(hidden).toBeHidden();
    await expect(page.locator(".inbox-activity-footer, .inbox-shortcut-rail")).toHaveCount(0);
  });
});

test.describe("with a mouse at 1440×900 (#2214)", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("hovering a row shows Snooze, Archive and ⋯ without hiding its status or time", async ({ page }) => {
    await openHarness(page);
    const row = page.locator(".inbox-row-shell", { hasText: "Review Session" });
    const actions = row.locator(".inbox-row-actions");
    await expect(actions).toBeHidden();
    await row.hover();
    await expect(actions).toBeVisible();
    const names = await actions.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));
    expect(names[0]).toBe("Snooze");
    expect(names[1]).toMatch(/^(Archive|Archive and Stop…|Retry Stop…)$/u);
    expect(names[2]).toBe("More Actions");
    const overlap = await row.evaluate((shell) => {
      const actionsBox = shell.querySelector(".inbox-row-actions")!.getBoundingClientRect();
      const covered = (selector: string) => {
        const element = shell.querySelector(selector);
        if (!element) return null;
        const box = element.getBoundingClientRect();
        return box.right > actionsBox.left && box.left < actionsBox.right && box.bottom > actionsBox.top && box.top < actionsBox.bottom;
      };
      return { status: covered(".inbox-row-status-line .row-status"), time: covered(".inbox-row-time") };
    });
    expect(overlap).toEqual({ status: false, time: false });
  });
});

/** The cards scenario (#2222): one card of every kind, on the Board. */
async function openCards(page: Page) {
  await page.goto(`${PAGE}?cards&path=${encodeURIComponent("/board")}`);
  await expect(page.locator(".board .card")).toHaveCount(15);
}

/** Each card's measured anatomy: line counts, wrapping buttons, and its transform. */
function cardGeometry(page: Page) {
  return page.locator(".board").evaluate((board) => [...board.querySelectorAll<HTMLElement>(".card")].map((card) => {
    const lines = (selector: string) => {
      const element = card.querySelector<HTMLElement>(selector);
      if (!element) return null;
      return Math.round(element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight));
    };
    return {
      id: card.dataset.sessionId!,
      titleLines: lines(".card-title"),
      hasPreview: card.querySelector(".card-preview") !== null,
      wrappedButtons: [...card.querySelectorAll<HTMLElement>(".card-request .btn")]
        .filter((button) => button.scrollWidth > button.clientWidth + 0.5 || button.getBoundingClientRect().height > parseFloat(getComputedStyle(button).height) + 0.5)
        .map((button) => button.textContent),
      badgeClipped: [...card.querySelectorAll<HTMLElement>(".card-status .status")]
        .some((badge) => badge.scrollWidth > badge.clientWidth + 0.5),
      transform: getComputedStyle(card).transform,
    };
  }));
}

/**
 * Every card's status line, measured: the badge never clips; a parent shows its chip and no strip; the
 * chip's words either fit whole or the chip is dots-only; and signals wrap to additional lines
 * rather than squeezing lifecycle or secondary labels.
 */
async function expectWholeStatusLines(page: Page) {
  const lines = await page.locator(".board").evaluate((board) => [...board.querySelectorAll<HTMLElement>(".card")].map((card) => {
    const line = card.querySelector<HTMLElement>(".card-status")!.getBoundingClientRect();
    const badges = [...card.querySelectorAll<HTMLElement>(".card-status .status")];
    const strip = card.querySelector<HTMLElement>(".card-status .activity-strip");
    const chip = card.querySelector<HTMLElement>(".card-status .inbox-thread-family");
    const words = chip?.querySelector<HTMLElement>(".inbox-thread-family-text");
    const stripBox = strip?.getBoundingClientRect();
    const wordsBox = words?.getBoundingClientRect();
    return {
      id: card.dataset.sessionId!,
      parent: card.dataset.sessionId === "s-parent",
      hasBadge: badges.length > 0,
      badgeClipped: badges.some((badge) => badge.scrollWidth > badge.clientWidth + 0.5
        || badge.getBoundingClientRect().right > line.right + 0.5
        || badge.getBoundingClientRect().bottom > line.bottom + 0.5),
      hasStrip: Boolean(strip),
      // Every shown signal fits its line, including wrapped lines.
      stripPlacement: !stripBox ? "none" : stripBox.top >= line.bottom - 0.5 ? "wrapped"
        : stripBox.right <= line.right + 0.5 ? "whole" : "squeezed",
      hasChip: Boolean(chip),
      chipDotsOnly: chip?.classList.contains("dots-only") ?? false,
      chipName: chip?.getAttribute("aria-label") ?? null,
      chipWordsWhole: !words || !wordsBox ? null
        : words.scrollWidth <= words.clientWidth + 0.5 && wordsBox.right <= line.right + 0.5 && wordsBox.top < line.bottom,
    };
  }));
  for (const line of lines) {
    expect(line.badgeClipped, `${line.id}'s badge reads whole`).toBe(false);
    expect(line.stripPlacement, `${line.id}'s strip never squeezes the badge`).not.toBe("squeezed");
    if (!line.hasChip) continue;
    expect(line.chipName, `${line.id}'s chip is named by its whole rollup`).toBe(
      line.id === "s-parent" ? "4 Children · 1 Awaiting Input · 1 Working" : "4 Children · 1 Awaiting Input");
    if (!line.chipDotsOnly) expect(line.chipWordsWhole, `${line.id}'s chip words are whole when shown`).toBe(true);
  }
  const parent = lines.find((line) => line.parent)!;
  expect({ chip: parent.hasChip, strip: parent.hasStrip }, "a parent card shows its chip in place of the strip")
    .toEqual({ chip: true, strip: false });
  return lines;
}

test.describe("Board cards at 1440×900 (#2222)", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("every card has one anatomy: a two-line title, no transcript preview, and no lift on hover", async ({ page }) => {
    await openCards(page);
    const before = await cardGeometry(page);
    for (const card of before) {
      expect(card.titleLines, `${card.id}'s title`).toBeLessThanOrEqual(2);
      expect(card.hasPreview, `${card.id} shows no transcript preview (#3175)`).toBe(false);
      expect(card.transform).toBe("none");
      expect(card.badgeClipped, `${card.id}'s badge reads whole beside the strip and the family chip`).toBe(false);
    }
    expect(before.find((card) => card.id === "s-idle")!.titleLines, "a long title clamps at two lines").toBe(2);
    await expectWholeStatusLines(page);

    const idle = page.locator('.board .card[data-session-id="s-idle"]');
    // Line 1 is drawn first, and its time stacks above the stretched open button, so its tooltip shows.
    expect(await idle.evaluate((card) => {
      const head = card.querySelector(".card-head")!.getBoundingClientRect();
      const title = card.querySelector(".card-title")!.getBoundingClientRect();
      const time = card.querySelector(".card-time")!;
      const box = time.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return { headFirst: head.bottom <= title.top + 0.5, timeOnTop: hit !== null && time.contains(hit) };
    })).toEqual({ headFirst: true, timeOnTop: true });
    const box = await idle.boundingBox();
    const more = idle.getByRole("button", { name: "More Actions" });
    expect(await more.evaluate((button) => getComputedStyle(button).opacity)).toBe("0");
    await idle.hover();
    await expect.poll(() => more.evaluate((button) => getComputedStyle(button).opacity)).toBe("1");
    expect(await idle.evaluate((card) => getComputedStyle(card).transform), "hovering moves nothing").toBe("none");
    expect(await idle.boundingBox()).toEqual(box);

    // Titles and status labels may wrap; the rest of a request-free card keeps the same anatomy.
    const heights = await page.locator(".column.col-running .card").evaluateAll((cards) => cards.map((card) =>
      Math.round(card.getBoundingClientRect().height - card.querySelector(".card-title")!.getBoundingClientRect().height
        - card.querySelector(".card-status")!.getBoundingClientRect().height)));
    expect(new Set(heights).size, `running column heights without titles or status labels ${heights.join(", ")}`).toBe(1);
  });

  test("a permission card shows exactly Approve and Deny at equal width, and Approve answers the request", async ({ page }) => {
    await openCards(page);
    const card = page.locator('.board .card[data-session-id="s-permission"]');
    const buttons = card.locator(".card-request .btn");
    await expect(buttons).toHaveText(["Approve", "Deny"]);
    const widths = await buttons.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().width));
    expect(Math.abs(widths[0]! - widths[1]!)).toBeLessThanOrEqual(0.5);
    expect(await buttons.first().evaluate((button) => button.getBoundingClientRect().height)).toBe(28);
    await card.getByRole("button", { name: "Approve" }).click();
    await expect.poll(() => page.evaluate(() => window.__approveCalls)).toEqual(["s-permission"]);
    await expect(page.locator(".inbox-view.expanded")).toHaveCount(0, "deciding does not open the session");
  });

  test("persistent-only permission choices explain their scope and open in Session without approving", async ({ page }) => {
    await openCards(page);
    await page.evaluate(() => window.__updateSession("s-permission", {
      pendingApproval: {
        requestId: "req-persistent",
        kind: "permission",
        title: "Allow future test runs?",
        options: [
          { optionId: "always", name: "Always Allow", kind: "allow_always" },
          { optionId: "never", name: "Always Reject", kind: "reject_always" },
        ],
      },
    }));
    const card = page.locator('.board .card[data-session-id="s-permission"]');
    await expect(card.locator(".card-request .btn")).toHaveText(["Answer in Session"]);
    await expect(card.locator(".card-request")).toContainText("These choices apply to future requests.");
    await card.getByRole("button", { name: "Answer in Session", exact: true }).click();
    await expect.poll(() => harnessPath(page)).toBe(viewPath({ name: "session", id: "s-permission" }));
    expect(await page.evaluate(() => window.__approveCalls)).toEqual([]);
  });

  test("at a 230px column no card button wraps, and Sign In lists each method then Cancel Sign-In", async ({ page }) => {
    await openCards(page);
    await page.addStyleTag({ content: ".board .column:not(.is-empty) { flex: 0 0 230px; min-width: 230px; max-width: 230px; }" });
    expect(await page.locator(".column.col-input_required").evaluate((column) => column.getBoundingClientRect().width)).toBe(230);
    for (const card of await cardGeometry(page)) expect(card.wrappedButtons, `${card.id}'s buttons`).toEqual([]);
    const narrow = await expectWholeStatusLines(page);
    expect(narrow.find((line) => line.parent)!.chipDotsOnly, "a 230px parent card keeps only the chip's dots").toBe(true);
    // An idle parent surfaces its child's input request. Beside that badge, the chip keeps its
    // dots rather than ellipsizing the rollup and calling that a fit, and retains its whole name.
    const idleParent = narrow.find((line) => line.id === "s-idle-parent")!;
    const idleParentBadges = page.locator('.board .card[data-session-id="s-idle-parent"] .status');
    await expect(idleParentBadges).toHaveCount(2);
    await expect(idleParentBadges.nth(0)).toHaveAccessibleName("Status: Awaiting Prompt");
    await expect(idleParentBadges.nth(1)).toHaveAccessibleName("Status: Needs Your Input");
    expect({ badge: idleParent.hasBadge, dotsOnly: idleParent.chipDotsOnly, name: idleParent.chipName },
      "a 230px parent card keeps the child input badge and the chip's dots")
      .toEqual({ badge: true, dotsOnly: true, name: "4 Children · 1 Awaiting Input" });
    // Nothing on a card's status line crosses the card's edge.
    const overflowing = await page.locator(".board .card").evaluateAll((cards) => cards.filter((card) => {
      const edge = card.getBoundingClientRect().right;
      return [...card.querySelectorAll(".card-status > *")].some((part) => part.getBoundingClientRect().right > edge + 0.5);
    }).map((card) => (card as HTMLElement).dataset.sessionId));
    expect(overflowing).toEqual([]);

    const signIn = page.locator('.board .card[data-session-id="s-sign-in"]').getByRole("button", { name: "Sign In" });
    await expect(page.locator('.board .card[data-session-id="s-sign-in"] .card-request .btn')).toHaveCount(1);
    await signIn.click();
    const menu = page.getByRole("menu", { name: "Sign In" });
    await expect(menu.getByRole("menuitem")).toHaveCount(3);
    await expect(menu.locator(".menu-text")).toHaveText(["OpenCode Zen", "GitHub Copilot", "Cancel Sign-In"]);
    await expect(menu.locator(".menu-desc")).toHaveText([
      "Sign in at opencode.ai in a browser, then return here.",
      "Use a GitHub Copilot subscription through a device code.",
    ]);
    await expect(menu.getByRole("menuitem").last()).toHaveClass(/danger/u);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(signIn).toBeFocused();
  });
});

test.describe("Board cards in wide columns (#2222)", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("a parent card's chip shows its whole rollup when the card has room", async ({ page }) => {
    await openCards(page);
    await page.addStyleTag({ content: ".board .column:not(.is-empty) { flex: 0 0 640px; min-width: 640px; max-width: 640px; }" });
    await expect(page.locator('.board .card[data-session-id="s-parent"] .inbox-thread-family')).not.toHaveClass(/dots-only/u);
    const wide = await expectWholeStatusLines(page);
    expect(wide.find((line) => line.parent)!.chipWordsWhole).toBe(true);
    // And it falls back to its dots when the column narrows again.
    await page.addStyleTag({ content: ".board .column:not(.is-empty) { flex: 0 0 230px; min-width: 230px; max-width: 230px; }" });
    await expect(page.locator('.board .card[data-session-id="s-parent"] .inbox-thread-family')).toHaveClass(/dots-only/u);
  });

  test("the chip measures its whole words, even with the line to itself, and again when its neighbour grows", async ({ page }) => {
    await openCards(page);
    const chip = page.locator('.board .card[data-session-id="s-parent"] .inbox-thread-family');
    const narrow = await page.addStyleTag({ content: ".board .column:not(.is-empty) { flex: 0 0 230px; min-width: 230px; max-width: 230px; }" });
    // A parent without a badge (an idle one) has the whole line, which still cannot hold the rollup:
    // the chip is measured uncapped, so it does not ellipsize its words and call that a fit.
    const noBadge = await page.addStyleTag({ content: '.card[data-session-id="s-parent"] .card-status > .row-status { display: none; }' });
    await expect(chip).toHaveClass(/dots-only/u);
    await expectWholeStatusLines(page);
    await noBadge.evaluate((style) => style.remove());
    await narrow.evaluate((style) => style.remove());

    await page.addStyleTag({ content: ".board .column:not(.is-empty) { flex: 0 0 640px; min-width: 640px; max-width: 640px; }" });
    await expect(chip).not.toHaveClass(/dots-only/u);
    // What sits beside the chip grows (a "+1" joining the badge) while the line keeps its size.
    const wider = await page.addStyleTag({ content: '.card[data-session-id="s-parent"] .card-status > .row-status { padding-right: 300px; }' });
    await expect(chip).toHaveClass(/dots-only/u);
    await wider.evaluate((style) => style.remove());
    await expect(chip).not.toHaveClass(/dots-only/u);
    await expectWholeStatusLines(page);
  });
});

test.describe("Board cards on an 834px touch tablet (#2222)", () => {
  test.use({ viewport: { width: 834, height: 1112 }, hasTouch: true, isMobile: true });

  test("Approve and Deny have 44px hit areas and ⋯ is always visible", async ({ page }) => {
    await openCards(page);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const card = page.locator('.board .card[data-session-id="s-permission"]');
    await card.scrollIntoViewIfNeeded();
    const targets = await card.locator(".card-request .btn").evaluateAll((buttons) => buttons.map((button) => {
      const box = button.getBoundingClientRect();
      const hit = getComputedStyle(button, "::after");
      return {
        height: box.height,
        hitHeight: box.height - parseFloat(hit.top) - parseFloat(hit.bottom),
        hitWidth: box.width - parseFloat(hit.left) - parseFloat(hit.right),
      };
    }));
    expect(targets).toHaveLength(2);
    for (const target of targets) {
      expect(target.height).toBe(36);
      expect(target.hitHeight).toBeGreaterThanOrEqual(44);
      expect(target.hitWidth).toBeGreaterThanOrEqual(44);
    }
    await expectWholeStatusLines(page);
    for (const more of await page.locator(".board .card .card-more").all()) {
      expect(await more.evaluate((button) => getComputedStyle(button).opacity)).toBe("1");
    }
  });
});

test("an Orchestrator card's type mark stacks above the stretched click, so a hover reaches its tooltip (#4076)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openCards(page);
  const mark = page.locator('.board .card[data-session-id="s-parent"] .card-open > .session-type-icon');
  await expect(mark).toHaveAttribute("title", "Orchestrator Session");
  expect(await mark.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), "the pointer over the mark reaches the mark").toBe(true);
  // The card's padding, and its title text beside the mark, are still the one stretched click.
  const card = page.locator('.board .card[data-session-id="s-parent"]');
  expect(await card.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const title = node.querySelector(".card-open")!.getBoundingClientRect();
    return [document.elementFromPoint(box.left + 4, box.bottom - 4), document.elementFromPoint(title.left + 60, title.top + 10)]
      .map((hit) => hit?.classList.contains("card-open") ?? false);
  }), "padding and title text open the card").toEqual([true, true]);
});
