import { expect, test, type Locator, type Page } from "@playwright/test";
import { ArchiveScopeDiagnostics } from "./archive-scope-diagnostics.js";

const diagnostics = new WeakMap<Page, ArchiveScopeDiagnostics>();
test.beforeEach(async ({ page }) => {
  const diagnostic = new ArchiveScopeDiagnostics(page);
  diagnostics.set(page, diagnostic);
  await diagnostic.install();
});
test.afterEach(async ({ page }) => { await diagnostics.get(page)?.report(); });

const archivedId = "s_0123456789ab";
const activeId = "s_0123456789ac";
const newerMention = "s_0123456789a0";

async function chooseScope(page: Page, label: string, phone: boolean) {
  const diagnostic = diagnostics.get(page)!;
  const entered = diagnostic.elapsed();
  if (phone) await page.getByRole("button", { name: /^Filters/ }).click();
  await page.getByRole("button", { name: /^Scope: / }).click();
  await diagnostic.optionClick(entered, () => page.getByRole("listbox", { name: "Scope", exact: true }).getByRole("option", { name: label, exact: true }).click());
  if (phone) await page.getByRole("dialog", { name: "Filters" }).getByRole("button", { name: "Done", exact: true }).click();
}

async function height(row: Locator) {
  return row.evaluate((node) => node.getBoundingClientRect().height);
}

async function noHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  expect(await page.locator(".main-body").evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
}

async function expectPastedValueFits(search: Locator, minimumWidth: number) {
  const { inputWidth, textWidth } = await search.evaluate((node: HTMLInputElement) => {
    const style = getComputedStyle(node);
    const canvas = document.createElement("canvas").getContext("2d")!;
    canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    canvas.letterSpacing = style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
    return { inputWidth: node.clientWidth, textWidth: canvas.measureText(node.value).width };
  });
  // Keep roughly 220 CSS px available even when platform font metrics resize adjacent controls.
  expect(inputWidth).toBeGreaterThanOrEqual(minimumWidth);
  expect(textWidth).toBeLessThanOrEqual(inputWidth);
}

async function expectPhoneFilterFits(filters: Locator, search: Locator) {
  for (const spacing of ["", "0.5px"]) {
    await filters.evaluate((node: HTMLButtonElement, spacing) => { node.style.letterSpacing = spacing; }, spacing);
    try {
      await expectPastedValueFits(search, 220);
      const metrics = await filters.evaluate((button) => {
        const bounds = button.getBoundingClientRect();
        const text = document.createRange();
        text.selectNode(button.firstChild!);
        const label = text.getBoundingClientRect();
        const count = button.querySelector(".count")?.getBoundingClientRect();
        return {
          width: bounds.width,
          height: bounds.height,
          scrollWidth: button.scrollWidth,
          clientWidth: button.clientWidth,
          labelInside: label.left > bounds.left && label.right < bounds.right,
          badgeInside: !count || count.left > label.right && count.right < bounds.right &&
            count.top > bounds.top && count.bottom < bounds.bottom,
        };
      });
      expect(metrics.width).toBeGreaterThanOrEqual(44);
      expect(metrics.height).toBeGreaterThanOrEqual(44);
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
      expect(metrics.labelInside).toBe(true);
      expect(metrics.badgeInside).toBe(true);
    } finally {
      await filters.evaluate((node: HTMLButtonElement) => { node.style.removeProperty("letter-spacing"); });
    }
  }
}

for (const [width, heightPx] of [[1100, 800], [390, 844]] as const) {
  test.describe(`Archive ID search at ${width}px`, () => {
    test.use({ viewport: { width, height: heightPx }, hasTouch: width === 390 });
    for (const theme of ["light", "dark"]) {
      test(`direct matches, scope, and row rhythm in ${theme}`, async ({ page }) => {
        await page.goto(`/archived-sessions-e2e.html?id-lookup&stress&browse&theme=${theme}`);
        const search = page.getByRole("searchbox", { name: "Search Sessions" });
        const results = page.getByRole("region", { name: "Archived Session Results" });
        const direct = results.getByRole("region", { name: "Direct Session Match" });
        const first = results.locator(".archive-item").first();
        await expect(first).toBeVisible();
        expect(await height(first)).toBe(56);
        if (width === 390) await expect(first.locator(".archive-session-id")).toBeHidden();
        else {
          const id = first.locator(".archive-session-id");
          await expect(id).toHaveText(newerMention);
          expect(await id.evaluate((node) => getComputedStyle(node).fontFamily)).toContain("monospace");
        }
        await noHorizontalScroll(page);
        if (width === 390) {
          await expect(page.locator(".archive-toolbar-scope")).toBeHidden();
          await page.getByRole("button", { name: /^Filters/ }).tap();
          const scope = page.getByRole("button", { name: "Scope: All" });
          expect((await scope.boundingBox())?.height).toBe(44);
          await scope.tap();
          const options = await page.getByRole("listbox", { name: "Scope" }).getByRole("option").evaluateAll((rows) =>
            rows.map((row) => {
              const { top, bottom, height } = row.getBoundingClientRect();
              return { top, bottom, height };
            }));
          expect(options).toHaveLength(4);
          for (const [index, option] of options.entries()) {
            expect(option.height).toBeGreaterThanOrEqual(44);
            if (index > 0) expect(option.top - options[index - 1]!.bottom).toBeGreaterThanOrEqual(4);
          }
          await page.keyboard.press("Escape");
          await page.getByRole("dialog", { name: "Filters" }).getByRole("button", { name: "Done", exact: true }).click();
        }

        await search.fill("  `agent/" + archivedId + "`  ");
        await expect(direct).toContainText(archivedId);
        await expect(results.getByRole("heading", { name: "Mentioned in Transcripts" })).toBeVisible();
        await expect(first.locator("mark")).toHaveText(archivedId);
        expect(await height(first)).toBe(76);
        expect(await direct.evaluate((card) =>
          Boolean(card.compareDocumentPosition(document.querySelector(".archive-list")!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
        await expect(results.locator(`[data-archive-row="${archivedId}"]`)).toHaveCount(1);
        await noHorizontalScroll(page);

        await search.fill(archivedId);
        const filters = page.getByRole("button", { name: /^Filters/ });
        const initialSearchWidth = (await search.boundingBox())!.width;
        if (width === 390) await expectPhoneFilterFits(filters, search);
        await chooseScope(page, "Titles & Metadata", width === 390);
        await expect(results.locator(".archive-item")).toHaveCount(1);
        await expect(first).toHaveAttribute("data-archive-row", archivedId);
        await expect(direct).toHaveCount(0);
        await chooseScope(page, "Transcripts", width === 390);
        await expect(results.locator(".archive-item")).toHaveCount(2);
        await expect(results.locator(`[data-archive-row="${archivedId}"]`)).toHaveCount(0);
        const transcriptsChip = page.getByRole("button", { name: "Remove Scope: Transcripts", exact: true });
        await expect(transcriptsChip).toHaveText("Scope: Transcripts");
        if (width === 390) {
          await expect(filters).toHaveAccessibleName(/Filters\s*, 1 applied/);
          expect((await search.boundingBox())!.width).toBe(initialSearchWidth);
          await expectPhoneFilterFits(filters, search);
        }
        await transcriptsChip.click();
        await expect(transcriptsChip).toHaveCount(0);
        await expect(search).toBeFocused();
        await expect(direct).toContainText(archivedId);
        if (width === 390) await expect(page.getByRole("button", { name: "Filters", exact: true })).toBeVisible();
        await chooseScope(page, "Session ID", width === 390);
        await expect(direct).toContainText(archivedId);
        await expect(results.locator(".archive-item")).toHaveCount(0);
        await chooseScope(page, "All", width === 390);
        await expect(page.locator(".chips")).toHaveCount(0);
        if (width === 390) await expect(page.getByRole("button", { name: "Filters", exact: true })).toBeVisible();
        await search.fill(`id:${archivedId.slice(0, -1)}`);
        if (width === 1100) await expect(page.getByRole("button", { name: "Scope: Session ID", exact: true })).toBeVisible();
        const idChip = page.getByRole("button", { name: "Remove Scope: Session ID", exact: true });
        await expect(idChip).toBeVisible();
        await expect(first).toHaveAttribute("data-archive-row", newerMention);
        if (width === 1100) await expect(first.locator(".archive-session-id")).toHaveClass(/is-match/);
        await expect(first.locator("mark")).toHaveCount(0);
        await idChip.click();
        await expect(idChip).toHaveCount(0);
        await expect(search).toHaveValue(archivedId.slice(0, -1));

        await search.fill(`/sessions/${activeId}`);
        await expect(direct.getByText("Excluded by Show: Archived.")).toBeVisible();
        if (width === 390) {
          await expect(page.getByRole("button", { name: "Clear Search" })).toBeVisible();
          await expect(page.getByRole("button", { name: /^Filters/ })).toBeVisible();
          await expectPastedValueFits(search, 220);
        }
        await noHorizontalScroll(page);
        for (const button of await direct.getByRole("button").all()) {
          const box = (await button.boundingBox())!;
          expect(box.height).toBe(width === 390 ? 44 : 32);
        }
        await direct.getByRole("button", { name: "Reset Filters" }).click();
        await expect(direct.getByText("Excluded by Show: Archived.")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Remove Show: All" })).toBeVisible();
        await chooseScope(page, "Session ID", width === 390);
        await direct.getByRole("button", { name: "Open Session" }).click();
        await expect(page.getByRole("heading", { name: "Session Detail" })).toBeVisible();
        await page.goBack();
        if (width === 1100) await expect(page.getByRole("button", { name: "Scope: Session ID", exact: true })).toBeVisible();
        await expect(idChip).toBeVisible();
        await expect(search).toHaveValue(`/sessions/${activeId}`);
        expect(await page.evaluate(() => history.state.wollipogArchiveBrowse.filters.scope)).toBe("id");
        expect(page.url()).not.toContain(activeId);
        await page.goForward();
        await expect(page.getByRole("heading", { name: "Session Detail" })).toBeVisible();
        await page.getByRole("button", { name: "Archived Sessions", exact: true }).click();
        await expect(idChip).toHaveCount(0);
        await chooseScope(page, "Transcripts", width === 390);
        await expect(transcriptsChip).toBeVisible();
        await page.goBack();
        await expect(page.getByRole("heading", { name: "Session Detail" })).toBeVisible();
        await page.goForward();
        await expect(transcriptsChip).toBeVisible();
        if (width === 390) await expect(page.getByRole("button", { name: /^Filters/ })).toHaveAccessibleName(/Filters\s*, 1 applied/);
      });
    }
  });
}

test("tablet toolbar keeps Scope and Show with room for a pasted session ID", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 834, height: 1112 }, hasTouch: true });
  try {
    const page = await context.newPage();
    await page.goto("/archived-sessions-e2e.html?id-lookup&stress");
    const search = page.getByRole("searchbox");
    await search.fill("agent/" + archivedId);
    await expect(page.getByRole("region", { name: "Direct Session Match" })).toBeVisible();
    const toolbar = page.locator(".archive-tools");
    await expect(toolbar.getByRole("button", { name: "Scope: All" })).toBeVisible();
    await expect(toolbar.getByRole("radiogroup", { name: "Show" })).toBeVisible();
    await expect(toolbar.getByRole("button", { name: /^Filters/ })).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "Clear Search" })).toBeVisible();
    await expectPastedValueFits(search, 210);
    await noHorizontalScroll(page);
  } finally { await context.close(); }
});

test("scope options keep their labels and both copy actions write the complete ID", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text: string) => document.body.setAttribute("data-copied", text) },
    });
  });
  await page.goto("/archived-sessions-e2e.html?id-lookup&stress");
  await page.getByRole("button", { name: "Scope: All" }).click();
  await expect(page.getByRole("listbox", { name: "Scope", exact: true }).getByRole("option"))
    .toHaveText(["All", "Titles & Metadata", "Transcripts", "Session ID"]);
  await page.keyboard.press("Escape");
  await page.locator(".archive-item").first().getByRole("button", { name: /^More Actions/ }).click();
  await page.getByRole("menuitem", { name: "Copy Session ID" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", newerMention);
  await page.getByRole("searchbox").fill(archivedId);
  await page.getByRole("region", { name: "Direct Session Match" }).getByRole("button", { name: "Copy Session ID" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", archivedId);
});
