import { expect, test, type Page, type Route } from "@playwright/test";

const requests = (page: Page) => page.locator(".request-panel");
const connect = (page: Page, value: boolean) =>
  page.evaluate((online) => window.__WOLLIPOG_REQUEST_SURFACES_E2E__.setConnected(online), value);
const downloads = (page: Page) => page.evaluate(() => window.__WOLLIPOG_REQUEST_SURFACES_E2E__.artifactRequests());

// Drive the real poller and its AbortSignal. Leave responses outstanding until the assertion that
// needs them, including after the client has already abandoned a timed-out request.
async function start(page: Page, items: number) {
  const pending: Route[] = [];
  await page.route("**/api/sessions/parent/descendant-requests", (route) => { pending.push(route); });
  const next = async () => {
    await expect.poll(() => pending.length).toBeGreaterThan(0);
    return pending.shift()!;
  };
  await page.goto(`/request-surfaces-e2e.html?scenario=polling&panel=requests&live&items=${items}&artifacts=mixed`);
  await expect(page.locator(".request-panel-skeleton")).toBeVisible();
  const child = await page.evaluate(() => window.__WOLLIPOG_REQUEST_SURFACES_E2E__.evidenceChild());
  const ready = async () => (await next()).fulfill({ json: { requests: [child] } });
  await ready();
  await expect(page.locator(".ev-tile")).toHaveCount(items);
  return { next, ready, child };
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  test(`evidence survives rejection, deadline and reconnect at ${viewport.width}px`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize(viewport);
    const { next, ready } = await start(page, 3);
    const tiles = page.locator(".ev-tile");
    await tiles.nth(1).getByRole("link").click();
    for (const tile of await tiles.all()) await tile.getByRole("checkbox").check();
    const approve = requests(page).getByRole("button", { name: "Approve", exact: true });
    const deny = requests(page).getByRole("button", { name: "Deny", exact: true });
    await expect(approve).toBeEnabled();
    const loaded = await downloads(page);
    const rejection = await next();
    await tiles.nth(2).locator(".ev-thumb").click();
    const video = page.locator(".ev-viewer-media");
    const source = await video.evaluate(async (v: HTMLVideoElement) => {
      await v.play();
      return v.src;
    });
    await rejection.abort();
    const retry = requests(page).getByRole("button", { name: "Retry Now", includeHidden: true });
    await expect(retry).toBeVisible();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.25);
    const position = await video.evaluate((v: HTMLVideoElement) => { v.pause(); return v.currentTime; });
    // Automatic retry exceeds the full ten-second deadline.
    const expired = await next();
    await expect(retry).toHaveCount(0);
    await expect(retry).toBeVisible({ timeout: 13_000 });
    await connect(page, false);
    await expect(requests(page)).toContainText("when you reconnect");
    await connect(page, true);
    await expect(requests(page)).toContainText("Checking this request again");
    await ready();
    await expect(requests(page).locator(".notice")).toHaveCount(0);
    await expired.fulfill({ json: { requests: [] } });
    await expect(video).toHaveAttribute("src", source);
    expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(position);
    await page.keyboard.press("Escape");
    await expect(approve).toBeEnabled();
    await expect(page.locator(".ev-progress")).toHaveText("3 of 3 reviewed");
    await (await next()).fulfill({ status: 503 });
    await expect(approve).toBeDisabled();
    await expect(deny).toBeDisabled();
    await retry.click();
    await expect(deny).toBeDisabled();
    await expect(approve).toBeDisabled();
    await ready();
    await expect(approve).toBeEnabled();
    await expect(deny).toBeEnabled();
    expect(await downloads(page)).toEqual(loaded);
    await (await next()).fulfill({ json: { requests: [] } });
    await expect(requests(page)).toContainText("Nothing Waiting");
    await expect(tiles).toHaveCount(0);
  });

  test(`a crowded evidence review stays usable until access is lost at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const { next } = await start(page, 8);
    await (await next()).abort();
    const retry = requests(page).getByRole("button", { name: "Retry Now" });
    await expect(retry).toBeVisible();
    for (const target of [retry, page.locator(".request-card-foot button").first(),
      page.locator(".request-card-foot button").last(), page.locator(".ev-tile").first()]) {
      await expect(target).toBeInViewport({ ratio: 1 });
      const rect = (await target.boundingBox())!;
      expect(Math.min(rect.height, rect.width)).toBeGreaterThanOrEqual(24);
    }
    for (const selector of ["#right-panel", ".request-panel", ".request-panel-detail", ".request-panel-detail-head"]) {
      expect(await page.locator(selector).evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
    }
    await retry.click();
    await (await next()).fulfill({ status: 403 });
    await expect(requests(page)).toContainText("Couldn't Load Requests");
    await expect(page.locator(".ev-tile, .request-card-foot")).toHaveCount(0);
    await (await next()).abort();
    await expect(requests(page)).toContainText("Couldn't Load Requests");
    await expect(page.locator(".ev-tile")).toHaveCount(0);
  });
}

test("replacement, ownership change and revocation retire a retained review", async ({ page }) => {
  const { next, child } = await start(page, 3);
  const review = page.locator(".ev-tile").first();
  await review.getByRole("checkbox").check();
  await review.locator(".ev-thumb").click();
  await (await next()).abort();
  await expect(page.locator(".ev-viewer-media")).toBeVisible();
  const replacement = structuredClone(child);
  const decision = replacement.request.workflowDecision!;
  replacement.occurrenceId = replacement.request.requestId = replacement.request.occurrenceId =
    decision.occurrenceId = "new-occurrence";
  await (await next()).fulfill({ json: { requests: [replacement] } });
  await expect(page.locator(".ev-viewer-media")).toHaveCount(0);
  await expect(review.getByRole("checkbox")).not.toBeChecked();
  replacement.responseOwner = decision.authority = "orchestrator";
  await (await next()).fulfill({ json: { requests: [replacement] } });
  await expect(requests(page)).toContainText("The Orchestrator is handling");
  await expect(page.locator(".ev-tile, .request-card-foot")).toHaveCount(0);
  decision.status = "revoked";
  await (await next()).fulfill({ json: { requests: [replacement] } });
  await expect(requests(page)).toContainText("Couldn't Load Requests");
});

test("an individual export can be retried without refreshing the list or its other tiles", async ({ page }) => {
  await page.route("**/session-artifact-review.webm?export", (route) => route.abort(), { times: 1 });
  const { next } = await start(page, 3);
  const retry = requests(page).getByRole("button", { name: "Retry Recording" });
  await expect(retry).toBeVisible();
  await (await next()).abort();
  await expect(requests(page).getByRole("button", { name: "Retry Now" })).toBeVisible();
  const previous = await downloads(page);
  await retry.click();
  await expect(page.locator(".ev-tile").nth(2).getByRole("checkbox")).toBeVisible();
  expect(await downloads(page)).toEqual([...previous, "art_clip"]);
});

test("answering an evidence request keeps the next child focused while reconciling", async ({ page }) => {
  const { next, child } = await start(page, 3);
  const second = structuredClone(child);
  second.sessionTitle = "Next Child";
  second.request.workflowDecision!.occurrenceId = second.occurrenceId =
    second.request.requestId = second.request.occurrenceId = "next-review";
  await (await next()).fulfill({ json: { requests: [child, second] } });
  await expect(page.locator(".request-panel-position")).toHaveText("Request 1 of 2");
  const deny = requests(page).getByRole("button", { name: "Deny", exact: true });
  await deny.focus();
  await deny.press("Enter");
  const refresh = await next();
  await expect(page.locator(".request-panel-child")).toHaveText("Next Child");
  await expect(page.locator(".request-card-title")).toBeFocused();
  await refresh.fulfill({ json: { requests: [second] } });
  await expect(page.locator(".request-panel-position")).toHaveText("Request 1 of 1");
  await expect(page.locator(".request-card-title")).toBeFocused();
});
