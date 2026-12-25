import { expect, test, type Locator, type Page } from "@playwright/test";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@wollipog/protocol";
import { dialogMotionSettled } from "./dialog-motion.js";
import { expectInlineDisclosureTarget, measureInlineDisclosure, setDisclosureOpen } from "./disclosure-target.js";
import { expectPageNoHorizontalOverflow } from "./layout-invariants.js";
import { choosePageAction } from "./page-actions.js";
import { openProjectActions } from "./session-groups.js";
import { waitForSessionPreview } from "./session-readiness.js";

/**
 * Every §5.5 disclosure with 4px clear above and below its trigger takes `.disclosure.inline`, so a
 * coarse pointer gets a 44px target from a trigger that is still 36px to look (#3594;
 * docs/design-system.md §2.8, §5.5). Each site is opened where it is used and measured closed and
 * open. How to Call is measured in automation-triggers.spec.ts. With `WOLLIPOG_EVIDENCE_DIR` set,
 * each state is also captured as UI evidence.
 */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce", timezoneId: "UTC", locale: "en-US" });

/** The fixtures' own clock, so relative times are the same in every capture. */
const FIXTURE_NOW = new Date(Date.UTC(2026, 9, 16, 12, 0));

interface Site {
  /** The trigger's words, or a name for a trigger that counts. */
  name: string;
  /** Opens the surface and returns the trigger. */
  open: (page: Page) => Promise<Locator>;
}

const summary = (scope: Page | Locator, text: string | RegExp) => scope.locator(".disclosure > summary").filter({ hasText: text });
const settings = (section: string, name: string, query = ""): Site => ({
  name,
  open: async (page) => {
    await page.goto(`/settings-rows-e2e.html?theme=dark&section=${section}${query}`);
    return summary(page, name);
  },
});

const MACHINES = "/machine-management-e2e.html";
const machineList = (page: Page) => page.getByRole("complementary", { name: "Machines" });
async function openMachines(page: Page) {
  await page.goto(MACHINES);
  await expect(machineList(page).getByText("Design Workstation")).toBeVisible();
}
async function openMachine(page: Page) {
  await openMachines(page);
  await machineList(page).locator("button.row.row-2").click();
  await expect(page.getByRole("heading", { name: "Design Workstation", exact: true })).toBeVisible();
}
const scenario = (page: Page, name: Parameters<typeof window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario>[0]) =>
  page.evaluate((value) => window.__WOLLIPOG_MACHINE_E2E__.setAgentAvailabilityScenario(value), name);

async function openCleanInbox(page: Page, url: string) {
  await page.goto(url);
  await page.evaluate(() => localStorage.clear());
  await page.goto(url);
}

const RUN_HISTORY = encodeURIComponent(`/automations/~${Buffer.from("automation-nightly-sweep", "utf16le").toString("base64url")}`);

const sites: Site[] = [
  // Settings: the foot of a group, 8px under its surface.
  settings("behavior", "About Voice Dictation"),
  settings("behavior", "About Artifact Uploads"),
  settings("behavior", "About Agent Questions"),
  settings("storage", "About Archived History Retention"),
  settings("network", "About the Server Name", "&topology=full&tailnet=browser&serverName=admin"),
  settings("orchestrator", "About Isolation"),
  settings("orchestrator", "About UI Evidence Delegation"),
  settings("orchestrator", "About Video Evidence Review", "&video=status"),
  {
    name: "About Integration Isolation",
    open: async (page) => {
      await openCleanInbox(page, "/command-inbox-projects-e2e.html");
      await page.evaluate((version) => {
        window.__WOLLIPOG_PROJECT_INBOX_E2E__.setRunnerProtocolVersion(version);
        window.__WOLLIPOG_PROJECT_INBOX_E2E__.setOrchestratorAgentFixture({
          context: "native", permissionModes: ["default", "acceptEdits", "orchestrator"], driver: "claude-code", controlPlaneRole: true,
        });
      }, PROTOCOL_VERSION);
      await openProjectActions(page, /Alpha/, "Alpha");
      await page.getByRole("menuitem", { name: "New Session Here" }).click();
      const dialog = page.getByRole("dialog", { name: "New Session" });
      const options = dialog.getByRole("button", { name: "Options", exact: true });
      if ((await options.getAttribute("aria-expanded")) !== "true") await options.click();
      await dialog.getByRole("radiogroup", { name: "Role" }).getByRole("radio", { name: /^Orchestrator/ }).click();
      await dialog.getByRole("button", { name: "Customize…" }).click();
      const policy = page.getByRole("dialog", { name: "Orchestrator Policy" });
      await policy.getByRole("tab", { name: /^Permissions/ }).click();
      return summary(policy, "About Integration Isolation");
    },
  },
  {
    name: "About Memory Sharing",
    open: async (page) => {
      await openCleanInbox(page, "/command-inbox-projects-e2e.html");
      await openProjectActions(page, /Alpha/, "Alpha");
      await page.getByRole("menuitem", { name: /Manage Project/ }).click();
      return summary(page.getByRole("region", { name: "Memory Sharing" }), "About Memory Sharing");
    },
  },
  // Dialogs.
  {
    name: "What This Needs",
    open: async (page) => {
      await openMachines(page);
      await choosePageAction(page, "Connect via SSH…", "Add Machine");
      return summary(page.getByRole("dialog", { name: "Connect via SSH" }), "What This Needs");
    },
  },
  {
    name: "What the Machine Needs",
    open: async (page) => {
      await page.route("**/api/onboarding", (route) => route.fulfill({ json: {
        runnerWsUrl: "ws://127.0.0.1:8787/runner", host: "127.0.0.1", port: 8787, lanIps: [], existingRunnerIds: [],
      } }));
      await openMachines(page);
      await choosePageAction(page, "Install Manually…", "Add Machine");
      return summary(page.getByRole("dialog", { name: "Install Manually" }), "What the Machine Needs");
    },
  },
  {
    name: "Manual Setup",
    open: async (page) => {
      await page.goto("/people-devices-e2e.html?reach=lan");
      await page.getByRole("button", { name: /^Pair Device/ }).click();
      const dialog = page.getByRole("dialog", { name: "Pair Device" });
      await dialog.getByRole("button", { name: "Continue" }).click();
      await dialog.getByRole("textbox", { name: "Device Name" }).fill("Pat's Tablet");
      await dialog.getByRole("button", { name: "Create Pairing Link" }).click();
      await expect(dialog.getByRole("button", { name: "Done" })).toBeVisible();
      return summary(dialog, "Manual Setup");
    },
  },
  {
    name: "Where Do I Find the Link?",
    open: async (page) => {
      await page.goto("/command-inbox-projects-e2e.html?fullShell=1&pairingRequired=1&path=%2Fsettings");
      await page.locator(".notice.page-banner").getByRole("button", { name: /^Pair This Device/ }).click();
      return summary(page.getByRole("dialog", { name: "Pair This Device" }), "Where Do I Find the Link?");
    },
  },
  {
    name: "What Carries Over",
    open: async (page) => {
      await openCleanInbox(page, "/command-inbox-projects-e2e.html?scenario=conversation-handoff&machineName=Studio%20Mac");
      await page.getByRole("button", { name: /Alpha Session/ }).click();
      await waitForSessionPreview(page);
      const expand = page.getByRole("button", { name: "Open Session", exact: true });
      if (await expand.isVisible()) await expand.click();
      await page.locator(".tl-turn-footer").getByRole("button", { name: "More Turn Actions" }).click();
      await page.getByRole("menuitem", { name: "Hand Off After This Turn…" }).click();
      return summary(page.getByRole("dialog"), "What Carries Over");
    },
  },
  {
    name: "Show Technical Details",
    open: async (page) => {
      await page.goto(`/automations-e2e.html?theme=dark&route=${RUN_HISTORY}&run-history`);
      await page.locator('table.automation-runs .actions-cell button[aria-haspopup="menu"]').first().click();
      await page.getByRole("menuitem", { name: "Run Details…" }).click();
      return summary(page.locator('[role="dialog"].automation-run-details'), "Show Technical Details");
    },
  },
  {
    name: "Release Details",
    open: async (page) => {
      await openMachine(page);
      await scenario(page, "multiple-installations");
      await page.locator(".machine-agent-list").getByRole("button", { name: /^Codex/ }).first().click();
      return summary(page.getByRole("dialog"), "Release Details");
    },
  },
  // Pages.
  {
    name: "Managed Externally",
    open: async (page) => {
      await openMachine(page);
      await scenario(page, "target-installations");
      return summary(page, "Alpha Image · Managed Externally");
    },
  },
  {
    name: "Skills on This Machine",
    open: async (page) => { await openMachine(page); return summary(page, "Skills on This Machine"); },
  },
  {
    name: "Sources Unavailable",
    open: async (page) => {
      await page.goto("/usage-view-e2e.html?tab=subscriptions&subscriptions=1");
      return summary(page, "3 Sources Unavailable");
    },
  },
  {
    name: "On 3 Machines",
    open: async (page) => {
      await page.goto("/usage-view-e2e.html?tab=subscriptions&subscriptions=1&sharedSubscription=1");
      return page.locator(".subscription-plan-machines > summary");
    },
  },
  {
    name: "Token Breakdown",
    open: async (page) => {
      await page.goto("/session-usage-e2e.html?width=390&height=800&driver=claude-code");
      await page.locator(".composer-idle-preview").click();
      await page.getByRole("button", { name: /^Model Settings/ }).click();
      await page.getByRole("dialog", { name: "Model Settings" }).getByRole("button", { name: "Session Cost" }).click();
      return summary(page, "Token Breakdown");
    },
  },
  // Request cards.
  {
    name: "Evidence Show Details",
    open: async (page) => {
      await page.goto("/request-surfaces-e2e.html?scenario=evidence&items=6");
      return page.locator(".ev-foot > .disclosure > summary");
    },
  },
  {
    name: "Request Details",
    open: async (page) => {
      await page.goto("/request-surfaces-e2e.html?scenario=temporary-branch");
      return summary(page, "Request Details");
    },
  },
  {
    name: "Sign-In Request Details",
    open: async (page) => {
      await page.goto("/authentication-recovery-e2e.html?width=390&height=844");
      return summary(page.locator(".request-dock"), "Request Details");
    },
  },
  {
    name: "Task Handoff",
    open: async (page) => {
      await page.goto("/request-surfaces-e2e.html?scenario=location-switch&unavailable=1");
      return summary(page, "Task Handoff");
    },
  },
  // A button trigger with a line of its own.
  {
    name: "Show Earlier Versions",
    open: async (page) => {
      await page.goto("/plan-diffs-e2e.html");
      await page.locator(".tl-work > .disclosure-trigger").first().click();
      return page.locator(".tl-plan-history > .disclosure-trigger").first();
    },
  },
  {
    name: "Findings",
    open: async (page) => { await page.goto("/review-runs-e2e.html"); return page.getByRole("button", { name: /^Findings/ }); },
  },
  {
    name: "Cross-Model Reviews",
    open: async (page) => { await page.goto("/review-runs-e2e.html"); return page.getByRole("button", { name: /^Cross-Model Reviews/ }); },
  },
  {
    name: "Settled Finding",
    open: async (page) => {
      await page.goto("/diff-sections-e2e.html?findings=1&seed=1");
      return page.locator(".dfinding.is-settled .dfinding-toggle").first();
    },
  },
  {
    name: "Agents Can't Receive Managed Skills",
    open: async (page) => {
      const path = `/skills/~${Buffer.from("skill-n6", "utf16le").toString("base64url")}`;
      await page.goto(`/command-inbox-projects-e2e.html?fullShell=1&history=1&skills=notices&deployment=1&path=${encodeURIComponent(path)}`);
      return page.getByRole("button", { name: "6 Agents Can't Receive Managed Skills", exact: true });
    },
  },
];

async function capture(page: Page, name: string) {
  const evidenceDir = process.env.WOLLIPOG_EVIDENCE_DIR;
  if (!evidenceDir) return;
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(evidenceDir, `${name}.png`) });
}

async function check(page: Page, site: Site) {
  await page.clock.setFixedTime(FIXTURE_NOW);
  const trigger = await site.open(page);
  await expect(trigger).toBeVisible();
  await dialogMotionSettled(page);
  await expectInlineDisclosureTarget(trigger, site.name);
  await expectPageNoHorizontalOverflow(page);
  const { width, height } = page.viewportSize()!;
  const slug = site.name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replace(/-$/, "");
  for (const open of [false, true]) {
    await setDisclosureOpen(trigger, open);
    await capture(page, `${slug}-${width}x${height}-coarse-${open ? "open" : "closed"}-target44csspx`);
  }
}

for (const site of sites) {
  test(`${site.name} is a 44px target that covers no neighbour, closed and open`, async ({ page }) => check(page, site));
}

test.describe("at 320×640", () => {
  test.use({ viewport: { width: 320, height: 640 } });

  // The longest labels: Settings', and the one in a table cell.
  for (const site of sites.filter(({ name }) => ["About Archived History Retention", "Agents Can't Receive Managed Skills"].includes(name))) {
    test(`${site.name} is a 44px target that covers no neighbour, closed and open`, async ({ page }) => check(page, site));
  }

  // Its cell lets the borrowed 4px out, but still cuts a label too wide for the table (#5463 review).
  test("with a larger browser font, the managed skills row does not scroll its table sideways", async ({ page }) => {
    await page.clock.setFixedTime(FIXTURE_NOW);
    const trigger = await sites.find(({ name }) => name === "Agents Can't Receive Managed Skills")!.open(page);
    await page.evaluate(() => { document.documentElement.style.fontSize = "24px"; });
    const widths = await trigger.evaluate((element) => {
      const wrap = element.closest(".table-wrap")!;
      return {
        // The label must really be too wide, or this proves nothing.
        tooWide: element.scrollWidth > wrap.clientWidth || element.getBoundingClientRect().right > wrap.getBoundingClientRect().right,
        sideways: wrap.scrollWidth - wrap.clientWidth,
      };
    });
    expect(widths).toEqual({ tooWide: true, sideways: 0 });
    expect((await measureInlineDisclosure(trigger)).target).toBeGreaterThanOrEqual(44);
  });
});
