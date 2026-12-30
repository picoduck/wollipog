import { expect, test, type Page } from "@playwright/test";

// The preview's text can be selected and copied (#8). Real drags, because engines differ in what one
// selects; this spec also runs in WebKit (playwright.webkit.config.ts).
const TURNS = 60;
const card = (page: Page) => page.locator(".transcript-minimap-card");
const reader = (page: Page) => page.locator(".detail-scroll");
const selected = (page: Page) => page.evaluate(() => getSelection()!.toString());
const scrollTop = (page: Page) => reader(page).evaluate((element) => element.scrollTop);

async function open(page: Page, query = "", size = { width: 1440, height: 900 }) {
  await page.setViewportSize(size);
  await page.goto(`/transcript-minimap-e2e.html${query}`);
  await expect(page.locator('[data-virtual-kind="timeline"][data-virtual-measurements="ready"]')).toBeVisible();
  // Rows are still being measured, and the reader held at its end, for a moment.
  let previous = Number.NaN;
  await expect.poll(async () => {
    const top = await scrollTop(page);
    const still = top === previous;
    previous = top;
    return still;
  }, { intervals: [150] }).toBe(true);
}
async function markPoint(page: Page, turn: number) {
  const track = (await page.locator(".transcript-minimap-track").boundingBox())!;
  return { x: track.x + 14, y: track.y + ((turn - 1) / (TURNS - 1)) * track.height };
}
/** Opens a message's preview, moves onto its text as a hand would, and returns a point in the reply. */
async function reachPreview(page: Page, turn: number) {
  const mark = await markPoint(page, turn);
  await page.mouse.move(mark.x, mark.y);
  await expect(card(page).locator(".transcript-minimap-prompt")).toContainText(`(${turn})`);
  await expect(card(page).locator(".transcript-minimap-reply")).not.toBeEmpty();
  const box = (await card(page).locator(".transcript-minimap-reply").boundingBox())!;
  const text = { x: box.x + 60, y: box.y + 8 };
  await page.mouse.move(text.x, mark.y, { steps: 12 });
  await page.mouse.move(text.x, text.y, { steps: 4 });
  await expect(card(page).locator(".transcript-minimap-prompt")).toContainText(`(${turn})`);
  return text;
}
async function drag(page: Page, from: { x: number; y: number }, dx: number, dy: number) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 12 });
  await page.mouse.up();
}

test("a preview's text is selected and copied, and goes nowhere", async ({ page }) => {
  await open(page);
  const [top, reads] = [await scrollTop(page), await page.evaluate(() => window.minimapFixture.reads.length)];
  const text = await reachPreview(page, 30);
  await drag(page, text, 150, 0);
  const copied = await selected(page);
  expect(copied.length).toBeGreaterThan(10);
  expect("Done. The rules live in validate.ts, and the empty case has four tests.").toContain(copied);

  // It outlives the pointer's leaving, and other marks.
  await page.mouse.move(text.x + 500, text.y + 80, { steps: 4 });
  const other = await markPoint(page, 50);
  await page.mouse.move(other.x, other.y, { steps: 4 });
  await expect(card(page)).toContainText("(30)");
  expect(await selected(page)).toBe(copied);
  expect(await scrollTop(page)).toBe(top);
  await expect(reader(page)).toHaveAttribute("data-follow-tail-state", "following");
  expect(await page.evaluate(() => window.minimapFixture.reads.length)).toBe(reads + 1);

  await page.keyboard.press("ControlOrMeta+c");
  const composer = page.locator(".composer-input");
  await composer.click();
  await expect(card(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+v");
  await expect(composer).toHaveValue(copied);
});

test("a drag past the preview's edge takes no transcript text and does not stop following", async ({ page }) => {
  await open(page);
  for (const [dx, dy] of [[600, 4], [100, 300], [20, -300], [-120, 0]] as const) {
    await drag(page, await reachPreview(page, 30), dx, dy);
    const [whole, copied] = [(await card(page).innerText()).replace(/\s+/g, ""), (await selected(page)).replace(/\s+/g, "")];
    expect(copied).not.toBe("");
    expect(whole).toContain(copied);
    await expect(reader(page)).toHaveAttribute("data-follow-tail-state", "following");
    await page.keyboard.press("Escape");
    await expect(card(page)).toHaveCount(0);
    expect(await selected(page)).toBe("");
  }
});

test("a click in the preview goes nowhere, and a click on a mark ends a selection and goes there", async ({ page }) => {
  await open(page);
  const text = await reachPreview(page, 30);
  const top = await scrollTop(page);
  await page.mouse.click(text.x, text.y);
  await page.waitForTimeout(150);
  expect(await scrollTop(page)).toBe(top);
  await expect(card(page)).toBeVisible();
  await page.mouse.dblclick(text.x, text.y);
  expect(await selected(page)).not.toBe("");
  const other = await markPoint(page, 57);
  await page.mouse.move(other.x, other.y, { steps: 5 });
  await expect(card(page)).toContainText("(30)");
  await page.mouse.click(other.x, other.y);
  await expect(page.locator("[data-virtual-row]", { hasText: "(57)" })).toBeInViewport();
  expect(await selected(page)).toBe("");
});

test("the preview closes when the pointer leaves it, and a wheel over it scrolls the transcript", async ({ page }) => {
  await open(page);
  const text = await reachPreview(page, 30);
  const top = await scrollTop(page);
  await page.mouse.wheel(0, -600);
  await expect.poll(() => scrollTop(page)).toBeLessThan(top - 300);
  await expect(card(page)).toBeVisible();
  await page.mouse.move(text.x + 600, text.y, { steps: 4 });
  await expect(card(page)).toHaveCount(0);
});

test("selecting transcript text across the rail opens no preview, also after a mark was clicked", async ({ page }) => {
  await open(page);
  const mark = await markPoint(page, 30);
  for (const clicked of [false, true]) {
    if (clicked) {
      const last = await markPoint(page, 60);
      await page.mouse.click(last.x, last.y);
      await page.waitForTimeout(300);
    }
    // One step, so the rail hears nothing between its own press and this one.
    const line = (await page.locator("[data-virtual-row]", { hasText: "Step 4 of turn 60" }).boundingBox())!;
    await page.mouse.move(line.x + 200, line.y + line.height / 2);
    await page.mouse.down();
    await page.mouse.move(mark.x, line.y, { steps: 10 });
    await page.mouse.move(mark.x, mark.y, { steps: 10 });
    await expect(card(page)).toHaveCount(0);
    expect(await selected(page)).not.toBe("");
    await page.mouse.up();
    await page.mouse.click(line.x + 600, line.y + line.height / 2);
  }
});

test("a selection's preview stays whole when the window gets shorter", async ({ page }) => {
  await open(page);
  await drag(page, await reachPreview(page, 60), 100, 0);
  const copied = await selected(page);
  expect(copied).not.toBe("");
  await page.setViewportSize({ width: 1440, height: 480 });
  await expect(page.locator(".transcript-minimap")).toBeVisible();
  await expect.poll(async () => {
    const [box, frame] = [(await card(page).boundingBox())!, (await page.locator(".detail-reader").boundingBox())!];
    return box.y >= frame.y && box.y + box.height <= frame.y + frame.height;
  }).toBe(true);
  expect(await selected(page)).toBe(copied);
});

test("selecting past the end of a long preview neither scrolls nor moves its text", async ({ page }) => {
  await open(page, "?text=long", { width: 1024, height: 480 });
  for (const turn of [1, 60]) {
    const text = await reachPreview(page, turn);
    const place = () => card(page).evaluate((element) => [element, ...element.children]
      .flatMap((part) => [part.scrollLeft, part.scrollTop, part.getBoundingClientRect().top]));
    const before = await place();
    await drag(page, text, 400, turn === 1 ? 200 : -200);
    expect(await selected(page)).not.toBe("");
    expect(await place()).toEqual(before);
    await page.keyboard.press("Escape");
  }
});
