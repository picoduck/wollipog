import { expect, test } from "@playwright/test";
import { ArchiveScopeDiagnostics } from "./archive-scope-diagnostics.js";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test("timeout teardown reports an interrupted option before its promise rejects", async ({ page }) => {
  const diagnostic = new ArchiveScopeDiagnostics(page);
  let reject!: (reason: Error) => void;
  const interrupted = diagnostic.optionClick(diagnostic.elapsed(), () => new Promise<void>((_resolve, fail) => { reject = fail; }));
  const outcome = interrupted.catch((error) => error);
  const lines: string[] = [];
  await diagnostic.report((line) => lines.push(line));
  expect(lines).toHaveLength(1);
  const original = new Error("interrupted option");
  reject(original);
  expect(await outcome).toBe(original);
});

test("Scope failure is reported even after the page closes, preserving the original error", async ({ page }) => {
  const diagnostic = new ArchiveScopeDiagnostics(page);
  await diagnostic.install();
  await page.goto("/archived-sessions-e2e.html?id-lookup");
  const original = new Error("forced failure");
  await expect(diagnostic.optionClick(diagnostic.elapsed(), async () => { throw original; })).rejects.toBe(original);
  await page.close();
  const lines: string[] = [];
  await diagnostic.report((line) => lines.push(line));
  expect(lines).toHaveLength(1);
  const value = JSON.parse(lines[0]!.slice("archive-scope-diagnostic ".length));
  expect(value).toMatchObject({ navigationCount: 2, snapshotAvailable: false, triggerExpanded: "unavailable" });
  expect(value.failureMs).toBeGreaterThanOrEqual(value.chooseScopeEntryMs);
});

test("failed then passing Scope attempts emit only the failed attempt's bounded snapshot", async ({ page }) => {
  const failed = new ArchiveScopeDiagnostics(page);
  await failed.install();
  await page.goto("/archived-sessions-e2e.html?id-lookup");
  await page.getByRole("button", { name: /^Filters/ }).click();
  await page.getByRole("button", { name: "Scope: All" }).click();
  await page.keyboard.press("Escape");
  const original = new Error("forced failure");
  await expect(failed.optionClick(failed.elapsed(), async () => { throw original; })).rejects.toBe(original);
  const lines: string[] = [];
  await failed.report((line) => lines.push(line));
  const value = JSON.parse(lines[0]!.slice("archive-scope-diagnostic ".length));
  expect(value).toMatchObject({ navigationCount: 2, snapshotAvailable: true, sheetPresent: true,
    listboxPresent: false, triggerExpanded: "false", lastClosingEvent: "escape" });
  const passing = new ArchiveScopeDiagnostics(page);
  await page.getByRole("button", { name: "Scope: All" }).click();
  await passing.optionClick(passing.elapsed(), () => page.getByRole("option", { name: "Titles & Metadata", exact: true }).click());
  await passing.report((line) => lines.push(line));
  expect(lines).toHaveLength(1);
});

test("ordinary passing Scope selection emits nothing", async ({ page }) => {
  const diagnostic = new ArchiveScopeDiagnostics(page);
  await diagnostic.install();
  await page.goto("/archived-sessions-e2e.html?id-lookup");
  await page.getByRole("button", { name: /^Filters/ }).click();
  await page.getByRole("button", { name: "Scope: All" }).click();
  await diagnostic.optionClick(diagnostic.elapsed(), () => page.getByRole("option", { name: "Titles & Metadata", exact: true }).click());
  const lines: string[] = [];
  await diagnostic.report((line) => lines.push(line));
  expect(lines).toEqual([]);
});

test("a reopened Scope does not inherit an earlier dismissal event", async ({ page }) => {
  const diagnostic = new ArchiveScopeDiagnostics(page);
  await diagnostic.install();
  await page.goto("/archived-sessions-e2e.html?id-lookup");
  await page.getByRole("button", { name: /^Filters/ }).click();
  await page.getByRole("button", { name: "Scope: All" }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Scope: All" }).click();
  await expect(page.getByRole("listbox", { name: "Scope" })).toBeVisible();
  await expect(diagnostic.optionClick(diagnostic.elapsed(), async () => { throw new Error("forced failure"); })).rejects.toThrow();
  const lines: string[] = [];
  await diagnostic.report((line) => lines.push(line));
  const value = JSON.parse(lines[0]!.slice("archive-scope-diagnostic ".length));
  expect(value).toMatchObject({ listboxPresent: true, lastClosingEvent: "none" });
});
