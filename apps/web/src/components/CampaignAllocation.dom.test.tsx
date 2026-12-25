import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { CampaignBudgetView, SessionView } from "@wollipog/protocol";
import { api, ApiError } from "../api.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { guardrailPatch, guardrailDraft, guardrailSummary, KEPT_LIMIT_ERROR } from "../guardrail-values.js";
import { ViewerIdentityContext } from "../resolver-identity.js";
import { CampaignAllocation } from "./CampaignAllocation.js";
import { GuardrailsDialog, type GuardrailsDialogSession } from "./GuardrailsDialog.js";

const dom = new Window({ url: "http://localhost/" });
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement, HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event, KeyboardEvent: dom.KeyboardEvent, Node: dom.Node, React, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  getComputedStyle: dom.getComputedStyle.bind(dom),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const originals = { increase: api.increaseCampaignBudget, change: api.setCampaignRootAllocation, restart: api.restart, session: api.session };
afterEach(() => {
  api.increaseCampaignBudget = originals.increase;
  api.setCampaignRootAllocation = originals.change; api.restart = originals.restart; api.session = originals.session;
});

const BUDGET: CampaignBudgetView = {
  authority: { version: 1, costUsd: 90, toolCalls: 300, concurrency: 2, accounting: "managed_workers_only", unpriced: "stop" },
  state: "active", actual: { costUsd: 30, toolCalls: 40, includesEstimate: true }, outstanding: { costUsd: 30, toolCalls: 160 },
  remaining: { costUsd: 30, toolCalls: 100 }, occupied: 1, acceptedFollowUps: 0, reachedCheckpointsUsd: [],
  enforcement: "admission_and_best_effort_cancellation", externalWorkers: "unsupported",
  sessionLimits: { costBudgetUsd: null, maxToolCalls: null }, rootAllocation: { sessionId: "root", costUsd: 30, toolCalls: 100 },
  rootUsage: { costUsd: 30, toolCalls: 40, includesEstimate: true }, rootAllocationMaximum: { costUsd: 60, toolCalls: 200 }, costAccounting: "priced",
};

/** The reported state: a stopped Orchestrator that used its $30 while $30 is unallocated. */
function exhausted(budget: Partial<CampaignBudgetView> = {}, session: Partial<SessionView> = {}): SessionView {
  return { id: "root", status: "stopped", archived: false, updatedAt: 10, costUsd: 25, liveUsage: { tokensIn: 5, tokensOut: 0, costUsd: 5 }, costBudgetUsd: 30, maxToolCalls: 100, toolCallCount: 40,
    costCheckpointsUsd: null, maxChildSessions: 2,
    campaignAllocation: { rootSessionId: "root", generation: "gen-1", revision: 3, cost: "allocated", toolCalls: "allocated", reserved: true, exhausted: ["cost"] },
    orchestratorCampaign: { policyRevision: 4, budget: { ...BUDGET, ...budget } }, ...session } as unknown as SessionView;
}

/** The same, in a Full Control campaign `usr_owner` authorized, on a control plane with increases. */
function increasable(budget: Partial<CampaignBudgetView> = {}, session: Partial<SessionView> = {}): SessionView {
  const base = exhausted({ ceilingRevision: 0, ...budget }, session);
  return { ...base, orchestratorCampaign: { ...base.orchestratorCampaign!, control: { mode: "full_control",
    boundary: { authorizedByUserId: "usr_owner", budgetAuthority: base.orchestratorCampaign!.budget!.authority } } } } as unknown as SessionView;
}
const seenBy = (userId: string, element: React.ReactElement) =>
  <ViewerIdentityContext.Provider value={{ userId, shared: true, names: new Map() }}>{element}</ViewerIdentityContext.Provider>;

/** What the server answers once the allocation is `costUsd`. */
function raised(costUsd: number): SessionView {
  const before = exhausted();
  return exhausted({ rootAllocation: { sessionId: "root", costUsd, toolCalls: 100 }, remaining: { costUsd: 60 - costUsd, toolCalls: 100 } },
    { updatedAt: 20, costBudgetUsd: costUsd, campaignAllocation: { ...before.campaignAllocation!, revision: 4, exhausted: [] } });
}

async function render(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  const page = () => document.body;
  const button = (label: string) => [...page().querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label) ?? null;
  const input = (label: string) => {
    const found = [...page().querySelectorAll("label")].find((item) => item.textContent === label);
    return found ? document.getElementById(found.getAttribute("for")!) as HTMLInputElement : null;
  };
  return { page, button, input, text: () => page().textContent ?? "",
    fact: (term: string) => [...page().querySelectorAll("dt")].find((item) => item.textContent === term)?.nextElementSibling?.textContent ?? null,
    click: (label: string) => act(async () => { const found = button(label); assert.ok(found, `no ${label} button`); found.click(); }),
    type: (label: string, value: string) => act(async () => {
      const element = input(label); assert.ok(element, `no ${label} field`);
      element.focus();
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(element, value);
      element.dispatchEvent(new dom.InputEvent("input", { bubbles: true }) as unknown as Event);
      element.dispatchEvent(new dom.KeyboardEvent("keyup", { bubbles: true }) as unknown as Event);
      assert.equal(element.value, value);
    }),
    unmount: () => { act(() => root.unmount()); container.remove(); } };
}

test("the owner raises a used-up allocation, then restarts exactly the run they saw", async () => {
  const changes: unknown[] = [], restarts: unknown[] = [];
  api.setCampaignRootAllocation = async (id, request) => { changes.push([id, request]); return raised(50); };
  api.restart = async (id, options) => { restarts.push([id, options]); return { ...raised(50), status: "starting", updatedAt: 30 }; };
  const view = await render(<CampaignAllocation session={exhausted()} />);
  try {
    assert.match(view.text(), /The Orchestrator used its whole cost allocation, so it can't\s+continue\. Raise it, then restart the session\./);
    // Assigned, used, reserved, unallocated and the campaign's own limit are separate amounts.
    assert.match(view.fact("Assigned")!, /^\$30\.00, 100 tool calls/);
    assert.match(view.fact("Used")!, /^\$30\.00, 40 tool callsIncludes an estimate/);
    assert.match(view.fact("Reserved")!, /^\$0\.00, 60 tool calls/);
    assert.match(view.fact("Unallocated")!, /^\$30\.00, 100 tool calls/);
    assert.equal(view.fact("Campaign Limit"), "$90.00, 300 tool calls");
    assert.equal(view.fact("Session Limit"), null, "absent when the session has no limit of its own");
    assertNoDomNode(view.button("Restart Session"), "not offered while the server would refuse it");

    await view.click("Change Allocation");
    assert.match(view.text(), /More than the \$30\.00 already used, up to \$60\.00\./);
    assert.match(view.text(), /From 100 to 200 tool calls\. It can't go lower while the Orchestrator's reservation is held\./);
    for (const bad of ["", "0", "30", "60.01", "abc"]) {
      await view.type("Cost Allocation", bad);
      await view.click("Save Allocation");
      assert.equal(view.input("Cost Allocation")!.getAttribute("aria-invalid"), "true", bad);
      assert.match(view.text(), /Enter more than \$30\.00 and at most \$60\.00\./);
    }
    assert.equal(changes.length, 0, "no refused amount is sent");
    await view.type("Cost Allocation", "50");
    await view.click("Save Allocation");
    assert.deepEqual(changes, [["root", { costUsd: 50, basis: { generation: "gen-1", revision: 3, policyRevision: 4 } }]],
      "only the changed amount is sent, with the state it was chosen from");
    assert.match(view.text(), /Allocation ChangedRestart the session to continue its work\./);
    assert.match(view.fact("Assigned")!, /^\$50\.00/);
    assert.equal(restarts.length, 0, "saving never restarts by itself");
    assert.equal(document.activeElement?.textContent, "Restart Session");

    await view.click("Restart Session");
    assert.deepEqual(restarts, [["root", { expectedCampaignGeneration: "gen-1" }]]);
    assertNoDomNode(view.button("Restart Session"));
  } finally { view.unmount(); }
});

test("a stale choice shows the server's reason and the current amounts", async () => {
  api.setCampaignRootAllocation = async () => { throw new ApiError("The Orchestrator's allocation changed. Review the current amounts and try again.", 409); };
  api.session = async () => ({ session: raised(40) });
  const view = await render(<CampaignAllocation session={exhausted()} />);
  try {
    await view.click("Change Allocation");
    await view.type("Cost Allocation", "50");
    await view.click("Save Allocation");
    assert.match(view.text(), /Couldn't Change the AllocationThe Orchestrator's allocation changed\. Review the current amounts/);
    assert.match(view.fact("Assigned")!, /^\$40\.00/);
    assert.equal(view.input("Cost Allocation")!.value, "40", "the form starts again from the current amounts");
  } finally { view.unmount(); }
});

test("a refused restart shows capacity another session took, though the Orchestrator's own record did not change", async () => {
  api.restart = async () => { throw new ApiError("The campaign's owner can lower it.", 409); };
  const taken = { remaining: { costUsd: 10, toolCalls: 100 }, rootAllocationMaximum: { costUsd: 40, toolCalls: 200 } };
  const live = raised(50), saved = exhausted({ ...live.orchestratorCampaign!.budget!, remaining: { costUsd: 30, toolCalls: 100 } }, { ...live, orchestratorCampaign: undefined });
  const session = { ...saved, orchestratorCampaign: { ...live.orchestratorCampaign!, budget: { ...live.orchestratorCampaign!.budget!, remaining: { costUsd: 30, toolCalls: 100 } } } } as SessionView;
  api.setCampaignRootAllocation = async () => session;
  api.session = async () => ({ session: { ...session, orchestratorCampaign: { ...session.orchestratorCampaign!, budget: { ...session.orchestratorCampaign!.budget!, ...taken } } } as SessionView });
  // The live update has already arrived: the panel renders the saved allocation itself.
  let rerender!: (next: SessionView) => void;
  const Live = () => { const [value, set] = React.useState(exhausted()); rerender = set; return <CampaignAllocation session={value} />; };
  const view = await render(<Live />);
  try {
    await view.click("Change Allocation");
    await view.type("Cost Allocation", "50");
    await view.click("Save Allocation");
    await act(async () => rerender(session));
    assert.match(view.fact("Unallocated")!, /^\$30\.00/);
    await view.click("Restart Session");
    assert.match(view.text(), /The campaign's owner can lower it\./);
    assert.match(view.fact("Unallocated")!, /^\$10\.00/, "the fresh read wins at the same updatedAt");
    await act(async () => rerender({ ...session, orchestratorCampaign: { ...session.orchestratorCampaign!, budget: { ...session.orchestratorCampaign!.budget!, remaining: { costUsd: 5, toolCalls: 100 } } } } as SessionView));
    assert.match(view.fact("Unallocated")!, /^\$5\.00/, "and the next live change wins over it");
    await act(async () => rerender({ ...session }));
    assert.match(view.fact("Unallocated")!, /^\$30\.00/, "for good, even once the live amounts are what they were when it was read");

    // A read that a live change overtook is older than what the panel already shows.
    let answer!: () => void;
    const read = { ...session, orchestratorCampaign: { ...session.orchestratorCampaign!, budget: { ...session.orchestratorCampaign!.budget!, ...taken } } } as SessionView;
    api.session = () => new Promise((resolve) => { answer = () => resolve({ session: read }); });
    await view.click("Restart Session");
    await act(async () => rerender({ ...read, orchestratorCampaign: { ...read.orchestratorCampaign!, budget: { ...read.orchestratorCampaign!.budget!, remaining: { costUsd: 5, toolCalls: 100 } } } } as SessionView));
    await act(async () => answer());
    assert.match(view.fact("Unallocated")!, /^\$5\.00/, "the live amount stays");
  } finally { view.unmount(); }
});

test("a read still in flight when the owner saves again does not replace the saved amounts", async () => {
  let answer!: () => void;
  api.setCampaignRootAllocation = async () => { throw new ApiError("Try again.", 409); };
  api.session = () => new Promise((resolve) => { answer = () => resolve({ session: exhausted() }); });
  const view = await render(<CampaignAllocation session={exhausted()} />);
  try {
    await view.click("Change Allocation");
    await view.type("Cost Allocation", "50");
    await view.click("Save Allocation");
    api.setCampaignRootAllocation = async () => raised(50);
    await view.click("Save Allocation");
    assert.match(view.fact("Assigned")!, /^\$50\.00/);
    await act(async () => answer());
    assert.match(view.fact("Assigned")!, /^\$50\.00/);
    assert.ok(view.button("Restart Session"));
  } finally { view.unmount(); }
});

test("losing the campaign takes the change away at once, though a saved answer is still shown", async () => {
  const may = (allowed: boolean) => ({ changeCampaignAllocation: allowed ? { allowed } : { allowed, reason: "Only the campaign owner can change it." } }) as unknown as SessionView["commandPermissions"];
  api.setCampaignRootAllocation = async () => raised(50); // A mutation's answer carries no permissions.
  let rerender!: (next: SessionView) => void;
  const Live = () => { const [value, set] = React.useState(exhausted({}, { commandPermissions: may(true) })); rerender = set; return <CampaignAllocation session={value} />; };
  // Whether or not the live session has caught up with the saved change.
  for (const next of [raised(50), exhausted()]) {
    const view = await render(<Live />);
    try {
      await view.click("Change Allocation");
      await view.type("Cost Allocation", "50");
      await view.click("Save Allocation");
      assert.ok(view.button("Change Allocation"));
      await act(async () => rerender({ ...next, commandPermissions: may(false) }));
      assert.match(view.fact("Assigned")!, /^\$50\.00/);
      assertNoDomNode(view.button("Change Allocation"));
    } finally { view.unmount(); }
  }
});

test("an increase smaller than a cent is still offered, in full", async () => {
  const changes: Array<{ costUsd?: number }> = [];
  for (const most of [30.005, 30.009995, 30.0000005]) {
    api.setCampaignRootAllocation = async (_id, request) => { changes.push(request); return raised(most); };
    const view = await render(<CampaignAllocation session={exhausted({ rootAllocationMaximum: { costUsd: most, toolCalls: 200 },
      sessionLimits: { costBudgetUsd: most, maxToolCalls: null } })} />);
    try {
      await view.click("Change Allocation");
      const shown = /More than the \$30\.00 already used, up to \$([\d.]+\d)\./.exec(view.text())?.[1];
      assert.equal(shown, most === 30.0000005 ? "30.0000005" : String(most));
      await view.type("Cost Allocation", shown!);
      await view.click("Save Allocation");
      assert.equal(changes.at(-1)?.costUsd, most);
    } finally { view.unmount(); }
  }
});

test("no change is offered where the server would refuse every amount, and the reason is shown", async () => {
  for (const [session, reason] of [
    [exhausted({ remaining: { costUsd: 0, toolCalls: 0 }, rootAllocationMaximum: { costUsd: 30, toolCalls: 100 } }), /The campaign has no unreserved cost allowance left/],
    [exhausted({ sessionLimits: { costBudgetUsd: 30, maxToolCalls: null }, rootAllocationMaximum: { costUsd: 30, toolCalls: 100 } }), /can't go above the Orchestrator's own session limit of \$30\.00/],
    [exhausted({ state: "exhausted", reason: "Campaign allowance reached." }), /Campaign allowance reached\./],
    [exhausted({}, { commandPermissions: { configure: { allowed: true }, changeCampaignAllocation: { allowed: false, reason: "Only the campaign owner can change its Orchestrator's allocation." } } as never }),
      /Only the campaign owner can change its Orchestrator's allocation\./], // An admin, who may configure the session.
  ] as const) {
    const view = await render(<CampaignAllocation session={session} />);
    try {
      assert.match(view.text(), reason);
      assertNoDomNode(view.button("Change Allocation"));
    } finally { view.unmount(); }
  }
  // A control plane without the owner's route sends no root usage: the facts stay, the form doesn't.
  const older = await render(<CampaignAllocation session={exhausted({ rootUsage: undefined, rootAllocationMaximum: undefined })} />);
  try {
    assertNoDomNode(older.button("Change Allocation"));
    assert.equal(older.fact("Unallocated"), null);
  } finally { older.unmount(); }
});

test("a worker's allocation is shown as its Orchestrator's to set", async () => {
  const worker = exhausted({}, { id: "worker", orchestratorCampaign: undefined });
  const view = await render(<CampaignAllocation session={worker} />);
  try {
    assert.match(view.text(), /This session used its whole cost allocation.*Its Orchestrator can raise it\./s);
    assertNoDomNode(view.button("Change Allocation"));
  } finally { view.unmount(); }
});

test("Guardrails offers only what a session setting decides in a campaign", async () => {
  const saved: unknown[] = [];
  const session = exhausted() as unknown as GuardrailsDialogSession;
  const view = await render(<GuardrailsDialog session={session} configRefusal={null} onSave={async (patch) => { saved.push(patch); }} onClose={() => {}} />);
  try {
    for (const label of ["Recurring Cost Threshold", "Cost Checkpoints", "Tool-Call Threshold"]) assertNoDomNode(view.input(label), label);
    assert.doesNotMatch(view.text(), /mean no limit|Continue allows another equal amount/);
    assert.ok(view.button("Change Allocation"), "the recovery is in the same dialog");
    await view.type("Live Child Limit", "3");
    await view.click("Save Guardrails");
    assert.deepEqual(saved, [{ maxChildSessions: 3 }], "an independent limit still saves on its own");
  } finally { view.unmount(); }
});

test("a limit the campaign does not allocate stays editable but can't be cleared", async () => {
  const governed = exhausted();
  const session = { ...governed, campaignAllocation: { ...governed.campaignAllocation!, cost: "independent" as const, exhausted: [] } };
  const draft = guardrailDraft(session);
  assert.deepEqual(guardrailPatch(session, { ...draft, costBudgetUsd: "12", maxToolCalls: "5" }), { ok: true, patch: { costBudgetUsd: 12 } });
  assert.deepEqual(guardrailPatch(session, { ...draft, costBudgetUsd: "" }), { ok: false, errors: { costBudgetUsd: KEPT_LIMIT_ERROR } });
  assert.equal(guardrailSummary(session), "Campaign allocation: 100 tool calls. Pauses at $30.00 spent. Up to 2 live children.");
  assert.equal(guardrailSummary(governed), "Campaign allocation used up: $30.00, 100 tool calls. Up to 2 live children.");
});

test("an ordinary session's Guardrails are unchanged", async () => {
  const saved: unknown[] = [];
  const { campaignAllocation: _allocation, orchestratorCampaign: _campaign, ...ordinary } = exhausted();
  const view = await render(<GuardrailsDialog session={ordinary as unknown as GuardrailsDialogSession} configRefusal={null}
    onSave={async (patch) => { saved.push(patch); }} onClose={() => {}} />);
  try {
    assert.match(view.text(), /Empty cost and tool-call fields mean no limit\./);
    assert.doesNotMatch(view.text(), /Campaign Allocation/);
    await view.type("Recurring Cost Threshold", "");
    await view.type("Cost Checkpoints", "1, 2.50");
    await view.type("Tool-Call Threshold", "");
    await view.click("Save Guardrails");
    assert.deepEqual(saved, [{ costBudgetUsd: 0, costCheckpointsUsd: [1, 2.5], maxToolCalls: 0 }]);
  } finally { view.unmount(); }
});

test("an allocation past the campaign's limits asks the owner to confirm new totals, worked out for them", async () => {
  const sent: unknown[] = [];
  api.setCampaignRootAllocation = async () => { throw new Error("a redistribution can't do this"); };
  api.increaseCampaignBudget = async (id, request) => { sent.push([id, request]); return raised(200); };
  const view = await render(seenBy("usr_owner", <CampaignAllocation session={increasable()} />));
  try {
    await view.click("Change Allocation");
    assert.match(view.text(), /up to \$60\.00\. For more, you confirm a higher campaign limit next\./);
    await view.type("Cost Allocation", "200");
    await view.type("Tool-Call Allocation", "10000");
    await view.click("Save Allocation");
    assert.deepEqual(sent, [], "nothing is increased before the owner confirms it");
    // $30 and 100 calls stay reserved by the worker.
    assert.equal(view.input("New Campaign Cost Limit")!.value, "230");
    assert.equal(view.input("New Campaign Tool-Call Limit")!.value, "10100");
    assert.equal(view.fact("Campaign Cost Limit"), "$90.00 to $230.00");
    assert.equal(view.fact("Campaign Tool-Call Limit"), "300 tool calls to 10100 tool calls");
    assert.match(view.fact("Left Unallocated")!, /^\$0\.00, 0 tool calls.*leave room/);
    await view.click("Back");
    assert.equal(view.input("Cost Allocation")!.value, "200", "going back keeps what was entered");
    await view.click("Save Allocation");
    await view.type("New Campaign Cost Limit", "260.5");
    assert.match(view.fact("Left Unallocated")!, /^\$30\.50, 0 tool calls/);
    await view.type("New Campaign Cost Limit", "229");
    await view.click("Increase Campaign Limits");
    assert.match(view.text(), /Enter at least \$230\.00 to cover/);
    assert.deepEqual(sent, []);
    await view.type("New Campaign Cost Limit", "260.5");
    await view.click("Increase Campaign Limits");
    assert.deepEqual(sent, [["root", { costUsd: 260.5, toolCalls: 10_100, rootAllocation: { costUsd: 200, toolCalls: 10_000 },
      basis: { generation: "gen-1", revision: 3, policyRevision: 4, ceilingRevision: 0 } }]]);
    assert.match(view.text(), /Campaign Limits Increased.*Restart the session to continue/);
    assert.ok(view.button("Restart Session"));
  } finally { view.unmount(); }
});

test("an amount the campaign already has room for is still only a redistribution", async () => {
  const changes: unknown[] = [];
  api.increaseCampaignBudget = async () => { throw new Error("no increase was needed"); };
  api.setCampaignRootAllocation = async (_id, request) => { changes.push(request); return raised(60); };
  const view = await render(seenBy("usr_owner", <CampaignAllocation session={increasable()} />));
  try {
    await view.click("Change Allocation");
    await view.type("Cost Allocation", "60");
    await view.click("Save Allocation");
    assert.deepEqual(changes, [{ costUsd: 60, basis: { generation: "gen-1", revision: 3, policyRevision: 4 } }]);
  } finally { view.unmount(); }
});

test("the owner can increase only one limit, and a used-up campaign says what to do", async () => {
  const sent: Array<{ costUsd?: number; toolCalls?: number; rootAllocation?: unknown }> = [];
  const usedUp = increasable({ state: "exhausted", reason: "Campaign allowance reached.", actual: { costUsd: 90, toolCalls: 40 }, outstanding: { costUsd: 10, toolCalls: 60 }, remaining: { costUsd: 0, toolCalls: 200 },
    rootAllocation: { sessionId: "root", costUsd: 40, toolCalls: 100 } }, { campaignAllocation: { ...exhausted().campaignAllocation!, exhausted: [] } });
  api.increaseCampaignBudget = async (_id, request) => { sent.push(request); return raised(40); };
  const view = await render(seenBy("usr_owner", <CampaignAllocation session={usedUp} />));
  try {
    assert.match(view.text(), /Campaign Limits Used Up.*Campaign allowance reached\. None of its sessions can continue\. Increase the campaign's limits, then restart/);
    assertNoDomNode(view.button("Restart Session"));
    await view.click("Increase Campaign Limits");
    await view.type("New Campaign Cost Limit", "90");
    await view.click("Increase Campaign Limits");
    assert.match(view.text(), /Enter at least \$100\.00/, "the $10 the Orchestrator still reserves is covered too");
    await view.type("New Campaign Cost Limit", "120");
    await view.click("Increase Campaign Limits");
    assert.deepEqual(sent.map(({ costUsd, toolCalls, rootAllocation }) => [costUsd, toolCalls, rootAllocation]), [[120, undefined, undefined]]);
  } finally { view.unmount(); }
});

test("no increase is offered to anyone else, past the session's own limit, or where the campaign can't take one", async () => {
  const own = increasable({ sessionLimits: { costBudgetUsd: 80, maxToolCalls: null } });
  const custom = increasable();
  (custom.orchestratorCampaign as { control: unknown }).control = undefined;
  for (const [viewer, session] of [["usr_other", increasable()], ["usr_owner", custom], ["usr_owner", increasable({ ceilingRevision: undefined })],
    ["usr_owner", increasable({ state: "accounting_unavailable", reason: "Unpriced usage." })],
    ["usr_owner", increasable({}, { commandPermissions: { changeCampaignAllocation: { allowed: false, reason: "Viewer." } } as never })]] as const) {
    const view = await render(seenBy(viewer, <CampaignAllocation session={session} />));
    try { assertNoDomNode(view.button("Increase Campaign Limits")); } finally { view.unmount(); }
  }
  const view = await render(seenBy("usr_owner", <CampaignAllocation session={own} />));
  try {
    await view.click("Change Allocation");
    await view.type("Cost Allocation", "80.01");
    await view.click("Save Allocation");
    assert.match(view.text(), /at most \$80\.00\. That is the Orchestrator's own session limit/);
  } finally { view.unmount(); }
});

test("an ordinary change of the campaign's limits elsewhere starts the confirmation again from the current ones", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = (session: SessionView) => act(async () => root.render(seenBy("usr_owner", <CampaignAllocation session={session} />)));
  await show(increasable());
  try {
    const open = [...container.querySelectorAll("button")].find((item) => item.textContent === "Increase Campaign Limits")!;
    await act(async () => open.click());
    assert.equal(container.querySelector("input")!.value, "90");
    await show(increasable({ ceilingRevision: 1, authority: { ...BUDGET.authority, costUsd: 140 }, remaining: { costUsd: 80, toolCalls: 100 } }, { updatedAt: 30 }));
    assert.equal(container.querySelector("input")!.value, "140");
  } finally { act(() => root.unmount()); container.remove(); }
});
