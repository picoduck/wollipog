import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, PROTOCOL_VERSION } from "@wollipog/protocol";
import type {
  CampaignLaunchPreflight,
  OrchestratorCampaignBehaviorView,
  UpdateOrchestratorCampaignBehaviorRequest,
  OrchestratorCampaignProjection,
  OrchestratorCampaignPolicy,
  ParentControlDecisionPolicy,
  ParentControlMode,
  SessionView,
  WorkflowDecisionAuthority,
} from "@wollipog/protocol";
import { api, ApiError, createApiClient, type ApiClient } from "../api.js";
import { API_REQUEST_DEADLINE_MS, createBrowserApiTransport } from "../api-transport.js";
import { ApiProvider } from "../api-context.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { withScopedClockOverrides } from "./test-clock-overrides.js";
import { fireDomEvent } from "./test-dom-events.js";
import {
  ORCHESTRATOR_CONTROLS_CONFLICT,
  ORCHESTRATOR_CONTROLS_RELOAD_TIMEOUT_MS,
  OrchestratorControlsDialog,
  WORKFLOW_DECISION_LABELS,
  childSessionRequestsNote,
  orchestratorControlsSummary,
  workflowDecisionsNote,
  workflowDecisionsSummary,
} from "./OrchestratorControlsDialog.js";

/**
 * #2192: an Orchestrator's Child Session Requests choice and its five workflow gates live in a
 * close-only dialog. Each change saves at once, with a "Saved" check, against the current policy
 * revision; a failure is a danger notice inside the dialog, and the stored value comes back.
 */

const domWindow = new Window({ url: "http://localhost/" });
Object.defineProperty(domWindow, "matchMedia", {
  configurable: true,
  value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
});
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  HTMLElement: domWindow.HTMLElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  HTMLInputElement: domWindow.HTMLInputElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  // Campaign Behavior's edit form uses the shared Select, which positions its menu on a frame.
  requestAnimationFrame: domWindow.requestAnimationFrame.bind(domWindow),
  cancelAnimationFrame: domWindow.cancelAnimationFrame.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const HUMAN_ONLY: ParentControlDecisionPolicy = {
  implementation_question: "human",
  pr_merge: "human",
  merged_branch_deletion: "human",
  follow_up_issue_publication: "human",
  ui_evidence_approval: "human",
  review_round_extension: "human",
};

const POLICY: OrchestratorCampaignPolicy = {
  version: 1,
  behavior: {
    childHarness: { agentId: "claude", driver: "claude-code", context: { kind: "native" } },
    childModel: "claude-opus-5",
    childEffort: "high",
    maximumConcurrentChildren: 6,
    followUps: "recommend_only",
    completion: "retain",
  },
  delegation: { parentControl: "off", decisions: { ...HUMAN_ONLY } },
  sources: {
    behavior: {
      childHarness: "user_default",
      childModel: "session_override",
      childEffort: "user_default",
      maximumConcurrentChildren: "user_default",
      followUps: "system_default",
      completion: "system_default",
    },
    delegation: {
      parentControl: "active_campaign",
      decisions: {
        implementation_question: "legacy_session",
        pr_merge: "legacy_session",
        merged_branch_deletion: "legacy_session",
        follow_up_issue_publication: "legacy_session",
        ui_evidence_approval: "legacy_session",
        review_round_extension: "legacy_session",
      },
    },
  },
} as OrchestratorCampaignPolicy;

const CAMPAIGN = {
  status: "waiting_human",
  policyRevision: 3,
  decisionOwners: { ...HUMAN_ONLY },
  limits: { maximumConcurrentChildren: 6, occupied: 2, remaining: 4, costBudgetUsd: null, maxToolCalls: null },
  uiEvidenceReview: { status: "unavailable", effectiveOwner: "human", reasonCode: "harness_unsupported", reason: "No image reader." },
  children: { total: 3, active: 2, waitingHuman: 1, blocked: 0, verified: 0, cleanupPending: 0 },
  pendingDecisions: { human: 1, orchestrator: 0 },
  followUps: { unique: 2, duplicates: 1 },
} as OrchestratorCampaignProjection;

function orchestrator(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: "orch",
    role: "orchestrator",
    permissionMode: "orchestrator",
    driver: "claude-code",
    parentControl: "off",
    parentControlPolicy: { revision: 3, decisions: { ...HUMAN_ONLY, implementation_question: "orchestrator", follow_up_issue_publication: "orchestrator" } },
    orchestratorPolicy: POLICY,
    orchestratorCampaign: CAMPAIGN,
    ...overrides,
  } as unknown as SessionView;
}

interface Harness {
  dialog: () => HTMLElement;
  rerender: (session: SessionView) => Promise<void>;
  changed: SessionView[];
  closed: () => number;
  /** Unmounts the dialog, as closing it does. */
  unmount: () => Promise<void>;
}

const unmounts = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const unmount of [...unmounts]) await unmount();
});
// After the unmounts above, so React removes its portals before the body is cleared.
installDomTestCleanup(domWindow);

async function open(
  session: SessionView,
  client: Partial<ApiClient>,
  refusal: string | null = null,
  { strict = false, modelLabel }: { strict?: boolean; modelLabel?: (modelId: string) => string } = {},
): Promise<Harness> {
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  const changed: SessionView[] = [];
  let closed = 0;
  const merged = { ...api, ...client } as ApiClient;
  let alive = true;
  const render = (current: SessionView): void => {
    if (!alive) return;
    const dialog = (
      <ApiProvider client={merged}>
        <OrchestratorControlsDialog
          session={current}
          refusal={refusal}
          modelLabel={modelLabel}
          onClose={() => { closed += 1; }}
          // The store's part: the session the dialog is given follows what it reports.
          onSessionChanged={(next) => { changed.push(next); render(next); }}
        />
      </ApiProvider>
    );
    // The app renders under StrictMode, whose mount runs every effect's setup, cleanup and setup.
    root.render(strict ? <React.StrictMode>{dialog}</React.StrictMode> : dialog);
  };
  await act(async () => render(session));
  const unmount = async () => {
    if (!unmounts.delete(unmount)) return;
    alive = false;
    await act(async () => root.unmount());
    container.remove();
  };
  unmounts.add(unmount);
  return {
    dialog: () => {
      const node = domWindow.document.querySelector('[role="dialog"]') as unknown as HTMLElement | null;
      assert.ok(node, "the dialog is open");
      return node;
    },
    rerender: (next) => act(async () => render(next)),
    changed,
    closed: () => closed,
    unmount,
  };
}

const flush = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });

function fullCampaign(): SessionView {
  return orchestrator({ orchestratorPolicy: { ...POLICY, control: { mode: "full_control", boundary: {
    version: 1, revision: 3, issueScopeRevision: 1, repository: "owner/repo", objective: "Deliver #12",
    authorizedByUserId: "fixture-human", authorizedAt: 1, operations: ["pr_merge"], delegatablePolicyIds: [],
  } } } });
}

test("explicit Full Control revocation uses the current revision and preserves campaign selections", async () => {
  const initial = fullCampaign();
  const writes: unknown[] = [];
  const fresh = { ...initial, orchestratorPolicy: { ...initial.orchestratorPolicy!, control: { mode: "custom" as const } },
    parentControlPolicy: { ...initial.parentControlPolicy!, revision: 4 } };
  const preflights: unknown[] = [];
  const harness = await open(initial, {
    revokeCampaignControl: async (...args) => { writes.push(args); return fresh; },
    fullControlEnablePreflight: async (...args) => { preflights.push(args); return { preflight: enablePreflight(false), expectedRevision: 4 }; },
  });
  await act(async () => [...harness.dialog().querySelectorAll<HTMLButtonElement>("button")]
    .find((node) => node.textContent?.trim() === "Revoke Full Control")!.click());
  assert.deepEqual(writes, [["orch", 3]]);
  assert.equal(harness.changed[0]!.parentControlPolicy!.revision, 4);
  assert.deepEqual(harness.changed[0]!.orchestratorPolicy!.behavior, initial.orchestratorPolicy!.behavior);
  assert.deepEqual(harness.changed[0]!.orchestratorPolicy!.execution, initial.orchestratorPolicy!.execution);
  assert.match(harness.dialog().textContent ?? "", /Effective Mode: Custom/);
  // The choice follows the revoked root: Custom, with no enable action or check offered back.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  assert.equal(harness.dialog().querySelector<HTMLInputElement>('[data-control-mode="custom"]')!.checked, true);
  assertNoDomNode(harness.dialog().querySelector('section[aria-label="Enable Full Control"]'));
  assert.deepEqual(footerButtons(harness.dialog()), ["Done"]);
  assert.deepEqual(preflights, []);
});

test("a conflicting Full Control revocation reloads without replay and descendants cannot revoke", async () => {
  const initial = fullCampaign();
  let writes = 0;
  const fresh = { ...initial, parentControlPolicy: { ...initial.parentControlPolicy!, revision: 4 } };
  const harness = await open(initial, {
    revokeCampaignControl: async () => { writes++; throw new ApiError("campaign authority revision changed", 409); },
    session: async () => ({ session: fresh }),
  });
  const revoke = () => [...harness.dialog().querySelectorAll<HTMLButtonElement>("button")]
    .find((node) => node.textContent?.trim() === "Revoke Full Control")!;
  await act(async () => revoke().click());
  assert.equal(writes, 1);
  assert.equal(harness.changed[0]!.parentControlPolicy!.revision, 4);
  assert.match(harness.dialog().textContent ?? "", /These controls changed elsewhere/);
  await harness.rerender({ ...fresh, parentSessionId: "root", orchestratorCampaign: { ...CAMPAIGN, control: initial.orchestratorPolicy!.control!, policyRevision: 4 } });
  assert.equal(revoke().disabled, true);
  assert.match(harness.dialog().textContent ?? "", /Change control on the root campaign/);
});

test("a descendant displays the current root mode after revoke and does not treat its copied mode as effective", async () => {
  const initial = fullCampaign();
  const harness = await open({ ...initial, parentSessionId: "root",
    orchestratorCampaign: { ...CAMPAIGN, control: { mode: "custom" }, policyRevision: 4 } }, {});
  assert.match(harness.dialog().textContent ?? "", /Effective Mode: Custom/);
  assertNoDomNode(harness.dialog().querySelector('[data-control-mode]'), "a descendant cannot enable Full Control");
  assert.equal([...harness.dialog().querySelectorAll<HTMLButtonElement>("button")].some((button) => button.textContent?.trim() === "Revoke Full Control"), false);
  await harness.unmount();
  const legacy = await open({ ...initial, id: "legacy-nested", parentSessionId: "root", orchestratorCampaign: undefined }, {});
  assert.match(legacy.dialog().textContent ?? "", /Effective Mode: Current Root State Not Reported/);
});

/** A server preflight in the shape the enable route returns. Not ready means a genuine impossibility. */
function enablePreflight(ready: boolean): CampaignLaunchPreflight {
  const verified = (id: CampaignLaunchPreflight["capabilities"][number]["id"], capability: string) => ({ id, capability, state: "verified" as const, mandatory: true, reason: `${capability} is verified.` });
  const blocker = "The runner could not verify this campaign's repository; check that the runner is online and the origin is github.com.";
  return { ready, digest: (ready ? "b" : "a").repeat(64), inspectionCancellation: "supported",
    summary: { repository: ready ? "owner/repo" : null, issueNumbers: [12], objective: "Deliver #12",
      root: { agentId: "claude", driver: "claude-code", model: "claude-opus-5-5", effort: null, isolation: { mode: "provider", network: "inherit" },
        strictProjectIsolation: false, integrationIsolation: false, completion: "retain" },
      budget: { costUsd: null, toolCalls: null, concurrency: 4, acceptedFollowUps: 0, source: "unset", reviewIncluded: false },
      review: { controlled: false, statement: "The regular cross-model review workflow, because controlled review is unavailable." },
      followUps: { policy: "recommend_only", relatedFollowUps: false, maxIssues: 1, closureReasons: ["completed"] },
      evidence: { statement: "The Orchestrator reviews screenshots.",
        destination: { kind: "private_session_artifacts", configurationId: "session_artifacts:org", disclosureRevision: 1 }, provider: null, envelope: false },
      humanRequired: [],
      blockers: ready ? [] : [{ capability: "Repository and Issue Scope", reason: blocker }] },
    capabilities: [ready ? verified("repository_scope", "Repository and Issue Scope")
      : { id: "repository_scope", capability: "Repository and Issue Scope", state: "unsupported", mandatory: true, reason: blocker },
      verified("authority_contract", "Full Control Authority")],
    advanced: { proposal: null, plan: {} as never, humanRequiredRequests: [] } };
}

const footerButtons = (dialog: HTMLElement) => [...dialog.querySelectorAll<HTMLButtonElement>(".modal-foot button")].map((button) => button.textContent);

/** Enabling adds nothing to fill in or review (#2940): no summary, limits, readiness or Advanced. */
function assertNoEnableForm(dialog: HTMLElement): void {
  const text = dialog.textContent ?? "";
  for (const copy of [/Ready to Enable/, /Can't Enable Yet/, /Campaign Limits/, /Advanced/, /No Limit/, /Checking Full Control Readiness/]) {
    assert.doesNotMatch(text, copy);
  }
  assertNoDomNode(dialog.querySelector('section[aria-label="Enable Full Control"]'));
  assertNoDomNode(dialog.querySelector("fieldset"));
}

test("choosing Full Control on a live campaign shows no form, and Enable Full Control is the one action", async () => {
  const preflights: unknown[] = [];
  const enables: unknown[] = [];
  const harness = await open(orchestrator(), {
    fullControlEnablePreflight: async (id, body) => { preflights.push([id, body]); return { preflight: enablePreflight(true), expectedRevision: 2 }; },
    enableFullControl: async (...args) => { enables.push(args); return fullCampaign(); },
  });
  const dialog = harness.dialog();
  assert.deepEqual(footerButtons(dialog), ["Done"]);
  await act(async () => dialog.querySelector<HTMLInputElement>('[data-control-mode="full_control"]')!.click());
  assert.match(dialog.textContent ?? "", /The Orchestrator runs this campaign end to end\./);
  assertNoEnableForm(dialog);
  assert.deepEqual(preflights, [], "nothing is checked or shown before the action");
  assert.deepEqual(footerButtons(dialog), ["Done", "Enable Full Control"]);
  const enable = dialog.querySelector<HTMLButtonElement>(".modal-foot .btn.primary")!;
  assert.equal(enable.disabled, false);
  await act(async () => enable.click());
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(preflights, [["orch", {}]]);
  assert.deepEqual(enables, [["orch", { expectedRevision: 2, preflightDigest: "b".repeat(64) }]]);
  assert.equal(harness.changed.at(-1)!.orchestratorPolicy!.control!.mode, "full_control");
  assert.match(dialog.textContent ?? "", /Effective Mode: Full Control/);
  assert.deepEqual(footerButtons(dialog), ["Done"], "an enabled campaign has nothing left to enable");
  assert.ok([...dialog.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Revoke Full Control"));
});

test("enabling shows a Location left out for its runner's version before anything changes, and Enable again proceeds (#4319)", async () => {
  const reason = "The Location's runner can't perform this campaign's gates. Update and restart it to protocol version 327 or newer.";
  const enables: unknown[] = [];
  const base = enablePreflight(true);
  const harness = await open(orchestrator(), {
    fullControlEnablePreflight: async () => ({ preflight: { ...base, summary: { ...base.summary, excludedLocations: [{ locationId: "l", name: "Old Mac", failure: "runner_below_gates", reason, repository: "owner/old" }] } }, expectedRevision: 2 }),
    enableFullControl: async (...args) => { enables.push(args); return fullCampaign(); },
  });
  const dialog = harness.dialog();
  await act(async () => dialog.querySelector<HTMLInputElement>('[data-control-mode="full_control"]')!.click());
  assertNoDomNode(dialog.querySelector('ul[aria-label="Excluded Locations"]'), "nothing is checked before the action");
  await act(async () => dialog.querySelector<HTMLButtonElement>(".modal-foot .btn.primary")!.click());
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(enables, [], "nothing is authorized yet");
  assert.equal(harness.changed.length, 0);
  assert.equal(dialog.querySelector('ul[aria-label="Excluded Locations"]')!.textContent, `Old Macowner/old${reason}`);
  assert.equal(dialog.querySelectorAll('[role="alert"]').length, 0, "it isn't a failure");
  await act(async () => dialog.querySelector<HTMLButtonElement>(".modal-foot .btn.primary")!.click());
  await act(async () => { await Promise.resolve(); });
  assert.equal(enables.length, 1);
  assert.match(dialog.textContent ?? "", /Effective Mode: Full Control/);
});

test("a genuine impossibility on a live campaign is one inline error, and nothing changes", async () => {
  const enables: unknown[] = [];
  const harness = await open(orchestrator(), {
    fullControlEnablePreflight: async () => ({ preflight: enablePreflight(false), expectedRevision: 2 }),
    enableFullControl: async (...args) => { enables.push(args); return fullCampaign(); },
  });
  const dialog = harness.dialog();
  await act(async () => dialog.querySelector<HTMLInputElement>('[data-control-mode="full_control"]')!.click());
  await act(async () => dialog.querySelector<HTMLButtonElement>(".modal-foot .btn.primary")!.click());
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(enables, []);
  assert.deepEqual(harness.changed, []);
  const alerts = [...dialog.querySelectorAll<HTMLElement>('[role="alert"]')];
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.textContent ?? "", /Couldn't Enable Full Control/);
  assert.match(alerts[0]!.textContent ?? "", /could not verify this campaign's repository; check that the runner is online/);
  assertNoEnableForm(dialog);
  assert.match(dialog.textContent ?? "", /Effective Mode: Custom/);
  await act(async () => dialog.querySelector<HTMLInputElement>('[data-control-mode="custom"]')!.click());
  assert.deepEqual(footerButtons(dialog), ["Done"], "Custom has no enable action");
  assert.equal(dialog.querySelectorAll('[role="alert"]').length, 0, "and no stale error");
});

test("a refused enable from the server reads as its own reason", async () => {
  const harness = await open(orchestrator(), {
    fullControlEnablePreflight: async () => ({ preflight: enablePreflight(true), expectedRevision: 2 }),
    enableFullControl: async () => { throw new ApiError("Full Control cannot be enabled: Campaign usage contains unpriced records.", 409); },
  });
  const dialog = harness.dialog();
  await act(async () => dialog.querySelector<HTMLInputElement>('[data-control-mode="full_control"]')!.click());
  await act(async () => dialog.querySelector<HTMLButtonElement>(".modal-foot .btn.primary")!.click());
  await act(async () => { await Promise.resolve(); });
  const alert = dialog.querySelector<HTMLElement>('[role="alert"]')!;
  assert.match(alert.textContent ?? "", /Couldn't Enable Full ControlCampaign usage contains unpriced records\./);
  assert.deepEqual(harness.changed, []);
});

function gate(dialog: HTMLElement, label: string): HTMLElement {
  const group = dialog.querySelector<HTMLElement>(`[role="radiogroup"][aria-label="${label}"]`);
  assert.ok(group, `${label} has its own segmented control`);
  return group;
}

function option(group: HTMLElement, name: string): HTMLElement {
  const found = [...group.querySelectorAll<HTMLElement>('[role="radio"]')].find((node) => node.textContent === name);
  assert.ok(found, `${name} is an option`);
  return found;
}

function sectionTitles(dialog: HTMLElement): string[] {
  return [...dialog.querySelectorAll(".section-title")].map((node) => node.textContent ?? "");
}

/** A Full Control root as the server projects it: only PR merge is inside the boundary, so the
 * effective owners differ from the saved Custom choices (which delegate two other gates). */
function fullControlProjection(): SessionView {
  const base = fullCampaign();
  return { ...base, parentControl: "questions_and_approvals",
    orchestratorCampaign: { ...CAMPAIGN, control: base.orchestratorPolicy!.control, policyRevision: 3,
      decisionOwners: { ...HUMAN_ONLY, pr_merge: "orchestrator" }, fullControlHumanRequired: [],
      recovery: { unattendedReady: true, automation: { state: "available" }, automatic: 0, waitingHuman: 0, blocked: 0, records: [], truncated: false } } } as SessionView;
}

/** The line a Full Control campaign in effect shows here (#2940): this boundary leaves every decision
 * but PR merge to the person, so it never reads as running end to end. */
const NARROWED_LINE = "The Orchestrator runs this campaign end to end, except the decisions Campaign Status lists under Human Required.";

/** The Custom-only surfaces: none of them has an effect under a Full Control boundary (#2940).
 * Campaign Behavior does: it governs every child Full Control creates, so it stays while Full
 * Control is in effect (#3580), though not while Full Control is only being chosen. */
const CUSTOM_ONLY_SECTIONS = ["Child Session Requests", "Workflow Decisions", "Human Required", "Evidence the Orchestrator Can't Inspect"];
function assertOnlyFullControl(dialog: HTMLElement, { inEffect }: { inEffect: boolean }): void {
  assert.deepEqual(sectionTitles(dialog), inEffect ? ["Orchestrator Control", "Campaign Behavior"] : ["Orchestrator Control"]);
  for (const title of CUSTOM_ONLY_SECTIONS) assert.equal(sectionTitles(dialog).includes(title), false, `${title} is hidden`);
  assertNoDomNode(dialog.querySelector('[role="radiogroup"][aria-label="PR Merge Approval"]'));
  assertNoDomNode(dialog.querySelector('[role="radiogroup"][aria-label="Review Round Extensions"]'));
  assertNoDomNode(dialog.querySelector(".orchestrator-gate-helper"), "no evidence or retention disclosure");
  // Chosen, the option describes the mode; in effect, the line states this campaign's readiness.
  assert.ok((dialog.textContent ?? "").includes(inEffect ? NARROWED_LINE : "The Orchestrator runs this campaign end to end."));
}

test("under Full Control the dialog's line claims end to end only when the server's facts prove it (#2940)", async () => {
  const owners = Object.fromEntries(Object.keys(HUMAN_ONLY).map((category) => [category, "orchestrator"])) as unknown as ParentControlDecisionPolicy;
  const base = fullControlProjection();
  const every = { ...base.orchestratorCampaign!.control!, boundary: { ...(base.orchestratorCampaign!.control as { boundary: object }).boundary,
    operations: ["implementation_question", "pr_merge", "merged_branch_deletion", "follow_up_issue_publication", "ui_evidence_approval",
      "issue_closure", "campaign_issue_scope", "ci_rerun", "question", "tool_approval", "policy_ask"],
    issueAuthority: { epics: [12], relatedFollowUps: true, maxIssues: 3, closureReasons: ["completed"] } } };
  const lineOf = async (campaign: Partial<OrchestratorCampaignProjection>) => {
    const harness = await open({ ...base, orchestratorCampaign: { ...base.orchestratorCampaign!, control: every, decisionOwners: owners,
      uiEvidenceReview: { status: "available", effectiveOwner: "orchestrator" },
      recovery: { unattendedReady: true, automation: { state: "available" }, automatic: 0, waitingHuman: 0, blocked: 0, records: [], truncated: false },
      ...campaign } } as SessionView, {});
    // The Orchestrator Control section's notes: its effective mode, then its line.
    const notes = [...harness.dialog().querySelector("section")!.querySelectorAll("p.section-note")].map((node) => node.textContent);
    await harness.unmount();
    assert.equal(notes[0], "Effective Mode: Full Control.");
    return notes[1];
  };
  assert.equal(await lineOf({}), "The Orchestrator runs this campaign end to end.");
  assert.equal(await lineOf({ fullControlHumanRequired: ["human_required_rules"] }),
    "The Orchestrator runs this campaign end to end, except the decisions Campaign Status lists under Human Required.");
  assert.equal(await lineOf({ fullControlHumanRequired: undefined }),
    "Full Control is in effect, but whether anything still needs you isn't reported here.");
});

test("under Full Control the dialog shows only the mode, its line and Revoke, and the Custom sections return after Revoke", async () => {
  const initial = fullControlProjection();
  const revoked = { ...initial, orchestratorPolicy: { ...initial.orchestratorPolicy!, control: { mode: "custom" as const } },
    orchestratorCampaign: { ...initial.orchestratorCampaign!, control: { mode: "custom" as const }, policyRevision: 4 },
    parentControlPolicy: { ...initial.parentControlPolicy!, revision: 4 } } as SessionView;
  const harness = await open(initial, { revokeCampaignControl: async () => revoked });
  const dialog = harness.dialog();
  assert.match(dialog.textContent ?? "", /Effective Mode: Full Control/);
  assertOnlyFullControl(dialog, { inEffect: true });
  assert.deepEqual(footerButtons(dialog), ["Done"]);
  await act(async () => [...dialog.querySelectorAll<HTMLButtonElement>("button")]
    .find((node) => node.textContent?.trim() === "Revoke Full Control")!.click());
  assert.match(dialog.textContent ?? "", /Effective Mode: Custom/);
  for (const title of ["Child Session Requests", "Workflow Decisions", "Campaign Behavior"]) {
    assert.ok(sectionTitles(dialog).includes(title), `${title} returns under Custom`);
  }
  assert.ok(dialog.querySelector('[role="radiogroup"][aria-label="PR Merge Approval"]'));
});

test("choosing Full Control on a Custom campaign hides the Custom sections until Custom is chosen again", async () => {
  const harness = await open(orchestrator(), {});
  const dialog = harness.dialog();
  assert.ok(sectionTitles(dialog).includes("Workflow Decisions"));
  await act(async () => dialog.querySelector<HTMLInputElement>('[data-control-mode="full_control"]')!.click());
  assertOnlyFullControl(dialog, { inEffect: false });
  assert.match(dialog.textContent ?? "", /Effective Mode: Custom/, "nothing changes until Enable Full Control");
  assert.deepEqual(footerButtons(dialog), ["Done", "Enable Full Control"]);
  await act(async () => dialog.querySelector<HTMLInputElement>('[data-control-mode="custom"]')!.click());
  for (const title of ["Child Session Requests", "Workflow Decisions", "Campaign Behavior"]) assert.ok(sectionTitles(dialog).includes(title));
  assert.ok(dialog.querySelector('[role="radiogroup"][aria-label="Review Round Extensions"]'));
  assert.deepEqual(footerButtons(dialog), ["Done"]);
});

/** A descendant whose root's control the server does not report: its copied policy delegates two
 * gates, while the server's effective owners keep every gate but PR Merge Approval with a person. */
function unknownRootDescendant(campaign: OrchestratorCampaignProjection | null = { ...CAMPAIGN, decisionOwners: { ...HUMAN_ONLY, pr_merge: "orchestrator" } }): SessionView {
  return { ...fullCampaign(), id: "nested", parentSessionId: "root", parentControl: "questions_and_approvals", orchestratorCampaign: campaign ?? undefined } as SessionView;
}

test("a descendant whose root control is unknown shows the effective owners read-only and offers nothing editable", async () => {
  const writes: unknown[] = [];
  const harness = await open(unknownRootDescendant(), {
    setParentControl: async (...args) => { writes.push(args); return unknownRootDescendant(); },
    setParentControlPolicy: async (...args) => { writes.push(args); return unknownRootDescendant(); },
  });
  const dialog = harness.dialog();
  const text = dialog.textContent ?? "";
  assert.match(text, /Effective Mode: Current Root State Not Reported/);
  assertNoDomNode(dialog.querySelector('[role="radiogroup"]'), "no Child Session Requests rows and no gate is editable");
  assertNoDomNode(dialog.querySelector("input"), "nothing in the dialog takes input");
  assert.deepEqual(sectionTitles(dialog), ["Orchestrator Control", "Child Session Requests", "Workflow Decisions", "Campaign Behavior"]);
  assert.match(text, /The root campaign's control isn't reported\. Who answers these isn't known here, so they can't be changed until it is\./);
  assert.match(text, /These are the owners Wollipog applies, and they can't be changed here until it is\./);
  const fact = (term: string) => [...dialog.querySelectorAll("dt")].find((node) => node.textContent === term)?.nextElementSibling?.textContent;
  assert.equal(fact("PR Merge Approval"), "Orchestrator", "the server's effective owner, not the copied Human choice");
  assert.equal(fact("Implementation Questions"), "HumanSet by the root campaign.", "a copied Orchestrator choice is not shown as current");
  assert.equal(fact("UI Evidence Approval"), "HumanNo image reader.", "the evidence fallback keeps the server's reason");
  assert.deepEqual(writes, []);
  await harness.unmount();

  // No projection at all: nothing is reported, so nothing is guessed either.
  const bare = await open(unknownRootDescendant(null), {});
  const bareFact = (term: string) => [...bare.dialog().querySelectorAll("dt")].find((node) => node.textContent === term)?.nextElementSibling?.textContent;
  for (const label of Object.values(WORKFLOW_DECISION_LABELS)) assert.equal(bareFact(label), "Not Reported", label);
  assertNoDomNode(bare.dialog().querySelector('[role="radiogroup"]'));
});

test("a descendant with a reported Custom root keeps its editable gates", async () => {
  const harness = await open({ ...unknownRootDescendant(), orchestratorCampaign: { ...CAMPAIGN, control: { mode: "custom" }, policyRevision: 3 } } as SessionView, {});
  assert.ok(harness.dialog().querySelector('[role="radiogroup"][aria-label="Child Session Requests"]'));
  gate(harness.dialog(), "PR Merge Approval");
});

test("the summaries count the gates that stay with a person", () => {
  assert.equal(workflowDecisionsSummary(HUMAN_ONLY), "6 of 6 decisions stay with a person.");
  assert.equal(
    workflowDecisionsSummary({ ...HUMAN_ONLY, pr_merge: "orchestrator", implementation_question: "orchestrator" }),
    "4 of 6 decisions stay with a person.",
  );
  assert.equal(
    workflowDecisionsSummary({
      implementation_question: "orchestrator", pr_merge: "orchestrator", merged_branch_deletion: "orchestrator",
      follow_up_issue_publication: "orchestrator", ui_evidence_approval: "human", review_round_extension: "orchestrator",
    }),
    "1 of 6 decisions stays with a person.",
  );
  assert.equal(orchestratorControlsSummary({ parentControl: "questions", parentControlPolicy: undefined }),
    "Child session requests: Questions.", "a control plane without typed gates summarizes the one choice it has");
  // Under Full Control the summaries describe the effective owners, never the inactive Custom choices.
  const full = fullControlProjection();
  assert.equal(orchestratorControlsSummary(full), "Full Control: 5 of 6 decisions stay with a person.");
  assert.equal(childSessionRequestsNote(full), "Full Control");
  assert.equal(orchestratorControlsSummary({ ...full, orchestratorCampaign: undefined }), "Full Control.");
  // Under Custom the summaries count the effective owners too: the saved choices delegate two gates,
  // but the server reports one of them routed to a person.
  const custom = orchestrator({ orchestratorCampaign: { ...CAMPAIGN, decisionOwners: { ...HUMAN_ONLY, implementation_question: "orchestrator" } } });
  assert.equal(workflowDecisionsNote(custom), "5 of 6 decisions stay with a person.");
  assert.equal(workflowDecisionsNote({ ...custom, orchestratorCampaign: undefined }), "4 of 6 decisions stay with a person.",
    "without a projection the saved choices are all there is");
  // An unknown root: the effective owners when reported, and never the descendant's copied choices.
  assert.equal(workflowDecisionsNote(unknownRootDescendant()), "5 of 6 decisions stay with a person.");
  assert.equal(childSessionRequestsNote(unknownRootDescendant()), "Not Reported");
  assert.equal(workflowDecisionsNote(unknownRootDescendant(null)), "The root campaign's control isn't reported.");
  assert.equal(orchestratorControlsSummary({ ...unknownRootDescendant(null), parentControlPolicy: undefined }),
    "Child session requests: Not Reported.");
});

test("the dialog has three titled sections, the campaign's facts and a close-only footer", async () => {
  const harness = await open(orchestrator(), {});
  const dialog = harness.dialog();
  assert.equal(dialog.querySelector(".modal-title, h2")?.textContent, "Orchestrator Controls");
  assert.deepEqual(sectionTitles(dialog), ["Orchestrator Control", "Child Session Requests", "Workflow Decisions", "Campaign Behavior"]);

  const requests = dialog.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Child Session Requests"]');
  assert.ok(requests);
  assert.match(requests.textContent ?? "", /Human.*Keep descendant requests with a person\./);
  assert.match(requests.textContent ?? "", /Questions.*Delegate non-secret descendant questions\./);
  assert.match(requests.textContent ?? "", /Questions and Approvals.*Also delegate eligible one-time approvals\./);
  assert.equal(requests.querySelector<HTMLInputElement>("input:checked")?.closest(".choice-row")?.textContent?.startsWith("Human"), true);

  for (const label of [
    "Implementation Questions", "PR Merge Approval", "Merged Branch Deletion",
    "Follow-Up Issue Publication", "UI Evidence Approval",
  ]) {
    const group = gate(dialog, label);
    assert.deepEqual([...group.querySelectorAll('[role="radio"]')].map((node) => node.textContent), ["Human", "Orchestrator"]);
  }
  assert.equal(option(gate(dialog, "Implementation Questions"), "Orchestrator").getAttribute("aria-checked"), "true");
  assert.equal(option(gate(dialog, "PR Merge Approval"), "Human").getAttribute("aria-checked"), "true");
  assert.equal(dialog.querySelectorAll("select, .ui-select").length, 0, "no gate is a Select");

  const text = dialog.textContent ?? "";
  assert.match(text, /Only a signed-in person can change these, and a change revokes approvals that haven't been used yet\./);
  assert.match(text, /Secrets, sign-in, persistent grants, governance, budgets and guardrails always stay with a person\./);
  assert.match(text, /provider may retain images in provider-local transcripts or media logs/, "UI Evidence Approval keeps its retention sentence");
  assert.match(text, /Goes to a person here: No image reader\./, "a gate routed to a person anyway says why on its row (#1321)");

  const facts = dialog.querySelector<HTMLElement>("dl.facts");
  assert.ok(facts, "Campaign Behavior is a facts list");
  const fact = (label: string) => [...facts.querySelectorAll("dt")].find((node) => node.textContent === label)?.nextElementSibling;
  assert.equal(fact("Campaign Status")?.querySelector(".status")?.textContent?.includes("Awaiting Decision"), true,
    "a campaign waiting on a person reads as a status badge");
  assert.match(fact("Campaign Status")?.textContent ?? "", /Policy Revision 3/);
  assert.match(fact("Child Harness")?.textContent ?? "", /Claude Code · Native/);
  assert.match(fact("Child Model")?.textContent ?? "", /claude-opus-5.*Session Override/);
  assert.match(fact("Children")?.textContent ?? "", /1 Waiting for Human/);
  assert.match(fact("Follow-Up Recommendations")?.textContent ?? "", /1 Duplicate Skipped/, "one duplicate is singular");
  await harness.rerender(orchestrator({ orchestratorCampaign: { ...CAMPAIGN, followUps: { unique: 2, duplicates: 2 } } }));
  assert.match(fact("Follow-Up Recommendations")?.textContent ?? "", /2 Duplicates Skipped/);
  for (const label of ["Child Effort", "Maximum Concurrent Children", "Follow-Ups", "Completion", "Integration Isolation"]) {
    assert.ok(fact(label), `${label} is a fact`);
  }

  const footer = dialog.querySelector(".modal-foot");
  assert.deepEqual([...(footer?.querySelectorAll("button") ?? [])].map((button) => button.textContent), ["Done"]);
  assertNoDomNode(footer?.querySelector(".btn.primary") ?? null, "a close-only dialog has no primary");
  await act(async () => fireDomEvent.click([...footer!.querySelectorAll<HTMLButtonElement>("button")][0]!));
  assert.equal(harness.closed(), 1, "Done closes it");
});

test("Campaign Behavior shows only when a campaign policy exists", async () => {
  const harness = await open(orchestrator({ orchestratorPolicy: undefined, orchestratorCampaign: undefined }), {});
  assert.deepEqual(sectionTitles(harness.dialog()), ["Child Session Requests", "Workflow Decisions"]);
});

test("choosing a Child Session Requests row calls setParentControl once and shows Saved", async () => {
  const calls: Array<[string, ParentControlMode]> = [];
  const harness = await open(orchestrator(), {
    setParentControl: async (id: string, mode: ParentControlMode) => {
      calls.push([id, mode]);
      return orchestrator({ parentControl: mode });
    },
  });
  const dialog = harness.dialog();
  const questions = [...dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    .find((input) => input.closest(".choice-row")?.textContent?.startsWith("QuestionsDelegate"));
  assert.ok(questions);
  await act(async () => fireDomEvent.click(questions));
  await flush();
  assert.deepEqual(calls, [["orch", "questions"]]);
  assert.equal(harness.changed.at(-1)?.parentControl, "questions", "the reply updates the session");
  const head = [...dialog.querySelectorAll(".section-head")].find((node) => /Child Session Requests/.test(node.textContent ?? ""));
  assert.match(head?.textContent ?? "", /Saved/, "the section shows the Saved check");
  assert.equal(dialog.querySelector('[role="status"].sr-only')?.textContent, "Child Session Requests saved");
});

test("a gate changes with one click, sends the current revision once and shows Saved for about 2s", async () => {
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  await withScopedClockOverrides(domWindow, {
    setTimeout: (callback: () => void, ms: number) => {
      const id = nextTimer++;
      if (ms === 2000) timers.set(id, callback);
      return id;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
  }, async () => {
    const calls: Array<{ decisions: ParentControlDecisionPolicy; revision: number }> = [];
    const harness = await open(orchestrator(), {
      setParentControlPolicy: async (_id: string, decisions: ParentControlDecisionPolicy, revision: number) => {
        calls.push({ decisions, revision });
        return orchestrator({ parentControlPolicy: { revision: revision + 1, decisions } });
      },
    });
    const dialog = harness.dialog();
    await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
    await flush();
    assert.equal(calls.length, 1, "one click is one request");
    assert.equal(calls[0]!.revision, 3, "with the current revision");
    assert.equal(calls[0]!.decisions.pr_merge, "orchestrator");
    assert.equal(calls[0]!.decisions.implementation_question, "orchestrator", "the other gates are sent unchanged");
    const row = gate(dialog, "PR Merge Approval").closest(".orchestrator-gate");
    assert.match(row?.textContent ?? "", /Saved/);
    assert.equal(option(gate(dialog, "PR Merge Approval"), "Orchestrator").getAttribute("aria-checked"), "true");
    assert.equal(timers.size, 1, "the check is timed");
    await act(async () => { for (const callback of timers.values()) callback(); });
    assert.doesNotMatch(row?.textContent ?? "", /Saved/, "and leaves after 2s");
  });
});

test("two gates changed back to back are saved one after the other, each on the newest revision", async () => {
  const replies: Array<(view: SessionView) => void> = [];
  const calls: Array<{ decisions: ParentControlDecisionPolicy; revision: number }> = [];
  const harness = await open(orchestrator(), {
    setParentControlPolicy: (_id: string, decisions: ParentControlDecisionPolicy, revision: number) => {
      calls.push({ decisions, revision });
      return new Promise<SessionView>((resolve) => replies.push(resolve));
    },
  });
  const dialog = harness.dialog();
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
  await act(async () => fireDomEvent.click(option(gate(dialog, "Merged Branch Deletion"), "Orchestrator")));
  await flush();
  assert.equal(calls.length, 1, "the second waits for the first");
  assert.equal(option(gate(dialog, "Merged Branch Deletion"), "Orchestrator").getAttribute("aria-checked"), "true",
    "the waiting choice is shown at once");
  await act(async () => replies[0]!(orchestrator({ parentControlPolicy: { revision: 4, decisions: calls[0]!.decisions } })));
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.revision, 4, "the second change uses the revision the first produced");
  assert.equal(calls[1]!.decisions.pr_merge, "orchestrator", "and keeps the first change");
  assert.equal(calls[1]!.decisions.merged_branch_deletion, "orchestrator");
  // The session's save queue outlives the dialog, so settle it for the tests after this one.
  await act(async () => replies[1]!(orchestrator({ parentControlPolicy: { revision: 5, decisions: calls[1]!.decisions } })));
  await flush();
});

test("a revision conflict shows the danger notice in the dialog, reloads, and puts the stored choice back", async () => {
  const stored = orchestrator({ parentControlPolicy: { revision: 5, decisions: { ...HUMAN_ONLY } } });
  let reloads = 0;
  const harness = await open(orchestrator(), {
    setParentControlPolicy: async () => {
      throw new ApiError("Parent Control policy revision is stale", 409);
    },
    session: async () => {
      reloads += 1;
      return { session: stored };
    },
  });
  const dialog = harness.dialog();
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
  await flush();
  const notice = dialog.querySelector<HTMLElement>(".notice.t-danger");
  assert.ok(notice, "a danger notice inside the dialog");
  assert.match(notice.textContent ?? "", new RegExp(ORCHESTRATOR_CONTROLS_CONFLICT.replace(/\./g, "\\.")));
  assert.equal(notice.getAttribute("role"), "alert");
  assert.equal(notice.parentElement?.lastElementChild, notice, "at the bottom of the body");
  assert.equal(reloads, 1, "the session reloads");
  assert.equal(harness.changed.at(-1), stored, "with the stored policy");
  await harness.rerender(stored);
  assert.equal(option(gate(dialog, "PR Merge Approval"), "Human").getAttribute("aria-checked"), "true",
    "the choice shown returns to the stored value");
  assertNoDomNode(dialog.querySelector(".setting-row-saved"), "nothing reads as saved");
});

test("under StrictMode a conflict still shows its notice and puts the stored choice back", async () => {
  const stored = orchestrator({ parentControlPolicy: { revision: 5, decisions: { ...HUMAN_ONLY } } });
  const harness = await open(orchestrator(), {
    setParentControlPolicy: async () => { throw new ApiError("Parent Control policy revision is stale", 409); },
    session: async () => ({ session: stored }),
  }, null, { strict: true });
  const dialog = harness.dialog();
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
  await flush();
  assert.match(dialog.querySelector(".notice.t-danger")?.textContent ?? "", /changed elsewhere/,
    "the remounted dialog still reports the failure");
  assert.equal(option(gate(dialog, "PR Merge Approval"), "Human").getAttribute("aria-checked"), "true",
    "and still drops the unsaved choice");
});

test("a gate changed three times before the first save settles shows the newest choice until its own save settles", async () => {
  const replies: Array<() => void> = [];
  const sent: WorkflowDecisionAuthority[] = [];
  let revision = 3;
  const harness = await open(orchestrator(), {
    setParentControlPolicy: (_id: string, decisions: ParentControlDecisionPolicy) => {
      sent.push(decisions.pr_merge);
      return new Promise<SessionView>((resolve) => replies.push(() => {
        revision += 1;
        resolve(orchestrator({ parentControlPolicy: { revision, decisions } }));
      }));
    },
  });
  const dialog = harness.dialog();
  const shown = () => [...gate(dialog, "PR Merge Approval").querySelectorAll('[role="radio"]')]
    .find((radio) => radio.getAttribute("aria-checked") === "true")?.textContent;
  const savedOnRow = () => gate(dialog, "PR Merge Approval").closest(".orchestrator-gate")?.querySelector(".setting-row-saved") ?? null;
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Human")));
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
  await flush();
  assert.equal(shown(), "Orchestrator");

  await act(async () => replies[0]!());
  await flush();
  assert.equal(shown(), "Orchestrator", "the first save's reply does not replace the newest choice");
  assertNoDomNode(savedOnRow(), "a replaced save does not say Saved");
  await act(async () => replies[1]!());
  await flush();
  assert.equal(shown(), "Orchestrator", "nor does the second's, which stored Human");
  assertNoDomNode(savedOnRow(), "and it does not say Saved either");
  await act(async () => replies[2]!());
  await flush();
  assert.deepEqual(sent, ["orchestrator", "human", "orchestrator"]);
  assert.equal(shown(), "Orchestrator");
  assert.ok(savedOnRow(), "the newest save says Saved");
});

test("a change made after closing and reopening waits for the closed dialog's saves, so the newest choice is stored", async () => {
  const replies: Array<{ resolve: (view: SessionView) => void; reject: (cause: unknown) => void }> = [];
  const sent: Array<[WorkflowDecisionAuthority, number]> = [];
  let stored = orchestrator({ parentControlPolicy: { revision: 4, decisions: { ...HUMAN_ONLY, implementation_question: "orchestrator" } } });
  const client: Partial<ApiClient> = {
    setParentControlPolicy: (_id: string, decisions: ParentControlDecisionPolicy, revision: number) => {
      sent.push([decisions.implementation_question, revision]);
      return new Promise<SessionView>((resolve, reject) => replies.push({ resolve, reject }));
    },
    session: async () => ({ session: stored }),
  };
  const first = await open(orchestrator(), client);
  const firstDialog = first.dialog();
  await act(async () => fireDomEvent.click(option(gate(firstDialog, "Implementation Questions"), "Human")));
  await act(async () => fireDomEvent.click(option(gate(firstDialog, "Implementation Questions"), "Orchestrator")));
  await flush();
  await first.unmount();

  const second = await open(orchestrator(), client);
  const secondDialog = second.dialog();
  await act(async () => fireDomEvent.click(option(gate(secondDialog, "Implementation Questions"), "Human")));
  await flush();
  assert.equal(sent.length, 1, "the reopened dialog's change waits behind the closed dialog's");

  await act(async () => replies[0]!.reject(new ApiError("Parent Control policy revision is stale", 409)));
  await flush();
  assert.deepEqual(sent[1], ["orchestrator", 4], "the closed dialog's queued change is sent on the reloaded revision");
  await act(async () => replies[1]!.resolve(stored = orchestrator({
    parentControlPolicy: { revision: 5, decisions: { ...HUMAN_ONLY, implementation_question: "orchestrator" } },
  })));
  await flush();
  assert.deepEqual(sent[2], ["human", 5], "and the newest choice goes last, on the revision before it");
  await act(async () => replies[2]!.resolve(orchestrator({ parentControlPolicy: { revision: 6, decisions: { ...HUMAN_ONLY } } })));
  await flush();
  assert.equal(option(gate(secondDialog, "Implementation Questions"), "Human").getAttribute("aria-checked"), "true");
  assertNoDomNode(secondDialog.querySelector(".notice.t-danger"), "the closed dialog's failure is not the reopened one's");
});

test("changing a gate again clears its Saved check until the new change saves", async () => {
  const replies: Array<() => void> = [];
  const harness = await open(orchestrator(), {
    setParentControlPolicy: (_id: string, decisions: ParentControlDecisionPolicy, revision: number) =>
      new Promise<SessionView>((resolve) => replies.push(() => resolve(orchestrator({ parentControlPolicy: { revision: revision + 1, decisions } })))),
  });
  const dialog = harness.dialog();
  const savedOnRow = () => gate(dialog, "PR Merge Approval").closest(".orchestrator-gate")?.querySelector(".setting-row-saved") ?? null;
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
  await flush();
  await act(async () => replies[0]!());
  await flush();
  assert.ok(savedOnRow(), "the first change saved");
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Human")));
  await flush();
  assertNoDomNode(savedOnRow(), "an unsaved choice has no Saved check");
  await act(async () => replies[1]!());
  await flush();
  assert.ok(savedOnRow(), "until it saves");
});

test("a gate that failed and then saves retires its failure notice", async () => {
  const replies: Array<{ resolve: (view: SessionView) => void; reject: (cause: unknown) => void }> = [];
  const harness = await open(orchestrator(), {
    setParentControlPolicy: () => new Promise<SessionView>((resolve, reject) => replies.push({ resolve, reject })),
    session: async () => ({ session: orchestrator({ parentControlPolicy: { revision: 4, decisions: { ...HUMAN_ONLY } } }) }),
  });
  const dialog = harness.dialog();
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Human")));
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
  await flush();
  await act(async () => replies[0]!.reject(new ApiError("Parent Control policy revision is stale", 409)));
  await flush();
  assert.ok(dialog.querySelector(".notice.t-danger"), "the first change failed");
  await act(async () => replies[1]!.resolve(orchestrator({ parentControlPolicy: { revision: 5, decisions: { ...HUMAN_ONLY } } })));
  await flush();
  await act(async () => replies[2]!.resolve(orchestrator({
    parentControlPolicy: { revision: 6, decisions: { ...HUMAN_ONLY, pr_merge: "orchestrator" } },
  })));
  await flush();
  assertNoDomNode(dialog.querySelector(".notice.t-danger"), "the newest change saved, so the failure is gone");
  assert.ok(gate(dialog, "PR Merge Approval").closest(".orchestrator-gate")?.querySelector(".setting-row-saved"));
});

test("a reply older than a revision the dialog has already seen does not send the next change on it", async () => {
  const replies: Array<(view: SessionView) => void> = [];
  const revisions: number[] = [];
  const harness = await open(orchestrator(), {
    setParentControlPolicy: (_id: string, _decisions: ParentControlDecisionPolicy, revision: number) => {
      revisions.push(revision);
      return new Promise<SessionView>((resolve) => replies.push(resolve));
    },
  });
  const dialog = harness.dialog();
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
  await act(async () => fireDomEvent.click(option(gate(dialog, "Merged Branch Deletion"), "Orchestrator")));
  await flush();
  // A change elsewhere reaches the dialog first: revision 5, while its own save made revision 4.
  await harness.rerender(orchestrator({ parentControlPolicy: { revision: 5, decisions: { ...HUMAN_ONLY, pr_merge: "orchestrator" } } }));
  await act(async () => replies[0]!(orchestrator({ parentControlPolicy: { revision: 4, decisions: { ...HUMAN_ONLY, pr_merge: "orchestrator" } } })));
  await flush();
  assert.deepEqual(revisions, [3, 5], "the second change is sent on the newest revision seen");
  await act(async () => replies[1]!(orchestrator({ parentControlPolicy: { revision: 6, decisions: { ...HUMAN_ONLY } } })));
  await flush();
});

test("a reload that never answers holds the next change only until its timeout", async () => {
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  await withScopedClockOverrides(domWindow, {
    setTimeout: (callback: () => void, ms: number) => {
      const id = nextTimer++;
      if (ms === ORCHESTRATOR_CONTROLS_RELOAD_TIMEOUT_MS) timers.set(id, callback);
      return id;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
  }, async () => {
    const sent: WorkflowDecisionAuthority[] = [];
    const first = await open(orchestrator(), {
      setParentControlPolicy: async (_id: string, decisions: ParentControlDecisionPolicy, revision: number) => {
        sent.push(decisions.pr_merge);
        if (sent.length === 1) throw new ApiError("Parent Control policy revision is stale", 409);
        return orchestrator({ parentControlPolicy: { revision: revision + 1, decisions } });
      },
      session: () => new Promise<never>(() => {}),
    });
    await act(async () => fireDomEvent.click(option(gate(first.dialog(), "PR Merge Approval"), "Orchestrator")));
    await flush();
    await first.unmount();
    const second = await open(orchestrator(), {
      setParentControlPolicy: async (_id: string, decisions: ParentControlDecisionPolicy, revision: number) => {
        sent.push(decisions.pr_merge);
        return orchestrator({ parentControlPolicy: { revision: revision + 1, decisions } });
      },
    });
    await act(async () => fireDomEvent.click(option(gate(second.dialog(), "Merged Branch Deletion"), "Orchestrator")));
    await flush();
    assert.equal(sent.length, 1, "the next change waits for the reload");
    assert.equal(timers.size, 1, "for a bounded time");
    await act(async () => { for (const callback of timers.values()) callback(); });
    await flush();
    assert.equal(sent.length, 2, "then it is sent");
  });
});

test("a write that never answers fails at the transport deadline, reloads, and lets the next change through", async () => {
  // A real client over the browser transport, with a fetch whose first policy write never answers.
  const writes: Array<{ decisions: ParentControlDecisionPolicy; expectedRevision: number }> = [];
  let reloads = 0;
  const transport = createBrowserApiTransport({
    instanceId: "stalled-write",
    origin: "http://127.0.0.1:4317",
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/sessions/orch/parent-control-policy") {
        const body = JSON.parse(String(init?.body)) as { decisions: ParentControlDecisionPolicy; expectedRevision: number };
        writes.push(body);
        if (writes.length === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          });
        }
        return Promise.resolve(Response.json(orchestrator({
          parentControlPolicy: { revision: body.expectedRevision + 1, decisions: body.decisions },
        })));
      }
      if (url.pathname === "/api/sessions/lookup/by-id") {
        reloads += 1;
        return Promise.resolve(Response.json({ session: orchestrator() }));
      }
      return Promise.reject(new Error(`unexpected request ${url.pathname}`));
    }) as typeof fetch,
  });
  const client = createApiClient(transport);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const harness = await open(orchestrator(), {
      setParentControlPolicy: client.setParentControlPolicy,
      session: client.session,
    });
    const dialog = harness.dialog();
    await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
    await act(async () => fireDomEvent.click(option(gate(dialog, "Merged Branch Deletion"), "Orchestrator")));
    await flush();
    assert.equal(writes.length, 1, "the second change waits behind the stalled write");

    await act(async () => { mock.timers.tick(API_REQUEST_DEADLINE_MS - 1); });
    await flush();
    assertNoDomNode(dialog.querySelector(".notice.t-danger"), "no failure before the deadline");
    assert.equal(writes.length, 1);

    await act(async () => { mock.timers.tick(1); });
    await flush();
    const notice = dialog.querySelector<HTMLElement>(".notice.t-danger");
    assert.match(notice?.textContent ?? "", /^Your change wasn't saved\./, "the deadline surfaces as the usual failure");
    assert.equal(reloads, 1, "and the session is reloaded to reconcile what the server stored");
    const details = [...notice!.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Show Details");
    await act(async () => fireDomEvent.click(details!));
    assert.match(notice?.textContent ?? "", /didn't answer within 45 seconds/);

    await flush();
    assert.equal(writes.length, 2, "then the queued change is sent");
    assert.equal(writes[1]!.decisions.merged_branch_deletion, "orchestrator");
    assert.equal(writes[1]!.decisions.pr_merge, "human", "on the reloaded policy, not the unconfirmed write");
    await flush();
  } finally {
    mock.timers.reset();
  }
});

test("a reload that answers after a newer save is not published", async () => {
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  await withScopedClockOverrides(domWindow, {
    setTimeout: (callback: () => void, ms: number) => {
      const id = nextTimer++;
      if (ms === ORCHESTRATOR_CONTROLS_RELOAD_TIMEOUT_MS) timers.set(id, callback);
      return id;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
  }, async () => {
    let releaseReload!: () => void;
    const revisions: number[] = [];
    const harness = await open(orchestrator(), {
      setParentControlPolicy: async (_id: string, decisions: ParentControlDecisionPolicy, revision: number) => {
        revisions.push(revision);
        if (revisions.length === 1) throw new ApiError("Parent Control policy revision is stale", 409);
        return orchestrator({ parentControlPolicy: { revision: revision + 1, decisions } });
      },
      session: () => new Promise((resolve) => {
        releaseReload = () => resolve({ session: orchestrator() });
      }),
    });
    const dialog = harness.dialog();
    await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Orchestrator")));
    await act(async () => fireDomEvent.click(option(gate(dialog, "Merged Branch Deletion"), "Orchestrator")));
    await flush();
    await act(async () => { for (const callback of timers.values()) callback(); });
    await flush();
    assert.deepEqual(revisions, [3, 3], "the second change ran after the reload timed out");
    assert.equal(harness.changed.at(-1)?.parentControlPolicy?.revision, 4);
    await act(async () => releaseReload());
    await flush();
    assert.equal(harness.changed.at(-1)?.parentControlPolicy?.revision, 4, "the late, older reload is not published");
    assert.equal(option(gate(dialog, "Merged Branch Deletion"), "Orchestrator").getAttribute("aria-checked"), "true");
  });
});

test("a dialog reopened while a change is saving shows that change, and a reversal is queued after it", async () => {
  const replies: Array<() => void> = [];
  const sent: WorkflowDecisionAuthority[] = [];
  const client: Partial<ApiClient> = {
    setParentControlPolicy: (_id: string, decisions: ParentControlDecisionPolicy, revision: number) => {
      sent.push(decisions.pr_merge);
      return new Promise<SessionView>((resolve) => replies.push(() => resolve(
        orchestrator({ parentControlPolicy: { revision: revision + 1, decisions } }),
      )));
    },
  };
  const first = await open(orchestrator(), client);
  await act(async () => fireDomEvent.click(option(gate(first.dialog(), "PR Merge Approval"), "Orchestrator")));
  await flush();
  await first.unmount();

  const second = await open(orchestrator(), client);
  const dialog = second.dialog();
  assert.equal(option(gate(dialog, "PR Merge Approval"), "Orchestrator").getAttribute("aria-checked"), "true",
    "the change still saving is what the reopened dialog shows");
  await act(async () => fireDomEvent.click(option(gate(dialog, "PR Merge Approval"), "Human")));
  await act(async () => replies[0]!());
  await flush();
  await act(async () => replies[1]!());
  await flush();
  assert.deepEqual(sent, ["orchestrator", "human"], "the reversal is sent after the change it reverses");
  assert.equal(option(gate(dialog, "PR Merge Approval"), "Human").getAttribute("aria-checked"), "true");
});

test("any other failure says the change wasn't saved, with the server's words behind Show Details", async () => {
  const harness = await open(orchestrator(), {
    setParentControl: async () => { throw new ApiError("only an authenticated human may change Parent Control", 403); },
    session: async () => ({ session: orchestrator() }),
  });
  const dialog = harness.dialog();
  const approvals = [...dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    .find((input) => input.closest(".choice-row")?.textContent?.startsWith("Questions and Approvals"));
  await act(async () => fireDomEvent.click(approvals!));
  await flush();
  const notice = dialog.querySelector<HTMLElement>(".notice.t-danger");
  assert.match(notice?.textContent ?? "", /^Your change wasn't saved\./);
  assert.doesNotMatch(notice?.textContent ?? "", /changed elsewhere/, "only a conflict says the controls changed elsewhere");
  const details = [...notice!.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Show Details");
  await act(async () => fireDomEvent.click(details!));
  assert.match(notice?.textContent ?? "", /only an authenticated human may change Parent Control/);
});

test("a person refused configuration reads the controls and cannot change them", async () => {
  let calls = 0;
  const refusal = "Your Viewer role is read-only.";
  const harness = await open(orchestrator(), {
    setParentControl: async () => { calls += 1; return orchestrator(); },
    setParentControlPolicy: async () => { calls += 1; return orchestrator(); },
  }, refusal);
  const dialog = harness.dialog();
  assert.match(dialog.textContent ?? "", /Your Viewer role is read-only\./, "the refusal is shown");
  const merge = option(gate(dialog, "PR Merge Approval"), "Orchestrator");
  assert.equal(merge.getAttribute("aria-disabled"), "true");
  await act(async () => fireDomEvent.click(merge));
  const questions = [...dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    .find((input) => input.closest(".choice-row")?.textContent?.startsWith("QuestionsDelegate"));
  await act(async () => fireDomEvent.click(questions!));
  await flush();
  assert.equal(calls, 0, "nothing is sent");
});

test("a legacy campaign payload derives Integration Isolation from the preset before strictness", async () => {
  // A v144–v163 control plane: the execution block exists but has no `integrationIsolation`.
  const legacy = (strictProjectIsolation: boolean) => ({
    ...POLICY,
    execution: { strictProjectIsolation },
    sources: { ...POLICY.sources, execution: { strictProjectIsolation: "legacy_session" } },
  }) as unknown as OrchestratorCampaignPolicy;
  const isolation = (dialog: HTMLElement) => {
    const term = [...dialog.querySelectorAll("dt")].find((node) => node.textContent === "Integration Isolation");
    assert.ok(term, "Campaign Behavior shows the stored value");
    return { value: term.nextElementSibling?.textContent ?? "", disclosure: term.parentElement?.getAttribute("title") ?? "" };
  };
  // A NON-strict coupled preset: its stored strictness is false, but the preset still replaced the
  // whole provider surface, so it launched without integrations.
  const harness = await open(orchestrator({ orchestratorPolicy: legacy(false) }), {});
  assert.match(isolation(harness.dialog()).value, /^Enabled.*Legacy Session/);
  assert.match(isolation(harness.dialog()).disclosure, /harness-owned Orchestrator preset/);
  assert.doesNotMatch(isolation(harness.dialog()).disclosure, /are all kept|are kept/);
  // An additive legacy session is the opposite: ordinary provider mode, integrations intact.
  await harness.rerender(orchestrator({ permissionMode: "acceptEdits", orchestratorPolicy: legacy(false) }));
  assert.match(isolation(harness.dialog()).value, /^Disabled/);
  // A strict legacy session is Enabled through the boundary rather than the preset literal.
  await harness.rerender(orchestrator({ permissionMode: "acceptEdits", orchestratorPolicy: legacy(true) }));
  assert.match(isolation(harness.dialog()).value, /^Enabled/);
  assert.match(isolation(harness.dialog()).disclosure, /Removes configured MCP servers/);
});

/** #3580: a running campaign's Child Harness, Model, Effort, Follow-Ups and Completion, edited from
 * an Edit action on Campaign Behavior, with New Session's choices and validation. */
const CLAUDE_HARNESS = { agentId: "claude", driver: "claude-code" as const, context: { kind: "native" as const } };
const CODEX_HARNESS = { agentId: "codex", driver: "codex-app-server" as const, context: { kind: "native" as const } };

function behaviorView(overrides: Partial<OrchestratorCampaignBehaviorView> = {}): OrchestratorCampaignBehaviorView {
  return {
    revision: 2,
    behavior: { childHarness: CLAUDE_HARNESS, childModel: "claude-opus-5", childEffort: "high", followUps: "recommend_only", completion: "retain" },
    sources: { childHarness: "user_default", childModel: "session_override", childEffort: "user_default", followUps: "system_default", completion: "system_default" },
    capabilities: {
      harnesses: [
        { ...CLAUDE_HARNESS, name: "Claude Code", models: [{ id: "claude-opus-5", displayName: "Claude Opus 5", efforts: ["medium", "high"] }],
          effortLevels: ["medium", "high"], supportedPairs: [{ modelId: "claude-opus-5", effortLevels: ["medium", "high"] }], installations: 1, machines: 1 },
        { ...CODEX_HARNESS, name: "Codex", models: [{ id: "gpt-5.5", displayName: "GPT-5.5", efforts: ["low", "high"] }],
          effortLevels: ["low", "high"], supportedPairs: [{ modelId: "gpt-5.5", effortLevels: ["low", "high"] }], installations: 1, machines: 1 },
      ],
      models: [], effortLevels: [], supportedPairs: [], installations: 2, compatibleInstallations: 1, status: "available",
    },
    runnerProtocolVersion: PROTOCOL_VERSION,
    ...overrides,
  };
}

function editButton(dialog: HTMLElement): HTMLButtonElement | undefined {
  return [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.getAttribute("aria-label") === "Edit Campaign Behavior");
}

function behaviorForm(dialog: HTMLElement): HTMLFormElement {
  const form = dialog.querySelector<HTMLFormElement>('form[aria-label="Edit Campaign Behavior"]');
  assert.ok(form, "the edit form is open");
  return form;
}

function formButton(form: HTMLElement, label: string): HTMLButtonElement {
  const button = [...form.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
  assert.ok(button, `${label} is offered`);
  return button;
}

async function chooseOption(scope: HTMLElement, select: string, option: RegExp) {
  const trigger = scope.querySelector<HTMLButtonElement>(`[aria-label^="${select}:"]`);
  assert.ok(trigger, `${select} is a Select`);
  await act(async () => trigger.click());
  // The menu is portalled to the document, outside the form.
  const match = [...scope.ownerDocument.querySelectorAll<HTMLButtonElement>('[role="option"], [data-model-choice]')]
    .find((node) => option.test(node.textContent ?? ""));
  assert.ok(match, `${select} offers ${String(option)}`);
  await act(async () => match.click());
}

function behaviorFact(dialog: HTMLElement, label: string): string {
  const term = [...dialog.querySelectorAll("dl.facts dt")].find((node) => node.textContent === label);
  assert.ok(term, `${label} is a fact`);
  return term.nextElementSibling?.textContent ?? "";
}

test("Campaign Behavior's Edit action saves the child harness, model, effort, follow-ups and completion against the loaded revision", async () => {
  const reads: string[] = [];
  const writes: Array<[string, UpdateOrchestratorCampaignBehaviorRequest]> = [];
  const harness = await open(orchestrator(), {
    campaignBehavior: async (id: string) => { reads.push(id); return behaviorView(); },
    setCampaignBehavior: async (id: string, request: UpdateOrchestratorCampaignBehaviorRequest) => {
      writes.push([id, request]);
      return orchestrator({ orchestratorPolicy: { ...POLICY, behaviorRevision: 3,
        behavior: { ...POLICY.behavior, ...request.behavior },
        sources: { ...POLICY.sources, behavior: { ...POLICY.sources.behavior, childHarness: "active_campaign", childModel: "active_campaign",
          childEffort: "active_campaign", followUps: "active_campaign", completion: "active_campaign" } } } });
    },
  });
  const dialog = harness.dialog();
  const edit = editButton(dialog);
  assert.ok(edit, "Campaign Behavior has an Edit action");
  assert.equal(edit.textContent, "Edit");
  assert.ok(edit.closest(".section-head")?.textContent?.includes("Campaign Behavior"), "in the section's own head");
  await act(async () => edit.click());
  await flush();
  assert.deepEqual(reads, ["orch"]);
  const form = behaviorForm(dialog);
  assert.equal(editButton(dialog), undefined, "the action gives way to the form");
  assert.match(form.textContent ?? "", /Changes apply to children created from now on\. Children already running keep their harness, model and effort\./);
  assert.equal(formButton(form, "Save Changes").disabled, true, "nothing to save yet");

  // A new Child Harness starts its model and effort over at Automatic, as New Session's does.
  await chooseOption(form, "Child Harness", /^Codex/);
  assert.match(form.querySelector('[aria-label^="Child Model:"]')?.getAttribute("aria-label") ?? "", /Automatic/);
  await chooseOption(form, "Child Model", /^GPT-5\.5/);
  await chooseOption(form, "Child Effort", /^High/);
  await chooseOption(form, "Follow-Ups", /^Execute Approved/);
  await act(async () => option(form.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Completion"]')!, "Stop and Archive").click());
  assert.equal(formButton(form, "Save Changes").disabled, false);
  await act(async () => formButton(form, "Save Changes").click());
  await flush();

  assert.deepEqual(writes, [["orch", { expectedRevision: 2, behavior: { childHarness: CODEX_HARNESS, childModel: "gpt-5.5",
    childEffort: "high", followUps: "execute_approved", completion: "stop_and_archive" } }]]);
  assert.equal(harness.changed.at(-1)?.orchestratorPolicy?.behaviorRevision, 3, "the reply updates the session");
  assertNoDomNode(dialog.querySelector('form[aria-label="Edit Campaign Behavior"]'), "the form closes");
  assert.match(behaviorFact(dialog, "Child Harness"), /Codex.*Changed After Launch/);
  assert.match(behaviorFact(dialog, "Child Model"), /gpt-5\.5.*Changed After Launch/);
  assert.match(behaviorFact(dialog, "Follow-Ups"), /Execute Approved.*Changed After Launch/);
  assert.match(behaviorFact(dialog, "Completion"), /Stop and Archive.*Changed After Launch/);
  assert.match(behaviorFact(dialog, "Maximum Concurrent Children"), /User Default/, "an unchanged value keeps its source");
  const head = [...dialog.querySelectorAll(".section-head")].find((node) => /Campaign Behavior/.test(node.textContent ?? ""));
  assert.match(head?.textContent ?? "", /Saved/);
  assert.equal(dialog.querySelector('[role="status"].sr-only')?.textContent, "Campaign Behavior saved");
  assert.ok(editButton(dialog), "Edit returns");
});

test("a stale Campaign Behavior save shows the current values instead of replaying the change", async () => {
  let reads = 0;
  const current = behaviorView({ revision: 3, behavior: { ...behaviorView().behavior, followUps: "execute_approved" } });
  const harness = await open(orchestrator(), {
    campaignBehavior: async () => (reads += 1) === 1 ? behaviorView() : current,
    setCampaignBehavior: async () => { throw new ApiError("Campaign behavior changed; refresh and try again.", 409); },
  });
  await act(async () => editButton(harness.dialog())!.click());
  await flush();
  const form = behaviorForm(harness.dialog());
  await act(async () => option(form.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Completion"]')!, "Stop and Archive").click());
  await act(async () => formButton(form, "Save Changes").click());
  await flush();
  assert.equal(reads, 2, "the conflict reloads the campaign's values");
  assert.match(form.querySelector('[role="alert"]')?.textContent ?? "", /Campaign Behavior changed elsewhere, so your change wasn't saved\. The current values are shown\./);
  assert.match(form.querySelector('[aria-label^="Follow-Ups:"]')?.getAttribute("aria-label") ?? "", /Execute Approved/);
  assert.equal(option(form.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Completion"]')!, "Retain").getAttribute("aria-checked"), "true");
  assert.equal(formButton(form, "Save Changes").disabled, true, "nothing of the person's is left to save");
  assert.equal(harness.changed.length, 0);
});

test("a Campaign Behavior refusal that is not a conflict keeps the person's choices and says why", async () => {
  const reason = "No connected machine supports this Child Harness, Child Model and Child Effort combination.";
  const harness = await open(orchestrator(), {
    campaignBehavior: async () => behaviorView(),
    setCampaignBehavior: async () => { throw new ApiError(reason, 409); },
  });
  await act(async () => editButton(harness.dialog())!.click());
  await flush();
  const form = behaviorForm(harness.dialog());
  await chooseOption(form, "Child Effort", /^Medium/);
  await act(async () => formButton(form, "Save Changes").click());
  await flush();
  assert.equal(form.querySelector('[role="alert"]')?.textContent?.includes(reason), true);
  assert.match(form.querySelector('[aria-label^="Child Effort:"]')?.getAttribute("aria-label") ?? "", /Medium/);
  await act(async () => formButton(form, "Cancel").click());
  assertNoDomNode(harness.dialog().querySelector('form[aria-label="Edit Campaign Behavior"]'));
  assert.match(behaviorFact(harness.dialog(), "Child Effort"), /^High/, "Cancel leaves the stored value");
});

test("under Full Control Campaign Behavior stays editable and says the boundary is unchanged; descendants and refused viewers can't edit", async () => {
  const full = await open(fullControlProjection(), { campaignBehavior: async () => behaviorView() });
  assert.ok(editButton(full.dialog()), "Full Control campaigns can change their children's harness");
  await act(async () => editButton(full.dialog())!.click());
  await flush();
  assert.match(behaviorForm(full.dialog()).textContent ?? "",
    /Full Control stays as you authorized it: these changes don't alter Follow-Ups Without Approval or Maximum Issues\. Past that limit, each follow-up waits for your approval\. Change the limit in Campaign Status\./);
  await full.unmount();

  const nested = await open(orchestrator({ parentSessionId: "root", orchestratorCampaign: { ...CAMPAIGN, control: { mode: "custom" } },
    orchestratorPolicy: { ...POLICY, sources: { ...POLICY.sources, behavior: { ...POLICY.sources.behavior, childHarness: "active_campaign" } } } }), {});
  assert.equal(editButton(nested.dialog()), undefined);
  assert.match(nested.dialog().textContent ?? "", /This nested Orchestrator uses its root campaign's behavior\. Change it on the root Orchestrator\./);
  assert.match(behaviorFact(nested.dialog(), "Child Harness"), /Set by the Root Campaign/);
  await nested.unmount();

  const refused = await open(orchestrator(), {}, "Only the session's owner can change its configuration.");
  assert.equal(editButton(refused.dialog()), undefined);
});

test("the Child Model fact reads as the Child Model selector names it, and its id only when nothing names it (#3580)", async () => {
  const named = await open(orchestrator(), {}, null, { modelLabel: (id) => id === "claude-opus-5" ? "Claude Opus 5" : id });
  assert.match(behaviorFact(named.dialog(), "Child Model"), /^Claude Opus 5Session Override$/);
  await named.unmount();
  const unnamed = await open(orchestrator(), {});
  assert.match(behaviorFact(unnamed.dialog(), "Child Model"), /^claude-opus-5Session Override$/);
});

/** No machine offers the campaign's fixed children now: the stored harness is listed but unavailable,
 * as the server lists a saved harness no installation advertises. */
function offlineBehaviorView(): OrchestratorCampaignBehaviorView {
  return behaviorView({ capabilities: {
    harnesses: [{ ...CLAUDE_HARNESS, name: "Claude Code", models: [], effortLevels: [], supportedPairs: [], installations: 0, machines: 0 }],
    models: [], effortLevels: [], supportedPairs: [], installations: 0, compatibleInstallations: 0, status: "unavailable",
    reason: "No connected machine supports this Child Harness, Child Model and Child Effort combination.",
  } });
}

test("with the fixed children's machines offline, Follow-Ups and Completion still save with the unchanged child values (CR-1.3)", async () => {
  const writes: UpdateOrchestratorCampaignBehaviorRequest[] = [];
  const harness = await open(orchestrator(), {
    campaignBehavior: async () => offlineBehaviorView(),
    setCampaignBehavior: async (_id: string, request: UpdateOrchestratorCampaignBehaviorRequest) => { writes.push(request); return orchestrator(); },
  });
  await act(async () => editButton(harness.dialog())!.click());
  await flush();
  const form = behaviorForm(harness.dialog());
  assert.equal(formButton(form, "Save Changes").disabled, true, "nothing changed yet");
  assertNoDomNode(form.querySelector(".field-error"), "an unchanged combination is not reported as a problem");
  await chooseOption(form, "Follow-Ups", /^Execute Approved/);
  await act(async () => option(form.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Completion"]')!, "Stop and Archive").click());
  assert.equal(formButton(form, "Save Changes").disabled, false);
  await act(async () => formButton(form, "Save Changes").click());
  await flush();
  assert.deepEqual(writes, [{ expectedRevision: 2, behavior: { ...behaviorView().behavior, followUps: "execute_approved", completion: "stop_and_archive" } }]);
});

test("a campaign whose kept agent is gone isn't told to connect a machine another agent of that harness couldn't help (#3267)", async () => {
  // Another agent of the same harness is online, but this campaign keeps its original one.
  const retainedRow = { ...CLAUDE_HARNESS, name: "Claude Code", models: [], effortLevels: [], supportedPairs: [], installations: 0, machines: 0 };
  const harness = await open(orchestrator(), { campaignBehavior: async () => behaviorView({ retainedRow }) });
  await act(async () => editButton(harness.dialog())!.click());
  await flush();
  const form = behaviorForm(harness.dialog());
  await act(async () => form.querySelector<HTMLButtonElement>('[aria-label^="Child Harness:"]')!.click());
  const kept = [...form.ownerDocument.querySelectorAll('[role="option"]')].map((node) => node.textContent ?? "").find((text) => text.includes("(Unavailable)"));
  assert.ok(kept?.endsWith("No connected machine offers this saved Child Harness."), kept);
});

test("with no installations at all, every child value can still be set to Automatic and saved (CR-1.3)", async () => {
  const writes: UpdateOrchestratorCampaignBehaviorRequest[] = [];
  const harness = await open(orchestrator(), {
    campaignBehavior: async () => offlineBehaviorView(),
    setCampaignBehavior: async (_id: string, request: UpdateOrchestratorCampaignBehaviorRequest) => { writes.push(request); return orchestrator(); },
  });
  await act(async () => editButton(harness.dialog())!.click());
  await flush();
  const form = behaviorForm(harness.dialog());
  // A new Child Harness starts its model and effort over at Automatic.
  await chooseOption(form, "Child Harness", /^Automatic/);
  assert.match(form.querySelector('[aria-label^="Child Model:"]')?.getAttribute("aria-label") ?? "", /Automatic/);
  assert.match(form.querySelector('[aria-label^="Child Effort:"]')?.getAttribute("aria-label") ?? "", /Automatic/);
  assertNoDomNode(form.querySelector(".field-error"));
  assert.equal(formButton(form, "Save Changes").disabled, false);
  await act(async () => formButton(form, "Save Changes").click());
  await flush();
  assert.deepEqual(writes, [{ expectedRevision: 2, behavior: { ...behaviorView().behavior, childHarness: null, childModel: null, childEffort: null } }]);
});

test("an exact-row campaign offers only its kept row's models while the change keeps that harness (CR-2.1, CR-3.1)", async () => {
  const full = behaviorView().capabilities;
  const codexAll = full.harnesses!.find((harness) => harness.driver === "codex-app-server")!;
  const view = behaviorView({
    behavior: { childHarness: { agentId: "codex-local", driver: "codex-app-server", context: { kind: "native" } }, childModel: "gpt-5.5",
      childEffort: "high", followUps: "recommend_only", completion: "retain" },
    // Two Codex rows: together they offer two models; the row this campaign keeps offers one.
    capabilities: { ...full, harnesses: full.harnesses!.map((harness) => harness === codexAll ? { ...codexAll,
      models: [...codexAll.models, { id: "gpt-5.4", displayName: "GPT-5.4", efforts: ["low", "high"] }],
      supportedPairs: [...codexAll.supportedPairs, { modelId: "gpt-5.4", effortLevels: ["low", "high"] }] } : harness) },
    retainedRow: codexAll,
  });
  const harness = await open(orchestrator(), { campaignBehavior: async () => view });
  await act(async () => editButton(harness.dialog())!.click());
  await flush();
  const form = behaviorForm(harness.dialog());
  const modelOptions = async () => {
    const trigger = form.querySelector<HTMLButtonElement>('[aria-label^="Child Model:"]')!;
    await act(async () => trigger.click());
    const labels = [...form.ownerDocument.querySelectorAll('[role="option"], [data-model-choice]')].map((node) => node.textContent ?? "");
    await act(async () => trigger.click());
    return labels;
  };
  assert.equal((await modelOptions()).some((label) => label.startsWith("GPT-5.4")), false, "the kept row does not offer GPT-5.4");
  assert.ok((await modelOptions()).some((label) => label.startsWith("GPT-5.5")));
  // Another harness has its full catalog, and coming back to Codex keeps the row again.
  await chooseOption(form, "Child Harness", /^Claude Code/);
  assert.ok((await modelOptions()).some((label) => label.startsWith("Claude Opus 5")));
  await chooseOption(form, "Child Harness", /^Codex/);
  assert.equal((await modelOptions()).some((label) => label.startsWith("GPT-5.4")), false);
});
