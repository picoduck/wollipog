import { expect, type Page } from "@playwright/test";
import { withArtifactCheckboxDiagnostics } from "./remote-access-diagnostics.js";

/** This fixture seeds the phone session's own request, which lives on its request dock.
 * Opening Requests instead covers that dock with the descendants' panel on a phone. */
export async function checkPhoneArtifact(remote: Page) {
  await expect(remote.locator(".request-dock .ev-tile img")).toBeVisible();
  await withArtifactCheckboxDiagnostics(remote, () => remote.locator('.request-dock .ev-tile input[type="checkbox"]').check());
}
