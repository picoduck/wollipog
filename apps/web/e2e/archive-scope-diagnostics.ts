import type { Page } from "@playwright/test";

/** One last dismissal event, not an event log. No text, values or URLs leave the page. */
function observeDismissal() {
  const state = window as typeof window & { archiveScopeDismissal?: string };
  state.archiveScopeDismissal = "none";
  const root = () => document.querySelector('[role="listbox"][aria-label="Scope"]')?.closest(".archive-search-scope");
  let previousList: Element | null = null;
  new MutationObserver(() => {
    const list = document.querySelector('[role="listbox"][aria-label="Scope"]');
    if (list && list !== previousList) state.archiveScopeDismissal = "none";
    previousList = list;
  }).observe(document, { childList: true, subtree: true });
  for (const type of ["pointerdown", "focusin"] as const) {
    document.addEventListener(type, (event) => {
      const scope = root();
      if (scope && !scope.contains(event.target as Node)) state.archiveScopeDismissal = type;
    }, true);
  }
  document.addEventListener("keydown", (event) => {
    if (root()?.contains(event.target as Node) && (event.key === "Escape" || event.key === "Tab")) {
      state.archiveScopeDismissal = event.key === "Escape" ? "escape" : "tab";
    }
  }, true);
  window.addEventListener("blur", () => { if (root()) state.archiveScopeDismissal = "blur"; });
}

/** Used only by archived-session-id.spec.ts. Sample in afterEach's separate teardown budget. */
export class ArchiveScopeDiagnostics {
  private readonly started = performance.now();
  private navigationCount = 0;
  private failure: { chooseScopeEntryMs: number; failureMs: number } | undefined;
  private pendingEntryMs: number | undefined;

  constructor(private readonly page: Page) {
    page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) this.navigationCount++; });
  }

  async install() { await this.page.addInitScript(observeDismissal); }
  elapsed() { return Math.round(performance.now() - this.started); }

  async optionClick(chooseScopeEntryMs: number, click: () => Promise<void>) {
    this.pendingEntryMs = chooseScopeEntryMs;
    try { await click(); this.pendingEntryMs = undefined; }
    catch (error) {
      this.failure = { chooseScopeEntryMs, failureMs: this.elapsed() };
      throw error;
    }
  }

  async report(emit: (line: string) => void = console.log) {
    // At a test-wide timeout Playwright can start teardown before the interrupted click's
    // promise rejects. Remember entry before awaiting it so that attempt still gets a marker.
    const failure = this.failure ?? (this.pendingEntryMs === undefined ? undefined
      : { chooseScopeEntryMs: this.pendingEntryMs, failureMs: this.elapsed() });
    if (!failure) return;
    const unavailable = { snapshotAvailable: false, sheetPresent: false, listboxPresent: false,
      triggerExpanded: "unavailable", lastClosingEvent: "unavailable" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const sample = await Promise.race([
        this.page.evaluate(() => {
          const sheet = document.querySelector('.archive-sheet-scope');
          const scopes = [...document.querySelectorAll<HTMLElement>(".archive-search-scope")];
          const visible = scopes.find((node) => node.getClientRects().length && getComputedStyle(node).display !== "none");
          const trigger = (sheet ?? visible)?.querySelector('[aria-haspopup="listbox"]');
          const expanded = trigger?.getAttribute("aria-expanded");
          return { snapshotAvailable: true, sheetPresent: Boolean(sheet),
            listboxPresent: Boolean(document.querySelector('[role="listbox"][aria-label="Scope"]')),
            triggerExpanded: expanded === "true" || expanded === "false" ? expanded : "unavailable",
            lastClosingEvent: (window as typeof window & { archiveScopeDismissal?: string }).archiveScopeDismissal ?? "unavailable" };
        }).catch(() => unavailable),
        new Promise<typeof unavailable>((resolve) => { timer = setTimeout(() => resolve(unavailable), 500); }),
      ]);
      const lastClosingEvent = ["none", "pointerdown", "focusin", "escape", "tab", "blur"].includes(sample.lastClosingEvent)
        ? sample.lastClosingEvent : "unavailable";
      emit("archive-scope-diagnostic " + JSON.stringify({ schema: 1, navigationCount: this.navigationCount,
        ...sample, lastClosingEvent, ...failure }));
    } finally { clearTimeout(timer); }
  }
}
