import { expect, test, type Page } from "@playwright/test";

/** #1728: a running session that is opened receives its current turn live before its opening read
 * lands. When the live subscription is replaced meanwhile (another session became busy), the reader
 * must still load the bounded opening and keep earlier activity reachable, without a refresh. */

const LIVE_TURN = [61, 62, 63];

async function openRunningSession(page: Page, url: string) {
  await page.goto(url);
  await expect(page.locator("body")).toHaveAttribute("data-opening-request-count", /^[1-9]/u);
  await expect(page.locator("body")).toHaveAttribute("data-subscription-revision", "1");
  const reader = page.getByRole("region", { name: "Session Activity", exact: true });
  // The current turn streams in before the opening read answers.
  await page.evaluate((seqs) => window.__renegotiatedOpening.emit(seqs), LIVE_TURN);
  await expect.poll(() => page.evaluate(() => window.__renegotiatedOpening.sequences())).toEqual(LIVE_TURN);
  // Another session starts working, so the live subscription is replaced while the opening is held.
  await page.evaluate(() => window.__renegotiatedOpening.busyElsewhere());
  await expect(page.locator("body")).toHaveAttribute("data-subscription-revision", "2");
  return reader;
}

async function expectEarlierActivityReachable(page: Page) {
  const reader = page.getByRole("region", { name: "Session Activity", exact: true });
  await expect(reader.getByText("Current turn: keep the earlier activity after the subscription changes.", { exact: true }))
    .toBeVisible();
  const loadEarlier = reader.getByRole("button", { name: /^Load Earlier Activity/u });
  await expect(loadEarlier).toBeVisible();
  await expect(loadEarlier).toBeEnabled();
  await loadEarlier.click();
  await expect(reader.getByText(/^Answer 20:/u)).toBeAttached();
  await expect(reader.getByText(/^Question 20:/u)).toBeAttached();
  await expect(reader).toHaveAttribute("aria-busy", "false");
  // A later live row still lands, and no seq is rendered twice after the windows merge.
  await page.evaluate(() => window.__renegotiatedOpening.emit([64]));
  await expect(reader.getByText("A later live answer lands after the history recovered.", { exact: true })).toBeVisible();
  const sequences = await page.evaluate(() => window.__renegotiatedOpening.sequences());
  expect(new Set(sequences).size).toBe(sequences.length);
  expect(sequences.slice(-4)).toEqual([61, 62, 63, 64]);
  expect(sequences[0]).toBeLessThan(61);
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }, { width: 320, height: 640 }]) {
  test.describe(`renegotiated opening at ${viewport.width}px (#1728)`, () => {
    test.use({ viewport });

    test("a replaced live subscription still loads the opening and earlier activity", async ({ page }) => {
      const reader = await openRunningSession(page, "/transcript-states-e2e.html?state=renegotiated-opening");
      await expect(reader).toHaveAttribute("aria-busy", "true");
      await page.evaluate(() => window.__renegotiatedOpening.release());
      await expectEarlierActivityReachable(page);
      await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
    });

    test("a live row that lands after the opening response was assembled is kept once", async ({ page }) => {
      const reader = await openRunningSession(page, "/transcript-states-e2e.html?state=renegotiated-opening");
      // The server assembles the opening (the current turn through seq 63), then seq 64 reaches the
      // browser live while that response is still in flight. Later reads cannot return seq 64, so
      // only the copy that arrived live can show it.
      await page.evaluate(() => window.__renegotiatedOpening.capture());
      await page.evaluate(() => window.__renegotiatedOpening.emitLiveOnly([64]));
      await page.evaluate(() => window.__renegotiatedOpening.release());
      // The opening window ends at its response's tail, so the newer row waits behind the reader's
      // later-activity control rather than being dropped.
      await expect(reader.getByText("Current turn: keep the earlier activity after the subscription changes.", { exact: true }))
        .toBeVisible();
      const later = page.getByRole("region", { name: "Later Activity", exact: true });
      await later.getByRole("button", { name: "Load Later Activity", exact: true }).click();
      await expect(reader.getByText("A later live answer lands after the history recovered.", { exact: true })).toHaveCount(1);
      await expect(later).toHaveCount(0);
      await expect(reader).toHaveAttribute("aria-busy", "false");
      await expect.poll(() => page.evaluate(() => window.__renegotiatedOpening.sequences())).toEqual([61, 62, 63, 64]);
      await expectEarlierActivityReachable(page);
    });

    test("switching away and back, then another renegotiation, still loads the opening", async ({ page }) => {
      await openRunningSession(page, "/transcript-states-e2e.html?state=renegotiated-opening");
      const body = page.locator("body");
      await page.evaluate(() => window.__renegotiatedOpening.switchTo("busy-elsewhere-session"));
      await expect(body).toHaveAttribute("data-subscription-revision", "3");
      await expect.poll(() => page.evaluate(() => window.__renegotiatedOpening.sequences())).toEqual([]);
      await page.evaluate(() => window.__renegotiatedOpening.switchTo("transcript-states-session"));
      await expect(body).toHaveAttribute("data-subscription-revision", "4");
      // Back on the running session, its next live row arrives before the reopened opening lands,
      // and the other session finishing replaces the subscription once more.
      await page.evaluate(() => window.__renegotiatedOpening.emit([64]));
      await expect.poll(() => page.evaluate(() => window.__renegotiatedOpening.sequences())).toEqual([64]);
      await page.evaluate(() => window.__renegotiatedOpening.idleElsewhere());
      await expect(body).toHaveAttribute("data-subscription-revision", "5");
      await page.evaluate(() => window.__renegotiatedOpening.release());
      await expectEarlierActivityReachable(page);
    });

    test("a failed opening after renegotiation shows Retry, which recovers the same history", async ({ page }) => {
      await openRunningSession(page, "/transcript-states-e2e.html?state=renegotiated-opening&opening=fail");
      await page.evaluate(() => window.__renegotiatedOpening.release());
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await expect(retry).toBeVisible();
      await retry.click();
      await expect(retry).toHaveCount(0);
      await expectEarlierActivityReachable(page);
    });
  });
}
