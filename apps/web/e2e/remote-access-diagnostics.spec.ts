import { expect, test, type Page } from "@playwright/test";
import { sampleArtifactCheckbox, withArtifactCheckboxDiagnostics } from "./remote-access-diagnostics.js";

const checkbox = '<div class="request-dock"><label class="ev-tile"><input type="checkbox">Reviewed</label></div>';

test("checkbox diagnostics distinguish hidden, disabled, and intercepted controls without private content", async ({ page }) => {
  for (const [markup, expected] of [
    ['<div style="display:none">' + checkbox + '</div>', { hidden: true, disabled: false, intercepted: false }],
    [checkbox.replace('type="checkbox"', 'type="checkbox" disabled'), { hidden: false, disabled: true, intercepted: false }],
    [checkbox + '<div role="dialog" data-testid="private-token" style="position:fixed;inset:0">private text https://private.invalid/#pair=secret</div>',
      { hidden: false, disabled: false, intercepted: true,
        interceptor: { tagName: "DIV", role: "dialog", dataTestId: "redacted" } }],
  ] as const) {
    await page.setContent(markup);
    const sample = await sampleArtifactCheckbox(page);
    expect(sample).toMatchObject({ roundTripMs: expect.any(Number), checkbox: {
      missing: false, detached: false, unstable: false, ...expected,
    } });
    expect(JSON.stringify(sample)).not.toMatch(/private|secret|https|Reviewed/);
  }
  await page.setContent('<div role="private-role">' + checkbox + '</div><private-element role="private-role" style="position:fixed;inset:0"></private-element>');
  expect(await sampleArtifactCheckbox(page)).toMatchObject({ checkbox: {
    intercepted: true, interceptor: { tagName: "other", role: "redacted", dataTestId: null },
  } });
  await page.setContent("");
  expect(await sampleArtifactCheckbox(page)).toMatchObject({ checkbox: { missing: true } });
});

test("interceptor identity includes bounded structural ancestors and excludes private attributes", async ({ page }) => {
  await page.setContent(checkbox + `<div class="modal-backdrop private-secret" data-testid="private-secret">
    <div class="modal private-secret"><div class="modal-panel"><div class="toast-copy">
    <span class="toast-message private-secret" role="private-secret" style="position:fixed;inset:0">private-secret https://private.invalid/</span>
    </div></div></div></div>`);
  const sample = await sampleArtifactCheckbox(page);
  expect(sample).toMatchObject({ checkbox: { intercepted: true, interceptor: {
    tagName: "SPAN", role: "redacted", structure: [
      { tagName: "SPAN", classes: ["toast-message", "other"] },
      { tagName: "DIV", classes: ["toast-copy"] },
      { tagName: "DIV", classes: ["modal-panel"] },
      { tagName: "DIV", classes: ["modal", "other"] },
    ],
  } } });
  expect(JSON.stringify(sample)).not.toMatch(/private|secret|https|modal-backdrop/);
});

test("diagnostics sample the checked dock rather than an earlier panel tile", async ({ page }) => {
  await page.setContent('<div class="rpanel"><label class="ev-tile"><input type="checkbox" disabled></label></div>' + checkbox);
  expect(await sampleArtifactCheckbox(page)).toMatchObject({ checkbox: { missing: false, disabled: false } });
});

test("checkbox failure logs one compact projection and rethrows the identical error", async ({ page }) => {
  await page.setContent(checkbox);
  const original = new Error("private original action failure");
  const lines: string[] = [];
  const log = console.log;
  let calls = 0;
  console.log = (line: string) => { lines.push(line); };
  try {
    let caught: unknown;
    try {
      await withArtifactCheckboxDiagnostics(page, async () => { calls++; throw original; });
    } catch (error) { caught = error; }
    expect(caught).toBe(original);
  } finally { console.log = log; }
  expect(calls).toBe(1);
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toMatch(/private|\n/);
  expect(JSON.parse(lines[0]!.replace("artifact-checkbox-diagnostic ", ""))).toMatchObject({ trigger: "failed", checkbox: { missing: false } });
});

test("a slow successful check is observed once while pending and retains its outcome", async ({ page }) => {
  await page.setContent(checkbox);
  const lines: string[] = [];
  const log = console.log;
  let release!: () => void;
  const pending = new Promise<void>((done) => { release = done; });
  console.log = (line: string) => { lines.push(line); };
  try {
    const checking = withArtifactCheckboxDiagnostics(page, () => pending);
    await expect.poll(() => lines.length).toBe(1);
    release();
    await checking;
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!.replace("artifact-checkbox-diagnostic ", ""))).toMatchObject({ trigger: "slow" });
  } finally { release(); console.log = log; }
});

test("an unresponsive diagnostic round trip is bounded without replacing the action error", async () => {
  const unresponsive = { evaluate: () => new Promise<never>(() => {}) } as unknown as Page;
  const original = new Error("private failure");
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => { lines.push(line); };
  try {
    let caught: unknown;
    try {
      await withArtifactCheckboxDiagnostics(unresponsive, async () => { throw original; });
    } catch (error) { caught = error; }
    expect(caught).toBe(original);
  } finally { console.log = log; }
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!.replace("artifact-checkbox-diagnostic ", "")))
    .toEqual({ trigger: "failed", roundTripMs: "timed out" });
});
