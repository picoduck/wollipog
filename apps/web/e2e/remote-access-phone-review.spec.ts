import { expect, test } from "@playwright/test";
import { checkPhoneArtifact } from "./remote-access-phone-review.js";

test("late evidence stays actionable on the phone's own dock without opening descendant requests", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // Hold the artifact behind an explicit gate. The session title is already present, as in the
  // natural failure; the old count-based fallback opens the unrelated panel during this gap.
  await page.setContent(`<p>Evidence Child</p>
    <button aria-label="Side Panel" aria-pressed="false" onclick="this.setAttribute('aria-pressed', 'true'); document.querySelector('.session-tools').hidden = false">Side Panel</button>
    <div class="session-tools" hidden><button data-tool="requests" onclick="document.querySelector('.request-dock').inert = true; document.querySelector('.rpanel').hidden = false">Requests</button></div>
    <div class="request-dock"></div><div class="rpanel" hidden>There are no descendant requests.</div>`);
  const checking = checkPhoneArtifact(page);
  void checking.catch(() => { /* A failed fixture assertion can close the page while pending. */ });
  // This bounded wait only stages the fixture's late arrival; it never changes the journey's
  // timeouts or retries. Inspect before releasing so opening the panel fails directly.
  await page.waitForTimeout(150);
  await expect(page.getByRole("button", { name: "Side Panel", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".rpanel")).toBeHidden();
  await page.locator(".request-dock").evaluate((dock) => {
    dock.innerHTML = '<label class="ev-tile"><img alt="Evidence" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2220%22 height=%2220%22/%3E"><input type="checkbox">Reviewed</label>';
  });
  await checking;
  await expect(page.locator('.request-dock input[type="checkbox"]')).toBeChecked();
});
