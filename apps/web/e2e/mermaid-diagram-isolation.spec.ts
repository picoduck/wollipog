import { expect, test, type Page } from "@playwright/test";
import { appShellSecurityHeaders } from "../../control-plane/src/web-dist.js";

/**
 * The Mermaid renderer's isolation (#5305), in each engine the app ships on and under the policy the
 * app is served with. Chromium runs it with the rest of the suite, and WebKit (Safari and both
 * desktop webviews) through `playwright.webkit.config.ts`.
 */

// A page Playwright fulfils has no address, so Chromium's local network checks treat it as public
// and refuse its requests to the loopback test server (Vite's own socket included). The app is
// served from its real address, which the renderer frame inherits, so the checks are off here.
test.use({
  launchOptions: [async ({ browserName }, use) => {
    await use(browserName === "chromium" ? { args: ["--disable-features=LocalNetworkAccessChecks"] } : {});
  }, { scope: "worker" }],
});

/** Serve the fixture with the control plane's app-shell policy, which the renderer frame inherits. */
async function serveWithAppShellPolicy(page: Page) {
  await page.route(/\/mermaid-diagrams-e2e\.html/, async (route) => {
    const response = await route.fetch();
    const html = await response.text();
    await route.fulfill({ response, body: html, headers: { ...response.headers(), ...appShellSecurityHeaders(html) } });
  });
}

test("a diagram renders in a sandboxed frame that cannot reach the app, under the app's own policy", async ({ page }) => {
  const refused: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy|Refused to/i.test(message.text())) refused.push(message.text());
  });
  await serveWithAppShellPolicy(page);
  const response = await page.goto("/mermaid-diagrams-e2e.html?titled");
  expect(response!.headers()["content-security-policy"]).toMatch(/^script-src 'self'/);
  await expect(page.getByRole("heading", { name: "Diagrams in a Transcript" })).toBeVisible();

  const diagram = page.locator(".md-diagram").first();
  await expect(diagram).toHaveAttribute("data-diagram-state", "rendered");
  await expect(diagram.getByRole("img", { name: /^Flowchart: How a change moves/ })).toBeVisible();
  expect(await diagram.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);

  const frame = page.locator("iframe[data-wollipog-mermaid-frame]");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  const renderer = page.frames().find((candidate) => candidate !== page.mainFrame());
  expect(renderer).toBeDefined();
  // An opaque origin: neither the app's document nor its storage is reachable from the renderer.
  const reach = await renderer!.evaluate(() => {
    const attempt = (read: () => unknown) => {
      try { return typeof read(); } catch { return "blocked"; }
    };
    return { origin: window.origin, parentDocument: attempt(() => window.parent.document), storage: attempt(() => window.localStorage) };
  });
  expect(reach).toEqual({ origin: "null", parentDocument: "blocked", storage: "blocked" });
  expect(refused).toEqual([]);

  // Only the script element carrying the frame's nonce runs: one added later, as markup a diagram
  // smuggled in would be, does not: neither inline code nor the renderer's own file loaded again.
  const injected = await renderer!.evaluate(async () => {
    const ran = window as unknown as { injectedRan?: boolean };
    const inline = document.createElement("script");
    inline.textContent = "window.injectedRan = true";
    document.head.append(inline);
    const loaded = document.createElement("script");
    const outcome = new Promise<string>((resolve) => {
      loaded.onload = () => resolve("loaded");
      loaded.onerror = () => resolve("refused");
    });
    loaded.src = document.querySelector<HTMLScriptElement>("script[nonce]")!.src;
    document.head.append(loaded);
    return { inline: ran.injectedRan === true, loaded: await outcome };
  });
  expect(injected).toEqual({ inline: false, loaded: "refused" });
});
