import { expect, test, type Page } from "@playwright/test";
import { viewPath } from "../src/navigation";

/**
 * The Session page while its session is not loaded, and an archived session (#2202; docs/design-system.md
 * §12, §13.2, §4.3). The real Shell is mounted, so the desktop bar, the phone top bar and the shell's
 * banners are the ones people see. The helper's copy and the DOM details are unit and DOM tested
 * (detail-placeholder.test.ts, SessionDetail.placeholder.dom.test.tsx); this is what only the shell shows.
 */

const MISSING = viewPath({ name: "session", id: "session-gone" });
const ALPHA = viewPath({ name: "session", id: "session-alpha" });

function shell(path: string, query = "") {
  return `/command-inbox-projects-e2e.html?fullShell=1&path=${encodeURIComponent(path)}${query}`;
}

async function open(page: Page, width: number, path: string, query = "") {
  await page.setViewportSize({ width, height: width > 760 ? 900 : 844 });
  await page.goto(shell(path, query));
  await page.evaluate(() => localStorage.clear());
  await page.reload();
}

test("at 1440px a missing session has one h1, Session Not Found, and both next steps work", async ({ page }) => {
  await open(page, 1440, MISSING, "&history=1");
  const title = page.locator("#page-title");
  await expect(title).toHaveText("Session Not Found");
  await expect(page.locator("h1")).toHaveCount(1);
  expect(await title.evaluate((element) => element.tagName)).toBe("H1");
  const bar = page.locator("header.session-bar");
  // The bar keeps only Back: no title, status, actions or panel toggles for a session that is not there.
  await expect(bar.locator("button")).toHaveCount(1);
  await expect(bar.getByRole("button", { name: "Back to Sessions" })).toBeVisible();
  await expect(page.getByText("It may have been deleted, or you may not have access.")).toBeVisible();

  await page.getByRole("button", { name: "Search Sessions" }).click();
  await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Search" })).toHaveCount(0);

  await page.locator(".state").getByRole("button", { name: "Back to Sessions" }).click();
  await expect(page).toHaveURL(/path=%2F(&|$)/u);
  await expect(page.locator("#page-title")).toHaveText("Sessions");
});

test("at 390px a missing session's top bar shows the state's title and no panel toggles", async ({ page }) => {
  await open(page, 390, MISSING);
  const topbar = page.locator("header.topbar");
  await expect(topbar.locator("#page-title")).toHaveText("Session Not Found");
  await expect(page.locator("h1")).toHaveCount(1);
  await expect(topbar.locator(".topbar-mobile-controls")).toHaveCount(0);
  await expect(page.locator(".state-title")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Search Sessions" })).toBeVisible();
});

test("at 390px a session deleted elsewhere hands focus from its panel toggle to the page title", async ({ page }) => {
  await open(page, 390, ALPHA);
  const toggle = page.locator("header.topbar .topbar-mobile-controls button").last();
  await toggle.focus();
  await expect(toggle).toBeFocused();
  await page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.deleteSession("session-alpha"));
  await expect(page.locator("header.topbar #page-title")).toHaveText("Session Not Found");
  await expect(page.locator("header.topbar .topbar-mobile-controls")).toHaveCount(0);
  await expect(page.locator("header.topbar #page-title")).toBeFocused();
});

test("at 390px pending reader landing frames keep focus on the phone panel toggle", async ({ page }) => {
  // Force the CI ordering: the shell is usable before the reader's landing frames run.
  await page.addInitScript(() => {
    const request = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    const pending = new Map<number, FrameRequestCallback>();
    window.requestAnimationFrame = (callback) => {
      const id = request(() => pending.set(id, callback));
      return id;
    };
    window.cancelAnimationFrame = (id) => { pending.delete(id); cancel(id); };
    Object.assign(window, { releaseReaderFrames: () => {
      window.requestAnimationFrame = request;
      window.cancelAnimationFrame = cancel;
      const count = pending.size;
      for (const callback of pending.values()) callback(performance.now());
      pending.clear();
      return count;
    } });
  });
  await open(page, 390, ALPHA);
  await expect(page.locator(".detail-scroll")).toBeVisible();
  const toggle = page.locator("header.topbar .topbar-mobile-controls button").last();
  const originalToggle = await toggle.elementHandle();
  await toggle.focus();
  await expect(toggle).toBeFocused();
  const frames = await page.evaluate(async () => {
    const count = (window as typeof window & { releaseReaderFrames(): number }).releaseReaderFrames();
    // Complete the released handoff and its React commits before checking focus.
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return count;
  });
  expect(frames).toBeGreaterThan(0);
  expect(await toggle.evaluate((element, original) => element === original, originalToggle)).toBe(true);
  await expect(toggle).toBeFocused();
  await page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.deleteSession("session-alpha"));
  await expect(page.locator("header.topbar #page-title")).toHaveText("Session Not Found");
  await expect(page.locator("header.topbar .topbar-mobile-controls")).toHaveCount(0);
  await expect(page.locator("header.topbar #page-title")).toBeFocused();
});

test("a load error says Couldn't Load Session, hides the raw error behind Show Details, and Retry looks again", async ({ page }) => {
  await open(page, 1440, ALPHA, "&lookup=error");
  await expect(page.locator("header.session-bar .session-bar-title")).toHaveText("Alpha Session");
  // The fixture's sessions are in the snapshot; take this one out so the page looks it up by id.
  await page.evaluate(() => {
    window.__WOLLIPOG_PROJECT_INBOX_E2E__.replaceSessionSnapshot("session-alpha", { archived: true, status: "stopped" });
  });
  await expect(page.locator("#page-title")).toHaveText("Couldn't Load Session");
  await expect(page.locator("h1")).toHaveCount(1);
  await expect(page.getByText("Something went wrong while opening this session.")).toBeVisible();
  await expect(page.getByText(/upstream connect error/u)).toHaveCount(0);
  await page.getByRole("button", { name: "Show Details" }).click();
  await expect(page.getByText(/HTTP 502: upstream connect error/u)).toBeVisible();

  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator("header.session-bar .session-bar-title")).toHaveText("Alpha Session");
});

test("a load error's notice is centered and keeps the page gutter, on a desktop and a phone (#3875)", async ({ page }) => {
  // Reached as in the load-error test above, then narrowed to a phone while the error shows.
  await open(page, 1440, ALPHA, "&lookup=error");
  await expect(page.locator("header.session-bar .session-bar-title")).toHaveText("Alpha Session");
  await page.evaluate(() => {
    window.__WOLLIPOG_PROJECT_INBOX_E2E__.replaceSessionSnapshot("session-alpha", { archived: true, status: "stopped" });
  });
  const notice = page.locator(".session-detail > .notice.state-error");
  const geometry = () => notice.evaluate((element) => {
    const parent = element.parentElement!;
    // The gutter as a length: a probe resolves the token the way a margin would.
    const probe = document.createElement("div");
    probe.style.marginLeft = "var(--page-gutter)";
    parent.append(probe);
    const gutter = parseFloat(getComputedStyle(probe).marginLeft);
    probe.remove();
    const area = parent.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return { left: box.left - area.left, right: area.right - box.right, width: box.width, gutter };
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width > 760 ? 900 : 844 });
    await expect(notice).toBeVisible();
    const measured = await geometry();
    expect(measured.gutter, `${width}px`).toBeGreaterThan(0);
    expect(measured.left, `${width}px left gutter`).toBeGreaterThanOrEqual(measured.gutter - 0.5);
    expect(measured.right, `${width}px right gutter`).toBeGreaterThanOrEqual(measured.gutter - 0.5);
    expect(Math.abs(measured.left - measured.right), `${width}px centered`).toBeLessThanOrEqual(1);
    expect(measured.width, `${width}px measure`).toBeLessThanOrEqual(480.5);
  }
});

test("Loading shows skeleton rows and no sentence about the control plane", async ({ page }) => {
  // Not before 300ms is pinned in SessionDetail.placeholder.dom.test.tsx, where time is controlled.
  await open(page, 1440, MISSING, "&lookup=pending");
  await expect(page.locator("#page-title")).toHaveText("Loading Session…");
  await expect(page.locator("h1")).toHaveCount(1);
  await expect(page.locator(".transcript-skeleton")).toBeVisible();
  await expect(page.locator(".state-body")).toHaveCount(0);
  await expect(page.locator("[data-placeholder]")).not.toContainText(/control[ -]plane/iu);
});

test("offline and unpaired states name the next step without Wollipog's internals", async ({ page }) => {
  await open(page, 1440, MISSING, "&connectionLost=1");
  await expect(page.locator("#page-title")).toHaveText("Waiting to Reconnect");
  await expect(page.getByText("Wollipog opens this session when the connection comes back.")).toBeVisible();
  // Its bar has no title, but still says how long and offers Try Now (§12.5).
  await expect(page.locator(".session-bar .connection-line")).toHaveText(/^Offline since/u, { timeout: 15_000 });
  await expect(page.locator(".session-bar").getByRole("button", { name: "Try Now" })).toBeVisible();

  await open(page, 1440, MISSING, "&pairingRequired=1");
  await expect(page.locator("#page-title")).toHaveText("Pair to Load Session");
  await expect(page.getByText("This device needs to be paired before it can open sessions.")).toBeVisible();
  // The pairing banner above is the next step; the page itself never names Wollipog's internals.
  await expect(page.locator("[data-placeholder]")).not.toContainText(/control[ -]plane/iu);
  // Nor does the banner (#2303, #3005): one sentence and Pair This Device…; the startup-link
  // commands are the dialog's, behind Where Do I Find the Link?.
  const banner = page.locator(".notice.page-banner");
  await expect(banner).toHaveCount(1);
  await expect(banner.locator(".notice-body")).toHaveText("This device isn't paired with Wollipog yet.");
  await expect(banner).not.toContainText(/control[ -]plane|token|print-pair-url|wollipog pair url/iu);
  await expect(banner.locator("input")).toHaveCount(0);
  await banner.getByRole("button", { name: "Pair This Device…" }).click();
  const dialog = page.getByRole("dialog", { name: "Pair This Device" });
  await dialog.getByText("Where Do I Find the Link?").click();
  await expect(dialog.locator(".disclosure-body code")).toHaveText(["wollipog pair url", "--print-pair-url"]);
  await expect(dialog).not.toContainText(/control[ -]plane|token/iu);
});

async function openArchived(page: Page, width: number, query = "&unarchiveRestart=1") {
  await open(page, width, ALPHA, query);
  await page.evaluate(() => {
    window.__WOLLIPOG_PROJECT_INBOX_E2E__.replaceSessionSnapshot("session-alpha", { archived: true, status: "stopped" });
  });
  await expect(page.locator(".session-notice-slot")).toBeVisible();
}

test("an archived session reads Archived, says so above the composer, and Unarchive and Restart restores it", async ({ page }) => {
  await openArchived(page, 1440);
  await expect(page.locator("header.session-bar .session-status-button")).toHaveAccessibleName(/^Session Status: Archived/u);
  const notice = page.locator(".session-notice-slot .notice");
  await expect(notice.locator(".notice-title")).toHaveText("Session Archived");
  await expect(notice).toContainText("This session is archived and stopped.");
  await expect(page.locator(".composer-box textarea")).toHaveAttribute("placeholder", "Unarchive the session to send a message.");
  await notice.getByRole("button", { name: "Unarchive and Restart" }).click();
  await expect(page.locator(".session-notice-slot")).toHaveCount(0);
  await expect(page.locator("header.session-bar .session-status-button")).not.toHaveAccessibleName(/Archived/u);
});

// #2301: the control plane refuses to restart an archived session, so the composer offers no Restart.
test("an archived session's composer offers no Restart Session, and the notice is the way back", async ({ page }) => {
  await openArchived(page, 1440);
  const composer = page.locator(".composer-box");
  await expect(composer.getByRole("button", { name: "Restart Session" })).toHaveCount(0);
  const send = composer.getByRole("button", { name: "Send" });
  await expect(send).toBeDisabled();
  await send.click({ force: true });
  expect(await page.evaluate(() => window.__WOLLIPOG_PROJECT_INBOX_E2E__.restartRequests())).toEqual([]);

  // A stopped session that is not archived keeps its working Restart Session.
  await page.evaluate(() => {
    window.__WOLLIPOG_PROJECT_INBOX_E2E__.replaceSessionSnapshot("session-alpha", { archived: false });
  });
  const restart = composer.getByRole("button", { name: "Restart Session" });
  await expect(restart).toBeEnabled();
  await restart.click();
  await expect.poll(() => page.evaluate(() =>
    window.__WOLLIPOG_PROJECT_INBOX_E2E__.restartRequests())).toEqual(["session-alpha"]);
});

test("at 390px Unarchive and Restart from the keyboard hands focus to the collapsed composer", async ({ page }) => {
  await openArchived(page, 390);
  const action = page.locator(".session-notice-slot").getByRole("button", { name: "Unarchive and Restart" });
  await action.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".session-notice-slot")).toHaveCount(0);
  // The collapsed composer's own control takes focus, so the layout does not change under the person.
  const edit = page.locator(".composer-idle-preview");
  await expect(edit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".composer-box textarea")).toBeFocused();
});

test.describe("touch phone notice focus handoff (#5083)", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("at 390px Unarchive and Restart from the keyboard still hands focus to the collapsed composer", async ({ page }) => {
    await openArchived(page, 390);
    const action = page.locator(".session-notice-slot").getByRole("button", { name: "Unarchive and Restart" });
    await action.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".session-notice-slot")).toHaveCount(0);
    const edit = page.locator(".composer-idle-preview");
    await expect(edit).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".composer-box textarea")).toBeFocused();
  });
});

test("an older control plane offers Unarchive, and a Viewer sees it disabled with the reason", async ({ page }) => {
  await openArchived(page, 390, "");
  await expect(page.locator(".session-notice-slot").getByRole("button", { name: "Unarchive", exact: true })).toBeEnabled();
  const refusal = "Only the session's owner or an admin can unarchive it.";
  await page.evaluate((reason) => {
    window.__WOLLIPOG_PROJECT_INBOX_E2E__.replaceSessionSnapshot("session-alpha", {
      commandPermissions: {
        stop: { allowed: false, reason }, restart: { allowed: false, reason }, stopBackgroundJob: { allowed: false, reason },
        unarchive: { allowed: false, reason },
      },
    });
  }, refusal);
  // The archived session is outside the snapshot; open it again to read its new permissions.
  await page.reload();
  const action = page.locator(".session-notice-slot").getByRole("button", { name: "Unarchive", exact: true });
  await expect(action).toBeDisabled();
  await expect(page.locator(".session-notice-slot")).toContainText(refusal);
});
