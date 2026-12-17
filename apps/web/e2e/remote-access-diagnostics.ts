import type { Page } from "@playwright/test";
import structuralClasses from "../../../scripts/remote-checkbox-classes.json" with { type: "json" };

/** Read-only, bounded projection: never emit DOM text, URLs, storage, or error messages. */
export async function sampleArtifactCheckbox(page: Page) {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      page.evaluate(async (classNames) => {
        const input = document.querySelector<HTMLInputElement>('.request-dock .ev-tile input[type="checkbox"]');
        if (!input) return { missing: true };
        const before = input.getBoundingClientRect();
        await new Promise((done) => setTimeout(done, 50));
        const after = input.getBoundingClientRect();
        const hidden = after.width === 0 || after.height === 0 ||
          getComputedStyle(input).visibility !== "visible";
        const hit = document.elementFromPoint(after.x + after.width / 2, after.y + after.height / 2);
        const label = input.labels?.[0];
        const intercepted = !hidden && input.isConnected &&
          !(hit === input || Boolean(label && hit && label.contains(hit)));
        // Even attribute values can hold private data. Only fixed structural vocabulary survives;
        // arbitrary roles/test ids and custom element names are deliberately redacted.
        const tags = ["DIV", "SPAN", "INPUT", "LABEL", "BUTTON", "DIALOG", "SECTION", "MAIN", "ASIDE", "HEADER", "FOOTER", "SVG", "PATH"];
        const roles = ["dialog", "button", "checkbox", "region", "complementary", "alert", "status"];
        const role = hit?.getAttribute("role");
        // Hit first, then at most three parents. Never copy arbitrary attributes or text.
        const structure: { tagName: string; classes: string[] }[] = [];
        for (let node = hit; node && structure.length < 4; node = node.parentElement) {
          structure.push({
            tagName: tags.includes(node.tagName.toUpperCase()) ? node.tagName.toUpperCase() : "other",
            classes: [...new Set([...node.classList].map((name) => classNames.includes(name) ? name : "other"))].slice(0, 4),
          });
        }
        return {
          missing: false,
          detached: !input.isConnected,
          hidden,
          disabled: input.matches(":disabled") || input.getAttribute("aria-disabled") === "true",
          unstable: [before.x - after.x, before.y - after.y, before.width - after.width, before.height - after.height]
            .some((delta) => Math.abs(delta) > 0.5),
          intercepted,
          ...(intercepted ? { interceptor: {
            tagName: hit ? tags.includes(hit.tagName.toUpperCase()) ? hit.tagName.toUpperCase() : "other" : null,
            role: role ? roles.includes(role) ? role : "redacted" : null,
            dataTestId: hit?.hasAttribute("data-testid") ? "redacted" : null,
            structure,
          } } : {}),
        };
      }, structuralClasses).then((checkbox) => ({ roundTripMs: Math.round(performance.now() - started), checkbox }),
        () => ({ roundTripMs: Math.round(performance.now() - started), unavailable: true })),
      new Promise<{ roundTripMs: "timed out" }>((done) => {
        timer = setTimeout(() => done({ roundTripMs: "timed out" }), 500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Observe a slow check while the page is still alive, before the overall test timeout closes it.
 * The original action runs once with its existing timeout; diagnostics never replace its error. */
export async function withArtifactCheckboxDiagnostics(page: Page, check: () => Promise<void>) {
  let report: Promise<void> | undefined;
  const diagnose = (trigger: "slow" | "failed") => report ??= sampleArtifactCheckbox(page)
    .then((sample) => { console.log(`artifact-checkbox-diagnostic ${JSON.stringify({ trigger, ...sample })}`); })
    .catch(() => { /* Diagnostic failures must never mask the action's original outcome. */ });
  const timer = setTimeout(() => { void diagnose("slow"); }, 3_000);
  try {
    await check();
  } catch (error) {
    await diagnose("failed");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
