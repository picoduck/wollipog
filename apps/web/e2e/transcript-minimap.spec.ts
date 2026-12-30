import { expect, test, type Page } from "@playwright/test";
import {
  expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTouchTargets, expectWithinWidth,
} from "./layout-invariants.js";

const EVENTS_PER_TURN = 12;
const promptSeq = (turn: number) => (turn - 1) * EVENTS_PER_TURN + 1;

async function open(page: Page, query = "", size = { width: 1440, height: 900 }) {
  await page.setViewportSize(size);
  await page.goto(`/transcript-minimap-e2e.html${query}`);
  await expect(page.locator('[data-virtual-kind="timeline"][data-virtual-measurements="ready"]')).toBeVisible();
}
const rail = (page: Page) => page.locator(".transcript-minimap");
const reader = (page: Page) => page.locator(".detail-scroll");
const row = (page: Page, turn: number) => page.locator(`[data-virtual-key="item:user_message:${promptSeq(turn)}"]`);

/** Where on the rail a message's mark is. */
async function markPoint(page: Page, turn: number, turns: number) {
  const track = (await page.locator(".transcript-minimap-track").boundingBox())!;
  return { x: track.x + 14, y: track.y + ((turn - 1) / (turns - 1)) * track.height };
}
async function clickMark(page: Page, turn: number, turns: number) {
  const point = await markPoint(page, turn, turns);
  await page.mouse.click(point.x, point.y);
}
/** Waits until a row has stopped moving, and returns its top within the reader. */
async function settledTop(page: Page, turn: number) {
  let previous = Number.NaN;
  await expect.poll(async () => {
    const [box, frame] = [await row(page, turn).boundingBox(), (await reader(page).boundingBox())!];
    const top = box ? box.y - frame.y : Number.NaN;
    const still = top === previous;
    previous = top;
    return still;
  }, { intervals: [100] }).toBe(true);
  return previous;
}

test("the rail stays in the empty gutter, and is hidden where there is none", async ({ page }) => {
  await open(page);
  await expect(rail(page)).toBeVisible();
  for (const width of [1440, 972]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(rail(page)).toBeVisible();
    const edges = await page.evaluate(() => {
      const right = document.querySelector(".transcript-minimap")!.getBoundingClientRect().right;
      const rows = [...document.querySelectorAll("[data-virtual-row]")].map((element) => element.getBoundingClientRect().left);
      return { right, left: Math.min(...rows) };
    });
    expect(edges.right).toBeLessThanOrEqual(edges.left);
  }
  await page.setViewportSize({ width: 971, height: 900 });
  await expect(rail(page)).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(rail(page)).toHaveCount(0);
});

test("a preview moves no row and stays whole at both ends of the rail", async ({ page }) => {
  await open(page);
  const tops = () => page.evaluate(() => [...document.querySelectorAll("[data-virtual-row]")]
    .map((element) => element.getBoundingClientRect().top));
  await page.waitForTimeout(300);
  const before = await tops();
  for (const turn of [1, 30, 60]) {
    const point = await markPoint(page, turn, 60);
    await page.mouse.move(point.x, point.y);
    const card = page.locator(".transcript-minimap-card");
    await expect(card.locator(".transcript-minimap-prompt")).toContainText(`(${turn})`);
    await expect(card.locator(".transcript-minimap-reply")).not.toBeEmpty();
    const [box, frame] = [(await card.boundingBox())!, (await page.locator(".detail-reader").boundingBox())!];
    expect(box.y).toBeGreaterThanOrEqual(frame.y);
    expect(box.y + box.height).toBeLessThanOrEqual(frame.y + frame.height);
  }
  expect(await tops()).toEqual(before);
});

test("choosing a loaded or an unloaded message puts it in the upper third, and live replies leave it there", async ({ page }) => {
  await open(page);
  const height = (await reader(page).boundingBox())!.height;
  for (const turn of [58, 7]) {
    await clickMark(page, turn, 60);
    await expect(row(page, turn)).toBeVisible();
    const top = await settledTop(page, turn);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThan(height / 2);
    await page.evaluate(() => window.minimapFixture.stream(5));
    await page.waitForTimeout(150);
    expect(Math.abs(await settledTop(page, turn) - top)).toBeLessThanOrEqual(1);
    await expect(reader(page)).toHaveAttribute("data-follow-tail-state", "paused");
  }
  const reads = await page.evaluate(() => window.minimapFixture.reads);
  expect(reads.filter((read) => read.startsWith("turn"))).toEqual([`turn ${promptSeq(7)}`]);
  expect(reads.filter((read) => read.startsWith("before"))).toEqual([]);
  await expect(page.locator(".transcript-minimap-mark[data-in-view]").first()).toBeAttached();
});

test("reading down from a message continues to the latest one, and Jump to Latest returns at once", async ({ page }) => {
  await open(page);
  await clickMark(page, 20, 60);
  await expect(row(page, 20)).toBeVisible();
  await settledTop(page, 20);
  const box = (await reader(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // The window holds turns 20 to 36; the rest arrives while the reader wheels down.
  // A delayed render can skip turn 45 entirely, so accept any mounted turn at or beyond it.
  let wheelFrom: { top: number; height: number } | null = null;
  await expect.poll(async () => {
    // Do not pile up wheel input while scroll delivery or virtual rendering is behind.
    const caughtUp = await reader(page).evaluate((element, previous) => {
      if (previous === null) return true;
      const frame = element.getBoundingClientRect();
      const middle = frame.top + element.clientHeight / 2;
      // A wheel at the loaded end can be a no-op; a new history page lets it continue.
      const advanced = element.scrollTop > previous.top || element.scrollHeight > previous.height;
      return advanced && [...element.querySelectorAll("[data-virtual-row]")].some((row) => {
        const box = row.getBoundingClientRect();
        return box.top <= middle && box.bottom >= middle;
      });
    }, wheelFrom);
    if (!caughtUp) return 0;
    const latest = await page.locator('[data-virtual-key^="item:user_message:"]').evaluateAll((rows) =>
      Math.max(0, ...rows.map((element) => Number(element.getAttribute("data-virtual-key")!.split(":").at(-1)))));
    if (latest < promptSeq(45)) {
      wheelFrom = await reader(page).evaluate((element) => ({ top: element.scrollTop, height: element.scrollHeight }));
      await page.mouse.wheel(0, 2_500);
    }
    return latest;
  }, { intervals: [60], timeout: 20_000 }).toBeGreaterThanOrEqual(promptSeq(45));
  await expect(reader(page)).toHaveAttribute("data-follow-tail-state", "paused");
  expect((await page.evaluate(() => window.minimapFixture.reads)).some((read) => read.startsWith("after "))).toBe(true);
  // From the middle of older rows, to rows that share none with them: earlier ones, then ones that
  // reach the latest message.
  for (const turn of [5, 48]) {
    await clickMark(page, turn, 60);
    await expect(row(page, turn)).toBeInViewport();
    await settledTop(page, turn);
    await expect(row(page, turn)).toBeInViewport();
    await expect(reader(page)).toHaveAttribute("data-follow-tail-state", "paused");
  }
  await page.getByRole("button", { name: /^(\d+ New, )?Jump to Latest$/ }).click();
  await expect(page.locator('[data-virtual-row]', { hasText: "(60)" })).toHaveCount(1);
  await expect(reader(page)).toHaveAttribute("data-follow-tail-state", "following");
  expect(await reader(page).evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThanOrEqual(2);
});

test("with 500 messages the marks merge, each message stays reachable, and scrolling only relights marks", async ({ page }) => {
  await open(page, "?prompts=500");
  const marks = await page.locator(".transcript-minimap-mark").count();
  expect(marks).toBeGreaterThan(50);
  expect(marks).toBeLessThan(200);
  const point = await markPoint(page, 250, 500);
  const named = new Set<number>();
  for (let offset = 0; offset < 24; offset += 1) {
    await page.mouse.move(point.x, point.y + offset);
    named.add(Number(/\((\d+)\)$/.exec((await page.locator(".transcript-minimap-prompt").textContent())!)![1]));
  }
  // More messages than marks, and moving a pixel at a time skips none of them.
  const reached = [...named].sort((a, b) => a - b);
  expect(reached.length).toBeGreaterThan(8);
  expect(reached).toEqual(reached.map((_, index) => reached[0]! + index));
  const frame = (await reader(page).boundingBox())!;
  await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
  // A reader's own wheel, so that following does not hold the transcript at its end.
  await page.mouse.wheel(0, -400);
  await expect(reader(page)).toHaveAttribute("data-follow-tail-state", "paused");
  await page.waitForTimeout(200);
  const changes = await page.evaluate(async () => {
    const changed: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) changed.push(record.type === "attributes" ? record.attributeName! : record.type);
    });
    observer.observe(document.querySelector(".transcript-minimap")!, { subtree: true, childList: true, attributes: true, characterData: true });
    const scroller = document.querySelector(".detail-scroll")!;
    for (let step = 0; step < 30; step += 1) {
      scroller.scrollBy({ top: -400 });
      await new Promise((done) => requestAnimationFrame(done));
    }
    observer.disconnect();
    return changed;
  });
  expect(changes.length).toBeGreaterThan(0);
  expect(new Set(changes)).toEqual(new Set(["data-in-view"]));
});

test("a wheel over the rail scrolls the transcript, and Your Messages lists the same messages", async ({ page }) => {
  await open(page);
  const point = await markPoint(page, 40, 60);
  await page.mouse.move(point.x, point.y);
  const before = await reader(page).evaluate((element) => element.scrollTop);
  await page.mouse.wheel(0, -600);
  await expect.poll(() => reader(page).evaluate((element) => element.scrollTop)).toBeLessThan(before - 300);
  await expect(reader(page)).toHaveAttribute("data-follow-tail-state", "paused");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "More Actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Your Messages…" }).click();
  const dialog = page.getByRole("dialog", { name: "Your Messages" });
  await expect(dialog.getByRole("listitem")).toHaveCount(60);
  await dialog.getByRole("button", { name: /\(12\)$/ }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row(page, 12)).toBeInViewport();
});

for (const [name, width, height] of [["a desktop", 1440, 900], ["a short window", 1024, 420], ["a phone", 390, 844]] as const) {
  test(`500 long messages stay inside Your Messages on ${name}`, async ({ page }) => {
    await open(page, "?prompts=500&text=long", { width, height });
    await page.getByRole("button", { name: "More Actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Your Messages…" }).click();
    const dialog = page.getByRole("dialog", { name: "Your Messages" });
    const items = dialog.getByRole("listitem");
    await expect(items).toHaveCount(500);
    await expectFullyInViewport(dialog, "The dialog");
    await expectNoHorizontalOverflow(dialog, "The dialog");
    await expectPageNoHorizontalOverflow(page);
    // It opens at the message being read, and both ends can be reached.
    await expect(dialog.locator("[aria-current]")).toBeInViewport();
    for (const index of [0, 1, 499]) {
      await items.nth(index).scrollIntoViewIfNeeded();
      await expectFullyInViewport(items.nth(index), "The message");
      await expectWithinWidth(items.nth(index).getByRole("button"), dialog, "The message");
    }
  });
}

test("Your Messages has full-size targets on a touch screen", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await open(page, "?prompts=12&text=long", { width: 390, height: 844 });
  await page.getByRole("button", { name: "More Actions", exact: true }).tap();
  await page.getByRole("menuitem", { name: "Your Messages…" }).tap();
  await expectTouchTargets(page.getByRole("dialog", { name: "Your Messages" }).getByRole("list"));
  await context.close();
});

test("a long message and reply stay inside the preview at both ends of the rail", async ({ page }) => {
  await open(page, "?prompts=60&text=long", { width: 1024, height: 480 });
  for (const turn of [1, 2, 59, 60]) {
    const point = await markPoint(page, turn, 60);
    await page.mouse.move(point.x, point.y);
    const card = page.locator(".transcript-minimap-card");
    const reply = card.locator(".transcript-minimap-reply");
    await expect(reply).not.toBeEmpty();
    await expectFullyInViewport(card, "The preview");
    await expectWithinWidth(card, page.locator(".detail-reader"), "The preview");
    await expectWithinWidth(reply, card, "The reply");
    const lines = await reply.evaluate((element) => element.clientHeight / parseFloat(getComputedStyle(element).lineHeight));
    expect(Math.round(lines)).toBeLessThanOrEqual(3);
  }
});

test("a finger's swipe over a preview scrolls the transcript, with text selected or not", async ({ page }) => {
  await open(page);
  const client = await page.context().newCDPSession(page);
  const card = page.locator(".transcript-minimap-card");
  const selected = () => page.evaluate(() => getSelection()!.toString());
  for (const select of [false, true]) {
    const point = await markPoint(page, 30, 60);
    await page.mouse.move(point.x, point.y);
    await expect(card.locator(".transcript-minimap-reply")).not.toBeEmpty();
    const box = (await card.locator(".transcript-minimap-reply").boundingBox())!;
    const [x, y] = [box.x + 60, box.y + 8];
    if (select) {
      await page.mouse.move(x, point.y, { steps: 8 });
      await page.mouse.dblclick(x, y);
      expect(await selected()).not.toBe("");
    }
    const text = await selected();
    const before = await reader(page).evaluate((element) => element.scrollTop);
    await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
    for (let step = 1; step <= 10; step += 1) {
      await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + step * 20, id: 1 }] });
    }
    await expect(card).toBeVisible();
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => reader(page).evaluate((element) => element.scrollTop)).toBeLessThan(before - 150);
    expect(await selected()).toBe(text);
  }
});

test("a pinch that starts on a preview zooms the page", async ({ page }) => {
  await open(page);
  const point = await markPoint(page, 30, 60);
  await page.mouse.move(point.x, point.y);
  const card = page.locator(".transcript-minimap-card");
  await expect(card.locator(".transcript-minimap-reply")).not.toBeEmpty();
  const box = (await card.boundingBox())!;
  const client = await page.context().newCDPSession(page);
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  const fingers = (spread: number) => [{ x: x - spread, y, id: 1 }, { x: x + spread, y, id: 2 }];
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(20) });
  for (let step = 1; step <= 10; step += 1) {
    await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(20 + step * 10) });
  }
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => page.evaluate(() => visualViewport!.scale)).toBeGreaterThan(1.5);
});

test("marks are still drawn in forced colors", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await open(page);
  await expect(page.locator(".transcript-minimap-mark[data-in-view]").first()).toBeAttached();
  const colors = await page.evaluate(() => {
    const canvas = document.body.appendChild(document.createElement("div"));
    canvas.style.background = "Canvas";
    const fill = (element: Element) => getComputedStyle(element).backgroundColor;
    const quiet = document.querySelector(".transcript-minimap-mark:not([data-in-view])")!;
    return { canvas: fill(canvas), quiet: fill(quiet), inView: fill(document.querySelector(".transcript-minimap-mark[data-in-view]")!) };
  });
  expect(colors.quiet).not.toBe(colors.canvas);
  expect(colors.inView).not.toBe(colors.canvas);
  expect(colors.inView).not.toBe(colors.quiet);
});
