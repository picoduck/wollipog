import { expect, test } from "@playwright/test";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTouchTargets } from "./layout-invariants.js";
import { expectCenteredState } from "./page-state.js";

const recoveryGeometry = (notice: HTMLElement) => {
  const message = notice.querySelector(".notice-body") as HTMLElement;
  const button = notice.querySelector("button");
  const noticeRect = notice.getBoundingClientRect();
  const messageRect = message.getBoundingClientRect();
  const buttonRect = button?.getBoundingClientRect() ?? null;
  // The label's own extent. `scrollWidth` also counts a touch hit area, which reaches past the
  // button on purpose and is not clipped text.
  const label = button ? document.createRange() : null;
  label?.selectNodeContents(button!);
  return {
    notice: { left: noticeRect.left, right: noticeRect.right, width: noticeRect.width },
    message: { left: messageRect.left, right: messageRect.right, bottom: messageRect.bottom, width: messageRect.width },
    button: buttonRect && {
      left: buttonRect.left,
      right: buttonRect.right,
      top: buttonRect.top,
      width: buttonRect.width,
      height: buttonRect.height,
      clientWidth: button!.clientWidth,
      scrollWidth: button!.scrollWidth,
      labelWidth: label!.getBoundingClientRect().width,
      clientHeight: button!.clientHeight,
      scrollHeight: button!.scrollHeight,
      whiteSpace: getComputedStyle(button!).whiteSpace,
    },
  };
};

const setOffline = (page: import("@playwright/test").Page) =>
  page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setRunnerStatus("offline"));

/** A machine's row in the Machines list (#2985). */
const machineRow = (page: import("@playwright/test").Page, name = "Design Workstation") =>
  page.getByRole("complementary", { name: "Machines" }).locator("button.row").filter({ has: page.locator(".row-title", { hasText: name }) });

/** Design Workstation's own route, which wider than a phone opens it beside the list (#2985). */
const DESIGN_WORKSTATION = "machine=native-t14s";

for (const width of [320, 393, 1280]) test(`SSH disconnect settings are keyboard accessible at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  for (const [query, label, action] of [
    ["supervised", "Stops With Control Plane", "Keep Running When Disconnected"],
    ["background", "Keeps Running", "Stop With Control Plane"],
    ["background&untilReboot", "Keeps Running Until Reboot", "Stop With Control Plane"],
  ] as const) {
    await page.goto(`/machine-management-e2e.html?ssh=online&busy&${query}&${DESIGN_WORKSTATION}`);
    const region = page.getByRole("region", { name: "When Disconnected" });
    await expect(region.getByRole("status")).toContainText(label);
    if (query.includes("untilReboot")) {
      await expect(region.getByRole("status")).toContainText("systemd user manager");
      await expectNoHorizontalOverflow(region);
      const upgrade = region.getByRole("button", { name: "Switch to User Service" });
      await upgrade.click();
      await expect(region.getByRole("alert")).toHaveText("Wait for work to finish before switching to a user service.");
    }
    const button = region.getByRole("button", { name: action });
    await button.press("Enter");
    await expect(button).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Tab");
    await expect(region.getByRole("button", { name: "Change Now" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(region.getByRole("button", { name: "When Idle" })).toBeFocused();
    await expectNoHorizontalOverflow(region);
    for (const control of await region.getByRole("button").all()) await expectFullyInViewport(control);
    await region.getByRole("button", { name: "Change Now" }).press("Enter");
    await expect(region.getByRole("alert")).toContainText("Wait for work to finish");
    await region.getByRole("button", { name: "When Idle" }).press("Enter");
    await expect(region.getByRole("status")).toContainText("when the machine is idle");
    await region.getByRole("button", { name: "Cancel Change" }).press("Enter");
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await expect(region.getByRole("alert")).toHaveCount(0);
  }
});

/**
 * Settings… (#2988): beside ⋯ in the detail's title row, and on a phone the first item of the
 * detail bar's ⋯.
 */
async function openSettings(page: import("@playwright/test").Page) {
  const button = page.locator(".machine-detail-title-row").getByRole("button", { name: "Settings…", exact: true });
  if (await button.isVisible()) {
    await button.click();
    return;
  }
  await page.locator(".detail-bar").getByRole("button", { name: "Machine Actions" }).click();
  await page.getByRole("menu", { name: "Machine Actions" }).getByRole("menuitem", { name: "Settings…" }).click();
}

/** An agent's row in the machine's Agents section (#2990), by its exact name. */
const agentRow = (page: import("@playwright/test").Page, name: string) =>
  page.locator("article.machine-detail button.row").filter({
    has: page.locator(".row-title", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }),
  });

/** Guidance is available by hover and by keyboard or touch, leaving the fact compact. */
async function checkGuidance(details: import("@playwright/test").Locator, text: string | RegExp,
  name = "About Harness Updates") {
  const button = details.getByRole("button", { name, exact: true });
  const panel = details.page().getByRole("dialog", { name, exact: true });
  await expect(panel).toHaveCount(0);
  await button.hover();
  await expect(button).toHaveAttribute("title", typeof text === "string" ? new RegExp(text) : text);
  await button.press("Enter");
  await expect(panel).toContainText(text);
  // A body portal behind the modal passes a text assertion, but cannot receive a click.
  await panel.click({ trial: true });
  await details.page().keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(button).toBeFocused();
}


const updatesFact = (details: import("@playwright/test").Locator) =>
  details.locator("dt", { hasText: /^Updates$/ }).locator("+ dd");
/** Machine Settings (#2991), one form whose description is the machine's name. */
const settingsDialog = (page: import("@playwright/test").Page) => page.getByRole("dialog", { name: "Machine Settings" });
/** One of Agent Installations' radio groups (#2991), by its label. */
const installationGroup = (page: import("@playwright/test").Page, label: string) =>
  settingsDialog(page).getByRole("radiogroup", { name: label, exact: true });

/** The open machine's one lifecycle notice (#2988). */
const machineNotice = (page: import("@playwright/test").Page) => page.locator("article.machine-detail > .notice");

test.beforeEach(async ({ page }) => {
  // A phone shows the list alone (#2985). Wider, nothing is selected by itself (#2986), so the
  // scenarios open Design Workstation by its route.
  const phone = (page.viewportSize()?.width ?? 1280) <= 760;
  await page.goto(phone ? "/machine-management-e2e.html" : `/machine-management-e2e.html?${DESIGN_WORKSTATION}`);
  await expect(phone ? machineRow(page) : page.getByRole("heading", { name: "Design Workstation" })).toBeVisible();
});

test("each agent row shows one status, and an agent not installed folds away (#2990)", async ({ page }) => {
  await expect(agentRow(page, "Custom ACP").locator(".status")).toHaveText("Ready");
  await expect(agentRow(page, "Legacy Unverified ACP").locator(".status")).toHaveText("Unavailable");
  const notInstalled = page.locator("article.machine-detail details.disclosure").filter({ hasText: "1 Agent Not Installed" });
  await expect(notInstalled).not.toHaveAttribute("open", "");
  await expect(agentRow(page, "Missing ACP")).toBeHidden();
  await notInstalled.locator("summary").click();
  await expect(agentRow(page, "Missing ACP").locator(".status")).toHaveText("Not Installed");
  await expect(page.getByRole("region", { name: /^Agents/ }).locator(".atag, .auth-dot, pre")).toHaveCount(0);
  await agentRow(page, "Missing ACP").click();
  const details = page.getByRole("dialog", { name: "Missing ACP" });
  await expect(details.locator(".notice")).toContainText("configured command was not found");
});

test("installed harnesses blocked by provider HOME ownership remain visible with the recovery reason", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("ownership-blocked"));
  await expect(page.locator(".machine-agents-empty")).toContainText("Open an agent’s details to resolve its availability");
  await expect(page.locator(".machine-agents-empty .code-well")).toHaveCount(0);
  for (const name of ["Claude Code", "Codex App Server"]) {
    await expect(agentRow(page, name).locator(".status")).toHaveText("Unavailable");
    await agentRow(page, name).click();
    const details = page.getByRole("dialog", { name, exact: true });
    await expect(details.locator(".notice")).toContainText("Provider HOME ownership blocked discovery");
    await details.getByRole("button", { name: "Close", exact: true }).last().click();
  }
  await expect(page.locator("article.machine-detail details.disclosure > summary").filter({ hasText: /Agents? Not Installed/ })).toHaveCount(0);
});

test("each agent row keeps one whole badge, and at 390px only its integration under the name (#2990)", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("agent-states"));
  const badges: Array<[string, string]> = [
    ["Claude Code (v2.1.4)", "Ready"],
    ["Codex App Server (v0.155.1)", "Sign-In Required"],
    ["Codex App Server (v0.140.0)", "Update Required"],
    ["Qwen Code", "Approval Required"],
    ["Goose", "Ready"],
  ];
  for (const [name, status] of badges) await expect(agentRow(page, name).locator(".status")).toHaveText(status);
  await expect(page.locator("article.machine-detail details.disclosure > summary").filter({ hasText: "3 Agents Not Installed" }))
    .toBeVisible();
  await expect(agentRow(page, "Claude Code (v2.1.4)").locator(".row-sub > span:visible")).toHaveText(
    ["Claude Code Native", "Native", "v2.1.4"],
  );
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [name] of badges) {
    const row = agentRow(page, name);
    await expect(row.locator(".row-sub > span:visible")).toHaveCount(1);
    const fits = await row.evaluate((element) => {
      const badge = element.querySelector<HTMLElement>(".status")!;
      return badge.scrollWidth <= badge.clientWidth && badge.getBoundingClientRect().right <= element.getBoundingClientRect().right;
    });
    expect(fits, `${name}'s badge is whole and inside its row`).toBe(true);
  }
});

test("Agent Details leads with the fix, and Approve Launch… confirms the exact preview (#2990)", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("agent-states"));
  await agentRow(page, "Codex App Server (v0.155.1)").click();
  const signIn = page.getByRole("dialog", { name: "Codex App Server (v0.155.1)" });
  await expect(signIn.locator(".notice")).toContainText("Sign-In Required");
  await expect(signIn.locator(".notice .code-well code")).toHaveText("codex login");
  await expect(signIn.getByRole("button", { name: "Find Sessions…" })).toBeVisible();
  await signIn.getByRole("button", { name: "Done" }).click();
  await expect(agentRow(page, "Codex App Server (v0.155.1)")).toBeFocused();

  await agentRow(page, "Qwen Code").click();
  const qwenCode = page.getByRole("dialog", { name: "Qwen Code" });
  await qwenCode.getByRole("button", { name: "Approve Launch…" }).click();
  const approve = page.getByRole("dialog", { name: "Approve Launch" });
  await expect(approve.locator(".code-well pre")).toHaveText("npx --yes @qwen-code/qwen-code@1.2.0 --experimental-acp");
  await expect(approve.getByRole("button", { name: "Approve Launch", exact: true })).toHaveClass(/\bprimary\b/);
  await approve.getByRole("button", { name: "Cancel" }).click();
  await qwenCode.getByRole("button", { name: "Done" }).click();

  await agentRow(page, "Goose").click();
  const goose = page.getByRole("dialog", { name: "Goose" });
  await goose.getByRole("button", { name: "Revoke Approval…" }).click();
  await expect(page.getByRole("alertdialog", { name: "Revoke Approval" }).or(page.getByRole("dialog", { name: "Revoke Approval" }))
    .getByRole("button", { name: "Revoke Approval", exact: true })).toHaveClass(/\bdanger\b/);
});

test("Choose Another Installation… opens Machine Settings with focus and view on Agent Installations (#2990, #2991)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("selected-installation-unavailable"));
  await agentRow(page, "Codex App Server (v0.155.1)").click();
  const details = page.getByRole("dialog", { name: "Codex App Server (v0.155.1)" });
  await expect(details.locator(".notice")).toContainText("Codex exited before it answered the check. Rediscover to check it again.");
  await details.getByRole("button", { name: "Choose Another Installation…" }).click();
  const settings = settingsDialog(page);
  const installations = settings.getByRole("group", { name: "Agent Installations" });
  // After the opening effects settle, focus and the view agree: the installations, not Machine Name.
  await page.waitForTimeout(500);
  await expect(installations).toBeFocused();
  await expect(installations).toBeInViewport();
  await expect(settings.getByLabel("Machine Name")).not.toBeFocused();
  await settings.getByRole("button", { name: "Cancel" }).click();
  // Agent Details stayed under Machine Settings.
  await expect(details).toBeVisible();
});

test("a machine's own manager gets no Choose Another Installation…, whose installations they cannot see (#2990)", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?role=machine-owner&${DESIGN_WORKSTATION}`);
  await expect(page.getByRole("heading", { name: "Design Workstation" })).toBeVisible();
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("selected-installation-unavailable"));
  await agentRow(page, "Codex App Server (v0.155.1)").click();
  const details = page.getByRole("dialog", { name: "Codex App Server (v0.155.1)" });
  await expect(details.locator(".notice")).toContainText("Rediscover to check it again.");
  await expect(details.getByRole("button", { name: "Choose Another Installation…" })).toHaveCount(0);
});

test("Machine Settings lists competing installations as one radio group and saves the other one (#2991)", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("multiple-installations"));
  await openSettings(page);
  const codex = installationGroup(page, "Codex");
  const system = codex.getByRole("radio", { name: "/usr/bin/codex" });
  const local = codex.getByRole("radio", { name: "/home/example/.local/bin/codex" });
  await expect(system).toBeChecked();
  await expect(local).not.toBeChecked();
  await expect(codex.locator(".choice-row").filter({ hasText: "/home/example/.local/bin/codex" })).toContainText("v0.210.0");
  await expect(codex.locator(".choice-row").filter({ hasText: "/home/example/.local/bin/codex" })).toContainText("Available. Signed in.");
  // Release facts are Agent Details' (#2990); the dialog has no per-row buttons.
  await expect(settingsDialog(page)).not.toContainText("New Release Published");
  await expect(settingsDialog(page).getByRole("button", { name: /Use This Installation|Selected/u })).toHaveCount(0);
  await local.check();
  await settingsDialog(page).getByRole("button", { name: "Save Changes" }).click();
  await expect(settingsDialog(page)).toHaveCount(0);
  await openSettings(page);
  await expect(installationGroup(page, "Codex").getByRole("radio", { name: "/home/example/.local/bin/codex" })).toBeChecked();
});

test("Machine Settings states each installation's availability, and Agent Details gives its release guidance (#3523)", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("harness-states"));
  await openSettings(page);
  const codex = installationGroup(page, "Codex");
  const row = (path: string) => codex.locator(".choice-row").filter({ hasText: path });
  await expect(row("Codex Tools")).toContainText("Available.");
  await expect(row("Legacy Tools")).toContainText("Unavailable. Codex 0.140.0 is older than the supported version 0.147.0.");
  // An unavailable installation can still be chosen; it is a saved choice that is missing that cannot.
  await expect(codex.getByRole("radio", { name: "C:\\Legacy Tools\\codex.exe" })).not.toHaveAttribute("aria-disabled", "true");
  // Claude Code and Pi have one installation each: nothing to choose.
  await expect(settingsDialog(page).getByRole("radiogroup")).toHaveCount(1);
  await settingsDialog(page).getByRole("button", { name: "Cancel" }).click();
  await agentRow(page, "Codex App Server (v0.155.1)").click();
  const details = page.getByRole("dialog", { name: "Codex App Server (v0.155.1)" });
  await expect(details.getByText("PowerShell 7.3 or later on this Machine", { exact: false })).toBeVisible();
  await expect(details.locator(".code-well code")).toHaveText(
    "& 'C:\\Program Files\\Codex Tools\\codex.exe' '--profile' 'Team''s Profile'",
  );
  await expect(details.getByText("Pinned by Machine Policy", { exact: true })).toBeVisible();
  // Each installation keeps its own guidance behind the icon.
  await checkGuidance(details, "change the pin before planning an upgrade");
  await details.getByRole("button", { name: "Done" }).click();
  await agentRow(page, "Policy Claude").click();
  const claude = page.getByRole("dialog", { name: "Policy Claude" });
  await expect(updatesFact(claude)).toContainText("Checks Disabled by Machine Policy");
  await checkGuidance(claude, "whether manual upgrades are permitted");
  await claude.getByRole("button", { name: "Done" }).click();
  await agentRow(page, "Failed Pi").click();
  const pi = page.getByRole("dialog", { name: "Failed Pi" });
  await checkGuidance(pi, "no current release status was established");
  await checkGuidance(pi,
    "Select Rediscover Agents in Machine Actions",
  );
  await pi.getByRole("button", { name: "Done" }).click();
  // Even when the version blocks launch, long upgrade instructions stay behind the icon.
  await agentRow(page, "Codex App Server (v0.140.0)").click();
  const legacy = page.getByRole("dialog", { name: "Codex App Server (v0.140.0)" });
  await checkGuidance(legacy, "Use the package or version manager that installed this exact copy");
  await expect(updatesFact(legacy)).toHaveText("New Release Published");
});

test("Agent Details gives a Ready installation's release guidance, and on an offline machine as last reported (#3523)", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("multiple-installations"));
  await agentRow(page, "Codex App Server (v0.199.0)").click();
  const system = page.getByRole("dialog", { name: "Codex App Server (v0.199.0)" });
  await expect(system.locator(".notice")).toHaveCount(0);
  await expect(updatesFact(system)).toHaveText("New Release Published");
  await checkGuidance(system, "compatibility with this Machine has not been verified");
  await system.getByRole("button", { name: "Done" }).click();
  await agentRow(page, "Codex App Server (v0.210.0)").click();
  const local = page.getByRole("dialog", { name: "Codex App Server (v0.210.0)" });
  await checkGuidance(local, "Run `'/home/example/.local/bin/codex' 'update'` in a POSIX shell");
  await local.getByRole("button", { name: "Done" }).click();
  await setOffline(page);
  await agentRow(page, "Codex App Server (v0.199.0)").click();
  await expect(updatesFact(system)).toHaveText("Last Reported: New Release Published");
  await checkGuidance(system, "compatibility with this Machine has not been verified");
});

test("Agent Details treats Windows batch wrapper arguments as reference data", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("batch-wrapper"));
  await agentRow(page, "Codex App Server").click();
  const details = page.getByRole("dialog", { name: "Codex App Server" });
  await checkGuidance(details, /so there is no command to copy/, "About Windows Launch Restrictions");
  await expect(details.locator("dt").filter({ hasText: /^Executable$/ }).locator("+ dd code"))
    .toHaveText("C:\\Program Files\\Codex Tools\\codex.cmd");
  await expect(details.locator("dt", { hasText: "Arguments" }).locator("+ dd code"))
    .toHaveText('["--profile","Team \\"Research\\"","%PATH%"]');
  await expect(details.locator(".code-well")).toHaveCount(0);
  await expect(details.getByRole("button", { name: /Copy .* Launch Command/ })).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.screenshot({ path: "test-results/batch-wrapper-details-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(details).toBeVisible();
  await page.screenshot({ path: "test-results/batch-wrapper-details-mobile.png", fullPage: true });
});

test("Agent Details does not offer a copyable command for dotted Windows batch aliases", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("dotted-batch-wrapper"));
  await agentRow(page, "Codex App Server").click();
  const details = page.getByRole("dialog", { name: "Codex App Server" });
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.screenshot({ path: "test-results/dotted-batch-wrapper-details-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/dotted-batch-wrapper-details-mobile.png", fullPage: true });
  await checkGuidance(details, /so there is no command to copy/, "About Windows Launch Restrictions");
  await expect(details.locator("dt").filter({ hasText: /^Executable$/ }).locator("+ dd code"))
    .toHaveText("codex.v2");
  await expect(details.getByRole("button", { name: /Copy .* Launch Command/ })).toHaveCount(0);
});

test("Agent Details does not offer an extensionless Windows batch launch to copy", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("extensionless-batch-wrapper"));
  await agentRow(page, "Codex App Server").click();
  const details = page.getByRole("dialog", { name: "Codex App Server" });
  await checkGuidance(details, /may resolve to a batch wrapper/, "About Windows Launch Restrictions");
  await expect(details.locator("dt").filter({ hasText: /^Executable$/ }).locator("+ dd code"))
    .toHaveText("codex");
  await expect(details.locator("dt", { hasText: "Arguments" }).locator("+ dd code"))
    .toHaveText('["--profile","Team \\"Research\\"","%PATH%"]');
  await expect(details.locator(".code-well")).toHaveCount(0);
  await expect(details.getByRole("button", { name: /Copy .* Launch Command/ })).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.screenshot({ path: "test-results/extensionless-batch-wrapper-details-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(details).toBeVisible();
  await page.screenshot({ path: "test-results/extensionless-batch-wrapper-details-mobile.png", fullPage: true });
});

test("Agent Details shows explicit Windows command hosts as reference data", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("explicit-interpreter"));
  await agentRow(page, "Codex App Server").click();
  const details = page.getByRole("dialog", { name: "Codex App Server" });
  await checkGuidance(details, /This Windows launch may resolve to a batch wrapper or use an executable with legacy PowerShell argument passing/, "About Windows Launch Restrictions");
  await expect(details.locator("dt").filter({ hasText: /^Executable$/ }).locator("+ dd code"))
    .toHaveText("C:\\Windows\\System32\\cmd.exe");
  await expect(details.locator("dt", { hasText: "Arguments" }).locator("+ dd code"))
    .toHaveText('["/d","/c","echo","%PATH%"]');
  await expect(details.getByRole("button", { name: /Copy .* Launch Command/ })).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.screenshot({ path: "test-results/explicit-interpreter-details-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(details).toBeVisible();
  await page.screenshot({ path: "test-results/explicit-interpreter-details-mobile.png", fullPage: true });
});

test("older Windows runner update instructions are suppressed in Agent Details and Machine Settings", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("older-interpreter-guidance"));
  await agentRow(page, "Codex App Server").click();
  const details = page.getByRole("dialog", { name: "Codex App Server" });
  // A ready agent's details give its update guidance (#3523), but the safe replacement for the
  // command an older runner quoted for a reference-only launch, never the unsafe command.
  await expect(details.getByText("Managed Externally", { exact: true })).toBeVisible();
  await checkGuidance(details, "No copyable update command is available for this launch");
  await expect(details).not.toContainText("Run `& 'C:\\Windows");
  await details.getByRole("button", { name: "Done" }).click();
  await openSettings(page);
  // Machine Settings carries no release guidance at all (#2991), so never the unsafe command.
  await expect(settingsDialog(page)).toBeVisible();
  await expect(settingsDialog(page)).not.toContainText("Run `& 'C:\\Windows");
});

test("an offline machine's settings say what saves now and what waits, and still list its installations (#2991)", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("multiple-installations"));
  await setOffline(page);
  await expect(page.getByRole("button", { name: "New Harness Release · View Settings" })).toHaveCount(0);
  await openSettings(page);
  await expect(settingsDialog(page).locator(".notice").first()).toHaveText(
    "Design Workstation is offline. Changes save now; Capacity Limit and reviewer executable policy take effect when it reconnects.",
  );
  await expect(installationGroup(page, "Codex").getByRole("radio")).toHaveCount(2);
  // Nothing here needs the machine online, so every field stays enabled.
  await expect(settingsDialog(page).getByLabel("Capacity Limit")).toBeEnabled();
  await expect(settingsDialog(page).getByRole("switch")).toHaveCount(0);
  await expect(settingsDialog(page).getByRole("button", { name: "Delete Machine…" })).toBeEnabled();
});

test("an SSH machine's failed release check reads Check Failed in Agent Details with Rediscover Agents guidance, and its menu offers it beside Reconnect", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("harness-states-ssh"));
  const detail = page.locator('article.machine-detail[data-kind="ssh"]');
  await detail.getByRole("button", { name: "Machine Actions" }).click();
  const actions = page.getByRole("menu", { name: "Machine Actions" });
  await expect(actions.getByRole("menuitem", { name: "Rediscover Agents", exact: true })).toBeVisible();
  await expect(actions.getByRole("menuitem", { name: "Reconnect", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await agentRow(page, "Failed Pi").click();
  const updates = updatesFact(page.getByRole("dialog", { name: "Failed Pi" }));
  await expect(updates).toHaveText("Check Failed");
  await checkGuidance(page.getByRole("dialog", { name: "Failed Pi" }), "Select Rediscover Agents in Machine Actions");
});

test("Machine Settings keeps same-name container installations scoped to their targets (#2991)", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("target-installations"));
  await openSettings(page);
  const alpha = installationGroup(page, "Codex in Alpha Image");
  const beta = installationGroup(page, "Codex in Beta Image");
  await expect(alpha.getByRole("radio", { name: "/usr/bin/codex" })).toBeChecked();
  await expect(beta.getByRole("radio", { name: "/usr/bin/codex" })).not.toBeChecked();
  await expect(alpha).toContainText("Available. Signed in.");
  await expect(beta).toContainText("Available.");
  await beta.getByRole("radio", { name: "/usr/bin/codex" }).check();
  await settingsDialog(page).getByRole("button", { name: "Save Changes" }).click();
  await expect(settingsDialog(page)).toHaveCount(0);
  await openSettings(page);
  await expect(installationGroup(page, "Codex in Beta Image").getByRole("radio", { name: "/usr/bin/codex" })).toBeChecked();
  await expect(installationGroup(page, "Codex in Alpha Image").getByRole("radio", { name: "/usr/bin/codex" })).toBeChecked();
});

test("an SSH machine with two installations and a missing saved choice shows the missing one as a disabled row (#2991)", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("ssh-installations"));
  await openSettings(page);
  await expect(installationGroup(page, "Codex").getByRole("radio")).toHaveCount(2);
  await expect(installationGroup(page, "Codex").locator(".choice-row").filter({ hasText: "/home/misko/.local/bin/codex" }))
    .toContainText("Unavailable. Sign in to this installation, then rediscover.");
  const claude = installationGroup(page, "Claude Code");
  const missing = claude.getByRole("radio", { name: "/opt/claude/bin/claude" });
  await expect(missing).toBeChecked();
  await expect(missing).toHaveAttribute("aria-disabled", "true");
  await expect(claude.locator(".choice-row").filter({ hasText: "/opt/claude/bin/claude" }))
    .toContainText("Saved choice not found. Choose another installation.");
  // An SSH machine is deleted through its connection, so Delete Machine… is offered while it is online.
  await expect(settingsDialog(page).getByRole("button", { name: "Delete Machine…" })).toBeEnabled();
  await claude.getByRole("radio", { name: "/usr/local/bin/claude" }).check();
  await settingsDialog(page).getByRole("button", { name: "Save Changes" }).click();
  await expect(page.getByText("Machine settings saved.", { exact: true })).toBeVisible();
});

/** The Provider Accounts section of the open machine (#2995). */
const providerAccounts = (page: import("@playwright/test").Page) =>
  page.getByRole("region", { name: /^Provider Accounts/ });
const accountRow = (page: import("@playwright/test").Page, label: string) =>
  providerAccounts(page).locator(".provider-accounts-list > .row").filter({ has: page.locator(".row-title", { hasText: label }) });
/** A row's sign-in steps or ending, in the expansion under it (#2996). */
const signInSteps = (page: import("@playwright/test").Page, label: string) =>
  accountRow(page, label).locator("xpath=following-sibling::*[1][contains(concat(' ', @class, ' '), ' provider-account-expansion ')]");
/** Waits for finite animations, so a screenshot shows the dialog or toast instead of its fade. */
const settleAnimations = (page: import("@playwright/test").Page) => page.evaluate(() => Promise.allSettled(document.getAnimations()
  .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity).map((animation) => animation.finished)));
async function openAccountMenu(page: import("@playwright/test").Page, label: string) {
  await accountRow(page, label).getByRole("button", { name: `More Actions for ${label}` }).click();
  return page.getByRole("menu", { name: label });
}

test("Provider Accounts show one status per account: Signed In, Sign-In Required and Signing In", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?signingIn&${DESIGN_WORKSTATION}`);
  const section = providerAccounts(page);
  await expect(section.getByRole("heading", { name: "Provider Accounts 4" })).toBeVisible();
  await expect(accountRow(page, "Work").locator(".status")).toHaveCount(0);
  await expect(accountRow(page, "Personal").locator(".status")).toHaveText("Sign-In Required");
  await expect(accountRow(page, "Personal").locator(".status")).toHaveClass(/t-warning/);
  await expect(accountRow(page, "Codex Team").locator(".status")).toHaveText("Signing In");
  await expect(accountRow(page, "Personal").locator(".row-sub")).toHaveCount(0);
  await expect(accountRow(page, "Personal").getByRole("button", { name: "Sign In", exact: true })).toBeVisible();
  await expect(section).not.toContainText(/Logged In|Login Required/);
  await expect(signInSteps(page, "Codex Team").locator("ol.steps > li")).toHaveCount(2);
  await section.scrollIntoViewIfNeeded();
  await section.screenshot({ path: "test-results/provider-accounts/section-desktop.png" });

  const menu = await openAccountMenu(page, "Codex Team");
  const remove = menu.getByRole("menuitem", { name: "Remove Account…" });
  await expect(remove).toBeDisabled();
  await expect(remove).toContainText("A sign-in is running. Cancel it first.");
  await page.screenshot({ path: "test-results/provider-accounts/menu-disabled-reason-desktop.png" });
  await page.keyboard.press("Escape");
  const personal = await openAccountMenu(page, "Personal");
  await expect(personal.getByRole("menuitem", { name: "Remove Account…" })).toBeEnabled();
});

test("Machine owners remove a provider account from its menu after confirming", async ({ page }) => {
  const menu = await openAccountMenu(page, "Personal");
  await expect(menu.locator(".menu-label")).toHaveText("Personal");
  await menu.getByRole("menuitem", { name: "Remove Account…" }).click();
  const confirmation = page.getByRole("dialog", { name: "Remove Account" });
  await expect(confirmation).toContainText(
    "Personal (Claude) is removed from Design Workstation, and the sign-in Wollipog stored for it stays on this machine. " +
    "Sessions still using it keep working, and the Claude account itself isn't affected.");
  await expect(confirmation.getByRole("button", { name: "Cancel" })).toBeFocused();
  await settleAnimations(page);
  await page.screenshot({ path: "test-results/provider-accounts/remove-account-confirm-desktop.png" });
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(accountRow(page, "Personal")).toBeVisible();

  await (await openAccountMenu(page, "Personal")).getByRole("menuitem", { name: "Remove Account…" }).click();
  await page.getByRole("dialog", { name: "Remove Account" }).getByRole("button", { name: "Remove Account" }).click();
  await expect(accountRow(page, "Personal")).toHaveCount(0);
  const toast = page.locator(".toast").filter({ hasText: "Account removed." });
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("The sign-in Wollipog stored for it was kept on this machine.");
  await expect(providerAccounts(page).getByRole("heading", { name: "Provider Accounts 3" })).toBeVisible();
  await settleAnimations(page);
  await page.screenshot({ path: "test-results/provider-accounts/remove-account-toast-desktop.png" });
});

test("A removal on a runner that doesn't report the kept sign-in shows a one-line toast", async ({ page }) => {
  await (await openAccountMenu(page, "Work")).getByRole("menuitem", { name: "Remove Account…" }).click();
  await page.getByRole("dialog", { name: "Remove Account" }).getByRole("button", { name: "Remove Account" }).click();
  const toast = page.locator(".toast").filter({ hasText: "Account removed." });
  await expect(toast).toBeVisible();
  await expect(toast).not.toContainText("was kept");
  await settleAnimations(page);
  await page.screenshot({ path: "test-results/provider-accounts/remove-account-unreported-toast-desktop.png" });
});

test("A removal refused for an agent default names the agent in a notice above the rows", async ({ page }) => {
  await (await openAccountMenu(page, "Codex Solo")).getByRole("menuitem", { name: "Remove Account…" }).click();
  await page.getByRole("dialog", { name: "Remove Account" }).getByRole("button", { name: "Remove Account" }).click();
  const notice = providerAccounts(page).locator(".notice.t-danger");
  await expect(notice).toContainText("Couldn't Remove Codex Solo");
  await expect(notice).toContainText("Custom ACP uses this account as its default in this machine's runner configuration. " +
    "Change that setting, then remove the account.");
  await expect(notice).not.toContainText("custom-acp");
  await expect(accountRow(page, "Codex Solo")).toBeVisible();
  await providerAccounts(page).screenshot({ path: "test-results/provider-accounts/agent-default-refusal-desktop.png" });
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);
});

test("On a phone the removal confirmation replaces the menu sheet, and Back returns to it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await accountRow(page, "Personal").scrollIntoViewIfNeeded();
  const menu = await openAccountMenu(page, "Personal");
  await expect(menu).toBeVisible();
  await page.screenshot({ path: "test-results/provider-accounts/menu-sheet-mobile.png" });
  await menu.getByRole("menuitem", { name: "Remove Account…" }).click();
  const confirmation = page.getByRole("dialog", { name: "Remove Account" });
  await expect(confirmation).toBeVisible();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.screenshot({ path: "test-results/provider-accounts/remove-account-confirm-mobile.png" });
  await confirmation.getByRole("button", { name: "Back to More Actions" }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(page.getByRole("menu", { name: "Personal" })).toBeVisible();
  await expect(accountRow(page, "Personal")).toBeVisible();
});

test("Viewers see each account's status only", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?role=viewer&${DESIGN_WORKSTATION}`);
  const section = providerAccounts(page);
  await expect(section).toContainText("Only this machine's owner or an organization admin can add or remove its accounts.");
  await expect(section.locator(".provider-account-actions button, .provider-settings-heading button, .provider-account-add button")).toHaveCount(0);
  await expect(accountRow(page, "Personal").locator(".status")).toHaveText("Sign-In Required");
  await section.scrollIntoViewIfNeeded();
  await section.screenshot({ path: "test-results/provider-accounts/viewer-desktop.png" });
});

test("Account Access explains restrictions and preserves consent and active-session removal checks", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?profiles&${DESIGN_WORKSTATION}`);
  await expect(accountRow(page, "Work").locator(".row-sub")).toHaveCount(0);
  await expect(accountRow(page, "Personal").locator(".row-sub")).toHaveText("Grant Pending");
  await expect(accountRow(page, "Codex Team").locator(".row-sub")).toHaveText("No Access Here");
  await (await openAccountMenu(page, "Codex Solo")).getByRole("menuitem", { name: "Account Access…" }).click();
  const access = page.getByRole("dialog", { name: "Account Access", exact: true });
  await expect(access).toContainText("doesn't change the default account");
  await access.getByRole("button", { name: "Limit Access to This Server…" }).click();
  const consent = page.getByRole("dialog", { name: "Limit Access to This Server", exact: true });
  await expect(consent).toContainText("only Wollipog servers with access can use this account");
  await consent.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(access).toBeVisible();
  await access.getByRole("button", { name: "Limit Access to This Server…" }).click();
  await consent.getByRole("button", { name: "Limit Access", exact: true }).click();
  await expect(page.getByText("Account access updated.", { exact: true })).toBeVisible();
  await expect(access).toHaveCount(0);
  await (await openAccountMenu(page, "Work")).getByRole("menuitem", { name: "Account Access…" }).click();
  await access.getByRole("button", { name: "Remove This Server's Access…" }).click();
  await page.getByRole("dialog", { name: "Revoke Access", exact: true }).getByRole("button", { name: "Revoke Access", exact: true }).click();
  const force = page.getByRole("dialog", { name: "Revoke Access from Active Sessions" });
  await expect(force).toContainText("3 active sessions use this account's profile.");
  await force.getByRole("button", { name: "Revoke Access", exact: true }).click();
  await expect(page.getByText("Access revoked.", { exact: true })).toBeVisible();
  await page.goto(`/machine-management-e2e.html?profiles&role=machine-owner&${DESIGN_WORKSTATION}`);
  const menu = await openAccountMenu(page, "Personal");
  await expect(menu.getByRole("menuitem", { name: "Account Access…" })).toHaveCount(0);
});

test("Owners recover a stale provider HOME lease only where the machine can prove it abandoned (#3241)", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?leases&${DESIGN_WORKSTATION}`);
  const sub = (label: string) => accountRow(page, label).locator(".row-sub");
  const recoverItem = async (label: string) => {
    const menu = await openAccountMenu(page, label);
    return menu.getByRole("menuitem", { name: /^Recover Account…/u });
  };
  await expect(sub("Personal")).toHaveText("Recovery Needed");
  await expect(sub("Codex Team")).toHaveText("Recovery Needed");
  await expect(accountRow(page, "Codex Team").locator(".provider-account-lease"))
    .toHaveAttribute("title", "Wollipog can't safely unlock this account until this machine has restarted. Save your work, restart the machine, then recover the account in Connections.");
  await expect(sub("Work")).toHaveCount(0);
  await expect(await recoverItem("Codex Team")).toBeDisabled();
  await page.keyboard.press("Escape");
  await providerAccounts(page).screenshot({ path: "test-results/provider-accounts/stale-leases.png" });

  await (await recoverItem("Personal")).click();
  const recovery = page.getByRole("dialog", { name: "Recover Account" });
  await expect(recovery).toContainText("An earlier Wollipog runner left this account locked.");
  await page.screenshot({ path: "test-results/provider-accounts/recover-lease-confirm.png", fullPage: true });
  await recovery.getByRole("button", { name: "Recover Account" }).click();
  await expect(page.getByText("Account unlocked.", { exact: true })).toBeVisible();
  await expect(sub("Personal")).toHaveCount(0);
  await providerAccounts(page).screenshot({ path: "test-results/provider-accounts/lease-recovered.png" });

  await page.goto(`/machine-management-e2e.html?leases&role=machine-owner&${DESIGN_WORKSTATION}`);
  await expect(accountRow(page, "Personal")).toBeVisible();
  await expect(providerAccounts(page).locator(".provider-account-lease")).toHaveCount(0);
});

test("Machine owners can start both provider sign-in flow shapes", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?providerSetup=installed&${DESIGN_WORKSTATION}`);
  await providerAccounts(page).getByRole("button", { name: "Add Separate Sign-In…" }).click();
  const claudeDialog = page.getByRole("dialog", { name: "Add Account" });
  await claudeDialog.getByLabel("Account Label").fill("Studio Claude");
  await claudeDialog.getByRole("button", { name: "Start Sign-In" }).click();
  await expect(claudeDialog).toHaveCount(0);

  // A new account's sign-in is a row at the end of the list, expanded into its steps (#2996).
  const claude = signInSteps(page, "Studio Claude");
  await expect(accountRow(page, "Studio Claude").locator(".status")).toHaveText("Signing In");
  await expect(providerAccounts(page).locator(".provider-account-group").filter({ has: page.getByRole("heading", { name: "Claude", exact: true }) }).locator(".provider-accounts-list > .row").last()).toContainText("Studio Claude");
  await expect(claude.getByRole("link", { name: "Open Claude Sign-In" })).toBeVisible();
  await expect(claude.getByLabel("Paste the Code It Shows")).toHaveAttribute("type", "password");
  await page.screenshot({ path: "test-results/provider-login/claude-paste-code.png", fullPage: true });

  await accountRow(page, "Studio Claude").getByRole("button", { name: "Cancel" }).click();
  await providerAccounts(page).getByRole("button", { name: "Add Separate Sign-In…" }).click();
  const codexDialog = page.getByRole("dialog", { name: "Add Account" });
  await codexDialog.getByRole("radio", { name: "Codex" }).click();
  await codexDialog.getByLabel("Account Label").fill("Studio Codex");
  await codexDialog.getByRole("button", { name: "Start Sign-In" }).click();

  const codex = signInSteps(page, "Studio Codex");
  await expect(codex.getByRole("link", { name: "Open Codex Sign-In" })).toBeVisible();
  await expect(codex.getByText("WOLL-IPOGS", { exact: true })).toBeVisible();
  await expect(codex.getByRole("button", { name: "Copy Device Code" })).toBeVisible();
  await expect(codex.getByText("Waiting for Codex to confirm…")).toBeVisible();
  await expect(codex.getByLabel("Paste the Code It Shows")).toHaveCount(0);
  await page.screenshot({ path: "test-results/provider-login/codex-device-code.png", fullPage: true });
});

test("a sign-in runs inside its own row: Work is listed once with Cancel, and a rejected code is an error under the field (#2996)", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?signIn=rejected&${DESIGN_WORKSTATION}`);
  await expect(providerAccounts(page).locator(".provider-accounts-list > .row").filter({ hasText: "Work" })).toHaveCount(1);
  await expect(accountRow(page, "Work").locator(".status")).toHaveText("Signing In");
  await expect(accountRow(page, "Work").getByRole("button", { name: "Cancel" })).toBeVisible();
  await expect(providerAccounts(page).locator("article")).toHaveCount(0);
  const steps = signInSteps(page, "Work");
  const field = steps.getByLabel("Paste the Code It Shows");
  const [input, submit] = [await field.boundingBox(), await steps.getByRole("button", { name: "Submit Code" }).boundingBox()];
  expect(Math.abs(submit!.y - input!.y), "Submit Code shares the field's row, level with the input").toBeLessThanOrEqual(1);
  expect(submit!.height).toBe(input!.height);
  expect(submit!.x).toBeGreaterThan(input!.x + input!.width);
  await field.fill("not-the-code");
  await steps.getByRole("button", { name: "Submit Code" }).click();
  await expect(steps.locator(".field-error")).toHaveText(
    "The provider rejected this code. Copy the whole code from the sign-in page and paste it again.");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(field).toBeFocused();
  expect(await providerAccounts(page).evaluate((section) => section.outerHTML.includes("not-the-code"))).toBe(false);
  const menu = await openAccountMenu(page, "Work");
  await expect(menu.getByRole("menuitem", { name: /^Remove Account…/ })).toBeDisabled();
  await expect(menu).toContainText("A sign-in is running. Cancel it first.");
});

test("each sign-in ending is one notice in its row, and Dismiss removes it for good (#2996)", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?signIn=failed&${DESIGN_WORKSTATION}`);
  let steps = signInSteps(page, "Work");
  await expect(steps.locator(".notice.t-danger .notice-title")).toHaveText("Sign-In Failed");
  await expect(steps.getByRole("button")).toHaveText(["Try Again", "Dismiss"]);
  await expect(accountRow(page, "Work").locator(".status")).toHaveCount(0);

  await page.goto(`/machine-management-e2e.html?signIn=timed-out&${DESIGN_WORKSTATION}`);
  steps = signInSteps(page, "Work");
  await expect(steps.locator(".notice.t-neutral .notice-title")).toHaveText("Sign-In Timed Out");
  await expect(steps.getByRole("button")).toHaveText(["Start Again", "Dismiss"]);
  await steps.getByRole("button", { name: "Start Again" }).click();
  await expect(accountRow(page, "Work").locator(".status")).toHaveText("Signing In");
  await expect(signInSteps(page, "Work").getByLabel("Paste the Code It Shows")).toBeVisible();

  await page.goto(`/machine-management-e2e.html?signIn=duplicate&${DESIGN_WORKSTATION}`);
  await expect(accountRow(page, "Work 2").locator(".status")).toHaveText("Not Added");
  steps = signInSteps(page, "Work 2");
  await expect(steps.locator(".notice-title")).toHaveText("Already on This Machine");
  await expect(steps).toContainText("This Claude account is already on this machine, so Wollipog discarded the duplicate sign-in.");
  await expect(steps.getByRole("button")).toHaveText(["Dismiss"]);
  await steps.getByRole("button", { name: "Dismiss" }).click();
  await expect(accountRow(page, "Work 2")).toHaveCount(0);
  await expect(providerAccounts(page).getByRole("heading", { name: "Provider Accounts 4" })).toBeVisible();
});

test("at 390px the code field and Submit Code stack at full width, and wrapped step content keeps to the step's text column (#2996)", async ({ page }) => {
  for (const fixture of ["code", "device"] as const) {
    await page.goto(`/machine-management-e2e.html?signIn=${fixture}&${DESIGN_WORKSTATION}`);
    await page.setViewportSize({ width: 390, height: 844 });
    const label = fixture === "code" ? "Work" : "Codex Team";
    const steps = signInSteps(page, label);
    await steps.scrollIntoViewIfNeeded();
    const items = steps.locator("ol.steps > li");
    await expect(items).toHaveCount(2);
    // The step's text column: its left padding, past the number.
    const column = await items.evaluateAll((lis) => lis.map((li) => {
      const box = li.getBoundingClientRect();
      const style = getComputedStyle(li);
      return { left: box.left + Number.parseFloat(style.paddingLeft), right: box.right, top: box.top,
        numberTop: box.top + Number.parseFloat(getComputedStyle(li, "::before").top) };
    }));
    const open = await steps.getByRole("link", { name: /^Open (Claude|Codex) Sign-In$/ }).boundingBox();
    expect(Math.abs(open!.x - column[0]!.left), `${fixture}: step 1's button starts the text column`).toBeLessThanOrEqual(1);
    if (fixture === "code") {
      const field = (await steps.getByLabel("Paste the Code It Shows").boundingBox())!;
      const submit = (await steps.getByRole("button", { name: "Submit Code" }).boundingBox())!;
      const label = (await steps.locator(".signin-code-form .field-label").boundingBox())!;
      expect(Math.abs(field.x - column[1]!.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(submit.x - column[1]!.left), "Submit Code wraps to the text column").toBeLessThanOrEqual(1);
      expect(submit.y, "Submit Code stacks under the field").toBeGreaterThan(field.y + field.height);
      expect(Math.abs(submit.width - field.width), "both full width").toBeLessThanOrEqual(1);
      expect(Math.abs(field.x + field.width - column[1]!.right)).toBeLessThanOrEqual(1);
      // The number is centred on the field's label, its first line.
      expect(Math.abs((column[1]!.numberTop + 12) - (label.y + label.height / 2))).toBeLessThanOrEqual(1.5);
    } else {
      const code = (await steps.locator(".signin-code").boundingBox())!;
      const waiting = (await steps.getByText("Waiting for Codex to confirm…")).boundingBox();
      expect(Math.abs(code.x - column[1]!.left)).toBeLessThanOrEqual(1);
      expect(Math.abs((await waiting)!.x - column[1]!.left), "the waiting line wraps to the text column").toBeLessThanOrEqual(1);
    }
    // Step 1's number is centred on its button, its first line.
    expect(Math.abs((column[0]!.numberTop + 12) - (open!.y + open!.height / 2))).toBeLessThanOrEqual(1.5);
    await page.screenshot({ path: `test-results/provider-login/steps-390-${fixture}.png` });
    await page.setViewportSize({ width: 1280, height: 720 });
  }
});

test("a hidden email's sign-in head and badge remain unclipped at 390px (#2996)", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("wollipog.hide-account-emails", "true"));
  for (const [fixture, title] of [["code", "Signing In to Claude"], ["device", "Signing In to Codex"]] as const) {
    await page.goto(`/machine-management-e2e.html?signIn=${fixture}&emailLabels&${DESIGN_WORKSTATION}`);
    const row = providerAccounts(page).locator(".provider-accounts-list > .row").filter({ has: page.locator(".row-title", { hasText: title }) });
    const head = async () => row.evaluate((element) => {
      const name = element.querySelector<HTMLElement>(".row-title")!;
      const badge = element.querySelector<HTMLElement>(".status")!.getBoundingClientRect();
      const box = name.getBoundingClientRect();
      return {
        text: name.textContent, clipped: name.scrollWidth > name.clientWidth, overflows: element.scrollHeight > element.clientHeight,
        height: element.getBoundingClientRect().height, badgeBelow: badge.top >= box.bottom, sub: element.querySelector(".row-sub")?.textContent,
      };
    });
    let measured = await head();
    expect(measured, `${fixture} at 1280`).toMatchObject({ text: title, clipped: false, overflows: false, badgeBelow: false, sub: "Email hidden" });
    expect(measured.height, "wide enough, the row keeps its 56px").toBe(56);
    await page.setViewportSize({ width: 390, height: 844 });
    await row.scrollIntoViewIfNeeded();
    measured = await head();
    expect(measured, `${fixture} at 390`).toMatchObject({ text: title, clipped: false, overflows: false, sub: "Email hidden" });
    await page.setViewportSize({ width: 1280, height: 720 });
  }
});

test("a ranked hidden-email sign-in title with provider icon stays inside its column at narrow widths (#4983)", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("wollipog.hide-account-emails", "true"));
  await page.goto("/machine-management-e2e.html?priority=on&signIn=code&emailLabels&machine=native-t14s");
  const row = page.locator(".provider-account-hidden-title").filter({ hasText: "Signing In to Claude" });
  await row.locator("[data-move]").first().waitFor();
  for (const width of [320, 360, 390, 412, 440]) {
    await page.setViewportSize({ width, height: 900 });
    const geometry = await row.evaluate((el) => {
      const title = el.querySelector<HTMLElement>(".row-title")!;
      const icon = title.querySelector("svg")!.getBoundingClientRect();
      const body = el.querySelector<HTMLElement>(".row-body")!.getBoundingClientRect();
      const actions = el.querySelector<HTMLElement>(".provider-account-actions")!.getBoundingClientRect();
      const titleBox = title.getBoundingClientRect();
      const overlaps = titleBox.right > actions.left + 0.5 && titleBox.left < actions.right - 0.5 &&
        titleBox.bottom > actions.top + 0.5 && titleBox.top < actions.bottom - 0.5;
      return {
        withinBody: titleBox.right <= body.right + 0.5,
        overlapsActions: overlaps,
        iconVisible: icon.width >= 12 && icon.left >= body.left - 0.5 && icon.right <= body.right + 0.5,
        clipped: title.scrollWidth > title.clientWidth + 1,
        documentWidth: document.documentElement.scrollWidth,
      };
    });
    expect(geometry.withinBody, `title within body at ${width}px`).toBe(true);
    expect(geometry.overlapsActions, `title vs actions at ${width}px`).toBe(false);
    expect(geometry.iconVisible, `icon visible at ${width}px`).toBe(true);
    expect(geometry.clipped, `title clipped at ${width}px`).toBe(false);
    expect(geometry.documentWidth, `scrollWidth at ${width}px`).toBeLessThanOrEqual(width);
  }
});

test("Add Account refuses an empty or duplicate label under the field, and shows a request failure above the footer", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?providerSetup=installed&${DESIGN_WORKSTATION}`);
  await providerAccounts(page).getByRole("button", { name: "Add Separate Sign-In…" }).click();
  const dialog = page.getByRole("dialog", { name: "Add Account" });
  await expect(dialog).toContainText("Design Workstation");
  await page.screenshot({ path: "test-results/provider-accounts/add-account-empty-desktop.png" });
  const field = dialog.getByLabel("Account Label");
  await dialog.getByRole("button", { name: "Start Sign-In" }).click();
  await expect(dialog.locator(".field-error")).toHaveText("Enter a label, such as Work or Personal.");
  await field.fill("work");
  await expect(dialog.locator(".field-error")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Start Sign-In" }).click();
  await expect(dialog.locator(".field-error")).toHaveText(
    "A Claude account named Work is already on this machine. Choose another label, or use Sign In Again on that account.");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await page.screenshot({ path: "test-results/provider-accounts/add-account-duplicate-desktop.png" });
  // The client check sent nothing: no sign-in started, so the section has no Signing In row.
  await expect(providerAccounts(page).locator(".status", { hasText: "Signing In" })).toHaveCount(0);
  await field.fill("Unreachable");
  await dialog.getByRole("button", { name: "Start Sign-In" }).click();
  const failure = dialog.locator(".notice.t-danger");
  await expect(failure).toContainText("Couldn't Start the Sign-In");
  await expect(failure).toContainText("The runner did not answer in time.");
  await page.screenshot({ path: "test-results/provider-accounts/add-account-failure-desktop.png" });
});

test("Connections ask protocol v153 runners to update before trusting unverified agents", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("legacy-unverified"));
  const state = page.locator("article.machine-detail .state");
  await expect(state.locator(".state-title")).toHaveText("No Agents Ready");
  await expect(state.getByText("Update this runner to verify its configured agent availability.", { exact: true })).toBeVisible();
  await expect(state.locator(".code-well")).toHaveCount(0);
  await expect(agentRow(page, "Legacy Unverified ACP").locator(".status")).toHaveText("Unavailable");
});

test("Connections show installation guidance for protocol v154 verified-unavailable agents", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("verified-unavailable"));
  const state = page.locator("article.machine-detail .state");
  await expect(state.locator(".state-title")).toHaveText("No Agents Ready");
  await expect(state.getByText("Install Claude Code or Codex on this machine, then rediscover.", { exact: true })).toBeVisible();
  await expect(state.getByRole("button", { name: "Copy Claude Code Install Command" })).toBeVisible();
  await expect(page.getByText("Update this runner to verify its configured agent availability.", { exact: true })).toHaveCount(0);
});

test("offline recovery stays stacked and usable in a narrow detail on a desktop viewport", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await setOffline(page);
  const card = page.locator("article.machine-detail");
  await card.evaluate((element) => { (element as HTMLElement).style.width = "260px"; });

  await expect.poll(() => card.evaluate((element) => element.getBoundingClientRect().width)).toBeLessThan(280);
  expect(await page.evaluate(() => window.innerWidth)).toBe(1280);

  const repair = page.getByRole("button", { name: "Repair Connection…", exact: true });
  await expect(repair).toHaveText("Repair Connection…");
  const geometry = await machineNotice(page).evaluate(recoveryGeometry);
  expect(geometry.button).not.toBeNull();
  // A Notice puts its actions in a row under the body (docs/design-system.md §13.2): the content
  // gap plus the row's top margin, 8px, replacing the old box hint's 12px.
  expect(geometry.button!.top).toBeGreaterThanOrEqual(geometry.message.bottom + 7);
  expect(Math.abs(geometry.button!.left - geometry.message.left)).toBeLessThanOrEqual(0.5);
  // At its own width under the message, not stretched into a bar (§3.1), and a small button's
  // control height: 28px with this fine pointer.
  expect(geometry.button!.width).toBeLessThanOrEqual(geometry.message.width + 0.5);
  expect(geometry.button!.right).toBeLessThanOrEqual(geometry.notice.right + 0.5);
  expect(geometry.button!.height).toBe(28);
  expect(geometry.button!.whiteSpace).toBe("nowrap");
  expect(geometry.button!.scrollWidth).toBeLessThanOrEqual(geometry.button!.clientWidth);
  expect(geometry.button!.scrollHeight).toBeLessThanOrEqual(geometry.button!.clientHeight);

  await repair.click();
  await expect(page.getByRole("dialog", { name: "Repair Connection" })).toBeVisible();
});

test.describe("on a touch phone", () => {
  // Touch sizing follows the pointer, not the viewport (#1799), so the 44px target is measured
  // where a finger is: a coarse-pointer context.
  test.use({ viewport: { width: 320, height: 720 }, hasTouch: true, isMobile: true });

  test("a tap opens update guidance without crowding the installation details", async ({ page }) => {
    await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("managed-update"));
    await machineRow(page).tap();
    await agentRow(page, "Codex App Server (v0.199.0)").tap();
    const dialog = page.getByRole("dialog", { name: "Codex App Server (v0.199.0)" });
    await expect(updatesFact(dialog)).toHaveText("Update Available · v0.210.0");
    await expect(dialog).not.toContainText("Finish all sessions");
    await dialog.getByRole("button", { name: "About Harness Updates" }).tap();
    const panel = dialog.getByRole("dialog", { name: "About Harness Updates" });
    await expect(panel).toContainText("Finish all sessions");
    await panel.tap({ trial: true });
  });

  test("offline recovery stays stacked and usable on a narrow mobile viewport", async ({ page }) => {
    await setOffline(page);
    await machineRow(page).click();
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);

    const repair = page.getByRole("button", { name: "Repair Connection…", exact: true });
    await expect(repair).toBeVisible();
    const geometry = await machineNotice(page).evaluate(recoveryGeometry);
    expect(geometry.button).not.toBeNull();
    expect(geometry.button!.top).toBeGreaterThanOrEqual(geometry.message.bottom + 7);
    expect(Math.abs(geometry.button!.left - geometry.message.left)).toBeLessThanOrEqual(0.5);
    expect(geometry.button!.width).toBeLessThanOrEqual(geometry.message.width + 0.5);
    // A small button is 36px to look at on touch and borrows 4px on each side for a 44px target.
    expect(geometry.button!.height).toBeGreaterThanOrEqual(36);
    const hitsEdges = await repair.evaluate((element) => {
      element.scrollIntoView({ block: "center" });
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      return [rect.top - 3.5, rect.bottom + 3.5].every((y) => element.contains(document.elementFromPoint(x, y)));
    });
    expect(hitsEdges, "the 44px hit area reaches past the visible button").toBe(true);
    expect(geometry.button!.whiteSpace).toBe("nowrap");
    expect(geometry.button!.labelWidth).toBeLessThanOrEqual(geometry.button!.clientWidth);
    expect(geometry.notice.left).toBeGreaterThanOrEqual(-0.5);
    expect(geometry.notice.right).toBeLessThanOrEqual(320.5);
  });
});

test("non-admin recovery guidance wraps inside a narrow mobile detail", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/machine-management-e2e.html?role=viewer");
  await machineRow(page).click();
  await expect(page.getByRole("heading", { name: "Design Workstation", exact: true })).toBeVisible();
  await setOffline(page);

  await expect(page.getByRole("button", { name: "Repair Connection…", exact: true })).toHaveCount(0);
  const guidance = page.getByText("Ask an organization owner or admin to repair this connection.", { exact: true });
  await expect(guidance).toBeVisible();
  const geometry = await guidance.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const notice = element.parentElement!.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      left: rect.left,
      right: rect.right,
      width: rect.width,
      height: rect.height,
      lineHeight: Number.parseFloat(style.lineHeight),
      noticeLeft: notice.left,
      noticeRight: notice.right,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    };
  });
  expect(geometry.width).toBeGreaterThan(0);
  expect(geometry.height).toBeGreaterThan(geometry.lineHeight);
  expect(geometry.left).toBeGreaterThanOrEqual(geometry.noticeLeft - 0.5);
  expect(geometry.right).toBeLessThanOrEqual(geometry.noticeRight + 0.5);
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);

});
test("Machine settings rename the Machine, and Add Workspace… registers a Workspace without creating a Project", async ({ page }) => {
  await openSettings(page);
  const dialog = settingsDialog(page);
  await expect(dialog.locator(".modal-desc")).toHaveText("Design Workstation");
  // Workspaces live in the machine's detail (#2989), and its facts in Connection Details (#2988).
  await expect(dialog.getByRole("heading", { name: "Workspaces" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /Add Workspace/ })).toHaveCount(0);
  await expect(dialog.getByText("Misko-T14s-G6", { exact: true })).toHaveCount(0);

  const name = dialog.getByLabel("Machine Name");
  await name.fill("Primary Development Machine");
  await dialog.getByRole("button", { name: "Save Changes" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Machine settings saved.", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Primary Development Machine", exact: true })).toBeVisible();

  const workspaces = page.getByRole("region", { name: /^Workspaces/ });
  await workspaces.getByRole("button", { name: "Add Workspace…" }).click();
  const add = page.getByRole("dialog", { name: "Add Workspace" });
  await expect(add).toContainText("Primary Development Machine");
  await add.getByRole("button", { name: "repo" }).click();
  await expect(add.getByLabel("Workspace Name")).toHaveValue("repo");
  await add.getByRole("button", { name: "Add Workspace" }).click();

  await expect(add).toHaveCount(0);
  const row = workspaces.locator(".surface > .row").filter({ hasText: "repo" });
  await expect(row.locator(".machine-workspace-path")).toHaveAttribute("title", "C:\\Users\\misko\\repo");
  await expect.poll(() => page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.lastRegisteredWorkspace()))
    .toEqual({ name: "repo", path: "C:\\Users\\misko\\repo" });
});

test("Capacity shows live usage in the detail, and Change Limit… applies an authorized increase", async ({ page }) => {
  const capacity = page.getByRole("region", { name: "Capacity" });
  await expect(capacity.locator(".machine-capacity-figure")).toHaveText("12 of 16 units in use");
  await expect(capacity.getByRole("progressbar", { name: "Units in Use" })).toHaveClass(/t-warning/);
  await expect(capacity.getByRole("list", { name: "Capacity Breakdown" }).getByRole("listitem"))
    .toHaveText(["Active Turns 4 of 4", "Queued 3", "Idle Resumable 9", "Parked 2"]);
  await expect(capacity.locator(".notice.t-warning")).toHaveText("Claude is using 4 of 4 provider slots. 3 sessions waiting.");

  await capacity.getByRole("button", { name: "Change Limit…" }).click();
  const dialog = settingsDialog(page);
  // Change Limit… opens Machine Settings with focus in Capacity Limit (#2991).
  await expect(dialog.getByLabel("Capacity Limit")).toBeFocused();
  await expect(dialog.getByLabel("Runner Capacity Usage")).toHaveCount(0);
  await expect(dialog.getByLabel("Capacity Dimensions")).toHaveCount(0);
  await dialog.getByLabel("Capacity Limit").fill("24");
  await dialog.getByRole("button", { name: "Save Changes" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(capacity.locator(".machine-capacity-figure")).toHaveText("12 of 24 units in use");
  await expect(capacity.getByRole("progressbar", { name: "Units in Use" })).not.toHaveClass(/t-warning/);
});

for (const width of [1440, 390]) {
  test(`at ${width}px Capacity waits for a report, Workspaces says when it has none, and long paths stay in their rows (#2989)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const open = async (query: string) => {
      await page.goto(`/machine-management-e2e.html?${query}${width > 760 ? `&${DESIGN_WORKSTATION}` : ""}`);
      if (width <= 760) await machineRow(page).click();
      await expect(page.getByRole("region", { name: "Capacity" })).toBeVisible();
    };
    await open("capacity=waiting&workspaces=0");
    await expect(page.getByRole("region", { name: "Capacity" })).toContainText("Waiting for live capacity from this machine.");
    await expect(page.getByRole("region", { name: "Capacity" }).locator(".meter")).toHaveCount(0);
    await expect(page.getByRole("region", { name: /^Workspaces/ })).toContainText("No workspaces yet.");

    await open("workspaces=long");
    const rows = page.getByRole("region", { name: /^Workspaces/ }).locator(".surface > .row");
    await expect(rows).toHaveCount(3);
    const heights = await rows.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height));
    expect(new Set(heights).size, "every row is one height").toBe(1);
    const path = rows.filter({ hasText: "Acme Storefront" }).locator(".machine-workspace-path");
    await expect(path).toHaveAttribute("title", /acme-storefront$/);
    if (width <= 760) expect(await path.evaluate((element) => element.scrollWidth > element.clientWidth), "a phone truncates the long path").toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
}

for (const width of [1440, 390]) {
  test(`at ${width}px Remove Workspace confirms, Cancel changes nothing, a refusal explains itself, and removal drops the row (#4123)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/machine-management-e2e.html?workspaces=removable${width > 760 ? `&${DESIGN_WORKSTATION}` : ""}`);
    if (width <= 760) await machineRow(page).click();
    const workspaces = page.getByRole("region", { name: /^Workspaces/ });
    const rows = workspaces.locator(".surface > .row");
    await expect(rows).toHaveCount(3);
    const removeIn = (name: string) => rows.filter({ hasText: name }).getByRole("button", { name: "Remove…" });

    await removeIn("Scratch").click();
    const dialog = page.getByRole("dialog", { name: "Remove Workspace" });
    await expect(dialog.locator(".facts")).toContainText("Scratch");
    await expect(dialog.locator(".facts")).toContainText("D:\\scratch");
    await expect(dialog.locator(".facts")).toContainText("Design Workstation");
    await expect(dialog).toContainText("the folder and its files stay where they are");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(rows).toHaveCount(3);
    expect(await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.removedWorkspaces())).toEqual([]);

    await removeIn("Acme Storefront").click();
    await dialog.getByRole("button", { name: "Remove Workspace" }).click();
    await expect(dialog.locator('.notice.t-danger[role="alert"]'))
      .toContainText("Remove it from the project “Acme Storefront” first.");
    await expect(rows).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await removeIn("Scratch").click();
    await dialog.getByRole("button", { name: "Remove Workspace" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Workspace removed.", { exact: true })).toBeVisible();
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "Scratch" })).toHaveCount(0);
    expect(await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.removedWorkspaces())).toEqual(["scratch"]);
  });
}

for (const width of [1440, 390]) {
  test(`at ${width}px each Workspace shows its access, Change Access… changes it, and Add Workspace starts private (#4683)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/machine-management-e2e.html?access=1&workspaces=long${width > 760 ? `&${DESIGN_WORKSTATION}` : ""}`);
    if (width <= 760) await machineRow(page).click();
    const workspaces = page.getByRole("region", { name: /^Workspaces/ });
    const rows = workspaces.locator(".surface > .row");
    await expect(rows.locator(".machine-workspace-access")).toHaveText(["Private to Me", "Team: Builders", "Organization-Wide"]);
    const heights = await rows.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height));
    expect(new Set(heights).size, "every row is one height").toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    await rows.filter({ hasText: "Home" }).getByRole("button", { name: "Change Access…" }).click();
    const change = page.getByRole("dialog", { name: "Change Workspace Access" });
    await change.getByRole("radio", { name: /Organization-Wide/ }).check();
    await expect(change.getByRole("button", { name: "Change Access" })).toBeEnabled();
    await change.getByRole("button", { name: "Change Access" }).click();
    await expect(change).toHaveCount(0);
    await expect(rows.filter({ hasText: "Home" }).locator(".machine-workspace-access")).toHaveText("Organization-Wide");
    expect(await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.changedWorkspaceAccess()))
      .toEqual([{ workspaceId: "home", owner: { kind: "organization", organizationId: "org_personal" } }]);

    await workspaces.getByRole("button", { name: "Add Workspace…" }).click();
    const add = page.getByRole("dialog", { name: "Add Workspace" });
    await add.getByRole("button", { name: "repo" }).click();
    const access = add.getByRole("button", { name: /^Access/ });
    await expect(access).toContainText("Private to Me");
    await access.click();
    await page.getByRole("option", { name: /Team: Builders/ }).click();
    await add.getByRole("button", { name: "Add Workspace" }).click();
    await expect(add).toHaveCount(0);
    await expect(rows.filter({ hasText: "repo" }).locator(".machine-workspace-access")).toHaveText("Team: Builders");
    expect(await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.lastRegisteredWorkspace()))
      .toEqual({ name: "repo", path: "C:\\Users\\misko\\repo", owner: { kind: "team", teamId: "team-builders" } });
  });
}

for (const width of [1440, 1000, 800]) {
  test(`at ${width}px a Workspace row keeps its actions inside the detail pane, even with an 80-character team (#4683)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/machine-management-e2e.html?access=1&team=long&workspaces=long&${DESIGN_WORKSTATION}`);
    const rows = page.getByRole("region", { name: /^Workspaces/ }).locator(".surface > .row");
    await expect(rows.locator(".machine-workspace-access")).toHaveCount(3);
    await expect(rows.filter({ hasText: "Acme Storefront" }).locator(".machine-workspace-access"))
      .toHaveAttribute("title", `Team: Builders ${"W".repeat(71)}`);
    const geometry = await rows.evaluateAll((items) => items.map((row) => {
      const box = row.getBoundingClientRect();
      return {
        overflow: row.scrollWidth - row.clientWidth,
        outside: [...row.querySelectorAll("button")].filter((button) => {
          const rect = button.getBoundingClientRect();
          return rect.left < box.left - 0.5 || rect.right > box.right + 0.5;
        }).map((button) => button.textContent),
      };
    }));
    expect(geometry).toEqual(geometry.map(() => ({ overflow: 0, outside: [] })));
    expect(await page.locator(".master-detail-detail").evaluate((pane) => pane.scrollWidth <= pane.clientWidth)).toBe(true);
  });
}

test("inline switching retains terms consent and cancellation, and disabling applies directly", async ({ page }) => {
  const toggle = providerAccounts(page).getByRole("switch", { name: "Switch Accounts at a Usage Limit" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  const confirmation = page.getByRole("dialog", { name: "Turn On Automatic Switching" });
  await expect(confirmation.locator(".notice.t-warning")).toContainText("prohibit circumventing rate limits");
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await confirmation.getByRole("button", { name: "Turn On Automatic Switching" }).click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("account menus save independent defaults and explicitly recover a missing default", async ({ page }) => {
  const accounts = providerAccounts(page);
  await expect(accounts.getByRole("combobox")).toHaveCount(0);
  await expect(accounts.getByRole("button", { name: /^Change New/ })).toHaveCount(0);
  for (const account of ["Personal", "Codex Solo"]) {
    await (await openAccountMenu(page, account)).getByRole("menuitem", { name: "Set as Default", exact: true }).click();
    await expect(accountRow(page, account).locator(".provider-default-marker")).toHaveText("Default");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  await (await openAccountMenu(page, "Personal")).getByRole("menuitem", { name: "Remove Account…" }).click();
  await page.getByRole("dialog", { name: "Remove Account", exact: true }).getByRole("button", { name: "Remove Account", exact: true }).click();
  await expect(accounts).toContainText("The saved default account is missing.");
  await accounts.getByRole("button", { name: "Clear Claude Default" }).click();
  await expect(accounts.getByText("Default Account Unavailable")).toHaveCount(0);
  await expect(accountRow(page, "Codex Solo").locator(".provider-default-marker")).toHaveText("Default");
});

test.describe("usage through a failed refresh (#4353)", () => {
  const dropAndFailReads = async (page: import("@playwright/test").Page) => {
    await page.evaluate(() => {
      window.__WOLLIPOG_MACHINE_E2E__.setUsageReadFailure(true);
      window.__WOLLIPOG_MACHINE_E2E__.setRunnerStatus("offline");
    });
  };
  const usage = (page: import("@playwright/test").Page) =>
    accountRow(page, "Codex Team").getByRole("button", { name: /Usage Details/u });

  test("keeps each account's last reading, marked Last Known, and keeps it after a reconnect", async ({ page }) => {
    await page.goto(`/machine-management-e2e.html?${DESIGN_WORKSTATION}`);
    await expect(usage(page)).toContainText("% Left");
    await expect(usage(page)).not.toContainText("Last Known");
    await providerAccounts(page).screenshot({ path: "playwright-report/provider-accounts/usage-1-read-desktop.png" });

    await dropAndFailReads(page);
    await expect(usage(page)).toContainText("Last Known");
    await expect(usage(page)).toContainText("% Left");
    await expect(usage(page)).not.toContainText("Usage Not Reported");
    await providerAccounts(page).screenshot({ path: "playwright-report/provider-accounts/usage-2-failed-refresh-offline-desktop.png" });

    await usage(page).click();
    await expect(accountRow(page, "Codex Team").getByText(/^Last known reading/u)).toBeVisible();
    await providerAccounts(page).screenshot({ path: "playwright-report/provider-accounts/usage-3-details-desktop.png" });
    await usage(page).click();

    // Back online with reads still failing: nothing newer is known, and a recent reading stays.
    await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setRunnerStatus("online"));
    await expect(usage(page)).toContainText("% Left");
    await expect(usage(page)).not.toContainText("Last Known");
    await providerAccounts(page).screenshot({ path: "playwright-report/provider-accounts/usage-4-reconnected-read-failing-desktop.png" });
  });

  for (const theme of ["dark", "light"] as const) {
    test(`reads at phone width in the ${theme} theme`, async ({ browser }) => {
      // The same touch device in both themes, so their controls are the same size.
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const phone = await context.newPage();
      try {
        await phone.goto(`/machine-management-e2e.html?theme=${theme}&${DESIGN_WORKSTATION}`);
        await expect(usage(phone)).toContainText("% Left");
        await dropAndFailReads(phone);
        await expect(usage(phone)).toContainText("Last Known");
        await providerAccounts(phone).screenshot({ path: `playwright-report/provider-accounts/usage-failed-refresh-${theme}-phone.png` });
      } finally { await context.close(); }
    });
  }
});

test.describe("Priority Order (#4353)", () => {
  const openPriority = async (page: import("@playwright/test").Page, query: string, viewport?: { width: number; height: number }) => {
    if (viewport) await page.setViewportSize(viewport);
    await page.goto(`/machine-management-e2e.html?priority=on&priorityLimit=1&${query}`);
    await expect(providerAccounts(page)).toBeVisible();
  };
  const moveButton = (page: import("@playwright/test").Page, id: string, direction: "up" | "down") =>
    providerAccounts(page).locator(`[data-move="${id}:${direction}"]`);

  test("shows its ranking, expected account and skip reasons, and reorders by keyboard alone", async ({ page }) => {
    await openPriority(page, DESIGN_WORKSTATION);
    const accounts = providerAccounts(page);
    await expect(accounts.getByRole("radiogroup", { name: "Claude Account Selection" }).getByRole("radio", { name: "Priority Order" })).toHaveAttribute("aria-checked", "true");
    await expect(accounts.getByRole("radio", { name: /balance/i })).toHaveCount(0);
    await expect(accounts.getByText("New sessions use")).toBeVisible();
    await expect(accounts.getByText("Skipped: needs sign-in.")).toBeVisible();
    await expect(accounts.getByText(/Skipped: at a usage limit \(Session Window\)\. Resets in 2 hours\./u)).toBeVisible();
    await expect(accountRow(page, "work@example.com").getByRole("button", { name: /Usage Details/u }), "the usage line reads the same window").toContainText("0% Left · Resets in 2 hours");
    await expect(accounts.getByText("Skipped: no longer on this machine.")).toBeVisible();
    await expect(accounts.getByText("Next Session")).toBeVisible();
    await expect(accounts.getByText("Not Ranked")).toBeVisible();
    await accounts.screenshot({ path: "playwright-report/provider-accounts/priority-desktop.png" });

    const down = moveButton(page, "claude-work", "down");
    await down.focus();
    await page.keyboard.press("Enter");
    await expect(accounts.getByRole("status").filter({ hasText: /Moved .* to position 3 of 4\./u }), "the new position is shown, not only announced").toBeVisible();
    await expect(down, "focus stays with the moved row").toBeFocused();
    await accounts.screenshot({ path: "playwright-report/provider-accounts/priority-keyboard-focus-desktop.png" });
    await page.keyboard.press("Space");
    await expect(accounts.getByRole("status").filter({ hasText: /position 4 of 4\./u })).toBeVisible();
    await expect(moveButton(page, "claude-work", "up"), "at the edge, focus moves to the direction that still works").toBeFocused();
    await expect(down).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Enter");
    await expect(accounts.getByRole("status").filter({ hasText: /position 3 of 4\./u })).toBeVisible();
  });

  test("reads in the light theme at both widths", async ({ browser, page }) => {
    await openPriority(page, `theme=light&${DESIGN_WORKSTATION}`);
    await expect(providerAccounts(page).getByText("Skipped: needs sign-in.")).toBeVisible();
    await providerAccounts(page).screenshot({ path: "playwright-report/provider-accounts/priority-light-desktop.png" });
    // The same touch device as the dark capture, so their controls are the same size.
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const phone = await context.newPage();
    try {
      await openPriority(phone, `theme=light&${DESIGN_WORKSTATION}`);
      await expect(providerAccounts(phone).getByText("Skipped: needs sign-in.")).toBeVisible();
      await providerAccounts(phone).screenshot({ path: "playwright-report/provider-accounts/priority-light-mobile.png" });
    } finally { await context.close(); }
  });

  test("the account menu adds to and removes from the order", async ({ page }) => {
    await openPriority(page, DESIGN_WORKSTATION);
    const addMenu = await openAccountMenu(page, "credits@example.com");
    await expect(addMenu.getByRole("menuitem", { name: "Add to Priority Order", exact: true })).toBeVisible();
    await expect(addMenu.getByRole("menuitem", { name: "Set as Default", exact: true }), "a default wouldn't apply here").toHaveCount(0);
    await settleAnimations(page);
    await page.screenshot({ path: "playwright-report/provider-accounts/priority-menu-add-desktop.png" });
    await page.keyboard.press("Escape");
    const removeMenu = await openAccountMenu(page, "team@example.com");
    await expect(removeMenu.getByRole("menuitem", { name: "Remove from Priority Order", exact: true })).toBeVisible();
    await settleAnimations(page);
    await page.screenshot({ path: "playwright-report/provider-accounts/priority-menu-remove-desktop.png" });
    await removeMenu.getByRole("menuitem", { name: "Remove from Priority Order", exact: true }).click();
    await expect(accountRow(page, "team@example.com").locator(".provider-default-marker")).toHaveText("Not Ranked");
  });

  test("a missing account takes only Remove, and the others can move past it", async ({ page }) => {
    await openPriority(page, DESIGN_WORKSTATION);
    await moveButton(page, "claude-team", "down").click();
    await expect(providerAccounts(page).getByRole("status").filter({ hasText: /position 4 of 4\./u })).toBeVisible();
    await expect(accountRow(page, "Missing Account").getByRole("button", { name: /^Remove Missing Account 3 from Priority Order$/u })).toBeVisible();
  });

  test("moves by tap on a phone, with targets large enough to touch", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    try {
      await openPriority(page, DESIGN_WORKSTATION);
      const accounts = providerAccounts(page);
      await expect(accounts.getByText("Skipped: needs sign-in.")).toBeVisible();
      const up = moveButton(page, "claude-team", "up");
      const box = await up.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(28);
      const scroll = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(scroll, "the rows fit without sideways scrolling").toBeLessThanOrEqual(0);
      const clipped = await accounts.locator(".provider-account-skip").evaluateAll((reasons) => reasons
        .filter((reason) => reason.scrollWidth > reason.clientWidth).map((reason) => reason.textContent));
      expect(clipped, "every skip reason reads whole").toEqual([]);
      await accounts.screenshot({ path: "playwright-report/provider-accounts/priority-mobile.png" });
      await up.tap();
      await expect(accounts.getByRole("status").filter({ hasText: /position 2 of 4\./u })).toBeVisible();
      const usageRows = accounts.locator(".provider-accounts-list > .row:has(.provider-usage-toggle)");
      for (const row of await usageRows.all()) {
        const [menu, usage] = [await row.getByRole("button", { name: /^More Actions for/u }).boundingBox(), await row.locator(".provider-usage-toggle").boundingBox()];
        expect(Math.abs((menu!.y + menu!.height / 2) - (usage!.y + usage!.height / 2)), "the menu sits level with its usage line").toBeLessThanOrEqual(2);
      }
      await accounts.screenshot({ path: "playwright-report/provider-accounts/priority-mobile-moved.png" });
    } finally { await context.close(); }
  });

  test("no eligible account says so, and a lost race shows the saved order", async ({ page }) => {
    await page.goto(`/machine-management-e2e.html?priority=none&${DESIGN_WORKSTATION}`);
    const accounts = providerAccounts(page);
    await expect(accounts.getByText("No Eligible Account")).toBeVisible();
    await expect(accounts.getByText(/one would spend API credits/u)).toBeVisible();
    await expect(accounts.getByText(/each new session needs an account chosen when it starts/u)).toBeVisible();
    await expect(accounts.getByText(/Choose an account for this session|review this machine's Provider Accounts/u), "that's a launch's wording, not this page's").toHaveCount(0);
    await expect(accounts.getByText("Next Session")).toHaveCount(0);
    await accounts.screenshot({ path: "playwright-report/provider-accounts/priority-no-eligible-desktop.png" });

    await page.goto(`/machine-management-e2e.html?priority=on&policyConflict=1&${DESIGN_WORKSTATION}`);
    await expect(accountRow(page, "personal@example.com").locator(".provider-account-rank")).toContainText("1");
    await providerAccounts(page).screenshot({ path: "playwright-report/provider-accounts/priority-conflict-before-desktop.png" });
    // Attempts work above personal; another client saved the reverse order first.
    await moveButton(page, "claude-work", "up").click();
    const refusal = providerAccounts(page).getByRole("alert");
    await expect(refusal).toContainText("Couldn't Update Claude Account Selection");
    await expect(refusal).toContainText("Claude account selection changed in another client. The list now shows what's saved.");
    await expect(accountRow(page, "personal@example.com").locator(".provider-account-rank"), "the saved order shows, not the attempted one").toContainText("4");
    await expect(accountRow(page, "work@example.com").locator(".provider-account-rank")).toContainText("3");
    await providerAccounts(page).screenshot({ path: "playwright-report/provider-accounts/priority-conflict-desktop.png" });
  });

  test("turning it on starts from the saved order, and an older runner can't", async ({ page }) => {
    await page.goto(`/machine-management-e2e.html?priority=off&${DESIGN_WORKSTATION}`);
    const accounts = providerAccounts(page);
    await (await openAccountMenu(page, "work@example.com")).getByRole("menuitem", { name: "Set as Default", exact: true }).click();
    const claude = accounts.getByRole("radiogroup", { name: "Claude Account Selection" });
    await expect(claude.getByRole("radio", { name: "Default Account" })).toHaveAttribute("aria-checked", "true");
    await claude.getByRole("radio", { name: "Priority Order" }).click();
    await expect(claude.getByRole("radio", { name: "Priority Order" })).toHaveAttribute("aria-checked", "true");
    await expect(moveButton(page, "claude-work", "up"), "the saved default ranks first").toHaveAttribute("aria-disabled", "true");
    await claude.getByRole("radio", { name: "Default Account" }).click();
    await expect(accountRow(page, "work@example.com").locator(".provider-default-marker"), "and returning restores it").toHaveText("Default");

    await page.goto(`/machine-management-e2e.html?priority=off&policyOutdated=1&${DESIGN_WORKSTATION}`);
    await expect(providerAccounts(page).getByText("Update this machine's runner to use Priority Order.").first()).toBeVisible();
    await page.goto(`/machine-management-e2e.html?priority=on&policyOutdated=1&${DESIGN_WORKSTATION}`);
    await expect(providerAccounts(page).getByText("Priority Order Isn't Being Applied")).toBeVisible();
    await expect(providerAccounts(page).locator("[data-move]"), "an order it can't enforce can't be changed").toHaveCount(0);
    await expect(providerAccounts(page).getByText(/^Skipped:/u), "nor read as if it were checked").toHaveCount(0);
    await expect(providerAccounts(page).getByText("Next Session")).toHaveCount(0);
    await expect(providerAccounts(page).getByRole("radiogroup", { name: "Claude Account Selection" }).getByRole("radio", { name: "Default Account" }), "it can still be replaced").toBeEnabled();
    await providerAccounts(page).screenshot({ path: "playwright-report/provider-accounts/priority-older-runner-desktop.png" });
  });
});

for (const width of [390, 320]) {
  test("at " + width + "px Account Access is content-height and its consent returns safely", async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/machine-management-e2e.html?credentialImport&machine=native-t14s");
    await (await openAccountMenu(page, "Work")).getByRole("menuitem", { name: "Account Access…" }).click();
    const access = page.getByRole("dialog", { name: "Account Access", exact: true });
    await expect(access).toContainText("doesn't change the default");
    expect((await access.boundingBox())!.height).toBeLessThan(600);
    await access.getByRole("button", { name: "Limit Access to This Server…", exact: true }).click();
    const consent = page.getByRole("dialog", { name: "Limit Access to This Server", exact: true });
    await expect(consent).toContainText("only Wollipog servers with access can use this account");
    await consent.getByRole("button", { name: "Back to Account Access", exact: true }).click();
    await expect(access).toBeVisible();
    await access.getByRole("button", { name: "Close", exact: true }).last().click();
    await expect(access).toHaveCount(0);
    await expect(accountRow(page, "Work").getByRole("button", { name: "More Actions for Work", exact: true })).toBeFocused();
    await page.goto("/machine-management-e2e.html?profiles&machine=native-t14s");
    await (await openAccountMenu(page, "Work")).getByRole("menuitem", { name: "Account Access…" }).click();
    await access.getByRole("button", { name: "Remove This Server's Access…", exact: true }).click();
    const revoke = page.getByRole("dialog", { name: "Revoke Access", exact: true });
    await revoke.getByRole("button", { name: "Back to Account Access", exact: true }).click();
    await expect(access).toContainText("This server has access.");
  });
  test("at " + width + "px the compact list sets defaults directly and discloses usage", async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const accounts = providerAccounts(page);
    await expect(accounts.getByRole("button", { name: "Add Separate Sign-In…" })).toHaveCount(1);
    expect((await accounts.boundingBox())!.height).toBeLessThan(500);
    await (await openAccountMenu(page, "Work")).getByRole("menuitem", { name: "Set as Default", exact: true }).click();
    await expect(accountRow(page, "Work").locator(".provider-default-marker")).toHaveText("Default");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(accountRow(page, "Work")).not.toContainText("Weekly Window");
    const usage = accounts.getByRole("button", { name: /^Usage Details for Work/u });
    expect((await usage.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await usage.click();
    await expect(accountRow(page, "Work")).toContainText("Weekly Window");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await (await openAccountMenu(page, "Work")).getByRole("menuitem", { name: "Clear Default", exact: true }).click();
    await expect(accountRow(page, "Work").locator(".provider-default-marker")).toHaveCount(0);
  });
}

test("offline default and switching actions save while adding/sign-in stay unavailable", async ({ page }) => {
  await setOffline(page);
  const accounts = providerAccounts(page);
  await expect(accounts.getByRole("button", { name: "Add Separate Sign-In…" })).toBeDisabled();
  await expect(accounts.getByRole("button", { name: /^Usage Details for Work/u })).toHaveAccessibleName(/Last Known/u);
  await (await openAccountMenu(page, "Work")).getByRole("menuitem", { name: "Set as Default", exact: true }).click();
  await expect(accountRow(page, "Work").locator(".provider-default-marker")).toHaveText("Default");
  const toggle = accounts.getByRole("switch", { name: "Switch Accounts at a Usage Limit" });
  await toggle.click();
  await page.getByRole("dialog", { name: "Turn On Automatic Switching", exact: true }).getByRole("button", { name: "Turn On Automatic Switching", exact: true }).click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
});

test("ordinary members can inspect Runner Capacity but cannot change it", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?role=viewer&${DESIGN_WORKSTATION}`);
  await expect(page.getByRole("heading", { name: "Design Workstation" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Capacity" })).toContainText("12 of 16 units in use");
  await expect(page.getByRole("button", { name: "Change Limit…" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add Workspace…" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Settings…" })).toHaveCount(0);
});

test("a Machine owner can change capacity without receiving organization-wide controls", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?role=machine-owner&${DESIGN_WORKSTATION}`);
  await expect(page.getByRole("heading", { name: "Design Workstation" })).toBeVisible();
  await openSettings(page);
  const dialog = settingsDialog(page);
  await expect(dialog.getByLabel("Capacity Limit")).toBeEnabled();
  await expect(dialog.getByRole("switch")).toHaveCount(0);
  await expect(dialog.getByRole("group", { name: "Default Accounts" })).toHaveCount(0);
  await expect(dialog.getByLabel("Machine Name")).toHaveCount(0);
  await expect(dialog.getByRole("group", { name: "Agent Installations" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Delete Machine…" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(providerAccounts(page).getByRole("button", { name: "Change New Claude Sessions" })).toHaveCount(0);
  await expect(providerAccounts(page).getByRole("switch", { name: "Switch Accounts at a Usage Limit" })).toBeDisabled();
});

test("Delete Machine… waits for an online native runner to stop, saying so, then confirms the deletion", async ({ page }) => {
  await openSettings(page);
  const deleteMachine = page.getByRole("button", { name: "Delete Machine…" });
  await expect(deleteMachine).toBeDisabled();
  await expect(page.getByText("Stop the runner to delete.", { exact: true })).toBeVisible();
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setRunnerStatus("offline"));
  await expect(deleteMachine).toBeEnabled();
  await expect(page.getByText("Stop the runner to delete.", { exact: true })).toHaveCount(0);
  await deleteMachine.click();

  const confirmation = page.getByRole("dialog", { name: "Delete Machine" });
  await expect(confirmation).toContainText("Design Workstation and its sessions are deleted from Wollipog. Files on the machine stay where they are.");
  await confirmation.getByRole("button", { name: "Delete Machine" }).click();
  await expect(page.getByText("No Machines Yet")).toBeVisible();
  // The empty tab owns the create actions, so the header no longer offers Add Machine (#2984).
  await expect(page.locator(".page-header").getByRole("button", { name: "Add Machine" })).toHaveCount(0);
  await expect(page.locator(".connections-empty .row button")).toHaveText(["Connect via SSH", "Install Manually"]);
  // Centered across the tab (§12.1, #3875); the method rows keep their own left-aligned anatomy.
  await expectCenteredState(page.locator(".state.connections-empty"));
  await expect(page.locator(".connections-empty > .actions")).toHaveCSS("text-align", "left");
});

test("Save Changes names what wasn't saved when one field fails, and keeps what did (#2991)", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setSettingsSaveFailure("capacity"));
  await openSettings(page);
  const dialog = settingsDialog(page);
  await dialog.getByLabel("Machine Name").fill("Primary Development Machine");
  await dialog.getByLabel("Capacity Limit").fill("24");
  await dialog.getByRole("button", { name: "Save Changes" }).click();
  const failure = dialog.locator('.notice.t-danger[role="alert"]');
  await expect(failure).toContainText("Capacity Limit wasn't saved.");
  await expect(page.getByRole("heading", { name: "Primary Development Machine", exact: true })).toBeVisible();
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setSettingsSaveFailure(null));
  await dialog.getByRole("button", { name: "Save Changes" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Capacity" }).locator(".machine-capacity-figure")).toHaveText("12 of 24 units in use");
});

test("Capacity Limit is 96px, and 300 shows its error under the helper on blur (#2991)", async ({ page }) => {
  await openSettings(page);
  const limit = settingsDialog(page).getByLabel("Capacity Limit");
  // offsetWidth: the opening scale animation would shrink a bounding box.
  expect(await limit.evaluate((element) => (element as HTMLElement).offsetWidth)).toBe(96);
  await limit.fill("300");
  await limit.blur();
  await expect(limit).toHaveAttribute("aria-invalid", "true");
  await expect(limit).toHaveAccessibleDescription(
    "In units, from 1 to 256. Sessions beyond the limit wait in a queue. Enter a whole number from 1 to 256.",
  );
});

test("at 390px Machine Settings is a bottom sheet: two 48px footer buttons, Delete Machine… the body's last row (#2991)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/machine-management-e2e.html?${DESIGN_WORKSTATION}`);
  await openSettings(page);
  const dialog = settingsDialog(page);
  const footer = dialog.locator(".modal-foot > .btn");
  await expect(footer).toHaveText(["Cancel", "Save Changes"]);
  // Measure layout height: the opening sheet transform can give bounding boxes fractional heights.
  for (const height of await footer.evaluateAll((buttons) => buttons.map((button) => (button as HTMLElement).offsetHeight))) {
    expect(height).toBe(48);
  }
  const last = dialog.locator(".modal-body > :last-child");
  await expect(last).toHaveClass(/modal-tertiary/);
  await expect(last.getByRole("button", { name: "Delete Machine…" })).toBeVisible();
  await expect(last).toContainText("Stop the runner to delete.");
  // The confirmation replaces the sheet, with Back, rather than stacking a second one (§7.5).
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await providerAccounts(page).getByRole("switch", { name: "Switch Accounts at a Usage Limit" }).click();
  const confirmation = page.getByRole("dialog", { name: "Turn On Automatic Switching" });
  await expect(confirmation.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  await expect(dialog).toBeHidden();
});

test("SSH config import keeps the selected Host and auto-populates an editable Machine Name", async ({ page }) => {
  await page.locator(".page-header").getByRole("button", { name: "Add Machine", exact: true }).click();
  await page.getByRole("menu", { name: "Add Machine" }).getByRole("menuitem", { name: "Connect via SSH…" }).click();
  const dialog = page.getByRole("dialog", { name: "Connect via SSH" });
  const hosts = dialog.getByRole("button", { name: /^Choose from SSH Config:/ });
  const choose = async (host: string) => {
    await hosts.click();
    await page.getByRole("option", { name: new RegExp(`^${host}`) }).click();
  };

  await choose("golf-sim");
  await expect(hosts).toHaveAccessibleName("Choose from SSH Config: golf-sim");
  await expect(dialog.getByLabel("Machine Name (Optional)")).toHaveValue("golf-sim");
  await expect(dialog.getByLabel("SSH Target")).toHaveValue("golf-sim");
  await expect(dialog.getByLabel("Port", { exact: true })).toHaveValue("2222");

  await dialog.getByLabel("Machine Name (Optional)").fill("Golf Simulator");
  await choose("build-box");
  await expect(hosts).toHaveAccessibleName("Choose from SSH Config: build-box");
  await expect(dialog.getByLabel("Machine Name (Optional)")).toHaveValue("Golf Simulator");
  await expect(dialog.getByLabel("SSH Target")).toHaveValue("build-box");
  await expect(dialog.getByLabel("Port", { exact: true })).toHaveValue("22");

  await dialog.getByRole("button", { name: "Connect Machine" }).click();
  await expect.poll(() => page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.lastAddBoxRequest()))
    .toMatchObject({
      displayName: "Golf Simulator",
      sshTarget: "build-box",
      sshPort: 22,
    });
});

test("a failed permission load is a danger notice whose Retry recovers the Machines tab (#2984)", async ({ page }) => {
  await page.goto("/machine-management-e2e.html?identity=fail");
  const notice = page.getByRole("alert").filter({ hasText: "Couldn't Load Machine Permissions" });
  await expect(notice).toBeVisible();
  await expect(notice).not.toContainText("503 Service Unavailable");
  await notice.getByRole("button", { name: "Show Details" }).click();
  await expect(notice).toContainText("503 Service Unavailable");
  await expect(page.locator(".page-header").getByRole("button", { name: "Add Machine" })).toHaveCount(0);
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.restoreIdentity());
  await notice.getByRole("button", { name: "Retry" }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.locator(".page-header").getByRole("button", { name: "Add Machine", exact: true })).toBeVisible();
});

test("the empty Machines tab leads with SSH in the web app and This Machine in the desktop app (#2984)", async ({ page }) => {
  const buttons = page.locator(".connections-empty .add-machine-method .btn");
  await page.goto("/machine-management-e2e.html?machines=0");
  await expect(buttons).toHaveText(["Connect via SSH", "Install Manually"]);
  await expect(buttons.first()).toHaveClass("btn primary");

  await page.goto("/machine-management-e2e.html?machines=0&local=setup");
  await expect(buttons).toHaveText(["Set Up This Machine", "Connect via SSH", "Install Manually"]);
  await expect(buttons.first()).toHaveClass("btn primary");
  await expect(buttons.nth(1)).toHaveClass("btn");
  await buttons.first().click();
  await expect(page.getByRole("dialog", { name: "Set Up This Machine" })).toBeVisible();
});

test("a viewer's empty Machines tab says whom to ask and offers no methods (#2984)", async ({ page }) => {
  await page.goto("/machine-management-e2e.html?machines=0&role=viewer");
  await expect(page.getByText("No Machines Yet")).toBeVisible();
  await expect(page.getByText("Ask an organization owner or admin to connect a machine.")).toBeVisible();
  await expect(page.locator(".connections-empty .surface")).toHaveCount(0);
});

test.describe("the empty Machines tab on a touch phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("each method wraps, and its button keeps its natural width, 44px tall, under the text (#2984)", async ({ page }) => {
    await page.goto("/machine-management-e2e.html?machines=0");
    await expect(page.getByText("No Machines Yet")).toBeVisible();
    await expect(page.locator(".page-header .page-primary")).toHaveCount(0);
    const rows = page.locator(".connections-empty .add-machine-method");
    await expect(rows).toHaveCount(2);
    const geometry = await rows.evaluateAll((elements) => elements.map((row) => {
      const box = (selector: string) => row.querySelector(selector)!.getBoundingClientRect();
      return { row: row.getBoundingClientRect(), body: box(".row-body"), button: box(".btn"), page: document.documentElement.clientWidth };
    }));
    for (const [index, { row, body, button, page: width }] of geometry.entries()) {
      // The row grows to hold its wrapped button, so no button reaches into the next method.
      expect(button.bottom).toBeLessThanOrEqual(row.bottom);
      if (index > 0) expect(row.top).toBeGreaterThanOrEqual(geometry[index - 1]!.row.bottom - 0.5);
      expect(button.top).toBeGreaterThanOrEqual(body.bottom);
      expect(Math.abs(button.left - body.left)).toBeLessThanOrEqual(0.5);
      expect(button.width).toBeLessThan(row.width - (body.left - row.left));
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(row.right).toBeLessThanOrEqual(width);
    }
  });
});

/** Where each pane sits and how it scrolls (#2985). */
const paneGeometry = (page: import("@playwright/test").Page) => page.evaluate(() => {
  const list = document.querySelector<HTMLElement>(".master-detail-list")!;
  const listBody = list.querySelector<HTMLElement>(".master-detail-list-body")!;
  const detail = document.querySelector<HTMLElement>(".master-detail-detail")!;
  return {
    list: list.getBoundingClientRect().toJSON() as DOMRect,
    detail: detail.getBoundingClientRect().toJSON() as DOMRect,
    listScrolls: listBody.scrollHeight > listBody.clientHeight && getComputedStyle(listBody).overflowY === "auto",
    detailScrolls: detail.scrollHeight > detail.clientHeight && getComputedStyle(detail).overflowY === "auto",
    documentScrolls: document.scrollingElement!.scrollHeight > document.scrollingElement!.clientHeight,
  };
});

test("at 1440px the Machines list is 320px beside the detail and each scrolls on its own (#2985)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/machine-management-e2e.html?machines=20");
  await expect(page.getByRole("heading", { name: "All Machines" })).toBeVisible();
  await expect(page.locator(".runner-grid")).toHaveCount(0);
  const geometry = await paneGeometry(page);
  expect(geometry.list.width).toBe(320);
  expect(geometry.detail.left).toBeGreaterThanOrEqual(geometry.list.right - 0.5);
  expect(geometry.detail.top).toBeCloseTo(geometry.list.top, 0);
  expect(geometry.listScrolls, "the list scrolls inside its pane").toBe(true);
  expect(geometry.documentScrolls, "the page itself does not scroll").toBe(false);
  // Scrolling the list leaves the detail where it is.
  const listBody = page.locator(".master-detail-list-body");
  await listBody.evaluate((element) => { element.scrollTop = 200; });
  expect(await page.locator(".master-detail-detail").evaluate((element) => element.scrollTop)).toBe(0);
  // All Machines is selected beside its overview (#2986); a machine's row moves the selection.
  await expect(machineRow(page, "All Machines")).toHaveClass(/is-selected/);
  await machineRow(page, "Studio Mac").click();
  await expect(page.getByRole("heading", { name: "Studio Mac" })).toBeVisible();
  await expect(page.locator(".row.is-selected")).toHaveCount(1);
});

test("in the compact tier the Machines list is 280px (#2985)", async ({ page }) => {
  await page.setViewportSize({ width: 834, height: 900 });
  await page.goto("/machine-management-e2e.html?machines=3");
  await expect(page.getByRole("heading", { name: "All Machines" })).toBeVisible();
  const geometry = await paneGeometry(page);
  expect(geometry.list.width).toBe(280);
  expect(geometry.detail.left).toBeGreaterThanOrEqual(geometry.list.right - 0.5);
});

// 761px leaves this rail-less harness a detail under 440px, as compact widths with the labelled rail
// do, so Capacity's rows take two lines there (review CR-1.1).
for (const width of [1440, 834, 761]) {
  test(`at ${width}px the All Machines overview's Capacity meters line up and nothing overflows (#2986)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/machine-management-e2e.html?machines=10");
    const overview = page.locator(".machines-overview");
    await expect(overview.getByRole("heading", { name: "All Machines" })).toBeVisible();
    await expect(machineRow(page, "All Machines")).toHaveClass(/is-selected/);
    const meters = overview.locator(".machine-capacity-row > .meter");
    await expect(meters.first()).toBeVisible();
    const boxes = await meters.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON() as DOMRect));
    expect(boxes.length).toBeGreaterThan(3);
    for (const box of boxes) {
      expect(box.left).toBeCloseTo(boxes[0]!.left, 0);
      expect(box.width).toBeCloseTo(boxes[0]!.width, 0);
      expect(box.width, "the meter keeps room to compare").toBeGreaterThanOrEqual(64);
    }
    const titles = await overview.locator(".machine-capacity-row > .row-title")
      .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().width));
    for (const titleWidth of titles) expect(titleWidth, "every machine's name keeps its room").toBeGreaterThanOrEqual(80);
    const heights = await overview.locator("button.machine-capacity-row")
      .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
    expect(new Set(heights).size, "every Capacity row is one height").toBe(1);
    await expect(overview.locator(".machine-capacity-rest .row-title")).toHaveText("and 2 more machines");
    const overflow = await page.locator(".master-detail-detail").evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow, "the overview never scrolls sideways").toBeLessThanOrEqual(0);
  });
}

test("past eight machines the list groups under three labels and filters by name (#2985)", async ({ page }) => {
  await page.goto("/machine-management-e2e.html?machines=9");
  const list = page.getByRole("complementary", { name: "Machines" });
  await expect(list.locator(".group-label")).toHaveText(["Needs Attention5", "Online3", "Offline1"]);
  await list.getByRole("searchbox", { name: "Filter Machines" }).fill("studio");
  await expect(list.locator("button.row.row-2 .row-title")).toHaveText(["Studio Mac"]);
  for (const row of await list.locator("button.row.row-2").all()) await expect(row.locator(".status")).toHaveCount(1);
});

test("a machine's route opens it directly, and an unknown one says Machine Not Found (#2985)", async ({ page }) => {
  await page.goto("/machine-management-e2e.html?machines=3&machine=gpu-box");
  await expect(page.getByRole("heading", { name: "GPU Box" })).toBeVisible();
  await expect(machineRow(page, "GPU Box")).toHaveClass(/is-selected/);
  await page.goto("/machine-management-e2e.html?machine=gone");
  await expect(page.getByText("Machine Not Found")).toBeVisible();
  await page.getByRole("button", { name: "Show All Machines" }).click();
  await expect(page.getByRole("heading", { name: "All Machines" })).toBeVisible();
});

test("disconnected, the last-known rows stay, dimmed (#2985)", async ({ page }) => {
  await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.disconnect());
  const list = page.getByRole("complementary", { name: "Machines" });
  await expect(list.locator(".is-stale").locator("button.row.row-2")).toHaveCount(1);
});

test("before the first snapshot the list shows skeleton rows and no empty state (#2985)", async ({ page }) => {
  await page.goto("/machine-management-e2e.html?snapshot=hold");
  await expect(page.locator(".master-detail-list .machine-row-skeleton")).toHaveCount(3);
  await expect(page.locator(".master-detail-detail .detail-skeleton")).toBeVisible();
  await expect(page.getByText("No Machines Yet")).toHaveCount(0);
});

test.describe("the Machines list and detail on a touch phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a row opens the detail route under Back and the machine's name; Back returns to the list where it was (#2985)", async ({ page }) => {
    await page.goto("/machine-management-e2e.html?machines=20");
    const list = page.getByRole("complementary", { name: "Machines" });
    await expect(page.locator(".page-header").getByRole("tablist", { name: "Connections" })).toBeVisible();
    await expect(page.locator(".row.is-selected")).toHaveCount(0);
    const listBody = page.locator(".master-detail-list-body");
    await listBody.evaluate((element) => { element.scrollTop = 300; });
    await expect.poll(() => listBody.evaluate((element) => element.scrollTop)).toBe(300);
    await machineRow(page, "CI Runner 9").click();

    const bar = page.locator(".detail-bar");
    await expect(bar.getByRole("button", { name: "Back to Connections" })).toBeVisible();
    await expect(bar).toContainText("CI Runner 9");
    await expect(page.getByRole("tablist")).toHaveCount(0);
    await expect(list).toBeHidden();

    await bar.getByRole("button", { name: "Back to Connections" }).click();
    await expect(list).toBeVisible();
    await expect(page.locator(".page-header").getByRole("tablist", { name: "Connections" })).toBeVisible();
    expect(await listBody.evaluate((element) => element.scrollTop)).toBe(300);
    await expect(page.locator(".row.is-selected")).toHaveCount(0);
  });
});

/** A host name long enough that the detail's meta line has to truncate (#2988). */
const LONG_HOST = "design-workstation-in-the-third-floor-studio.corp.example.com";

type MachineChanges = Parameters<typeof window.__WOLLIPOG_MACHINE_E2E__.updateMachine>[0];
/** Changes the open fixture machine in place, as a runner's own report would. */
const updateMachine = (page: import("@playwright/test").Page, changes: MachineChanges) =>
  page.evaluate((next) => window.__WOLLIPOG_MACHINE_E2E__.updateMachine(next), changes);

/** The detail's meta line and every control in its title row and the app bar (#2988). */
const headerGeometry = (page: import("@playwright/test").Page) => page.evaluate(() => {
  const meta = document.querySelector<HTMLElement>(".machine-detail-meta")!;
  const controls = [...document.querySelectorAll<HTMLElement>(".machine-detail-title-row button, .detail-bar button")]
    .filter((control) => control.getClientRects().length > 0);
  const root = document.scrollingElement!;
  const detail = document.querySelector<HTMLElement>(".master-detail-detail")!;
  return {
    metaRight: meta.getBoundingClientRect().right,
    metaOverflows: meta.scrollWidth > meta.clientWidth,
    metaTransforms: [...meta.querySelectorAll("li")].map((item) => getComputedStyle(item).textTransform),
    metaText: [...meta.querySelectorAll("li")].map((item) => item.textContent),
    metaLines: Math.round(meta.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(meta).lineHeight)),
    pageScrollsSideways: root.scrollWidth > root.clientWidth || detail.scrollWidth > detail.clientWidth,
    controls: controls.map((control) => {
      // The hit area may reach past the visible box (§15.3): measure what a tap at each edge hits.
      control.scrollIntoView({ block: "nearest" });
      const rect = control.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const reach = (dx: number, dy: number) => control.contains(document.elementFromPoint(x + dx, y + dy));
      return {
        name: control.getAttribute("aria-label") ?? control.textContent?.trim(),
        tall: reach(0, -21.5) && reach(0, 21.5),
        wide: reach(-21.5, 0) && reach(21.5, 0),
      };
    }),
  };
});

for (const width of [320, 390]) {
  test.describe(`the machine detail on a ${width}px touch phone`, () => {
    test.use({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true });

    test("the meta line truncates on one line, keeps the OS's own casing, and every app bar control is 44px (#2988)", async ({ page }) => {
      await updateMachine(page, { runner: { hostname: LONG_HOST } });
      await machineRow(page).click();
      await expect(page.locator(".detail-bar")).toContainText("Design Workstation");
      const geometry = await headerGeometry(page);
      expect(geometry.metaText).toEqual(["Native Runner", LONG_HOST, "Windows"]);
      expect(geometry.metaTransforms.every((transform) => transform === "none"), geometry.metaTransforms.join()).toBe(true);
      expect(geometry.metaLines).toBe(1);
      expect(geometry.metaRight).toBeLessThanOrEqual(width + 0.5);
      expect(geometry.pageScrollsSideways).toBe(false);
      expect(geometry.controls.map((control) => control.name)).toEqual(expect.arrayContaining(["Back to Connections", "Machine Actions"]));
      for (const control of geometry.controls) expect(control, `${control.name} is a 44px target`).toMatchObject({ tall: true, wide: true });
    });

    test("the app bar's ⋯ starts with Settings…, and Delete Machine… replaces the sheet with a confirmation that has Back (#2988)", async ({ page }) => {
      await setOffline(page);
      await machineRow(page).click();
      const detail = page.locator("article.machine-detail");
      await expect(detail.getByRole("button", { name: "Settings…" })).toHaveCount(0);
      await page.locator(".detail-bar").getByRole("button", { name: "Machine Actions" }).click();
      const sheet = page.getByRole("menu", { name: "Machine Actions" });
      await expect(sheet.getByRole("menuitem")).toHaveText([
        "Settings…", "Repair Connection…", "Connection Details…", "Delete Machine…",
      ].map((label) => new RegExp(`^${label}`)));
      await sheet.getByRole("menuitem", { name: "Delete Machine…" }).click();
      const confirmation = page.getByRole("dialog", { name: "Delete Machine" });
      await expect(confirmation).toBeVisible();
      await expect(sheet).toHaveCount(0);
      await confirmation.getByRole("button", { name: "Back to More Actions" }).click();
      await expect(page.getByRole("menu", { name: "Machine Actions" })).toBeVisible();
    });
  });
}

/** Each operating system a runner reports, and the one name a person reads for it (#266). */
const OPERATING_SYSTEMS = [["linux", "Linux"], ["windows", "Windows"], ["macos", "macOS"]] as const;
const LONG_MACHINE_NAME = "Design Workstation in the Third-Floor Studio Beside the Print Room";

/** The meta line's kind and OS as drawn, beside the Machine actions they once stretched to match (#266). */
const machineLabels = (page: import("@playwright/test").Page) => page.evaluate(() => {
  const box = (element: Element) => {
    const { left, right, top, bottom, height } = element.getBoundingClientRect();
    return { left, right, top, bottom, height, middle: (top + bottom) / 2 };
  };
  const facts = [...document.querySelectorAll<HTMLElement>(".machine-detail-meta > li")];
  return {
    middles: facts.map((fact) => box(fact).middle),
    labels: facts.filter((fact) => fact.matches('[data-fact="kind"], [data-fact="os"]')).map((fact) => {
      const text = fact.querySelector("span")!;
      const painted = [fact, text].map((element) => getComputedStyle(element));
      return {
        // `innerText` is what is drawn: unlike `textContent` it has `text-transform` applied.
        text: fact.innerText.trim(),
        tooltip: fact.title,
        ...box(fact),
        lineHeight: Number.parseFloat(painted[1]!.lineHeight),
        cut: text.scrollWidth > text.clientWidth || text.scrollHeight > text.clientHeight,
        framed: painted.some((style) => style.borderStyle !== "none" || style.boxShadow !== "none" || style.backgroundColor !== "rgba(0, 0, 0, 0)"),
        interactive: fact.tabIndex >= 0 || fact.closest("button, a") !== null || fact.querySelector("button, a, [tabindex]") !== null,
      };
    }),
    actions: [...document.querySelectorAll<HTMLElement>(".detail-bar button, .machine-detail-title-row button, .machine-detail > .notice .notice-actions button")]
      .filter((action) => action.getClientRects().length > 0)
      .map((action) => ({ name: action.getAttribute("aria-label") ?? action.innerText.trim(), ...box(action) })),
  };
});

/**
 * What covers or clips `target` where a person sees or taps it: the points of a 2px grid over its box,
 * or over the 44px square round its centre, that hit something else. A square's rounded corners don't count.
 */
const missedPoints = (target: import("@playwright/test").Locator, area: "box" | "44px target") => target.evaluate((element, square) => {
  const box = element.getBoundingClientRect();
  const [middleX, middleY] = [box.left + box.width / 2, box.top + box.height / 2];
  const [left, right, top, bottom] = square
    ? [middleX - 22, middleX + 21, middleY - 22, middleY + 21] : [box.left + 1, box.right - 1, box.top + 1, box.bottom - 1];
  const steps = (from: number, to: number) => [...Array.from({ length: Math.ceil((to - from) / 2) }, (_, step) => from + step * 2), to];
  return steps(left, right).flatMap((x) => steps(top, bottom)
    .filter((y) => !(square && Math.abs(x - middleX) > 14 && Math.abs(y - middleY) > 14))
    .filter((y) => !element.contains(document.elementFromPoint(x, y)))
    .map((y) => `${Math.round(x - middleX)},${Math.round(y - middleY)}`));
}, area === "44px target");

/** A tap anywhere in each control's 44px target lands on it: nothing clips or covers it. */
async function expectTapsLand(controls: import("@playwright/test").Locator) {
  await expect(controls).not.toHaveCount(0);
  for (const control of await controls.all()) {
    await control.scrollIntoViewIfNeeded();
    expect(await missedPoints(control, "44px target"), "points of the 44px target that miss, from its centre").toEqual([]);
  }
}

/**
 * The glyphs `text` really paints: the pixels that change when only its glyphs are left out, so no
 * stripe, underline or backdrop passes for them, and no opacity, filter or mask hides them unnoticed.
 * Returns their strongest contrast with what is behind them, how far they stop short of the box's left
 * and right edges, and how much of the height the font gives these words is missing.
 */
async function paintedGlyphs(text: import("@playwright/test").Locator) {
  const drawn = await text.screenshot({ animations: "disabled" });
  const blank = await text.screenshot({
    animations: "disabled", style: ".machine-detail-meta span { -webkit-text-fill-color: transparent !important; }",
  });
  return text.evaluate(async (element, shots) => {
    const [withGlyphs, without] = await Promise.all(shots.map(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const { width, height } = image;
      const context = Object.assign(document.createElement("canvas"), { width, height }).getContext("2d")!;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, width, height).data;
      const luminances = Array.from({ length: width * height }, (_, pixel) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, channel) => {
        const value = pixels[pixel * 4 + channel]! / 255;
        return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      }, 0));
      return { width, luminances };
    }));
    const { width, luminances } = withGlyphs!;
    const contrasts = luminances.map((luminance, pixel) => {
      const behind = without!.luminances[pixel]!;
      return (Math.max(luminance, behind) + 0.05) / (Math.min(luminance, behind) + 0.05);
    });
    const inked = contrasts.flatMap((contrast, pixel) => contrast >= 2 ? [pixel] : []);
    const [columns, rows] = [inked.map((pixel) => pixel % width), inked.map((pixel) => Math.floor(pixel / width))];
    const ruler = document.createElement("canvas").getContext("2d")!;
    ruler.font = getComputedStyle(element).font;
    const words = ruler.measureText((element as HTMLElement).innerText);
    return {
      contrast: Math.max(...contrasts),
      left: Math.min(...columns),
      right: width - 1 - Math.max(...columns),
      missingHeight: words.actualBoundingBoxAscent + words.actualBoundingBoxDescent - (Math.max(...rows) - Math.min(...rows) + 1),
    };
  }, [drawn, blank].map((shot) => shot.toString("base64")));
}

/** The kind and OS read exactly `names`, one text line tall, as plain facts apart from every action. */
async function expectCompactLabels(page: import("@playwright/test").Page, names: string[]) {
  await expect.poll(async () => (await machineLabels(page)).labels.map((label) => label.text)).toEqual(names);
  const { labels, actions, middles } = await machineLabels(page);
  expect(actions.length, "there are Machine actions to compare with").toBeGreaterThan(0);
  const facts = page.getByRole("list", { name: "Machine Details" });
  for (const label of labels) {
    const fact = facts.getByRole("listitem", { name: label.text, exact: true });
    await expect(fact, "assistive technology reads the visible name").toHaveCount(1);
    // The text itself, since the line clips what its facts push past its end and a fact clips its text.
    const text = fact.locator("span");
    await expectFullyInViewport(text, label.text);
    expect(await missedPoints(text, "box"), `points of ${label.text} that something covers, from its centre`).toEqual([]);
    const glyphs = await paintedGlyphs(text);
    expect(glyphs.contrast, `${label.text} is painted readably`).toBeGreaterThanOrEqual(4.5);
    expect(Math.max(glyphs.left, glyphs.right), `${label.text} is painted from end to end`).toBeLessThanOrEqual(3);
    expect(glyphs.missingHeight, `${label.text} is painted from top to bottom`).toBeLessThanOrEqual(2);
    expect(label.tooltip).toBe(label.text);
    expect(label.cut, `${label.text} is drawn whole`).toBe(false);
    expect(label.height, `${label.text} takes its text's own height`).toBeCloseTo(label.lineHeight, 0);
    expect(label.framed, `${label.text} has no control's border, fill or shadow`).toBe(false);
    expect(label.interactive, `${label.text} is not a control`).toBe(false);
    for (const action of actions) {
      expect(label.height, `${label.text} is not stretched to ${action.name}`).toBeLessThan(action.height * 0.75);
      expect(label.bottom <= action.top || label.top >= action.bottom, `${label.text} is off ${action.name}'s row`).toBe(true);
    }
  }
  for (const middle of middles) expect(middle, "the facts share one centre line").toBeCloseTo(middles[0]!, 0);
}

for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 844 }]) {
  test.describe(`operating system and SSH labels on a ${viewport.width}px touch phone (#266)`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    for (const kind of ["Native Runner", "SSH"]) {
      test(`${kind} beside Linux, Windows and macOS stays one text line, in its own casing, under 44px actions`, async ({ page }) => {
        if (kind === "SSH") await page.goto("/machine-management-e2e.html?ssh=online");
        const row = machineRow(page);
        const rowKind = row.locator(".machine-row-meta > span").first();
        await expect(rowKind).toHaveText(kind, { useInnerText: true });
        expect((await rowKind.boundingBox())!.height, "the list row's kind is one text line").toBeLessThan(24);
        await updateMachine(page, { runner: { hostname: LONG_HOST }, box: { sshTarget: `operator@${LONG_HOST}` } });
        await row.click();

        const bar = page.locator(".detail-bar");
        for (const [os, name] of OPERATING_SYSTEMS) {
          await updateMachine(page, { runner: { os, displayName: LONG_MACHINE_NAME } });
          await expect(bar).toContainText(LONG_MACHINE_NAME);
          await expectCompactLabels(page, [kind, name]);
          await expectPageNoHorizontalOverflow(page);
          await expectNoHorizontalOverflow(page.locator(".master-detail-detail"), "The machine detail");
        }
        await expectTouchTargets(bar, "button");
        await expectTapsLand(bar.getByRole("button"));
        for (const action of await bar.getByRole("button").all()) await expectFullyInViewport(action, "The detail bar's action");

        // Rediscover and Manage are the menu's Rediscover Agents and Settings… (#2988).
        await bar.getByRole("button", { name: "Machine Actions" }).click();
        const menu = page.getByRole("menu", { name: "Machine Actions" });
        for (const name of ["Settings…", "Rediscover Agents"]) await expect(menu.getByRole("menuitem", { name, exact: true })).toBeVisible();
        // The sheet slides in, and its rows measure a hair under 44px while it moves.
        await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
        await expectTouchTargets(menu, "[role=menuitem]");
        await expectTapsLand(menu.getByRole("menuitem"));

        await menu.getByRole("menuitem", { name: "Connection Details…" }).click();
        const details = page.getByRole("dialog", { name: "Connection Details" });
        const fact = (label: string) => details.locator("dt", { hasText: new RegExp(`^${label}$`) }).locator("+ dd");
        await expect(fact("Connection")).toHaveText(kind, { useInnerText: true });
        for (const [os, name] of OPERATING_SYSTEMS) {
          await updateMachine(page, { runner: { os } });
          await expect(fact("Operating System")).toHaveText(name, { useInnerText: true });
        }
      });
    }

    test("an action row that wraps under a long name leaves the labels compact and its targets apart", async ({ page }) => {
      await page.goto("/machine-management-e2e.html?ssh=ended");
      await updateMachine(page, {
        runner: { os: "linux", displayName: LONG_MACHINE_NAME },
        box: { sshTarget: `operator@${LONG_HOST}`, runnerDataLayout: "legacy", legacyDataAccountStatus: "unclaimed" },
      });
      await machineRow(page, LONG_MACHINE_NAME).click();
      const actions = machineNotice(page).locator(".notice-actions");
      await expect(actions.getByRole("button")).toHaveText(["Reconnect", "Adopt Legacy Data…", "Connection Details…"]);
      const tops = await actions.getByRole("button").evaluateAll((buttons) => buttons.map((button) => Math.round(button.getBoundingClientRect().top)));
      expect(new Set(tops).size, "the action row wraps").toBeGreaterThan(1);
      await expectCompactLabels(page, ["SSH", "Linux"]);
      await expectTouchTargets(actions, "button");
      await expectTapsLand(actions.getByRole("button"));
      for (const action of await actions.getByRole("button").all()) await expectFullyInViewport(action, "The notice's action");
      await expectPageNoHorizontalOverflow(page);
      await expectNoHorizontalOverflow(page.locator(".master-detail-detail"), "The machine detail");
    });
  });
}

for (const kind of ["Native Runner", "SSH"]) {
  test(`at 1440px ${kind} and each operating system sit on one compact line under an aligned title row (#266)`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    if (kind === "SSH") await page.goto(`/machine-management-e2e.html?ssh=online&${DESIGN_WORKSTATION}`);
    for (const [os, name] of OPERATING_SYSTEMS) {
      await updateMachine(page, { runner: { os, displayName: LONG_MACHINE_NAME } });
      await expect(page.getByRole("heading", { name: LONG_MACHINE_NAME })).toBeVisible();
      await expectCompactLabels(page, [kind, name]);
    }
    const head = await page.locator(".machine-detail-head").evaluate((element) => {
      const rect = (target: Element) => target.getBoundingClientRect();
      const middle = (target: Element) => (rect(target).top + rect(target).bottom) / 2;
      const row = element.querySelector(".machine-detail-title-row")!;
      const meta = element.querySelector(".machine-detail-meta")!;
      return {
        rowHeight: rect(row).height,
        actionHeights: [...row.querySelectorAll("button")].map((button) => rect(button).height),
        offCentre: [...row.children].map((child) => Math.abs(middle(child) - middle(row))),
        metaInset: rect(meta).left - rect(row).left,
        metaGap: rect(meta).top - rect(row).bottom,
      };
    });
    expect(head.actionHeights).toHaveLength(2);
    expect(head.rowHeight, "the title row is no taller than its actions").toBe(Math.max(...head.actionHeights));
    for (const offset of head.offCentre) expect(offset, "the name, badge and actions share one centre line").toBeLessThanOrEqual(1);
    expect(head.metaInset, "the facts start where the name does").toBe(0);
    expect(head.metaGap).toBeGreaterThanOrEqual(0);
    expect(head.metaGap).toBeLessThanOrEqual(8);
    await expectPageNoHorizontalOverflow(page);
    await expectNoHorizontalOverflow(page.locator(".master-detail-detail"), "The machine detail");
  });
}

test.describe("the machine detail with a coarse pointer at tablet width", () => {
  test.use({ viewport: { width: 834, height: 900 }, hasTouch: true, isMobile: true });

  test("Settings… and ⋯ in the title row are 44px targets (#2988)", async ({ page }) => {
    await expect(page.locator(".machine-detail-title-row").getByRole("button", { name: "Settings…" })).toBeVisible();
    const geometry = await headerGeometry(page);
    expect(geometry.controls.map((control) => control.name)).toEqual(["Settings…", "Machine Actions"]);
    for (const control of geometry.controls) expect(control, `${control.name} is a 44px target`).toMatchObject({ tall: true, wide: true });
    expect(geometry.metaTransforms.every((transform) => transform === "none")).toBe(true);
  });
});

for (const width of [1280, 390]) test(`background SSH restart and unconfirmed removal at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 850 });
  const menu = async (label: string) => {
    await page.getByRole("button", { name: "Machine Actions" }).click();
    const actions = page.getByRole("menu", { name: "Machine Actions" });
    await expect(actions.getByRole("menuitem", { name: "Reconnect" })).toBeVisible();
    await actions.getByRole("menuitem", { name: label }).click();
  };
  await page.goto(`/machine-management-e2e.html?ssh=online&background&busy&longSessions&${DESIGN_WORKSTATION}`);
  for (const action of ["Restart", "Update"]) {
    await menu(action + " Runner");
    const title = "Interrupt Sessions and " + action;
    const dialog = page.getByRole("dialog", { name: title });
    await expect(dialog).toContainText("10 active sessions");
    await expect(dialog).toContainText("5 more");
    await expectNoHorizontalOverflow(dialog);
    await expectFullyInViewport(dialog.getByRole("button", { name: title }));
    await dialog.getByRole("button", { name: action === "Restart" ? title : "Cancel" }).click();
  }
  await menu("Delete Machine…");
  const remove = page.getByRole("dialog", { name: "Delete Machine" });
  await expect(remove).toContainText("stops the runner and its agents");
  await remove.getByRole("button", { name: "Delete Machine" }).click();
  const warning = page.getByRole("dialog", { name: "Remove Machine Anyway" });
  await expect(warning).toContainText("may still be working");
  await expect(warning).toContainText("revokes access immediately");
  await expect(warning).toContainText("--ssh-service uninstall");
  await expectFullyInViewport(warning.getByRole("button", { name: "Remove Anyway" }));
  await expectNoHorizontalOverflow(warning);
  await warning.getByRole("button", { name: "Cancel" }).click();
  await menu("Connection Details…");
  await expect(page.getByRole("dialog", { name: "Connection Details" })).toContainText("Restart Runner applies");
  await page.goto(`/machine-management-e2e.html?ssh=online&background&unansweredProbe&${DESIGN_WORKSTATION}`);
  await menu("Restart Runner");
  const unknown = page.getByRole("dialog", { name: "Interrupt Sessions and Restart" });
  await expect(unknown).toContainText("The runner could not confirm it is idle. Restarting this runner may interrupt active work.");
  await expectNoHorizontalOverflow(unknown);
  await unknown.getByRole("button", { name: "Cancel" }).click();
});

test("an SSH machine's busy update asks to interrupt its sessions, and Connection Details copies every fact (#2988)", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`/machine-management-e2e.html?ssh=online&outdated&busy&${DESIGN_WORKSTATION}`);
  const notice = machineNotice(page);
  await expect(notice).toContainText("Runner Update Required");
  await notice.getByRole("button", { name: "Update Runner…" }).click();
  const interrupt = page.getByRole("dialog", { name: "Interrupt Sessions and Update" });
  await expect(interrupt).toContainText("Updating this runner will interrupt 2 active sessions.");
  await expect(interrupt).toContainText("Fix the half-cent rounding bug");
  await interrupt.getByRole("button", { name: "Interrupt Sessions and Update" }).click();
  await expect(page.getByText("Deploying the update. The status changes when the runner is back online.")).toBeVisible();

  await page.locator(".machine-detail-title-row").getByRole("button", { name: "Machine Actions" }).click();
  await page.getByRole("menu", { name: "Machine Actions" }).getByRole("menuitem", { name: "Connection Details…" }).click();
  const details = page.getByRole("dialog", { name: "Connection Details" });
  await expect(details.locator(".facts dt")).toHaveText([
    "Connection", "SSH Target", "Host", "Operating System", "Runner Version", "Last Seen", "Worktree Storage", "Sandboxing",
    "Idle Processes", "Deployed Build", "Platform",
  ]);
  await expect(details.locator(".facts dd").nth(6)).toHaveText("Not available");
  await details.getByRole("button", { name: "Copy All" }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  for (const label of ["Connection: SSH", "SSH Target: misko@design-workstation", "Operating System: Windows", "Deployed Build: 0.42.0+fixture", "Platform: x86_64-pc-windows-msvc", "Idle Processes: Park When Needed"]) {
    expect(copied).toContain(label);
  }
});

test("an SSH connection refused for its key says so and keeps ssh's words behind Show Details (#2988)", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?ssh=failed&${DESIGN_WORKSTATION}`);
  const notice = machineNotice(page);
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText("Couldn't Connect to Design Workstation");
  await expect(notice).toContainText("The host refused your SSH key. Load the key with ssh-add, then try again.");
  await expect(notice).not.toContainText("publickey");
  await notice.getByRole("button", { name: "Show Details" }).click();
  await expect(notice).toContainText("Permission denied (publickey).");
  await expect(notice.getByRole("button", { name: "Try Again" })).toBeVisible();
});

test("account recovery uses plain guidance with separate authorized process details", async ({ page }) => {
  await page.goto(`/machine-management-e2e.html?leases&lease-cause=process_uninspectable&${DESIGN_WORKSTATION}`);
  const row = accountRow(page, "Codex Team");
  const badge = row.locator(".provider-account-lease");
  await expect(badge).toHaveText("Recovery Needed");
  await expect(badge).toHaveAttribute("title", /save your work and restart the machine/);
  expect(await badge.getAttribute("title")).not.toMatch(/journal|fallback|boundary|PID|cgroup|delegat|inspectability/i);
  await row.getByRole("button", { name: "More Actions for Codex Team", exact: true }).click();
  await page.getByRole("menuitem", { name: "View Recovery Details…", exact: true }).click();
  const details = page.getByRole("dialog", { name: "Account Recovery Details" });
  await expect(details).toContainText("process_uninspectable");
  await expect(details).toContainText("PID 4242");
  await expect(details).toContainText("Keep the account's files and lease journal intact.");
  await details.getByRole("button", { name: "Close", exact: true }).last().click();
  await expect(details).toHaveCount(0);
  await expect(badge).toHaveText("Recovery Needed");
});

/** #3525: All Machines' Reconnect and the machine detail's are one action, with one busy state. */
test("a Reconnect started from All Machines is busy in the machine's detail, which sends no second request (#3525)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/machine-management-e2e.html?ssh=ended&reconnect=hold");
  const fromOverview = page.locator(".machines-overview").getByRole("button", { name: "Reconnect Design Workstation" });
  await fromOverview.click();
  await expect(fromOverview).toHaveAttribute("aria-busy", "true");
  await machineRow(page).click();
  const fromDetail = page.locator("article.machine-detail .notice").getByRole("button", { name: /^Reconnect/ });
  await expect(fromDetail).toHaveAttribute("aria-busy", "true");
  // Busy is aria-disabled rather than disabled (BusyButton), so the press itself must do nothing.
  await fromDetail.click({ force: true });
  expect(await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.reconnectRequests())).toBe(1);
});

test("a Reconnect that fails from All Machines reads as it does from the machine's detail (#3525)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/machine-management-e2e.html?ssh=ended&reconnect=fail");
  await page.locator(".machines-overview").getByRole("button", { name: "Reconnect Design Workstation" }).click();
  const toast = page.locator(".toast").filter({ hasText: "Couldn't reconnect Design Workstation." });
  await expect(toast.locator(".toast-detail")).toHaveText("Wollipog couldn't be reached. Check the connection, then try again.");
  await toast.getByRole("button", { name: "Dismiss Notification" }).click();
  await expect(toast).toHaveCount(0);
  await machineRow(page).click();
  await page.locator("article.machine-detail .notice").getByRole("button", { name: "Reconnect" }).click();
  await expect(toast.locator(".toast-detail")).toHaveText("Wollipog couldn't be reached. Check the connection, then try again.");
});

for (const width of [1280, 390]) {
  test(`reviewer executable policy persists from Machine Settings at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/machine-management-e2e.html?${DESIGN_WORKSTATION}`);
    await openSettings(page);
    const dialog = settingsDialog(page);
    const choice = dialog.getByRole("button", { name: "Reviewer Executable Policy: Strict", exact: true });
    await choice.click();
    await page.getByRole("option", { name: "Personal Machine", exact: true }).click();
    await dialog.getByRole("button", { name: "Save Changes", exact: true }).click();
    await expect(dialog).toBeHidden();
    await openSettings(page);
    const selected = dialog.getByRole("button", { name: "Reviewer Executable Policy: Personal Machine", exact: true });
    await expect(selected).toBeVisible();
    await selected.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("reviewer-policy.png") });
    await selected.click();
    await page.getByRole("option", { name: "Strict", exact: true }).click();
    await dialog.getByRole("button", { name: "Save Changes", exact: true }).click();
    await expect(dialog).toBeHidden();
    await openSettings(page);
    await expect(dialog.getByRole("button", { name: "Reviewer Executable Policy: Strict", exact: true })).toBeVisible();
  });
}

test("keyboard default actions keep focus on the account menu after delayed saves", async ({ page }) => {
  await page.goto("/machine-management-e2e.html?defaultSaveDelay&machine=native-t14s");
  const row = accountRow(page, "Work");
  const more = row.getByRole("button", { name: "More Actions for Work", exact: true });
  await more.focus(); await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Set as Default", exact: true }).press("Enter");
  await expect(row.locator(".provider-default-marker")).toHaveText("Default");
  await expect(more).toBeFocused();
  await more.press("Enter");
  await page.getByRole("menuitem", { name: "Clear Default", exact: true }).press("Enter");
  await expect(row.locator(".provider-default-marker")).toHaveCount(0);
  await expect(more).toBeFocused();
});

for (const width of [1280, 390]) {
  test(`ordinary release confirmation names the installation and source at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/machine-management-e2e.html?${DESIGN_WORKSTATION}&ordinaryRelease`);
    await page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("managed-update"));
    await agentRow(page, "Codex App Server (v0.199.0)").click();
    await page.getByRole("button", { name: "Update…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Update Harness" });
    for (const text of ["Design Workstation", "npm registry", "v0.210.0", "/.nvm/versions/node/v24.0.0/bin/codex"]) {
      await expect(dialog).toContainText(text);
    }
    await dialog.getByRole("button", { name: "Update Harness" }).click();
    await expect(page.getByText(/Rediscovery verified version 0.210.0/).first()).toBeVisible();
  });
}

test("repeated release discovery stays quiet and keeps its exact Update action in Agent Details", async ({ page }) => {
  const report = () => page.evaluate(() => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario("managed-update"));
  await report();
  const dismiss = page.getByRole("button", { name: "Dismiss Harness Releases" });
  await expect(dismiss).toHaveCount(0);
  await report();
  await expect(dismiss).toHaveCount(0);
  await agentRow(page, "Codex App Server (v0.199.0)").click();
  await page.getByRole("button", { name: "Update…", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "Update Harness" });
  await expect(confirmation).toContainText("/opt/example/bin/codex");
  await expect(confirmation).toContainText("0.210.0");
  await confirmation.getByRole("button", { name: "Update Harness" }).click();
  await expect(page.getByText(/Rediscovery verified version 0.210.0/).first()).toBeVisible();
  await checkGuidance(page.getByRole("dialog").first(), "Rediscovery confirmed the approved version.");
  await report();
  await setOffline(page);
  await expect(page.getByRole("button", { name: "Update…", exact: true })).toHaveCount(0);
});
