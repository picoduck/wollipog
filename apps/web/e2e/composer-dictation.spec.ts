import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { fakeMicrophone, microphoneLog, speak, stubDictationServer, type DictationServer } from "./dictation-fixture";
import { pinWidestFace } from "./font-geometry";
import { expectFullyInViewport, expectPageNoHorizontalOverflow } from "./layout-invariants";

/**
 * Dictation in the composer (#2193): the mic toggles on a tap and works while held, a strip takes
 * the place of the bar's left group, and the words join the message once they are clean. Chromium's
 * own microphone plays the bundled test recording; most tests swap in one that speaks on cue.
 */

const EVIDENCE = "test-results/composer-dictation-evidence";
const capture = process.env.CAPTURE_ISSUE_2193 === "1";
const RECORDING = fileURLToPath(new URL("../public/dictation-test.wav", import.meta.url));

test.use({
  launchOptions: {
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${RECORDING}`,
    ],
  },
});

let server: DictationServer;

/** Opens the composer with a key saved and a microphone that speaks on cue. */
async function openComposer(page: Page, width: number, height: number, extra = "", expand = true) {
  await fakeMicrophone(page);
  server = await stubDictationServer(page);
  await showComposer(page, width, height, extra, expand);
}

async function showComposer(page: Page, width: number, height: number, extra = "", expand = true) {
  await page.setViewportSize({ width, height });
  await page.goto(`/session-usage-e2e.html?width=${width}&height=${height - 40}&composer=codex${extra}`);
  await expect(page.locator(".composer-box")).toBeVisible();
  const idlePreview = page.locator(".composer-idle-preview");
  if (expand && await idlePreview.isVisible()) {
    await idlePreview.click();
    await expect(page.locator(".composer-input")).toBeFocused();
  }
}

/** A cleanup the test lets go of. */
function heldCleanup(): () => void {
  let release = () => {};
  server.cleanup = new Promise((resolve) => { release = resolve; });
  return () => release();
}

/**
 * The strip's fit checks run in the machine's own face and again with the widest installed face
 * pinned on the bar (#2557), so a strip that only fits a narrow face fails wherever a wide face is
 * installed, not only on a runner whose default happens to be wide. Returns the face to name in
 * assertion messages.
 */
async function measuredFace(page: Page, pinned: boolean) {
  if (!pinned) return "the machine's own face";
  return pinWidestFace(page, page.locator(".composer-bar"));
}

/** The pin is on the bar, so it must still reach the strip that replaces the bar's left group. */
async function expectPinReaches(element: Locator, face: string, pinned: boolean) {
  if (!pinned) return;
  expect(await element.evaluate((node) => getComputedStyle(node).fontFamily), `the strip is set in ${face}`)
    .toContain(face);
}

/** A touch held on the control for `ms` before it lifts. */
async function touch(page: Page, control: Locator, ms: number) {
  const box = await control.boundingBox();
  expect(box).not.toBeNull();
  const point = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await page.waitForTimeout(ms);
  return async () => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
  };
}

/** A mouse button held on the control for `ms` before it lifts. */
async function mousePress(page: Page, control: Locator, ms: number) {
  const box = await control.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(ms);
  return () => page.mouse.up();
}

test("the real microphone path sends 16 kHz speech and adds the cleaned text to the message", async ({ page }) => {
  server = await stubDictationServer(page);
  server.transcript = "um ask not what your country can do for you";
  server.cleaned = "Ask not what your country can do for you.";
  await showComposer(page, 1440, 900);
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.locator(".dictation-timer")).toHaveText("00:04", { timeout: 15_000 });
  await page.getByRole("button", { name: "Stop Dictating" }).click();
  await expect(page.locator(".composer-input")).toHaveValue("Ask not what your country can do for you.");
  await expect(page.locator(".dictation-strip")).toHaveCount(0);

  expect(server.uploads).toHaveLength(1);
  const [wav] = server.uploads;
  expect(wav!.toString("latin1", 0, 4)).toBe("RIFF");
  expect([wav!.readUInt16LE(22), wav!.readUInt32LE(24), wav!.readUInt16LE(34)], "mono, 16 kHz, 16-bit").toEqual([1, 16_000, 16]);
  const samples = new Int16Array(wav!.buffer.slice(wav!.byteOffset + 44, wav!.byteOffset + wav!.length));
  expect(samples.length / 16_000, "silence is shortened, speech is not").toBeGreaterThan(1.5);
  expect(Math.max(...samples.map(Math.abs)), "the speech is audible").toBeGreaterThan(3_000);
});

test("Enter and Space on the focused mic toggle dictation, and focus stays on the mic", async ({ page }) => {
  await openComposer(page, 1440, 900);
  const mic = page.getByRole("button", { name: "Dictate" });
  await expect(mic).toHaveAttribute("title", "Tap to dictate, or hold and release");
  await mic.focus();
  await page.keyboard.press("Enter");
  const stop = page.getByRole("button", { name: "Stop Dictating" });
  await expect(stop).toHaveAttribute("aria-pressed", "true");
  await expect(stop).toBeFocused();
  const strip = page.getByRole("status").filter({ hasText: "Listening…" });
  await expect(strip).toContainText("Tap mic to stop");
  await expect(page.locator(".cbar-left")).toHaveCount(0);
  await expect(strip.locator(".dictation-timer")).toHaveText("00:00");
  await expect(strip.locator(".dictation-timer")).toHaveText("00:01", { timeout: 2_500 });
  // A long recording is transcribed as it goes, and a desktop strip has room for the words.
  await speak(page, 14);
  await expect(strip.locator(".dictation-interim")).toBeVisible();
  await expect(strip.locator(".dictation-interim")).toHaveText("fix the sidebar");
  await expect(strip.locator(".dictation-hint")).toBeVisible();
  await expect(page.locator(".composer-input")).toHaveValue("");

  const release = heldCleanup();
  await page.keyboard.press("Space");
  const cleaning = page.getByRole("button", { name: "Cleaning Up Dictation" });
  await expect(cleaning).toBeFocused();
  await expect(page.locator(".dictation-strip")).toContainText("Cleaning Up…");
  await expect.poll(() => microphoneLog(page), "the microphone closes before the text is ready").toEqual(["open", "close"]);
  release();
  await expect(page.locator(".composer-input")).toHaveValue("fix the sidebar");
  await expect(page.locator(".dictation-strip")).toHaveCount(0);
  await expect(page.locator(".cbar-left")).toBeVisible();
  // Ready to send: focus follows the words from the mic to the message.
  await expect(page.locator(".composer-input")).toBeFocused();
});

test("Escape in the composer ends dictation and keeps the words", async ({ page }) => {
  await openComposer(page, 1440, 900, "&draft=First,");
  const composer = page.locator(".composer-input");
  await composer.focus();
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.locator(".dictation-label")).toHaveText("Listening…");
  await expect(composer).toBeFocused();
  await speak(page);
  await page.keyboard.press("Escape");
  await expect(composer).toHaveValue("First, fix the sidebar");
  await expect(page.getByRole("button", { name: "Dictate" })).toHaveAttribute("aria-pressed", "false");
  await expect(composer).toBeFocused();
});

test("Send ends the recording and leaves the words to be read before they go", async ({ page }) => {
  await openComposer(page, 1440, 900);
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.locator(".dictation-label")).toHaveText("Listening…");
  await speak(page);
  await send.click();
  await expect(page.locator(".composer-input")).toHaveValue("fix the sidebar");
  await expect(send).toBeEnabled();
});

test("Discard Dictation drops the words and closes the microphone", async ({ page }) => {
  await openComposer(page, 1440, 900, "&draft=Keep");
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.locator(".dictation-label")).toHaveText("Listening…");
  await speak(page);
  await page.getByRole("button", { name: "Discard Dictation" }).click();
  await expect(page.locator(".cbar-left")).toBeVisible();
  await expect.poll(() => microphoneLog(page)).toEqual(["open", "close"]);
  await expect(page.locator(".composer-input")).toHaveValue("Keep");
  expect(server.uploads).toEqual([]);
});

test("a cleanup that fails adds the words as they were transcribed and says so", async ({ page }) => {
  await openComposer(page, 1440, 900);
  server.failCleanup = { error: "Your OpenRouter key is out of credit or over its limit.", code: "dictation_no_credit", retryable: false };
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.locator(".dictation-label")).toHaveText("Listening…");
  await speak(page);
  await page.getByRole("button", { name: "Stop Dictating" }).click();
  await expect(page.locator(".composer-input")).toHaveValue("fix the sidebar");
  await expect(page.locator(".toast")).toContainText("Your OpenRouter key is out of credit or over its limit.");
});

test("a recording that cannot be transcribed is kept, and Try Again adds it", async ({ page }) => {
  await openComposer(page, 1440, 900);
  server.failTranscription = { error: "Your OpenRouter key was rejected.", code: "dictation_key_rejected", retryable: false };
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.locator(".dictation-label")).toHaveText("Listening…");
  await speak(page);
  await page.getByRole("button", { name: "Stop Dictating" }).click();
  const toast = page.locator(".toast").filter({ hasText: "Your dictation couldn't be transcribed." });
  await expect(toast).toContainText("Your OpenRouter key was rejected.");
  await expect(page.locator(".composer-input")).toHaveValue("");
  server.failTranscription = null;
  await toast.getByRole("button", { name: "Try Again" }).click();
  await expect(page.locator(".composer-input")).toHaveValue("fix the sidebar");
  await expect(toast).toHaveCount(0);
});

/** Dictates this many times with a transcription that fails, leaving a kept recording for each. */
async function keepRecordings(page: Page, count: number) {
  // The page leaves 40px under the composer. Notices clear a composer only at the bottom, as in the app.
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width, height: height - 40 });
  server.failTranscription = { error: "Your OpenRouter key was rejected.", code: "dictation_key_rejected", retryable: false };
  for (let index = 0; index < count; index += 1) {
    await page.getByRole("button", { name: "Dictate" }).click();
    await expect(page.locator(".dictation-label")).toHaveText("Listening…");
    await speak(page);
    await page.getByRole("button", { name: "Stop Dictating" }).click();
    await expect.poll(() => server.uploads.length).toBe(index + 1);
    await expect(page.locator(".toast").first()).toContainText("couldn't be transcribed");
    await expect(page.getByRole("button", { name: "Dictate" })).toBeVisible();
  }
}

for (const { width, height } of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`${width}px: six kept recordings leave the message and the mic usable, and each can be reached`, async ({ page }) => {
    await openComposer(page, width, height, "&draft=Fix%20the%20header%20spacing");
    await keepRecordings(page, 6);
    await expectPageNoHorizontalOverflow(page);
    await expectFullyInViewport(page.locator(".toast").first().getByRole("button", { name: "Try Again" }), "The newest Try Again");
    await expectFullyInViewport(page.locator(".composer-input"), "The message");
    // Clicked for real, so a notice drawn over the mic would fail here.
    await page.getByRole("button", { name: "Dictate" }).click({ trial: true });
    await page.getByRole("button", { name: /More/ }).filter({ hasText: "+" }).click();
    await expect(page.locator(".toast-region").getByRole("button", { name: "Try Again" })).toHaveCount(6);
  });
}

test("without a key the mic is red and leads to Settings", async ({ page }) => {
  await stubDictationServer(page, { key: false });
  await showComposer(page, 1440, 900);
  const mic = page.getByRole("button", { name: "Dictation Unavailable" });
  await expect(mic).toBeVisible();
  const isRed = () => mic.evaluate((element) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--red)";
    element.append(probe);
    const matches = getComputedStyle(probe).color === getComputedStyle(element).color;
    probe.remove();
    return matches;
  });
  expect(await isRed(), "the mic is drawn in the error color").toBe(true);
  await mic.click();
  await expect.poll(isRed, "and stays so under the pointer").toBe(true);
  const popover = page.getByRole("group", { name: "Dictation Unavailable" });
  await expect(popover).toContainText("Voice dictation needs an OpenRouter API key.");
  await expect(popover.getByRole("button", { name: "Open Settings" })).toBeVisible();
  const box = await popover.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(1440);
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(mic).toBeFocused();
});

test("the Listening dot pulses, and holds still with reduced motion", async ({ page }) => {
  await openComposer(page, 1440, 900);
  await page.getByRole("button", { name: "Dictate" }).click();
  const dot = page.locator(".dictation-dot");
  await expect(dot).toBeVisible();
  const box = await dot.boundingBox();
  expect(box?.width).toBeCloseTo(8, 0);
  expect(box?.height).toBeCloseTo(8, 0);
  expect(await dot.evaluate((element) => getComputedStyle(element).animationName)).toBe("pulse");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await dot.evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
  // The state stays in words.
  await expect(page.getByRole("status").filter({ hasText: "Listening…" })).toBeVisible();
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true });

  for (const pinned of [false, true]) {
    test(`a hold says to release, and releasing stops; the strip keeps the bar to one row with words in it${pinned ? ", in the widest installed face" : ""}`, async ({ page }) => {
      await openComposer(page, 390, 844);
      const face = await measuredFace(page, pinned);
      const mic = page.getByRole("button", { name: "Dictate" });
      const release = await touch(page, mic, 700);
      const strip = page.getByRole("status").filter({ hasText: "Listening…" });
      await expect(strip).toContainText("Release to stop");
      await expect(page.getByRole("button", { name: "Stop Dictating" })).toHaveAttribute("aria-pressed", "true");
      await release();
      // Nothing was said, so the bar comes straight back.
      await expect(page.getByRole("button", { name: "Dictate" })).toHaveAttribute("aria-pressed", "false");
      expect(await microphoneLog(page)).toEqual(["open", "close"]);

      const tap = await touch(page, mic, 100);
      await tap();
      await expect(strip).toContainText("Tap mic to stop");
      server.transcript = "move the settings link under the account menu and rename it";
      await speak(page, 14);
      const interim = strip.locator(".dictation-interim");
      await expect(interim).toHaveText("move the settings link under the account menu and rename it");
      await expect(page.locator(".composer-input")).toHaveValue("");
      // A phone strip has no room for the hint and the words together: the stop hint stays, and the
      // words wait for the message.
      await expect(interim).toBeHidden();
      await expect(strip.locator(".dictation-hint")).toBeVisible();
      await expect(strip.locator(".dictation-hint")).toHaveText("Tap mic to stop");
      await expectPinReaches(strip.locator(".dictation-hint"), face, pinned);
      const layout = await page.locator(".composer-bar").evaluate((bar) => {
        const stripBox = bar.querySelector(".dictation-strip")!.getBoundingClientRect();
        const micBox = bar.querySelector('button[aria-label="Stop Dictating"]')!.getBoundingClientRect();
        const hint = bar.querySelector(".dictation-hint")!;
        const label = bar.querySelector(".dictation-label")!.getBoundingClientRect();
        return {
          stripRight: stripBox.right,
          micLeft: micBox.left,
          hintRight: hint.getBoundingClientRect().right,
          hintTruncated: hint.scrollWidth > hint.clientWidth,
          labelWidth: label.width,
          timerNumerals: getComputedStyle(bar.querySelector(".dictation-timer")!).fontVariantNumeric,
          rows: new Set([...bar.querySelectorAll(".dictation-strip > :not(.dictation-interim), button")]
            .map((element) => Math.round(element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2))).size,
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        };
      });
      expect(layout.rows, `the strip and the controls share one row in ${face}`).toBe(1);
      expect(layout.stripRight, `the strip ends before the mic in ${face}`).toBeLessThanOrEqual(layout.micLeft);
      expect(layout.hintRight, `the hint stays inside the strip in ${face}`).toBeLessThanOrEqual(layout.stripRight + 0.5);
      expect(layout.hintTruncated, `the hint reads in full in ${face}`).toBe(false);
      expect(layout.timerNumerals, "the small-type timer keeps a steady width as it ticks").toBe("tabular-nums");
      expect(layout.labelWidth, `"Listening…" keeps its width in ${face}`).toBeGreaterThan(0);
      expect(layout.overflow, `the page does not scroll sideways in ${face}`).toBe(false);

      await (await touch(page, page.getByRole("button", { name: "Stop Dictating" }), 100))();
      await expect(page.locator(".composer-input")).toHaveValue("move the settings link under the account menu and rename it");
      await expect(interim).toHaveCount(0);
    });
  }
});

test.describe("on a narrow phone", () => {
  test.use({ hasTouch: true });

  for (const pinned of [false, true]) for (const width of [320, 360, 390, 430]) {
    test(`${width}px: the strip's contents stay inside it, beside the mic${pinned ? ", in the widest installed face" : ""}`, async ({ page }) => {
      await openComposer(page, width, 844);
      const face = await measuredFace(page, pinned);
      await page.getByRole("button", { name: "Dictate" }).click();
      const strip = page.locator(".dictation-strip");
      await expect(strip).toBeVisible();
      await expectPinReaches(strip, face, pinned);
      const fit = await strip.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const shown = [...element.children].filter((child) => getComputedStyle(child).display !== "none");
        return {
          inside: shown.every((child) => child.getBoundingClientRect().right <= box.right + 0.5),
          hint: shown.some((child) => child.classList.contains("dictation-hint")),
        };
      });
      expect(fit.inside, `the strip's contents stay inside it in ${face}`).toBe(true);
      // From a 390px phone up there is room for the hint.
      expect(fit.hint, `the hint shows from 390px up in ${face}`).toBe(width >= 390);
      await expect(strip).toContainText("Listening…");
    });
  }
});

test.describe("UI evidence (#2193)", () => {
  test.skip(!capture, "set CAPTURE_ISSUE_2193=1 to capture the evidence screenshots");

  for (const { width, height, touch: coarse } of [
    { width: 1440, height: 900, touch: false },
    { width: 390, height: 844, touch: true },
  ]) {
    test.describe(`${width}px`, () => {
      test.use({ hasTouch: coarse });

      for (const theme of ["dark", "light"] as const) {
        test(`${theme}: idle, listening with words, cleaning up, held, unavailable, and disabled on a stopped session`, async ({ page }) => {
          const shot = (name: string) => page.locator(".composer").screenshot({
            path: `${EVIDENCE}/after-${width}-${theme}-${name}.png`,
            animations: "disabled",
          });
          const setTheme = () => page.evaluate((next) => { document.documentElement.dataset.theme = next; }, theme);

          await openComposer(page, width, height, "&draft=Fix%20the%20header%20spacing");
          await setTheme();
          await page.locator(".composer-input").focus();
          await shot("idle");

          const press = coarse ? touch : mousePress;
          const mic = page.getByRole("button", { name: "Dictate" });
          await (await press(page, mic, 80))();
          await expect(page.locator(".dictation-label")).toHaveText("Listening…");
          server.transcript = "and keep the title on one line";
          await speak(page, 14);
          // Shown beside the hint on a desktop strip; a phone strip keeps the hint instead.
          await expect(page.locator(".dictation-interim")).toHaveCount(1);
          await page.waitForTimeout(2_100);
          await shot("listening");

          const clean = heldCleanup();
          await (await press(page, page.getByRole("button", { name: "Stop Dictating" }), 80))();
          await expect(page.locator(".dictation-label")).toHaveText("Cleaning Up…");
          await shot("cleaning-up");
          clean();
          await expect(mic).toHaveAttribute("aria-pressed", "false");
          await shot("added");
          const release = await press(page, mic, 700);
          await expect(page.locator(".dictation-hint")).toHaveText("Release to stop");
          await shot("held");
          await release();

          await stubDictationServer(page, { key: false });
          await showComposer(page, width, height, "&draft=Fix%20the%20header%20spacing");
          await setTheme();
          await page.getByRole("button", { name: "Dictation Unavailable" }).click();
          await expect(page.getByRole("group", { name: "Dictation Unavailable" })).toBeVisible();
          await page.screenshot({ path: `${EVIDENCE}/after-${width}-${theme}-unavailable.png`, animations: "disabled" });

          await openComposer(page, width, height, "&draft=Fix%20the%20header%20spacing");
          await setTheme();
          await keepRecordings(page, 6);
          await page.screenshot({ path: `${EVIDENCE}/after-${width}-${theme}-six-kept.png`, animations: "disabled" });

          // A stopped session's phone composer stays a capsule: it cannot take a message to expand for.
          await stubDictationServer(page);
          await showComposer(page, width, height, "&action=restart", false);
          await setTheme();
          await expect(page.getByRole("button", { name: "Dictate" })).toBeDisabled();
          await shot("disabled-stopped");
        });
      }
    });
  }
});
