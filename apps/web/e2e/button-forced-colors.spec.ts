import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * #2130: in forced colors a disabled `.btn` of every variant, whether `disabled` or
 * `aria-disabled="true"`, draws its text and border in the system's unavailable ink (GrayText), and
 * an enabled one does not. A busy button is running, not unavailable, so it keeps its enabled look.
 * #2135: the same holds for an `.icon-btn`'s glyph. #2134: a spinner's arc stays apart from its track.
 */

const VARIANTS = ["Secondary", "Primary", "Ghost", "Danger", "Ghost Danger"] as const;

/**
 * A button's text and border colours at rest, and its glyph's stroke if it has one, with GrayText's
 * own value named. Only GrayText is named: the emulated palette gives ButtonText, ButtonBorder and
 * CanvasText one value, so other names collide.
 *
 * At rest, because `.btn` transitions both colours, 1ms long even under reduced motion. While such a
 * transition runs, Chromium replaces its in-between colour with the button's own ButtonText, so an
 * `aria-disabled` button that is about to paint GrayText reads as an enabled one. A native `disabled`
 * one never does: the browser's own style for it is already GrayText. That was the flake in #2265:
 * until #2581 gave the reduced-motion guard its `transition-property: none` default, a page could
 * start one such transition, from GrayText to GrayText, shortly after it loaded. So the read waits for
 * the button's transitions to finish and reads in that same task. It waits for nothing else: a button
 * at rest in the wrong colour is read, and fails, at once.
 */
async function ink(button: Locator) {
  return (await readInk(button)).rest;
}

/**
 * `ink`'s read, and in `first` what the same task saw before it waited. `makeUnavailable` sets
 * `aria-disabled` at the start of that task, so its transition cannot end before the wait begins.
 */
async function readInk(button: Locator, { makeUnavailable = false } = {}) {
  return button.evaluate(async (element, makeUnavailable) => {
    if (makeUnavailable) element.setAttribute("aria-disabled", "true");
    const transitions = () => element.getAnimations()
      .filter((animation): animation is CSSTransition => animation instanceof CSSTransition && animation.playState === "running");
    const first = {
      transitioning: transitions().some((transition) => transition.transitionProperty === "color"),
      text: getComputedStyle(element).color,
    };
    // A canceled transition rejects `finished`, and another may have replaced it: settle, look again.
    for (let running = transitions(); running.length > 0; running = transitions()) {
      await Promise.allSettled(running.map((transition) => transition.finished));
    }
    const probe = document.createElement("span");
    probe.style.color = "GrayText";
    document.body.append(probe);
    const grayText = getComputedStyle(probe).color;
    probe.remove();
    const style = getComputedStyle(element);
    const named = (color: string) => color === grayText ? "GrayText" : color;
    const glyph = element.querySelector(":scope > svg");
    const rest = {
      text: named(style.color),
      border: named(style.borderTopColor),
      ...(glyph ? { glyph: named(getComputedStyle(glyph).stroke) } : {}),
    };
    return { first, rest };
  }, makeUnavailable);
}

const GRAY_TEXT = { text: "GrayText", border: "GrayText" };

async function open(page: Page, theme: "dark" | "light", surface: "states" | "indicators" = "states") {
  await page.goto(`/busy-button-e2e.html?surface=${surface}&theme=${theme}`);
  await expect(page.locator(surface === "states" ? ".button-states-fixture" : ".indicators-fixture")).toBeVisible();
}

/** Forced colors in one palette, which follows the system's colour scheme and not the app's theme. */
async function openForced(page: Page, palette: "dark" | "light", surface: "states" | "indicators" = "states") {
  await page.emulateMedia({ forcedColors: "active", colorScheme: palette });
  await open(page, palette, surface);
  expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)).toBe(true);
  const canvasText = await page.evaluate(() => getComputedStyle(document.body).color);
  expect(canvasText, `the ${palette} palette is the one drawn`).toBe(palette === "dark" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)");
}

function state(page: Page, variant: string, name: "enabled" | "disabled" | "aria-disabled" | "busy") {
  return page.locator(`[data-variant="${variant}"] [data-state="${name}"]`);
}

function iconState(page: Page, variant: "Plain" | "Primary", name: "enabled" | "disabled" | "aria-disabled" | "busy") {
  return page.locator(`[data-icon-variant="${variant}"] [data-state="${name}"]`);
}

/** Every place the fixture draws a spinner: on a surface of the page, and in each busy button. */
const SPINNERS = ["page", "recovery", ...VARIANTS] as const;

/**
 * A spinner's arc (its top edge) and track (the other three), and the colour painted behind it: its
 * own background, or else the nearest ancestor's, that is not transparent. `surface` first paints
 * its parent in that system colour.
 */
async function spinnerInk(spinner: Locator, surface?: "Canvas" | "CanvasText") {
  return spinner.evaluate((element, surface) => {
    if (surface) element.parentElement!.style.setProperty("background-color", surface, "important");
    const style = getComputedStyle(element);
    let behind = "";
    for (let node: Element | null = element; node && !behind; node = node.parentElement) {
      const background = getComputedStyle(node).backgroundColor;
      if (!/^rgba\(.*, 0\)$/.test(background)) behind = background;
    }
    return { arc: style.borderTopColor, track: [style.borderRightColor, style.borderBottomColor, style.borderLeftColor], behind };
  }, surface);
}

/** The WCAG contrast ratio of two opaque `rgb()` colours. */
function contrast(one: string, other: string): number {
  const luminance = (color: string) => {
    const channels = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color);
    if (!channels) throw new Error(`not an opaque rgb() colour: ${color}`);
    const [r, g, b] = channels.slice(1).map((channel) => {
      const value = Number(channel) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [light, dark] = [luminance(one), luminance(other)].sort((a, b) => b - a) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

test.use({ reducedMotion: "reduce" });

for (const palette of ["dark", "light"] as const) {
  test(`a disabled button draws GrayText in forced colors, and an enabled or busy one does not (${palette})`, async ({ page }) => {
    await openForced(page, palette);
    await page.mouse.move(0, 0);

    for (const variant of VARIANTS) {
      const enabled = await ink(state(page, variant, "enabled"));
      expect(enabled.text, `${variant}: enabled text`).not.toBe("GrayText");
      expect(enabled.border, `${variant}: enabled border`).not.toBe("GrayText");
      expect(await ink(state(page, variant, "disabled")), `${variant}: disabled`).toEqual(GRAY_TEXT);
      expect(await ink(state(page, variant, "aria-disabled")), `${variant}: aria-disabled`).toEqual(GRAY_TEXT);
      const busy = state(page, variant, "busy");
      await expect(busy).toHaveAttribute("aria-busy", "true");
      await expect(busy).toHaveAttribute("aria-disabled", "true");
      expect(await ink(busy), `${variant}: busy keeps its enabled look`).toEqual(enabled);
    }

    // Hovering a disabled button does not bring back the enabled ink.
    await state(page, "Primary", "aria-disabled").hover();
    expect(await ink(state(page, "Primary", "aria-disabled")), "Primary: aria-disabled, hovered").toEqual(GRAY_TEXT);
  });

  // #2265: the wrong text the flaky reads reported, produced on purpose. The button becomes
  // unavailable and is read in that same task, while its color transition runs, then once it ends.
  test(`a button's ink is read once its color transition ends (${palette})`, async ({ page }) => {
    await openForced(page, palette);
    const enabled = await ink(state(page, "Secondary", "enabled"));
    const button = state(page, "Secondary", "aria-disabled");
    await button.evaluate((element) => element.removeAttribute("aria-disabled"));
    expect(await ink(button), "available again").toEqual(enabled);
    const { first, rest } = await readInk(button, { makeUnavailable: true });
    expect(first, "in transition, an aria-disabled button reads as an enabled one")
      .toEqual({ transitioning: true, text: enabled.text });
    expect(rest, "at rest it is GrayText").toEqual(GRAY_TEXT);
  });

  test(`a disabled icon button draws its glyph in GrayText in forced colors, and an enabled or busy one does not (${palette})`, async ({ page }) => {
    await openForced(page, palette, "indicators");
    await page.mouse.move(0, 0);
    for (const variant of ["Plain", "Primary"] as const) {
      const enabled = await ink(iconState(page, variant, "enabled"));
      expect(enabled.glyph, `${variant}: enabled glyph`).not.toBe("GrayText");
      for (const name of ["disabled", "aria-disabled"] as const) {
        const button = iconState(page, variant, name);
        expect(await ink(button), `${variant}: ${name}`).toMatchObject({ text: "GrayText", glyph: "GrayText" });
        await button.hover({ force: true });
        expect(await ink(button), `${variant}: ${name}, hovered`).toMatchObject({ text: "GrayText", glyph: "GrayText" });
      }
      // Busy, its glyph is the spinner, so the ink to keep is the button's own.
      const busy = iconState(page, variant, "busy");
      await expect(busy).toHaveAttribute("aria-busy", "true");
      await expect(busy).toHaveAttribute("aria-disabled", "true");
      expect((await ink(busy)).text, `${variant}: busy keeps its enabled ink`).toBe(enabled.text);
    }
  });

  test(`a spinner's arc stays apart from its track in forced colors (${palette})`, async ({ page }) => {
    await openForced(page, palette, "indicators");
    const spinners = [
      ...SPINNERS.map((name) => [name, page.locator(`[data-spinner="${name}"] .spinner`)] as const),
      ...(["Plain", "Primary"] as const).map((name) => [`${name} icon button`, iconState(page, name, "busy").locator(".spinner")] as const),
    ];
    // A contrast theme may give buttons a dark fill on a light page or the reverse, and a button with
    // no fill gains one under the pointer. The emulated palettes paint both alike, so the surface is
    // also painted in each of the page's two colours: the arc has to show whatever is under it.
    for (const surface of [undefined, "Canvas", "CanvasText"] as const) {
      for (const [spinnerName, spinner] of spinners) {
        const name = surface ? `${spinnerName} on ${surface}` : spinnerName;
        const { arc, track, behind } = await spinnerInk(spinner, surface);
        expect(new Set(track).size, `${name}: the track is one colour`).toBe(1);
        expect(contrast(arc, track[0]!), `${name}: arc ${arc} against track ${track[0]}`).toBeGreaterThanOrEqual(3);
        expect(contrast(arc, behind), `${name}: arc ${arc} against ${behind}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  // The one icon button the themes also dim: an account's Move Up or Move Down at the end of the
  // Priority Order. Opacity would blend its GrayText into the page.
  test(`an unavailable Priority Order arrow draws GrayText at full strength in forced colors (${palette})`, async ({ page }) => {
    await page.emulateMedia({ forcedColors: "active", colorScheme: palette });
    await page.goto(`/machine-management-e2e.html?priority=on&priorityLimit=1&theme=${palette}&machine=native-t14s`);
    const arrows = page.locator(".provider-account-move");
    const unavailable = arrows.and(page.locator('[aria-disabled="true"]'));
    await expect(unavailable, "the first account cannot move up").toHaveCount(1);
    expect(await ink(unavailable)).toMatchObject({ text: "GrayText", glyph: "GrayText" });
    await expect(unavailable).toHaveCSS("opacity", "1");
    expect((await ink(arrows.and(page.locator(":not([aria-disabled])")).first())).glyph).not.toBe("GrayText");
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`outside forced colors icon buttons and spinners keep their themed colors (${theme})`, async ({ page }) => {
    await open(page, theme, "indicators");
    await page.mouse.move(0, 0);
    /** What a value written in the stylesheet computes to in `element`'s place. */
    const themed = (element: Locator, value: string) => element.evaluate((host, color) => {
      const probe = document.createElement("span");
      probe.style.color = color;
      host.append(probe);
      const computed = getComputedStyle(probe).color;
      probe.remove();
      return computed;
    }, value);
    const body = page.locator("body");
    for (const [variant, rest, unavailable] of [["Plain", "--text-dim", "--text-disabled"], ["Primary", "--primary-fg", "--text-faint"]] as const) {
      expect((await ink(iconState(page, variant, "enabled"))).glyph, `${variant}: enabled`).toBe(await themed(body, `var(${rest})`));
      for (const name of ["disabled", "aria-disabled"] as const) {
        expect((await ink(iconState(page, variant, name))).glyph, `${variant}: ${name}`).toBe(await themed(body, `var(${unavailable})`));
      }
    }
    for (const name of SPINNERS) {
      const spinner = page.locator(`[data-spinner="${name}"] .spinner`);
      const { arc, track } = await spinnerInk(spinner);
      const inButton = name !== "page" && name !== "recovery";
      const [arcValue, trackValue] = inButton ? ["currentColor", "color-mix(in srgb, currentColor 30%, transparent)"]
        : [name === "recovery" ? "var(--blue)" : "var(--accent)", "var(--border-strong)"];
      expect(arc, `${name}: arc`).toBe(await themed(spinner, arcValue));
      expect(new Set(track), `${name}: track`).toEqual(new Set([await themed(spinner, trackValue)]));
      await expect(spinner, `${name}: no disc`).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    }
  });
}

test("outside forced colors a disabled button keeps its themed faint text", async ({ page }) => {
  await open(page, "dark");
  for (const variant of VARIANTS) {
    expect((await ink(state(page, variant, "disabled"))).text, variant).not.toBe("GrayText");
  }
});
