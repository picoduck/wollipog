import { expect, test, type Locator } from "@playwright/test";

async function expectInlineFilterCount(trigger: Locator, count: number) {
  await expect(trigger.locator(".count")).toHaveText(String(count));
  const { button, label, badge } = await trigger.evaluate((node) => {
    const label = document.createRange();
    label.selectNode(node.firstChild!);
    return {
      button: node.getBoundingClientRect().toJSON(),
      label: label.getBoundingClientRect().toJSON(),
      badge: node.querySelector(".count")!.getBoundingClientRect().toJSON(),
    };
  });
  expect(Math.abs(badge.y + badge.height / 2 - label.y - label.height / 2)).toBeLessThanOrEqual(2);
  expect(badge.left).toBeGreaterThan(label.right);
  expect(label.left).toBeGreaterThan(button.left);
  expect(badge.right).toBeLessThan(button.right);
}

for (const theme of ["light", "dark"]) {
  test(`desktop archive unset edge after touch in ${theme}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: true });
    try {
      const page = await context.newPage();
      await page.goto(`/archived-sessions-e2e.html?toolbar&theme=${theme}`);
      const trigger = page.getByRole("button", { name: "Project: All Projects", exact: true });
      const resting = await trigger.evaluate((node) => getComputedStyle(node).borderTopColor);
      await trigger.tap();
      await page.keyboard.press("Escape");
      await expect(trigger).not.toHaveClass(/is-set/);
      await expect.poll(() => trigger.evaluate((node) => getComputedStyle(node).borderTopColor)).toBe(resting);
    } finally {
      await context.close();
    }
  });

  test(`desktop archive filter edges in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/archived-sessions-e2e.html?toolbar&theme=${theme}`);
    await expect(page.locator(".archive-item")).toHaveCount(4);
    const colors = await page.locator(".archive-desktop-facets").evaluate((node) => {
      const probe = document.createElement("span");
      node.append(probe);
      const colors = ["--border-strong", "--text-dim", "--control-outline"].map((token) => {
        probe.style.color = `var(${token})`;
        return getComputedStyle(probe).color;
      });
      probe.remove();
      return colors;
    });
    expect(new Set(colors).size).toBe(3);
    const [resting, hovered, applied] = colors;
    for (const [label, initial, chosen] of [
      ["Project", "All Projects", "Wollipog"],
      ["Location", "All Locations", "wollipog"],
      ["Agent", "All Agents", "Claude Code"],
      ["Status", "Any Status", "Completed"],
    ]) {
      const trigger = page.locator(".archive-desktop-facets").getByRole("button", { name: new RegExp(`^${label}:`) });
      const border = () => trigger.evaluate((node) => getComputedStyle(node).borderTopColor);
      await page.mouse.move(1400, 850);
      await expect(trigger).toHaveAccessibleName(`${label}: ${initial}`);
      // Poll the final token value so transitions cannot supply a transient color.
      await expect.poll(border).toBe(resting);
      await trigger.hover();
      await expect.poll(border).toBe(hovered);
      await trigger.click();
      await page.getByRole("option", { name: chosen, exact: true }).click();
      await page.mouse.move(1400, 850);
      await expect(trigger).toHaveClass(/is-set/);
      await expect.poll(border).toBe(applied);
      await trigger.hover();
      await expect.poll(border).toBe(hovered);
      await page.mouse.move(1400, 850);
      await expect.poll(border).toBe(applied);
      await page.getByRole("button", { name: "Clear Filters", exact: true }).click();
      await expect.poll(border).toBe(resting);
    }
  });
}

test.describe("archive toolbar with long values on a touch phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  for (const theme of ["light", "dark"]) {
    test(`all applied filters fit with readable rows in ${theme}`, async ({ page }) => {
      await page.goto(`/archived-sessions-e2e.html?stress&types&theme=${theme}`);
      const filter = page.getByRole("button", { name: /^Filters/ });
      await filter.tap();
      const dialog = page.getByRole("dialog", { name: "Filters" });
      const close = dialog.getByRole("button", { name: "Close", exact: true });
      await expect(close).toBeVisible();
      await expect.poll(() => close.evaluate((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        const glyph = button.querySelector("svg")!.getBoundingClientRect();
        return width === 44 && height === 44 &&
          Math.abs(glyph.x + glyph.width / 2 - (x + width / 2)) < 1 &&
          Math.abs(glyph.y + glyph.height / 2 - (y + height / 2)) < 1 &&
          button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      })).toBe(true);
      // Chromium's native highlight can paint over the sheet even when hit testing is correct.
      expect(await filter.evaluate((node) => getComputedStyle(node).webkitTapHighlightColor)).toBe("rgba(0, 0, 0, 0)");
      await dialog.getByRole("radio", { name: "All", exact: true }).tap();
      await dialog.getByRole("button", { name: "Scope: All", exact: true }).tap();
      await page.getByRole("option", { name: "Transcripts", exact: true }).tap();
      for (const [label, value] of [
        ["Project", /^A long Project/],
        ["Location", "Release Checkout"],
        ["Agent", /^A long Agent/],
        ["Status", "Completed"],
        ["Type", "Orchestrator 68"],
      ] as const) {
        await dialog.getByRole("button", { name: new RegExp(`^${label}:`) }).tap();
        await page.getByRole("option", { name: value }).tap();
      }
      await dialog.getByRole("button", { name: "Done" }).tap();
      await expect(page.locator(".chips .chip")).toHaveCount(7);
      await expect(filter).toHaveAccessibleName(/Filters\s*, 7 applied/);
      await expectInlineFilterCount(filter, 7);
      const scopeChip = page.getByRole("button", { name: "Remove Scope: Transcripts", exact: true });
      await expect(scopeChip).toHaveText("Scope: Transcripts");
      expect((await scopeChip.boundingBox())?.height).toBe(36);
      await expect(page.locator(".archive-item")).toHaveCount(50);
      expect(await page.getByRole("searchbox").evaluate((node) => getComputedStyle(node).textOverflow)).toBe("ellipsis");
      expect(await page.locator(".main-body").evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      const chipBoxes = await page.locator(".chips button").evaluateAll((buttons) => buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        const inset = parseFloat(getComputedStyle(button, "::after").left) + parseFloat(style.borderLeftWidth);
        return { x: rect.x + inset, y: rect.y + inset, w: rect.width - 2 * inset, h: rect.height - 2 * inset };
      }));
      for (const [i, box] of chipBoxes.entries()) {
        expect(Math.min(box.w, box.h)).toBeGreaterThanOrEqual(44);
        for (const next of chipBoxes.slice(i + 1)) {
          expect(Math.max(next.x - box.x - box.w, box.x - next.x - next.w, next.y - box.y - box.h)).toBeGreaterThanOrEqual(3.9);
        }
      }
      await scopeChip.tap();
      await expect(filter).toHaveAccessibleName(/Filters\s*, 6 applied/);
      await page.getByRole("searchbox").fill("usage");
      await expect(page.getByRole("button", { name: "Clear Search", exact: true })).toBeVisible();
      await expect(page.locator(".archive-item").first().locator("mark")).toBeVisible();
    });
  }
});

for (const [width, height] of [[1440, 900], [1100, 800], [834, 1112], [390, 844]] as const) {
  test.describe(`Archive toolbar at ${width}×${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width < 1000, reducedMotion: "reduce" });
    for (const theme of ["light", "dark"]) {
      test(`archive Type filters at ${width}px in ${theme}`, async ({ page }) => {
        const assistant = theme === "light";
        await page.goto(`/archived-sessions-e2e.html?stress&types&active-types${assistant ? "&assistant" : ""}&theme=${theme}`);
        await expect(page.locator(".archive-item")).toHaveCount(50);
        const compact = width < 1100;
        const filters = page.getByRole("button", { name: /^Filters/ });
        if (compact) await filters.click();
        const scope = compact ? page.getByRole("dialog", { name: "Filters" }) : page.locator(".archive-desktop-facets");
        const type = (value: string) => scope.getByRole("button", { name: `Type: ${value}`, exact: true });
        await expect(type("All Types")).toHaveClass(/filter-btn/);
        const typeBox = (await type("All Types").boundingBox())!;
        expect(typeBox.height).toBe(compact ? 44 : 32);
        if (compact) {
          expect(typeBox.width).toBeGreaterThanOrEqual(44);
          const status = (await scope.getByRole("button", { name: "Status: Any Status", exact: true }).boundingBox())!;
          const sort = (await scope.getByRole("button", { name: "Sort: Recently Archived", exact: true }).boundingBox())!;
          expect(typeBox.y - (status.y + status.height)).toBeGreaterThanOrEqual(4);
          expect(sort.y - (typeBox.y + typeBox.height)).toBeGreaterThanOrEqual(4);
        }
        await type("All Types").click();
        const orchestratorCount = assistant ? 67 : 68;
        const options = page.getByRole("listbox", { name: "Type", exact: true }).getByRole("option");
        const expected = ["All Types 70", `Orchestrator ${orchestratorCount}`, "Review 1", "Normal 1", ...(assistant ? ["Assistant 1"] : [])];
        await expect(options).toHaveCount(expected.length);
        for (const [index, name] of expected.entries()) await expect(options.nth(index)).toHaveAccessibleName(name);
        await expect(options.nth(1).locator("svg")).toHaveCount(1);
        await expect(options.nth(2).locator("svg")).toHaveCount(1);
        const count = options.nth(1).locator(".ui-select-option-count");
        expect(await count.evaluate((node) => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(12);
        await page.getByRole("option", { name: `Orchestrator ${orchestratorCount}`, exact: true }).click();
        await expect(type("Orchestrator")).toHaveClass(/is-set/);
        if (compact) await scope.getByRole("button", { name: "Done", exact: true }).click();
        const chip = page.getByRole("button", { name: "Remove Type: Orchestrator", exact: true });
        await expect(chip).toBeVisible();
        await expect(page.locator(".archive-view > [role=status]")).toHaveText(`${orchestratorCount} sessions · Showing 1–50`);
        await expect(page.locator('.archive-item [aria-label="Orchestrator Session"]')).toHaveCount(50);
        await expect(page.locator('[data-archive-row="archived-2"]')).toHaveCount(0);
        await page.getByRole("searchbox").fill("usage");
        await expect(page.locator(".archive-item.has-snippet")).toHaveCount(1);
        expect(await page.locator(".archive-item.has-snippet").evaluate((node) => node.getBoundingClientRect().height)).toBe(76);
        expect(await page.locator(".archive-item:not(.has-snippet)").first().evaluate((node) => node.getBoundingClientRect().height)).toBe(56);
        await page.getByRole("searchbox").fill("no matches");
        await expect(page.getByText("No archived sessions match “no matches” with type Orchestrator.")).toBeVisible();
        await expect(page.getByRole("button", { name: "Clear Search", exact: true })).toBeVisible();
        await chip.click();
        await expect(chip).toHaveCount(0);
        if (compact) await filters.click();
        await type("All Types").click();
        await expect(options.first()).toHaveAccessibleName("All Types 0");
        await expect(options).toHaveCount(expected.length);
        if (assistant) await expect(options.last()).toHaveAccessibleName("Assistant 0");
        await page.getByRole("option", { name: "Review 0", exact: true }).click();
        if (compact) await scope.getByRole("button", { name: "Done", exact: true }).click();
        await page.getByRole("button", { name: "Clear Filters", exact: true }).click();
        await expect(page.getByRole("button", { name: "Remove Type: Review" })).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      });

      test(`archive toolbar at ${width}px in ${theme}`, async ({ page }) => {
        await page.goto(`/archived-sessions-e2e.html?toolbar&theme=${theme}`);
        await expect(page.locator(".archive-item")).toHaveCount(4);
        await expect(page.getByRole("navigation", { name: "Archived Sessions Pagination" })).toHaveCount(0);
        const toolbar = page.locator(".archive-tools");
        const initialWidth = await toolbar.evaluate((node) => node.getBoundingClientRect().width);
        const compact = width < 1000;
        const toolbarRows = toolbar.locator(".toolbar:visible");
        await expect(toolbarRows).toHaveCount(compact ? 1 : 2);
        expect(initialWidth).toBeLessThanOrEqual(960);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        const filters = page.getByRole("button", { name: /^Filters/ });
        if (compact) {
          await expect(filters).toBeVisible();
          if (width === 390) {
            await expect(page.getByRole("radiogroup", { name: "Show" })).toBeHidden();
            const offset = await page.locator(".archive-item").first().evaluate((row) => row.getBoundingClientRect().top - row.closest(".main-body")!.getBoundingClientRect().top);
            expect(offset).toBeLessThan(200);
          }
          await filters.click();
        } else {
          await expect(filters).toBeHidden();
          expect(await page.locator(".archive-query").evaluate((node) => node.getBoundingClientRect().width)).toBeGreaterThanOrEqual(240);
          expect(await toolbar.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
          const centers = await toolbarRows.evaluateAll((rows) => rows.map((row) =>
            [...row.children].filter((child) => child.getClientRects().length).map((child) => {
              const box = child.getBoundingClientRect();
              return box.y + box.height / 2;
            })));
          expect(centers.every((row) => Math.max(...row) - Math.min(...row) <= 1)).toBe(true);
        }
        const scope = compact ? page.getByRole("dialog", { name: "Filters", exact: true }) : toolbar;
        await scope.getByRole("button", { name: "Project: All Projects", exact: true }).click();
        await expect(page.getByRole("combobox", { name: "Search Project Options" })).toBeVisible();
        await page.getByRole("combobox", { name: "Search Project Options" }).fill("Wolli");
        await page.getByRole("option", { name: "Wollipog", exact: true }).click();
        await scope.getByRole("button", { name: "Status: Any Status", exact: true }).click();
        await page.getByRole("option", { name: "Completed", exact: true }).click();
        await scope.getByRole("button", { name: "Sort: Recently Archived" }).click();
        for (const name of ["Recently Archived", "Last Activity", "Newest Created"]) {
          await expect(page.getByRole("option", { name, exact: true })).toBeVisible();
        }
        await page.getByRole("option", { name: "Last Activity", exact: true }).click();
        await expect(scope.getByRole("button", { name: "Sort: Last Activity" })).toBeVisible();
        if (compact) {
          await expect(scope.getByRole("status")).toHaveText("2 sessions");
          await scope.getByRole("button", { name: "Done", exact: true }).click();
          await expect(filters).toBeFocused();
          await expect(filters).toHaveAccessibleName(/Filters\s*, 2 applied/);
          await expectInlineFilterCount(filters, 2);
        }
        await expect(page.locator(".chips")).toContainText("Project: Wollipog");
        if (width === 834) {
          await toolbar.getByRole("button", { name: "Scope: All", exact: true }).click();
          await page.getByRole("option", { name: "Transcripts", exact: true }).click();
          await expect(filters).toHaveAccessibleName(/Filters\s*, 3 applied/);
          await expectInlineFilterCount(filters, 3);
          await expect(page.getByRole("button", { name: "Remove Scope: Transcripts", exact: true })).toBeVisible();
        }
        if (!compact) {
          // Move off the controls so hover cannot masquerade as a chosen filter's edge.
          await page.mouse.move(1400, 850);
          const border = (name: string) => scope.getByRole("button", { name, exact: true })
            .evaluate((node) => getComputedStyle(node).borderTopColor);
          const unset = await border("Location: All Locations");
          const chosen = await scope.evaluate((node) => {
            const probe = document.createElement("span");
            probe.style.color = "var(--control-outline)";
            node.append(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
          });
          await expect.poll(() => border("Project: Wollipog")).toBe(chosen);
          await expect.poll(() => border("Status: Completed")).toBe(chosen);
          expect(await border("Project: Wollipog")).not.toBe(unset);
          expect(await border("Status: Completed")).not.toBe(unset);
          expect(await border("Agent: All Agents")).toBe(unset);
        }
        expect(await toolbar.evaluate((node) => node.getBoundingClientRect().width)).toBe(initialWidth);
        await page.getByRole("searchbox").fill("UI");
        await expect(page.locator(".archive-view > [role=status]")).toContainText("match “UI”");
        await page.getByRole("button", { name: "Remove Project: Wollipog", exact: true }).click();
        await expect(page.getByRole("button", { name: "Remove Status: Completed", exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Clear Filters", exact: true }).click();
        await expect(page.getByRole("searchbox")).toHaveValue("UI");
        await expect(page.locator(".chips")).toHaveCount(0);
        await page.getByRole("button", { name: "Clear Search", exact: true }).click();
        await expect(page.getByRole("searchbox")).toHaveValue("");
        await expect(page.getByRole("searchbox")).toBeFocused();
        await page.goto(`/archived-sessions-e2e.html?toolbar&paged&theme=${theme}`);
        await expect(page.locator(".archive-view > [role=status]")).toHaveText("70 sessions · Showing 1–50");
        await expect(page.getByRole("button", { name: "Next", exact: true })).toBeEnabled();
        await expect(page.getByRole("button", { name: "Previous", exact: true })).toBeDisabled();
        await page.getByRole("button", { name: "Next", exact: true }).click();
        await expect(page.locator(".archive-view > [role=status]")).toHaveText("70 sessions · Showing 51–70");
        await expect(page.getByRole("button", { name: "Previous", exact: true })).toBeEnabled();
      });
    }
  });
}
