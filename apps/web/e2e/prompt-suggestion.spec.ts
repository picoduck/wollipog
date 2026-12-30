import { expect, test, type Page } from "@playwright/test";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow } from "./layout-invariants";

/** Suggested Follow-Ups in the composer (#5537), with real keys, a real clipboard and a touch phone. */

const SHORT = "Fix the truncation so it doesn't cut words in half.";
/** The longest suggestion there can be: 240 characters. */
const LONG = "Fix the truncation so it doesn't cut words in half, then add a test for a title that ends in an emoji, " +
  "rename the helper to match what it does now, update the release notes, and open a pull request that explains why " +
  "the old limit was wrong.";
/** As long, in characters as wide as they are tall. */
const WIDE = "省略で単語が途中で切れないように直してください。".repeat(10).slice(0, 240);

/** As long, in the words that wrap worst: each too wide to share its line with another. */
const WORDS = `${"W".repeat(12)} `.repeat(19).slice(0, 240);

test("the longest suggestions here are exactly 240 characters", () => {
  expect([...WORDS]).toHaveLength(240);
  expect([...LONG]).toHaveLength(240);
  expect([...WIDE]).toHaveLength(240);
});

/** `above` is what the app shows over the session: its own header, on a phone. */
async function open(page: Page, suggestion: string, extra = "", above = 0) {
  const { width, height: visible } = page.viewportSize()!;
  const height = visible - above;
  await page.goto(`/session-usage-e2e.html?width=${width}&height=${height}${extra}&composer=codex&suggestion=${encodeURIComponent(suggestion)}`);
  await expect(page.locator(".composer-box")).toHaveClass(/is-suggesting/);
}

/** A browser that sizes the composer with the script instead of `field-sizing: content`. */
async function denyFieldSizing(page: Page) {
  await page.addInitScript(() => {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = ((...args: [string, string]) => !args.join(":").includes("field-sizing") && supports(...args)) as typeof CSS.supports;
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "textarea { field-sizing: fixed !important; }";
      document.head.append(style);
    });
  });
}

/** WebKit now and then changes the screen without a resize event: here the app hears none for this height. */
async function silenceResizeAt(page: Page, silent: number) {
  await page.addInitScript((height) => {
    const add = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (this: EventTarget, ...args: Parameters<typeof add>) {
      const [type, listener] = args;
      if (type === "resize" && (this === window || this === window.visualViewport) && typeof listener === "function") {
        args[1] = (event) => { if (innerHeight !== height) listener.call(this, event); };
      }
      add.apply(this, args);
    };
  }, silent);
}

/** The box that shows the suggestion holds all of it, and what accepts it stands clear of the text. */
async function expectWhole(page: Page, box: ".composer-input" | ".composer-idle-preview", action: string) {
  const shown = await page.locator(box).evaluate((element, selector) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    // Use has a slot beside the text and one in the bar, and the stylesheet shows one of them.
    const beside = [...document.querySelectorAll(selector)].find((candidate) => candidate.getClientRects().length > 0)!.getBoundingClientRect();
    return {
      hidden: element.scrollHeight - element.clientHeight,
      sideways: element.scrollWidth - element.clientWidth,
      lines: element.clientHeight / parseFloat(style.lineHeight),
      // Beside the text, or under it in the bar.
      gap: Math.max(beside.left - (rect.right - parseFloat(style.paddingRight)), beside.top - rect.bottom),
    };
  }, action);
  expect(shown.hidden, "none of the suggestion is scrolled away").toBeLessThanOrEqual(1);
  expect(shown.sideways, "none of it runs past the side").toBeLessThanOrEqual(0);
  expect(shown.gap, `${action} is clear of the text`).toBeGreaterThanOrEqual(0);
  await expectFullyInViewport(page.locator(box), "The suggestion");
  await expect(page.locator(action).filter({ visible: true })).toHaveCount(1);
  await expectFullyInViewport(page.locator(action).filter({ visible: true }), action);
  await expectFullyInViewport(page.getByRole("button", { name: "Send", exact: true }), "Send");
  await expectPageNoHorizontalOverflow(page);
  await expectNoHorizontalOverflow(page.locator(".composer"), "The composer");
  return shown.lines;
}

/** However tall the suggestion, the reply it follows can still be read above it. */
async function expectLastReplyReadable(page: Page) {
  await expect.poll(async () => {
    const reader = (await page.locator(".detail-reader").boundingBox())!;
    // The lines themselves, without the space around them.
    const reply = await page.getByText(/^Answer 4:/).evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const { top, bottom } = range.getBoundingClientRect();
      return { top, bottom };
    });
    return Math.min(reply.top - reader.y, reader.y + reader.height - reply.bottom);
  }, "the last reply is whole inside the transcript").toBeGreaterThanOrEqual(0);
}

test.describe("with a mouse and keyboard at 1280px", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  for (const sizing of ["the stylesheet", "the script"] as const) {
    test(`a 240-character suggestion is whole when ${sizing} sizes the box`, async ({ page }) => {
      if (sizing === "the script") await denyFieldSizing(page);
      await open(page, LONG);
      const input = page.locator(".composer-input");
      await expect(input).toHaveAttribute("placeholder", LONG);
      expect(await expectWhole(page, ".composer-input", ".composer-reply-hint kbd")).toBeGreaterThan(1.5);
      // The box gives the lines back with the suggestion.
      await input.press("Escape");
      await expect.poll(() => input.evaluate((element) => element.clientHeight)).toBeLessThanOrEqual(23);
    });
  }

  for (const sizing of ["the stylesheet", "the script"] as const) {
    test(`a suggestion stays whole as a docked panel narrows the composer, when ${sizing} sizes the box`, async ({ page }) => {
      if (sizing === "the script") await denyFieldSizing(page);
      await open(page, LONG);
      const input = page.locator(".composer-input");
      const before = await input.evaluate((element) => element.clientHeight);
      for (const width of [560, 1280]) {
        // Only the session gets narrower; the window keeps its size.
        await page.locator(".session-detail").evaluate((element, px) => {
          let frame: HTMLElement | null = element as HTMLElement;
          while (frame && !frame.style.width) frame = frame.parentElement;
          frame!.style.width = `${px}px`;
        }, width);
        await expect.poll(() => input.evaluate((element) => element.scrollHeight - element.clientHeight), `at ${width}px`).toBeLessThanOrEqual(1);
        await expectWhole(page, ".composer-input", ".composer-reply-hint kbd");
        if (width === 560) expect(await input.evaluate((element) => element.clientHeight)).toBeGreaterThan(before);
        else await expect.poll(() => input.evaluate((element) => element.clientHeight)).toBe(before);
      }
    });
  }

  for (const key of ["ArrowRight", "Tab"]) {
    test(`${key} accepts the suggestion without sending it, and typing goes on at its end`, async ({ page }) => {
      await open(page, SHORT);
      const input = page.locator(".composer-input");
      await expect(input).toHaveAccessibleName(/^Message Codex/);
      await input.focus();
      await page.keyboard.press(key);
      await expect(input).toHaveValue(SHORT);
      await expect(input).toBeFocused();
      await page.keyboard.type(" Thanks.");
      await expect(input).toHaveValue(`${SHORT} Thanks.`);
      await expect(page.locator("body")).not.toHaveAttribute("data-composer-action", "send");
    });
  }

  test("typed and pasted text replace the suggestion", async ({ page }) => {
    await open(page, SHORT);
    const input = page.locator(".composer-input");
    await input.focus();
    await page.keyboard.type("My own words");
    await expect(input).toHaveValue("My own words");
    await expect(page.locator(".composer-box")).not.toHaveClass(/is-suggesting/);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+x");
    await expect(input).toHaveValue("");
    await expect(page.locator(".composer-box")).toHaveClass(/is-suggesting/);
    await page.keyboard.press("ControlOrMeta+v");
    await expect(input).toHaveValue("My own words");
    await expect(page.locator(".composer-box")).not.toHaveClass(/is-suggesting/);
  });

  test("Escape dismisses it, after which Tab moves focus again", async ({ page }) => {
    await open(page, SHORT);
    const input = page.locator(".composer-input");
    await input.focus();
    await page.keyboard.press("Escape");
    await expect(input).toHaveAttribute("placeholder", /^Message Codex/);
    await expect(input).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(input).not.toBeFocused();
    await expect(input).toHaveValue("");
  });

  test("a dismissed suggestion stays dismissed after a reload, and another turn's shows", async ({ page }) => {
    await open(page, SHORT);
    const input = page.locator(".composer-input");
    await input.press("Escape");
    await expect(input).not.toHaveAttribute("placeholder", SHORT);
    await page.reload();
    await expect(input).toBeVisible();
    await expect(input).not.toHaveAttribute("placeholder", SHORT);
    await expect(page.locator(".composer-box")).not.toHaveClass(/is-suggesting/);
    await open(page, SHORT, "&suggestion-turn=turn-2");
    await expect(input).toHaveAttribute("placeholder", SHORT);
  });

  test("Shift+Tab moves focus with a suggestion on show", async ({ page }) => {
    await open(page, SHORT);
    const input = page.locator(".composer-input");
    await input.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(input).not.toBeFocused();
    await expect(input).toHaveValue("");
  });

  test("an input method composes over the suggestion", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "only Chromium's protocol drives an input method");
    await open(page, SHORT);
    const input = page.locator(".composer-input");
    await input.focus();
    const devtools = await page.context().newCDPSession(page);
    await devtools.send("Input.imeSetComposition", { text: "にほん", selectionStart: 3, selectionEnd: 3 });
    await expect(input).toHaveValue("にほん");
    await devtools.send("Input.insertText", { text: "日本" });
    await expect(input).toHaveValue("日本");
  });

  test("the suggestion is read out once and focus stays where it was", async ({ page }) => {
    await open(page, SHORT);
    await expect(page.locator("[data-suggestion-announcement]")).toHaveText(`Suggested follow-up: ${SHORT} Press Right Arrow to use it.`);
    await expect(page.locator(".composer-input")).not.toBeFocused();
  });
});

for (const [width, height] of [[320, 640], [393, 852]] as const) {
  test.describe(`on a ${width}px touch phone`, () => {
    test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });

    for (const sizing of ["the stylesheet", "the script"] as const) {
      test(`a 240-character suggestion is whole, idle and open, when ${sizing} sizes the box`, async ({ page }) => {
        if (sizing === "the script") await denyFieldSizing(page);
        await open(page, LONG);
        await expect(page.locator(".composer-box")).toHaveClass(/idle-collapsed/);
        await expect(page.locator(".composer-idle-preview")).toHaveText(LONG);
        expect(await expectWhole(page, ".composer-idle-preview", ".composer-use-suggestion")).toBeGreaterThan(4.5);
        await page.locator(".composer-idle-preview").tap();
        await expect(page.locator(".composer-box")).not.toHaveClass(/idle-collapsed/);
        await expect(page.locator(".composer-input")).toBeFocused();
        expect(await expectWhole(page, ".composer-input", ".composer-use-suggestion")).toBeGreaterThan(4.5);
        await expectLastReplyReadable(page);
      });
    }

    for (const [script, text] of [["Japanese", WIDE], ["capital W", "W".repeat(240)], ["words of capital W", WORDS]] as const) {
      for (const sizing of ["the stylesheet", "the script"] as const) {
        test(`240 wide characters (${script}) are whole too, when ${sizing} sizes the box`, async ({ page }) => {
          if (sizing === "the script") await denyFieldSizing(page);
          await open(page, text);
          await expectWhole(page, ".composer-idle-preview", ".composer-use-suggestion");
          await page.locator(".composer-idle-preview").tap();
          await expect(page.locator(".composer-input")).toBeFocused();
          expect(await expectWhole(page, ".composer-input", ".composer-use-suggestion")).toBeGreaterThan(10);
          await expectFullyInViewport(page.locator(".composer-box"), "The composer");
          await expectLastReplyReadable(page);
          // Only the suggestion is smaller: iOS zooms into a box whose own text is under 16px.
          await expect(page.locator(".composer-input")).toHaveCSS("font-size", "16px");
        });
      }
    }

    for (const sizing of ["the stylesheet", "the script"] as const) {
      test(`under the app's header 240 emoji are whole, with the reply above and Use beside, when ${sizing} sizes the box`, async ({ page }) => {
        if (sizing === "the script") await denyFieldSizing(page);
        await open(page, "😀".repeat(240), "", 48);
        const use = page.getByRole("button", { name: "Use Suggestion" });
        for (const box of [".composer-idle-preview", ".composer-input"] as const) {
          if (box === ".composer-input") {
            await page.locator(".composer-idle-preview").tap();
            await expect(page.locator(box)).toBeFocused();
          }
          expect(await page.locator(box).evaluate((element) => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
          await expectFullyInViewport(page.locator(box), "The suggestion");
          await expectLastReplyReadable(page);
          await expectPageNoHorizontalOverflow(page);
          await expectNoHorizontalOverflow(page.locator(".composer"), "The composer");
          const size = (await use.boundingBox())!;
          expect(size.width).toBeGreaterThanOrEqual(44);
          expect(size.height).toBeGreaterThanOrEqual(44);
          // Nothing the box shows covers anything else in it.
          expect(await page.locator(".composer-box").evaluate((element, text) => {
            const padding = (e: Element) => parseFloat(getComputedStyle(e).paddingRight);
            const parts = [...element.querySelectorAll(`${text}, .composer-bar button:not(.composer-idle-preview), .composer-use-suggestion`)]
              .filter((e) => e.getClientRects().length > 0)
              .map((e) => ({ e, r: e.getBoundingClientRect() }))
              .map(({ e, r }) => ({ name: e.getAttribute("aria-label") ?? e.className, left: r.left, right: r.right - (e.matches(text) ? padding(e) : 0), top: r.top, bottom: r.bottom }));
            return parts.flatMap((a, i) => parts.slice(i + 1)
              .filter((b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5)
              .map((b) => `${a.name} / ${b.name}`));
          }, box)).toEqual([]);
          await expect(use).toBeInViewport({ ratio: 1 });
          await expect(page.getByRole("button", { name: "Send", exact: true })).toBeInViewport({ ratio: 1 });
        }
        // An opening keyboard shortens the same page, and what accepts the suggestion stays in reach.
        for (const visible of [400, 320, height]) {
          await page.setViewportSize({ width, height: visible });
          await page.locator(".session-detail").evaluate((element, px) => {
            let frame: HTMLElement | null = element as HTMLElement;
            while (frame && !frame.style.height) frame = frame.parentElement;
            if (frame) frame.style.height = `${px}px`;
          }, visible - 48);
          for (const name of ["Use Suggestion", "Send"]) {
            await expect(page.getByRole("button", { name, exact: true }), `${name} at ${visible}px`).toBeInViewport({ ratio: 1 });
          }
        }
        // And with the keyboard gone the whole suggestion is back.
        await expect.poll(() => page.locator(".composer-input").evaluate((element) => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
        await expectLastReplyReadable(page);
      });
    }

    for (const sizing of ["the stylesheet", "the script"] as const) {
      test(`in Plan mode with a long model name, under the app's header, the widest words are whole too, when ${sizing} sizes the box`, async ({ page }) => {
        if (sizing === "the script") await denyFieldSizing(page);
        await open(page, WORDS, "&composer=claude&plan=1", 48);
        await expectWhole(page, ".composer-idle-preview", ".composer-use-suggestion");
        await page.locator(".composer-idle-preview").tap();
        await expect(page.locator(".composer-input")).toBeFocused();
        await expectWhole(page, ".composer-input", ".composer-use-suggestion");
        await expectLastReplyReadable(page);
        // Every control in the bar is whole, clear of the others and named, the model included.
        const controls = await page.locator(".composer-bar button").filter({ visible: true }).evaluateAll((buttons) => buttons.map((button) => {
          const { left, right, top, bottom, width, height } = button.getBoundingClientRect();
          return { name: button.getAttribute("aria-label") ?? button.textContent ?? "", left, right, top, bottom, width, height };
        }));
        expect(controls.map(({ name }) => name).filter((name) => name === "")).toEqual([]);
        expect(controls.some(({ name }) => /model/i.test(name))).toBe(true);
        const use = (await page.getByRole("button", { name: "Use Suggestion" }).boundingBox())!;
        expect(Math.min(use.width, use.height)).toBeGreaterThanOrEqual(44);
        expect(controls.flatMap((a, index) => controls.slice(index + 1)
          .filter((b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5)
          .map((b) => `${a.name} / ${b.name}`))).toEqual([]);
      });
    }

    test.describe("on a taller screen", () => {
      test.use({ viewport: { width, height: 720 } });

      for (const sizing of ["the stylesheet", "the script"] as const) {
        test(`the widest characters are whole at a larger browser font setting, when ${sizing} sizes the box`, async ({ page }) => {
          if (sizing === "the script") await denyFieldSizing(page);
          await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
            document.documentElement.style.fontSize = "24px";
          }));
          await open(page, WIDE, "", 48);
          for (const box of [".composer-idle-preview", ".composer-input"] as const) {
            if (box === ".composer-input") {
              await page.locator(".composer-idle-preview").tap();
              await expect(page.locator(box)).toBeFocused();
            }
            expect(await page.locator(box).evaluate((element) => element.scrollHeight - element.clientHeight), box).toBeLessThanOrEqual(1);
          }
        });
      }

      for (const [name, text] of [["the widest characters", WIDE], ["emoji", "😀".repeat(240)]] as const) {
        for (const sizing of ["the stylesheet", "the script"] as const) {
          test(`in Plan mode 240 of ${name} are whole when ${sizing} sizes the box`, async ({ page }) => {
            if (sizing === "the script") await denyFieldSizing(page);
            await open(page, text, "&composer=claude&plan=1", 48);
            await page.locator(".composer-idle-preview").tap();
            await expect(page.locator(".composer-input")).toBeFocused();
            await expectWhole(page, ".composer-input", ".composer-use-suggestion");
          });
        }
      }
    });

    test("the box follows the screen's height by itself, before the script fits it again", async ({ page }) => {
      await page.addInitScript(() => {
        const add = EventTarget.prototype.addEventListener;
        EventTarget.prototype.addEventListener = function (this: EventTarget, ...args: Parameters<typeof add>) {
          if (args[0] === "resize" && (this === window || this === window.visualViewport)) return;
          add.apply(this, args);
        };
      });
      await open(page, "W".repeat(240));
      await page.locator(".composer-idle-preview").tap();
      const input = page.locator(".composer-input");
      await expect(input).toBeFocused();
      const before = await input.evaluate((element) => element.clientHeight);
      for (const visible of [320, height]) {
        await page.setViewportSize({ width, height: visible });
        await expect.poll(() => input.evaluate((element) => element.clientHeight - parseFloat(getComputedStyle(element).maxHeight)),
          `the limit holds at ${visible}px`).toBeLessThanOrEqual(1);
      }
      await expect.poll(() => input.evaluate((element) => element.clientHeight)).toBe(before);
    });

    test.describe("from a short screen", () => {
      test.use({ viewport: { width, height: 640 } });

      for (const sizing of ["the stylesheet", "the script"] as const) {
        test(`the suggestion is whole when a taller screen, unannounced, sets it in larger type, when ${sizing} sizes the box`, async ({ page }) => {
          if (sizing === "the script") await denyFieldSizing(page);
          await silenceResizeAt(page, 852);
          await open(page, LONG);
          await page.locator(".composer-idle-preview").tap();
          const input = page.locator(".composer-input");
          await expect(input).toBeFocused();
          const type = () => input.evaluate((element) => parseFloat(getComputedStyle(element, "::placeholder").fontSize));
          const hidden = () => input.evaluate((element) => element.scrollHeight - element.clientHeight);
          const before = await type();
          expect(await hidden()).toBeLessThanOrEqual(1);
          await page.setViewportSize({ width, height: 852 });
          await expect.poll(type).toBeGreaterThan(before);
          await expect.poll(hidden).toBeLessThanOrEqual(1);
        });
      }
    });

    for (const sizing of ["the stylesheet", "the script"] as const) {
      test(`the suggestion is whole again each time the screen grows back unannounced, when ${sizing} sizes the box`, async ({ page }) => {
        if (sizing === "the script") await denyFieldSizing(page);
        await silenceResizeAt(page, height);
        await open(page, WIDE);
        await page.locator(".composer-idle-preview").tap();
        const input = page.locator(".composer-input");
        await expect(input).toBeFocused();
        const layout = () => page.locator(".composer-box").evaluate((element) => {
          const text = element.querySelector(".composer-input")!;
          return { hidden: Math.max(0, text.scrollHeight - text.clientHeight - 1), height: text.clientHeight, wide: element.hasAttribute("data-suggestion-wide") };
        });
        const before = await layout();
        expect(before.hidden).toBe(0);
        for (let round = 0; round < 3; round++) {
          for (const visible of [400, 320]) {
            await page.setViewportSize({ width, height: visible });
          }
          // No font shows it whole here.
          await expect.poll(async () => (await layout()).hidden, "it scrolls at 320px").toBeGreaterThan(0);
          await expect.poll(async () => (await layout()).wide, "Use is beside it at 320px").toBe(false);
          await page.setViewportSize({ width, height });
          await expect.poll(layout, `restore ${round + 1}`).toEqual(before);
        }
      });
    }

    test("under the app's header the longest suggestion leaves the reply readable, and an open keyboard leaves Use and Send", async ({ page }) => {
      const text = "W".repeat(240);
      await open(page, text, "", 48);
      await page.locator(".composer-idle-preview").tap();
      await expectWhole(page, ".composer-input", ".composer-use-suggestion");
      await expectLastReplyReadable(page);
      // The keyboard shrinks the page, as it does where `interactive-widget` is honoured.
      for (const visible of [400, 320]) {
        await page.setViewportSize({ width, height: visible });
        await open(page, text, "", 48);
        await page.locator(".composer-idle-preview").tap();
        await expect(page.locator(".composer-input")).toBeFocused();
        // `toBeInViewport` also counts what the session's own frame cuts off.
        for (const name of ["Use Suggestion", "Send"]) {
          await expect(page.getByRole("button", { name, exact: true }), `${name} at ${visible}px`).toBeInViewport({ ratio: 1 });
        }
        // The box keeps to its limit, and what it can't show scrolls inside it.
        const box = await page.locator(".composer-input").evaluate((element) => {
          element.scrollTop = element.scrollHeight;
          return { height: element.clientHeight, limit: parseFloat(getComputedStyle(element).maxHeight), below: element.scrollHeight - element.clientHeight - element.scrollTop };
        });
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeLessThanOrEqual(Math.ceil(box.limit));
        expect(box.below).toBeLessThanOrEqual(1);
        // Nor is it cut off: at 320px tall the narrow phone can't show it all at once.
        if (visible === 320 && width === 320) {
          expect(await page.locator(".composer-input").evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        }
      }
    });

    test("Use fills the draft from the idle composer, ready to edit", async ({ page }) => {
      await open(page, SHORT);
      const use = page.getByRole("button", { name: "Use Suggestion" });
      const size = (await use.boundingBox())!;
      expect(size.width).toBeGreaterThanOrEqual(44);
      expect(size.height).toBeGreaterThanOrEqual(44);
      await use.tap();
      const input = page.locator(".composer-input");
      await expect(input).toBeVisible();
      await expect(input).toHaveValue(SHORT);
      await expect(input).toBeFocused();
      expect(await input.evaluate((element: HTMLTextAreaElement) => element.selectionStart)).toBe(SHORT.length);
      await expect(use).toHaveCount(0);
      await expect(page.locator("body")).not.toHaveAttribute("data-composer-action", "send");
    });

    test("Use fills the draft from the open composer too", async ({ page }) => {
      await open(page, SHORT);
      await page.locator(".composer-idle-preview").tap();
      const use = page.getByRole("button", { name: "Use Suggestion" });
      const size = (await use.boundingBox())!;
      expect(size.width).toBeGreaterThanOrEqual(44);
      expect(size.height).toBeGreaterThanOrEqual(44);
      await use.tap();
      await expect(page.locator(".composer-input")).toHaveValue(SHORT);
      await expect(page.locator(".composer-input")).toBeFocused();
    });
  });
}

test.describe("in a narrow window with a mouse", () => {
  test.use({ viewport: { width: 393, height: 852 } });

  test("Use works from the keyboard and leaves the composer open", async ({ page }) => {
    await open(page, SHORT);
    await page.getByRole("button", { name: "Use Suggestion" }).focus();
    await page.keyboard.press("Enter");
    const input = page.locator(".composer-input");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(SHORT);
    await expect(page.locator(".composer-box")).not.toHaveClass(/idle-collapsed/);
  });
});
