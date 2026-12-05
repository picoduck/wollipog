import { expect, test, type Locator, type Page } from "@playwright/test";
import { ANTIGRAVITY_AGENT_ID, CAMPAIGN_LAUNCH_INSPECTION_ERRORS, CONTROLLED_REVIEW_PROFILE, DEFAULT_ORCHESTRATOR_DEFAULTS, PROTOCOL_VERSION,
  type CampaignLaunchInspectionFailure, type FullControlLaunchRequest, type OrchestratorCampaignPolicy, type RunnerView } from "@wollipog/protocol";
import { execFileSync } from "node:child_process";
import { campaignLaunchPreflight, fullControlRootPlacementRefusal } from "../../control-plane/src/campaign-launch-admission.js";
import { expectPageNoHorizontalOverflow, expectTextContrast } from "./layout-invariants.js";

const sourceHead = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const captures = `test-results/full-control-source-fixture-${sourceHead}`;
const viewports = [{ name: "desktop", width: 1440, height: 1000 }, { name: "phone", width: 390, height: 844 }];
const themes = ["dark", "light"];

/** The server's own readiness evaluation, so every blocker the browser shows is the exact
 * server-derived text. The runner fixtures differ only in what the runner reports: bwrap isolation
 * without the controlled reviewer, or provider isolation with the audited reviewer profile, and
 * whether its origin verified. Enabling an existing campaign uses its own Human-established scope. */
function serverPreflight(launch: FullControlLaunchRequest, runnerReady: boolean, existingCampaign = false, storedChildren = 3, verified = true,
  failure: CampaignLaunchInspectionFailure = "not_repository", childCostError?: string) {
  const runner = { runnerId: "runner-1", connectedAt: 1, protocolVersion: PROTOCOL_VERSION, agents: [], workspaces: [],
    runtime: { dataDir: "/fixture", worktreeRoot: "/fixture/worktrees", maxConcurrentSessions: 4, campaignLaunchInspection: { version: 3 },
      executionIsolation: runnerReady ? { mode: "provider", network: "inherit" } : { mode: "bwrap", network: "deny" },
      ...(runnerReady ? { campaignReview: { profile: CONTROLLED_REVIEW_PROFILE, controllerSha256: "c".repeat(64), executableSha256: "e".repeat(64),
        cliVersion: "2.1.296", accounting: "provider_list_estimate", account: "runner_default_claude", agentId: "claude" } } : {}) },
  } as unknown as RunnerView;
  const policy = { ...structuredClone(DEFAULT_ORCHESTRATOR_DEFAULTS), version: 1 } as unknown as OrchestratorCampaignPolicy;
  // The server resolves the session's behavior overrides into the plan it evaluates.
  const children = launch.overrides?.session?.orchestrator?.behavior?.maximumConcurrentChildren;
  if (children !== undefined) policy.behavior.maximumConcurrentChildren = children;
  // Enabling evaluates the campaign's stored policy: the session fixture stores 3 unless told otherwise.
  if (existingCampaign) policy.behavior.maximumConcurrentChildren = storedChildren;
  const plan = { runnerId: "runner-1", workspaceId: launch.workspaceId, agentId: "claude", driver: "claude-code" as const,
    config: { model: "source-fixture-model", effort: "high", permissionMode: "orchestrator" }, useWorktree: true,
    executionTarget: { adapter: "host" as const }, policy, scope: { organizationId: "org", owner: { kind: "user" as const, userId: "user" } } };
  const issueNumbers = [...(launch.issueNumbers ?? [])].sort((a, b) => a - b);
  return campaignLaunchPreflight({ request: launch, plan: plan as never, runner, organizationId: "org", projectDefaults: null,
    ...(existingCampaign
      ? { campaignScope: { repository: "example/full-control-fixture", issueNumbers: [12], authorizedByCaller: true } }
      : { inspection: verified ? { type: "campaign_launch_inspection_result" as const, requestId: "fixture", workspaceId: launch.workspaceId, ok: true,
        repository: "example/full-control-fixture", issueNumbers, digest: "d".repeat(64) }
        : { type: "campaign_launch_inspection_result" as const, requestId: "fixture", workspaceId: launch.workspaceId, ok: false, failure } }),
    accountingError: () => null, ...(childCostError ? { childCostAccountingError: () => childCostError } : {}),
    dailyLimit: false, invalidPolicyIds: [], imageReview: { effectiveOwner: "orchestrator" }, humanRequiredRules: false,
    pacedVideoPeer: false, disclosuresAvailable: true, savedBudget: null }).preflight;
}

const antigravityHarness = { agentId: ANTIGRAVITY_AGENT_ID, driver: "acp", context: { kind: "native" } } as const;

async function routeSettings(page: Page, writes: unknown[], options: {
  answered?: Promise<void>; campaignBudget?: { costUsd: number; toolCalls: number }; antigravityChild?: boolean;
} = {}) {
  let saved = { ...structuredClone(DEFAULT_ORCHESTRATOR_DEFAULTS), ...(options.campaignBudget ? { campaignBudget: options.campaignBudget } : {}) };
  await page.route("**/api/orchestrator-settings", async (route) => {
    await options.answered;
    if (route.request().method() !== "GET") { writes.push(route.request().postDataJSON()); saved = route.request().postDataJSON().defaults; }
    const defaults = structuredClone(saved);
    defaults.behavior.childHarness = options.antigravityChild ? antigravityHarness : null;
    defaults.behavior.childModel = null; defaults.behavior.childEffort = null;
    await route.fulfill({ json: { defaults, source: "system_default", controlModeSupported: true,
      capabilities: { harnesses: [{ agentId: "claude", driver: "claude-code", context: { kind: "native" },
        name: "Source Fixture Harness", models: [{ id: "source-fixture-model", efforts: ["high"] }], effortLevels: ["high"],
        supportedPairs: [{ modelId: "source-fixture-model", effortLevels: ["high"] }], installations: 1 },
      ...(options.antigravityChild ? [{ ...antigravityHarness, name: "Google Antigravity", models: [], effortLevels: [],
        supportedPairs: [], installations: 1 }] : [])],
        models: [{ id: "source-fixture-model", efforts: ["high"] }], effortLevels: ["high"],
        installations: 1, compatibleInstallations: 1, status: "available" } } });
  });
}

// A closed <details> is never rendered, so transitions inside it never finish; they cannot affect a screenshot.
const settle = (page: Page) => page.evaluate(async () => {
  const running = () => document.getAnimations()
    .filter((animation) => animation.playState === "running"
      && animation.effect?.getComputedTiming().iterations !== Infinity
      && !(animation.effect as KeyframeEffect | null)?.target?.closest("details:not([open])"));
  // Cancellation rejects finished; look again for the finite motion that replaced it.
  for (let motion = running(); motion.length > 0; motion = running()) {
    await Promise.allSettled(motion.map((animation) => animation.finished));
  }
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
});

for (const cancel of [false, true]) {
  test(`settle waits for ${cancel ? "replacement motion after cancellation" : "ordinary finite motion"}`, async ({ page }) => {
    await page.setContent('<div id="motion">Motion</div>');
    await page.locator("#motion").evaluate((element) => {
      element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 60_000, fill: "forwards" });
    });
    // Playwright dispatches these evaluations in order: settle observes the original before
    // the next evaluation finishes or cancels it. Capture rejection to avoid an unhandled promise.
    let completed = false;
    const settled = settle(page).then(() => { completed = true; return null; }, (error: Error) => error.message);
    await page.locator("#motion").evaluate((element, cancel) => {
      const original = element.getAnimations()[0]!;
      if (cancel) {
        original.cancel();
        element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 60_000, fill: "forwards" });
      } else {
        original.finish();
      }
    }, cancel);
    if (cancel) {
      // Give a single-snapshot wait time to return; the replacement must still hold this wait.
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      }));
      expect(completed).toBe(false);
      await page.locator("#motion").evaluate((element) => element.getAnimations()[0]!.finish());
    }
    expect(await settled).toBeNull();
    expect(await page.locator("#motion").evaluate((element) => element.getAnimations()[0]!.playState)).toBe("finished");
  });
}

/** Under Full Control the dialog shows only its mode, its line and its action (#2940): the boundary
 * owns every gate, so no Custom owner, request choice or evidence note is shown. Once Full Control is
 * in effect Campaign Behavior stays, since it governs every child the campaign creates (#3580). */
async function expectFullControlOnly(page: Page, { inEffect }: { inEffect: boolean }) {
  const dialog = page.getByRole("dialog", { name: "Orchestrator Controls" });
  await expect(dialog.locator(".section-title")).toHaveText(inEffect ? ["Orchestrator Control", "Campaign Behavior"] : ["Orchestrator Control"]);
  await expect(dialog.getByRole("radiogroup", { name: "PR Merge Approval", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("radiogroup", { name: "Child Session Requests", exact: true })).toHaveCount(0);
  await expect(dialog.getByText("The Orchestrator runs this campaign end to end.").first()).toBeVisible();
}

async function shoot(page: Page, anchor: Locator, path: string) {
  // The pointer is left wherever the last action put it. Scrolling slides other controls under it,
  // and their hover transitions start and are cancelled while `settle` waits on them, so the capture
  // depended on which control happened to land there. A capture shows no hover.
  await page.mouse.move(0, 0);
  await anchor.evaluate((node) => node.scrollIntoView({ block: "start", behavior: "instant" }));
  await settle(page);
  await page.screenshot({ path });
}

/** Deterministic API/Session fixtures for the three surfaces. These are visual and launch-fencing
 * checks only; they never attest live Full Control or evidence-provider readiness. */
/** New Session's Options (#2954): the Orchestrator policy sits under Role, inside Options. */
async function openSessionOptions(page: Page): Promise<void> {
  const head = page.getByRole("button", { name: "Options", exact: true });
  await expect(head).toBeVisible();
  if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
  await expect(head).toHaveAttribute("aria-expanded", "true");
}

/** Orchestrator Policy (#2955): Customize… opens it over New Session; `edit` changes it on `tab`,
 * and Apply Policy returns the change. Full Control is chosen on its Decisions tab. */
async function editSessionPolicy(page: Page, tab: "Behavior" | "Decisions", edit: (policy: Locator) => Promise<void>): Promise<void> {
  await page.getByRole("button", { name: "Customize…" }).click();
  const policy = page.getByRole("dialog", { name: "Orchestrator Policy" });
  await policy.getByRole("tab", { name: new RegExp(`^${tab}`) }).click();
  await edit(policy);
  await policy.getByRole("button", { name: "Apply Policy" }).click();
  await expect(policy).toHaveCount(0);
}

/** Full Control adds nothing to fill in or review (#2940): no task, issues, limits, readiness or summary. */
async function expectNoFullControlForm(page: Page) {
  for (const label of ["Task", "Issue Numbers", "Cost Limit (USD)", "Tool Call Limit", "Follow-Ups Without Approval", "Maximum Issues"]) {
    await expect(page.getByLabel(label, { exact: true })).toHaveCount(0);
  }
  for (const copy of [/Authorize and Start/, /Describe the task/, /Ready to (?:Authorize|Enable)/, /Can't (?:Start|Enable) Yet/, /Campaign Limits/, /No Limit/]) {
    await expect(page.getByText(copy)).toHaveCount(0);
  }
  await expect(page.locator("[role=\"dialog\"] textarea")).toHaveCount(0);
  await expect(page.locator("summary").filter({ hasText: "Advanced" })).toHaveCount(0);
}

const FULL_CONTROL_LINE = "The Orchestrator runs this campaign end to end.";
const antigravityCostReason = "Google Antigravity cannot run under a cost allowance because its ACP usage cannot be reliably priced.";

for (const theme of themes) {
  for (const viewport of [{ width: 1100, height: 800 }, { width: 390, height: 844 }]) {
    const key = `${viewport.width}x${viewport.height}-${theme}`;
    test(`New Session preflight blocks incompatible child costs at ${key}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const budget = { costUsd: 25, toolCalls: 200 };
      await routeSettings(page, [], { campaignBudget: budget, antigravityChild: true });
      let admissions = 0;
      let preflights = 0;
      await page.route("**/api/full-control-campaigns/preflight", async (route) => {
        preflights++;
        const launch = route.request().postDataJSON() as FullControlLaunchRequest;
        await route.fulfill({ json: { preflight: serverPreflight({ ...launch, overrides: { ...launch.overrides, budget } },
          true, false, 3, true, "not_repository", antigravityCostReason) } });
      });
      await page.route("**/api/full-control-campaigns", async (route) => {
        admissions++;
        await route.fulfill({ status: 201, json: { id: "never" } });
      });
      const openFullControl = async () => {
        await page.goto(`/new-session-choices-e2e.html?defaults=orchestrator&openedView=1&antigravity=ready&theme=${theme}`);
        await openSessionOptions(page);
        await editSessionPolicy(page, "Decisions", (policy) =>
          policy.getByRole("radiogroup", { name: "Orchestrator Control" }).getByRole("radio", { name: "Full Control", exact: true }).click());
      };
      await openFullControl();
      const start = page.getByRole("button", { name: "Create Session", exact: true });
      const dir = process.env.ASSISTANT_CAMPAIGN_EVIDENCE_DIR;
      const blocker = page.getByText(`The campaign has a $25 USD cost limit. ${antigravityCostReason}`, { exact: true });
      const firstMessage = page.getByText("Name Issues in Your First Message", { exact: true });
      await expect(blocker).toBeInViewport({ ratio: 1 });
      await expect(start).toBeDisabled();
      await expect(start).toHaveAccessibleDescription(`The campaign has a $25 USD cost limit. ${antigravityCostReason}`);
      await expect(start).toBeInViewport({ ratio: 1 });
      await expectPageNoHorizontalOverflow(page);
      await expectTextContrast(blocker);
      await page.keyboard.press("Control+Enter");
      expect(preflights).toBe(1);
      expect(admissions).toBe(0);
      if (dir) await shoot(page, firstMessage, `${dir}/after-preflight-${key}-conflict.png`);

      await page.unroute("**/api/orchestrator-settings");
      await routeSettings(page, [], { antigravityChild: true });
      await openFullControl();
      await expect(blocker).toHaveCount(0);
      await expect(start).toBeEnabled();
      if (dir) await shoot(page, firstMessage, `${dir}/after-preflight-${key}-no-budget.png`);
    });
  }
}

test("New Session checks a changed child harness and safely recovers when read-ahead fails", async ({ page }) => {
  const budget = { costUsd: 25, toolCalls: 200 };
  await routeSettings(page, [], { campaignBudget: budget, antigravityChild: true });
  const checks: FullControlLaunchRequest[] = [];
  let admissions = 0;
  await page.route("**/api/full-control-campaigns/preflight", async (route) => {
    const launch = route.request().postDataJSON() as FullControlLaunchRequest;
    checks.push(launch);
    if (checks.length === 3) {
      await route.abort("failed");
      return;
    }
    const harness = launch.overrides?.session?.orchestrator?.behavior?.childHarness ?? antigravityHarness;
    const reason = harness.driver === "acp" ? antigravityCostReason : undefined;
    await route.fulfill({ json: { preflight: serverPreflight({ ...launch, overrides: { ...launch.overrides, budget } },
      true, false, 3, true, "not_repository", reason) } });
  });
  await page.route("**/api/full-control-campaigns", async (route) => {
    admissions++;
    await route.fulfill({ status: 201, json: { id: "never" } });
  });
  await page.goto("/new-session-choices-e2e.html?defaults=orchestrator&openedView=1&antigravity=ready");
  await openSessionOptions(page);
  await editSessionPolicy(page, "Decisions", (policy) =>
    policy.getByRole("radiogroup", { name: "Orchestrator Control" }).getByRole("radio", { name: "Full Control", exact: true }).click());
  const start = page.getByRole("button", { name: "Create Session", exact: true });
  const blocker = page.getByText(antigravityCostReason, { exact: false });
  await expect(blocker).toBeVisible();
  await expect(start).toBeDisabled();

  const chooseHarness = (name: RegExp) => editSessionPolicy(page, "Behavior", async (policy) => {
    await policy.getByRole("button", { name: /^Child Harness:/ }).click();
    await page.getByRole("option", { name }).click();
  });
  await chooseHarness(/^Claude Code/);
  await expect(start).toBeEnabled();
  await expect(blocker).toHaveCount(0);
  expect(checks).toHaveLength(2);
  expect(checks[1]!.overrides?.session?.orchestrator?.behavior?.childHarness?.driver).toBe("claude-code");

  await chooseHarness(/^Google Antigravity/);
  await expect(start).toBeEnabled();
  expect(checks).toHaveLength(3);
  await start.click();
  await expect(page.getByRole("alert").getByText(antigravityCostReason, { exact: true })).toBeVisible();
  expect(checks).toHaveLength(4);
  expect(admissions).toBe(0);
});

for (const viewport of viewports) {
  for (const theme of themes) {
    test(`launch ${viewport.name} ${theme}: Full Control starts like any Orchestrator, and the first message is the task`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const prefix = `${captures}/launch-${viewport.name}-${theme}`;
      await routeSettings(page, []);
      const preflights: FullControlLaunchRequest[] = [];
      const admissions: Array<Record<string, unknown>> = [];
      await page.route("**/api/full-control-campaigns/preflight", async (route) => {
        const launch = route.request().postDataJSON() as FullControlLaunchRequest;
        preflights.push(launch);
        await route.fulfill({ json: { preflight: serverPreflight(launch, true) } });
      });
      let releaseAdmission: () => void = () => undefined;
      const admitted = new Promise<void>((resolve) => { releaseAdmission = resolve; });
      await page.route("**/api/full-control-campaigns", async (route) => {
        admissions.push(route.request().postDataJSON());
        await admitted;
        await route.fulfill({ status: 201, json: { id: "session-full-control" } });
      });
      await page.goto(`/new-session-choices-e2e.html?defaults=orchestrator&openedView=1&theme=${theme}`);
      await openSessionOptions(page);
      const control = page.locator(".orchestrator-policy-summary");
      const start = page.getByRole("button", { name: "Create Session", exact: true });
      // Custom, for comparison: the same row and the same action.
      await expect(control).not.toContainText(FULL_CONTROL_LINE);
      await expect(page.locator(".notice").filter({ hasText: "Name Issues in Your First Message" })).toHaveCount(0);
      await expect(start).toBeEnabled();
      await shoot(page, control, `${prefix}-custom.png`);
      await editSessionPolicy(page, "Decisions", async (policy) => {
        const choice = policy.getByRole("radiogroup", { name: "Orchestrator Control" });
        await expect(policy.getByRole("radiogroup", { name: "PR Merge Approval" })).toBeVisible();
        await choice.getByRole("radio", { name: "Full Control", exact: true }).click();
        await expect(policy.getByText(FULL_CONTROL_LINE).first()).toBeVisible();
        // The boundary owns every gate: Customize… shows no Custom owner under Full Control.
        await expect(policy.getByRole("radiogroup", { name: "PR Merge Approval" })).toHaveCount(0);
        await expect(policy.getByText("Who Decides at Each Gate", { exact: true })).toHaveCount(0);
        await expect(policy.getByText("Descendant Requests", { exact: true })).toHaveCount(0);
        await shoot(page, choice, `${prefix}-policy.png`);
      });
      await expect(control).toContainText("Full Control");
      await expect(control).toContainText(FULL_CONTROL_LINE);
      await expectNoFullControlForm(page);
      await expect(start).toBeEnabled();
      expect(preflights, "nothing is checked or shown before Start").toHaveLength(0);
      await shoot(page, control, `${prefix}-full-control.png`);
      // The first message names the issues (cwi_255bc2cf): the launch says how to write another repository's.
      const firstMessage = page.locator(".notice").filter({ hasText: "Name Issues in Your First Message" });
      await expect(firstMessage).toHaveCount(1);
      await expect(firstMessage).toContainText("For another repository in the campaign, write owner/repo#12 or paste the issue's link, because a bare number always means this repository.");
      await expect(firstMessage.locator("code")).toHaveText(["#12", "owner/repo#12"]);
      await shoot(page, firstMessage, `${prefix}-first-message.png`);

      await start.click();
      await expect(start).toHaveAttribute("aria-busy", "true");
      // The busy spinner animates until the admission answers, so wait for paint rather than for it.
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await page.screenshot({ path: `${prefix}-starting.png` });
      releaseAdmission();
      await expect(page.getByRole("status").filter({ hasText: "session-full-control" })).toBeVisible();
      expect(preflights).toHaveLength(1);
      expect(preflights[0]!.task).toBeUndefined();
      expect(preflights[0]!.issueNumbers).toBeUndefined();
      expect(preflights[0]!.overrides!.budget).toBeUndefined();
      expect(admissions).toHaveLength(1);
      expect(admissions[0]!.preflightDigest).toBe(serverPreflight(admissions[0] as unknown as FullControlLaunchRequest, true).digest);
      expect(admissions[0]!.requestId).toMatch(/^[a-f0-9]{32}$/);
    });

    test(`launch ${viewport.name} ${theme}: the person sees which Locations Full Control leaves out before Start, and Start then admits at once (#4319)`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await routeSettings(page, []);
      const reason = "The Location's runner can't perform this campaign's gates. Update and restart it to protocol version 327 or newer.";
      const limit = "Follow-ups from this campaign's other repositories can't be created in this Location's repository until its runner is on protocol version 327 or newer.";
      const admissions: Array<Record<string, unknown>> = [];
      await page.route("**/api/full-control-campaigns/preflight", async (route) => {
        const preflight = serverPreflight(route.request().postDataJSON() as FullControlLaunchRequest, true);
        await route.fulfill({ json: { preflight: { ...preflight, summary: { ...preflight.summary,
          excludedLocations: [{ locationId: "location-old", name: "Wollipog on Old Mac", failure: "runner_below_gates", reason, repository: "picoduck/old-tools" }],
          limitedLocations: [{ locationId: "location-1", name: "Wollipog", reason: limit }] } } } });
      });
      await page.route("**/api/full-control-campaigns", async (route) => {
        admissions.push(route.request().postDataJSON());
        await route.fulfill({ status: 201, json: { id: "session-full-control" } });
      });
      await page.goto(`/new-session-choices-e2e.html?defaults=orchestrator&openedView=1&projectLocations=2&theme=${theme}`);
      await openSessionOptions(page);
      await editSessionPolicy(page, "Decisions", async (policy) => {
        await policy.getByRole("radiogroup", { name: "Orchestrator Control" }).getByRole("radio", { name: "Full Control", exact: true }).click();
      });
      const excluded = page.getByRole("list", { name: "Excluded Locations" }).getByRole("listitem");
      await expect(excluded).toContainText("Wollipog on Old Mac");
      await expect(excluded).toContainText("picoduck/old-tools");
      await expect(excluded).toContainText(reason);
      await expect(page.getByText("Full Control starts without this Location. It can join once its runner updates.")).toBeVisible();
      const limited = page.getByRole("list", { name: "Limited Locations" }).getByRole("listitem");
      await expect(limited).toContainText("Wollipog");
      await expect(limited).toContainText(limit);
      expect(admissions, "nothing is approved by seeing it").toHaveLength(0);
      const start = page.getByRole("button", { name: "Create Session", exact: true });
      await expect(start).toBeEnabled();
      await excluded.scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      await settle(page);
      if (process.env.CAMPAIGN_LOCATION_EVIDENCE_DIR) await page.screenshot({ path: `${process.env.CAMPAIGN_LOCATION_EVIDENCE_DIR}/before-start-${viewport.name}-${theme}.png` });

      await start.click();
      await expect(page.getByRole("status").filter({ hasText: "session-full-control" })).toBeVisible();
      expect(admissions).toHaveLength(1);
    });

    test(`launch harness ${viewport.name} ${theme}: a Native TUI choice refuses Full Control in words and never starts Direct (#2940)`, async ({ page}) => {
      await page.setViewportSize(viewport);
      await routeSettings(page, []);
      const preflights: FullControlLaunchRequest[] = [];
      const admissions: unknown[] = [];
      // The route answers as the server does: its own refusal for this choice, else a ready launch.
      await page.route("**/api/full-control-campaigns/preflight", async (route) => {
        const launch = route.request().postDataJSON() as FullControlLaunchRequest;
        preflights.push(launch);
        const refusal = fullControlRootPlacementRefusal(launch, []);
        await route.fulfill(refusal ? { status: 409, json: { error: `Full Control launch is blocked: ${refusal}` } }
          : { json: { preflight: serverPreflight(launch, true) } });
      });
      await page.route("**/api/full-control-campaigns", async (route) => {
        admissions.push(route.request().postDataJSON());
        await route.fulfill({ status: 201, json: { id: "session-full-control" } });
      });
      await page.goto(`/new-session-choices-e2e.html?defaults=orchestrator&nativeTui=1&openedView=1&theme=${theme}`);
      await openSessionOptions(page);
      await editSessionPolicy(page, "Decisions", (policy) =>
        policy.getByRole("radiogroup", { name: "Orchestrator Control" }).getByRole("radio", { name: "Full Control", exact: true }).click());
      await page.getByRole("radiogroup", { name: "Harness" }).getByRole("radio", { name: /^Native TUI/ }).click();
      await page.getByRole("button", { name: "Create Session", exact: true }).click();
      const alert = page.getByRole("alert").filter({ hasText: "Couldn't Start the Session" });
      await expect(alert).toHaveCount(1);
      await expect(alert).toContainText("Full Control needs the Direct harness, because Native TUI doesn't track usage or show approval cards. Choose Direct under Harness.");
      await expect(alert).not.toContainText("Full Control launch is blocked:");
      await expectNoFullControlForm(page);
      expect(preflights).toHaveLength(1);
      expect(preflights[0]!.overrides!.session!.launchSurface).toBe("native_tui");
      expect(admissions, "nothing is admitted, so no Direct session starts instead").toHaveLength(0);
      await shoot(page, alert, `${captures}/launch-${viewport.name}-${theme}-native-tui-blocked.png`);
    });

    for (const failure of ["not_repository", "unsupported_origin"] as const) {
      test(`launch blocked ${viewport.name} ${theme} ${failure}: a genuine impossibility is one inline error where launch errors appear`, async ({ page }) => {
        await page.setViewportSize(viewport);
        await routeSettings(page, []);
        const admissions: unknown[] = [];
        await page.route("**/api/full-control-campaigns/preflight", async (route) => {
          await route.fulfill({ json: { preflight: serverPreflight(route.request().postDataJSON() as FullControlLaunchRequest, true, false, 3, false, failure) } });
        });
        await page.route("**/api/full-control-campaigns", async (route) => {
          admissions.push(route.request().postDataJSON());
          await route.fulfill({ status: 201, json: { id: "never" } });
        });
        await page.goto(`/new-session-choices-e2e.html?defaults=orchestrator&openedView=1&theme=${theme}`);
        await openSessionOptions(page);
        await editSessionPolicy(page, "Decisions", (policy) =>
          policy.getByRole("radiogroup", { name: "Orchestrator Control" }).getByRole("radio", { name: "Full Control", exact: true }).click());
        await page.getByRole("button", { name: "Create Session", exact: true }).click();
        const alert = page.getByRole("alert").filter({ hasText: "Couldn't Start the Session" });
        await expect(alert).toHaveCount(1);
        await expect(alert).toContainText(CAMPAIGN_LAUNCH_INSPECTION_ERRORS[failure]);
        await expectNoFullControlForm(page);
        expect(admissions).toHaveLength(0);
        await shoot(page, alert, `${captures}/launch-${viewport.name}-${theme}-${failure}-blocked.png`);
      });
    }

    test(`defaults ${viewport.name} ${theme}: Full Control saves a preference and a campaign budget, never authority`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto(`/settings-rows-e2e.html?section=orchestrator&fullControlFixture=1&theme=${theme}`);
      await page.getByRole("radio", { name: "Full Control", exact: true }).click();
      const group = page.getByRole("heading", { name: "Full Control", exact: true });
      await expect(group).toBeVisible();
      await expect(page.getByText("Activation Unavailable", { exact: true })).toHaveCount(0);
      const save = page.getByRole("button", { name: "Save Defaults", exact: true });
      for (const id of ["#orchestrator-campaign-cost", "#orchestrator-campaign-tools", "#orchestrator-max-children"]) {
        const field = page.locator(id);
        const before = await field.inputValue();
        await field.fill("");
        // A lone `e` leaves the number field's value "", so React sees no change; only the input event can tell.
        await field.pressSequentially("e");
        await expect(save, `${id} holding e cannot save`).toHaveAttribute("aria-disabled", "true");
        await field.fill(before);
        await expect(save).not.toHaveAttribute("aria-disabled", "true");
      }
      await page.locator("#orchestrator-campaign-cost").fill("40");
      await page.locator("#orchestrator-campaign-tools").fill("400");
      await shoot(page, group, `${captures}/defaults-${viewport.name}-${theme}-full-control.png`);
      await page.getByRole("button", { name: "Save Defaults", exact: true }).click();
      await expect.poll(() => page.evaluate(() => JSON.parse(document.documentElement.dataset.fullControlFixtureWrites ?? "[]").length)).toBe(1);
      const written = JSON.parse((await page.evaluate(() => JSON.parse(document.documentElement.dataset.fullControlFixtureWrites ?? "[]") as string[]))[0]!);
      expect(written.defaults.controlMode).toBe("full_control");
      expect(written.defaults.campaignBudget).toEqual({ costUsd: 40, toolCalls: 400 });
      expect(written.defaults.control).toBeUndefined();
    });

    test(`campaign ${viewport.name} ${theme}: an existing campaign enables Full Control through one action`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const prefix = `${captures}/campaign-${viewport.name}-${theme}`;
      await routeSettings(page, []);
      const bodies: unknown[] = [];
      await page.route("**/orchestrator-campaign/full-control/preflight", async (route) => {
        bodies.push(route.request().postDataJSON());
        await route.fulfill({ json: { preflight: serverPreflight({ runnerId: "runner-1", workspaceId: "w", task: "Review the source fixture" },
          true, true), expectedRevision: 3 } });
      });
      await page.goto(`/session-usage-e2e.html?width=${viewport.width}&height=${viewport.height}&composer=orchestrator&fullControlFixture=enable`);
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      await page.getByRole("button", { name: "Attach and Settings" }).click();
      await page.getByRole("menuitem", { name: "Orchestrator Controls…" }).click();
      const heading = page.getByRole("heading", { name: "Orchestrator Control", exact: true });
      await expect(page.getByText(/Effective Mode: Custom/)).toBeVisible();
      await page.getByRole("radio", { name: "Full Control", exact: true }).click();
      await expect(page.getByText(FULL_CONTROL_LINE)).toBeVisible();
      await expectNoFullControlForm(page);
      await expectFullControlOnly(page, { inEffect: false });
      const enable = page.getByRole("button", { name: "Enable Full Control", exact: true });
      const footer = page.locator(".modal-foot");
      await expect(footer.getByRole("button")).toHaveText(["Done", "Enable Full Control"]);
      await expect(enable).toBeEnabled();
      await expect(enable).toBeInViewport();
      expect(bodies, "nothing is checked or shown before the action").toHaveLength(0);
      await shoot(page, heading, `${prefix}-enable.png`);
      await enable.click();
      await expect(page.getByText(/Effective Mode: Full Control/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Revoke Full Control", exact: true })).toBeVisible();
      await expectFullControlOnly(page, { inEffect: true });
      await expect(footer.getByRole("button")).toHaveText(["Done"]);
      await shoot(page, heading, `${prefix}-enabled.png`);
      expect(bodies).toEqual([{}]);
    });

    test(`campaign ${viewport.name} ${theme}: enabling stops once to show a Location left out for its runner's version, and the next click enables (#4319)`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await routeSettings(page, []);
      const reason = "The Location's runner can't perform this campaign's gates. Update and restart it to protocol version 327 or newer.";
      await page.route("**/orchestrator-campaign/full-control/preflight", async (route) => {
        const preflight = serverPreflight({ runnerId: "runner-1", workspaceId: "w", task: "Review the source fixture" }, true, true);
        await route.fulfill({ json: { preflight: { ...preflight, summary: { ...preflight.summary,
          excludedLocations: [{ locationId: "location-old", name: "Wollipog on Old Mac", failure: "runner_below_gates", reason, repository: "picoduck/old-tools" }] } }, expectedRevision: 3 } });
      });
      await page.goto(`/session-usage-e2e.html?width=${viewport.width}&height=${viewport.height}&composer=orchestrator&fullControlFixture=enable`);
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      await page.getByRole("button", { name: "Attach and Settings" }).click();
      await page.getByRole("menuitem", { name: "Orchestrator Controls…" }).click();
      await page.getByRole("radio", { name: "Full Control", exact: true }).click();
      const enable = page.getByRole("button", { name: "Enable Full Control", exact: true });
      await enable.click();
      const excluded = page.getByRole("list", { name: "Excluded Locations" }).getByRole("listitem");
      await expect(excluded).toContainText("Wollipog on Old Mac");
      await expect(excluded).toContainText(reason);
      await expect(page.getByText(/Effective Mode: Custom/), "nothing changed yet").toBeVisible();
      await page.mouse.move(0, 0);
      await settle(page);
      if (process.env.CAMPAIGN_LOCATION_EVIDENCE_DIR) await page.screenshot({ path: `${process.env.CAMPAIGN_LOCATION_EVIDENCE_DIR}/before-enable-${viewport.name}-${theme}.png` });
      await enable.click();
      await expect(page.getByText(/Effective Mode: Full Control/)).toBeVisible();
    });

    test(`paused campaign ${viewport.name} ${theme}: a campaign that admits no children says why it can't enable`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await routeSettings(page, []);
      await page.route("**/orchestrator-campaign/full-control/preflight", async (route) => {
        await route.fulfill({ json: { preflight: serverPreflight({ runnerId: "runner-1", workspaceId: "w", task: "Review the source fixture" },
          true, true, 0), expectedRevision: 3 } });
      });
      await page.goto(`/session-usage-e2e.html?width=${viewport.width}&height=${viewport.height}&composer=orchestrator&fullControlFixture=enable&maxChildren=0`);
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      await page.getByRole("button", { name: "Attach and Settings" }).click();
      await page.getByRole("menuitem", { name: "Orchestrator Controls…" }).click();
      await page.getByRole("radio", { name: "Full Control", exact: true }).click();
      const enable = page.getByRole("button", { name: "Enable Full Control", exact: true });
      await enable.click();
      const alert = page.getByRole("alert").filter({ hasText: "Couldn't Enable Full Control" });
      await expect(alert).toContainText("Live Child Limit is 0. Set Maximum Concurrent Children in Orchestrator settings");
      await expect(page.getByText(/Effective Mode: Custom/)).toBeVisible();
      await expectNoFullControlForm(page);
      await expectFullControlOnly(page, { inEffect: false });
      await expect(enable).toBeInViewport();
      await shoot(page, alert, `${captures}/paused-${viewport.name}-${theme}-blocked.png`);
    });
  }
}

for (const viewport of viewports) {
  for (const theme of themes) test(`root revoke ${viewport.name} ${theme}: fixture revision advances without changing defaults`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto(`/session-usage-e2e.html?composer=orchestrator&fullControlFixture=1`);
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await page.getByRole("button", { name: "Attach and Settings" }).click();
    await page.getByRole("menuitem", { name: "Orchestrator Controls…" }).click();
    const heading = page.getByRole("heading", { name: "Orchestrator Control", exact: true });
    await expect(page.getByText(/Effective Mode: Full Control/)).toBeVisible();
    await expectFullControlOnly(page, { inEffect: true });
    await shoot(page, heading, `${captures}/revoke-${viewport.name}-${theme}-full.png`);
    await page.getByRole("button", { name: "Revoke Full Control", exact: true }).click();
    await expect(page.getByText(/Effective Mode: Custom/)).toBeVisible();
    // Custom again: the per-gate and Child Session Requests choices are editable once more.
    await expect(page.getByRole("radiogroup", { name: "PR Merge Approval", exact: true })).toBeVisible();
    await expect(page.getByRole("radiogroup", { name: "Child Session Requests", exact: true })).toBeVisible();
    await shoot(page, heading, `${captures}/revoke-${viewport.name}-${theme}-custom.png`);
  });
  for (const theme of themes) test(`legacy descendant ${viewport.name} ${theme}: unknown root state cannot imply Full authority`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto(`/session-usage-e2e.html?composer=orchestrator&fullControlFixture=legacy`);
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await page.getByRole("button", { name: "Attach and Settings" }).click();
    await page.getByRole("menuitem", { name: "Orchestrator Controls…" }).click();
    await expect(page.getByText(/Effective Mode: Current Root State Not Reported/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Revoke Full Control", exact: true })).toHaveCount(0);
    await expect(page.locator('[data-control-mode="full_control"]')).toHaveCount(0);
    // Nothing editable until the root's control is known; the server's effective owners, read-only.
    const dialog = page.getByRole("dialog", { name: "Orchestrator Controls" });
    await expect(dialog.getByRole("radiogroup")).toHaveCount(0);
    await expect(dialog.getByText("The root campaign's control isn't reported. Who answers these isn't known here, so they can't be changed until it is.")).toBeVisible();
    const fact = (term: string) => dialog.locator("dt", { hasText: new RegExp(`^${term}$`) }).locator("xpath=following-sibling::dd[1]");
    await expect(fact("PR Merge Approval")).toHaveText("Orchestrator");
    await expect(fact("Merged Branch Deletion")).toHaveText("HumanSet by the root campaign.");
    await expect(fact("UI Evidence Approval")).toHaveText(/^Human.*does not accept image input\.$/);
    await shoot(page, page.getByRole("heading", { name: "Orchestrator Control", exact: true }), `${captures}/legacy-${viewport.name}-${theme}-unknown.png`);
    await shoot(page, dialog.getByRole("heading", { name: "Workflow Decisions", exact: true }), `${captures}/legacy-${viewport.name}-${theme}-owners.png`);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Attach and Settings" }).click();
    await expect(page.getByRole("menuitem", { name: "Orchestrator Controls…" })).toHaveAccessibleDescription("4 of 6 decisions stay with a person.");
  });
  for (const theme of themes) test(`routed owner ${viewport.name} ${theme}: summaries count the server's effective owners`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto(`/session-usage-e2e.html?width=${viewport.width}&height=${viewport.height}&composer=orchestrator&owners=routed${viewport.name === "desktop" ? "&pinned=1" : ""}`);
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    // Saved: two gates delegated plus UI Evidence Approval; effective: that one goes to a person here.
    const effective = "4 of 6 decisions stay with a person.";
    if (viewport.name === "desktop") {
      const summary = page.locator('aside.ps[aria-label="Pinned Summary"]');
      await expect(summary.getByRole("button", { name: /^Workflow Decisions/ })).toContainText(effective);
      await settle(page);
      await summary.screenshot({ path: `${captures}/routed-${viewport.name}-${theme}-pinned-summary.png` });
    }
    await page.getByRole("button", { name: "Attach and Settings" }).click();
    const row = page.getByRole("menuitem", { name: "Orchestrator Controls…" });
    await expect(row).toHaveAccessibleDescription(effective);
    await settle(page);
    await page.screenshot({ path: `${captures}/routed-${viewport.name}-${theme}-plus-menu.png` });
    await row.click();
    const dialog = page.getByRole("dialog", { name: "Orchestrator Controls" });
    // Custom keeps the saved choice editable and says where it goes instead.
    await expect(dialog.getByRole("radiogroup", { name: "UI Evidence Approval" }).getByRole("radio", { name: "Orchestrator" })).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByText(/Goes to a person here: The Orchestrator model "text-only" does not accept image input\./)).toBeVisible();
    await shoot(page, dialog.getByRole("radiogroup", { name: "UI Evidence Approval" }), `${captures}/routed-${viewport.name}-${theme}-gate.png`);
  });
}

/** The limit-entry lifecycle (L1-L8 in the review brief), typed for real in the browser. Saved
 * Full Control defaults are the only limit entry left (#2940); its typed text is its only state. */
test.describe("limit entry lifecycle", () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test("Defaults: an entry survives unmounting, Discard after unmounting leaves a clean editor, and Save takes the typed text", async ({ page }) => {
    await page.goto("/settings-rows-e2e.html?section=orchestrator&fullControlFixture=1&theme=light");
    const save = page.getByRole("button", { name: "Save Defaults", exact: true });
    const cost = page.locator("#orchestrator-campaign-cost");
    const children = page.locator("#orchestrator-max-children");
    await page.getByRole("radio", { name: "Full Control", exact: true }).click();
    // L1: the saved values, or empty, with no error.
    await expect(cost).toHaveValue("");
    await expect(children).toHaveValue("4");
    // L4 and L6: a lone `e` is an error, kept through blur.
    await cost.pressSequentially("e");
    await expect(cost).toHaveValue("e");
    await expect(save).toHaveAttribute("aria-disabled", "true");
    await cost.press("Tab");
    await expect(save).toHaveAttribute("aria-disabled", "true");
    // L2: unmounting keeps the entry; Discard after unmounting leaves a clean editor.
    await page.getByRole("radio", { name: "Custom", exact: true }).click();
    await expect(cost).toHaveCount(0);
    await expect(save).toHaveAttribute("aria-disabled", "true");
    await page.getByRole("radio", { name: "Full Control", exact: true }).click();
    await expect(cost).toHaveValue("e");
    await page.getByRole("radio", { name: "Custom", exact: true }).click();
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    await expect(page.locator(".save-bar")).toHaveCount(0);
    await page.getByRole("radio", { name: "Full Control", exact: true }).click();
    await expect(cost).toHaveValue("");
    await expect(page.getByText(/Enter both a cost limit/)).toHaveCount(0);
    // L4 and L5 on the child limit: unreadable and empty are errors, never 0.
    await children.fill("");
    await children.pressSequentially("1e");
    await expect(save).toHaveAttribute("aria-disabled", "true");
    await children.fill("");
    await expect(save).toHaveAttribute("aria-disabled", "true");
    // L8: Save takes exactly the typed text.
    await children.fill("6");
    await cost.fill("40");
    await page.locator("#orchestrator-campaign-tools").fill("400");
    await expect(save).not.toHaveAttribute("aria-disabled", "true");
    await save.click();
    await expect.poll(() => page.evaluate(() => JSON.parse(document.documentElement.dataset.fullControlFixtureWrites ?? "[]").length)).toBe(1);
    const written = JSON.parse((await page.evaluate(() => JSON.parse(document.documentElement.dataset.fullControlFixtureWrites ?? "[]") as string[]))[0]!);
    expect(written.defaults.behavior.maximumConcurrentChildren).toBe(6);
    expect(written.defaults.campaignBudget).toEqual({ costUsd: 40, toolCalls: 400 });
    await expect(cost).toHaveValue("40");
  });
});

/** #3580 with #3826: the follow-up limit is an approval threshold, so wherever Follow-Ups is chosen
 * under Full Control it is named Follow-Ups Without Approval and explained, and the launch still adds
 * no follow-up field to fill in (the old "Accepted Follow-Ups" field left with #3590). */
for (const viewport of viewports) {
  test(`follow-ups ${viewport.name}: under Full Control, Execute Approved explains Follow-Ups Without Approval`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const prefix = `${captures}/follow-ups-${viewport.name}`;
    await routeSettings(page, []);
    await page.goto(`/new-session-choices-e2e.html?defaults=orchestrator&openedView=1&theme=dark`);
    await openSessionOptions(page);
    await page.getByRole("button", { name: "Customize…" }).click();
    const policy = page.getByRole("dialog", { name: "Orchestrator Policy" });
    await policy.getByRole("tab", { name: /^Decisions/ }).click();
    await policy.getByRole("radiogroup", { name: "Orchestrator Control" }).getByRole("radio", { name: "Full Control", exact: true }).click();
    await policy.getByRole("tab", { name: /^Behavior/ }).click();
    await policy.locator('[aria-label^="Follow-Ups:"]').click();
    await page.getByRole("option", { name: /^Execute Approved/ }).click();
    const note = policy.getByText(/Under Full Control, follow-ups up to Follow-Ups Without Approval start on their own\. Past that limit, each waits for your approval\. Change the limit in Campaign Status\./);
    await expect(note).toBeVisible();
    await expect(policy).not.toContainText("Accepted Follow-Ups");
    await note.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await settle(page);
    await page.screenshot({ path: `${prefix}-policy.png` });

    await policy.getByRole("button", { name: "Apply Policy" }).click();
    await expect(policy).toHaveCount(0);
    const control = page.locator(".orchestrator-policy-summary");
    await expect(control).toContainText("Full Control");
    await expect(control).toContainText("Executes Approved Follow-Ups");
    await expectNoFullControlForm(page);
    await shoot(page, control, `${prefix}-launch.png`);
  });
}
