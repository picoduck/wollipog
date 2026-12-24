/** A Full Control Orchestrator that used up its own campaign allocation stops, and cannot reallocate
 * for itself while stopped. These cover its owner's recovery: the change itself, what bounds it, who
 * may make it, and the guarded restart that follows. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, HUMAN_ONLY_PARENT_CONTROL_POLICY, PROTOCOL_VERSION, type CampaignAllocationBasis,
  type CampaignBudgetAuthority, type RunnerMetadata, type SessionEventPayload } from "@wollipog/protocol";
import { ControlPlaneDb, RUNNER_REPORTED_STOP } from "./db.js";
import { Hub } from "./hub.js";
import type { HumanPrincipal } from "./identity.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { SessionsService } from "./sessions.js";

type Sent = { type: string; sessionId?: string; config?: Record<string, unknown>;
  spec?: { sessionId: string; config: Record<string, unknown>; campaignBudgetDispatch?: { generation: string } } };

const live = (inputTokens: number): SessionEventPayload => ({ kind: "token_usage", model: "claude-opus-5-5", inputTokens, outputTokens: 0,
  pricingContext: { requestInputTokens: inputTokens }, liveUsage: "provisional" });

/** A running campaign: $90 and 300 tool calls, of which the root and one worker each reserve $30 and
 * 100 at first. */
function harness(options: { authority?: Partial<CampaignBudgetAuthority>; rootCostLimit?: number } = {}) {
  const db = ControlPlaneDb.open(":memory:");
  const identity = db.localIdentityContext();
  const owner: HumanPrincipal = { ...identity, kind: "human", actorId: identity.userId };
  const metadata: RunnerMetadata = { runnerId: "r", hostname: "test", os: "linux", version: "test",
    workspaces: [{ id: "w", name: "Repo", path: "/repo" }],
    agents: [{ id: "claude", name: "Claude", command: "claude", args: [], env: {}, driver: "claude-code", available: true,
      capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: true, orchestratorAdditive: true } }] };
  db.registerRunner(metadata, 1, PROTOCOL_VERSION);
  const rate = 0.000001; // A fixture rate, never live pricing.
  db.setUsageRateTable(new Map([["claude-opus-5-5", { inputCostPerToken: rate, outputCostPerToken: rate,
    cacheReadCostPerToken: rate, cacheCreationCostPerToken: rate }]]));
  const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
  policy.issueScope = { repository: "example/repo", issueNumbers: [1], revision: 1, authorizedByUserId: owner.userId, authorizedAt: 1 };
  policy.issueNumbers = [1];
  const make = (id: string, parentSessionId?: string, config: { costBudgetUsd?: number; maxToolCalls?: number } = {}) => {
    db.createSession({ id, parentSessionId, runnerId: "r", workspaceId: "w", agentId: "claude", title: id, useWorktree: false,
      creationActor: parentSessionId ? "agent" : "human",
      scope: { organizationId: owner.organizationId, owner: { kind: "user", userId: owner.userId } },
      driver: "claude-code", config: { model: "claude-opus-5-5", ...config }, now: 2,
      ...(!parentSessionId ? { role: "orchestrator", orchestratorPolicy: policy,
        parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } } } : {}) });
    db.updateSessionStatus(id, "running", 3);
  };
  make("root");
  if (options.rootCostLimit) db.updateSessionCostBudget("root", options.rootCostLimit, 3);
  const hub = new Hub(db);
  const state = { online: true, delivers: true };
  hub.isRunnerOnline = () => state.online;
  hub.sessionChangedById = () => {};
  const sent: Sent[] = [], logs: string[] = [];
  hub.sendToRunner = (_, message) => { if (state.delivers) sent.push(message as Sent); return state.delivers; };
  const svc = new SessionsService(db, hub, { info: (line) => logs.push(String(line)), warn() {}, error() {} });
  const control = (authority: Partial<CampaignBudgetAuthority> = {}, revision = 1) => svc.setCampaignControl("root", { mode: "full_control",
    objective: "Finish the work", operations: ["implementation_question"], delegatablePolicyIds: [],
    budgetAuthority: { version: 1, accounting: "managed_workers_only", unpriced: "stop", costUsd: 90, toolCalls: 300, concurrency: 2,
      ...options.authority, ...authority } }, revision, owner);
  const enabled = control();
  assert.ok(enabled.ok, enabled.error ?? "enable");
  const budget = () => db.campaignBudgets.view("root")!;
  const basis = (): CampaignAllocationBasis => {
    const session = db.getSession("root")!;
    return { generation: session.campaignAllocation!.generation, revision: session.campaignAllocation!.revision,
      policyRevision: session.orchestratorCampaign!.policyRevision };
  };
  /** The runner confirms the stop; its usage has not settled, so the reservation stays. */
  const confirmStop = () => { db.settleSessionStopIntent("root", Date.now(), "runner_terminal"); };
  const settle = () => {
    db.campaignBudgets.recordCheckpoint("root", { generation: db.campaignBudgets.dispatch("root")!.generation, historyEpoch: 0, throughSeq: 0, costUsd: 0 });
    return db.campaignBudgets.settleCheckpoint("root", { historyEpoch: 0, hydratedSeq: 0 });
  };
  return { db, svc, hub, owner, make, control, sent, logs, state, budget, basis, confirmStop, settle,
    reallocate: (request: { costUsd?: number; toolCalls?: number }, by = owner, at = basis()) =>
      svc.setCampaignRootAllocation("root", { ...request, basis: at }, by) };
}

/** The reported state: the root spent its $30, partly a live estimate, while $30 is unallocated. */
function exhausted(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options);
  h.make("worker", "root", { costBudgetUsd: 30, maxToolCalls: 100 });
  const limit = h.db.campaignBudgets.allocation("root")!.costUsd!;
  h.db.appendEvent("root", { kind: "token_usage", inputTokens: 1, costUsd: limit - 5 }, 5, { accrueUsage: true });
  h.svc.onSessionEvent("root", live(5_000_000));
  assert.equal(h.db.getSession("root")!.status, "stopped", "reaching its allocation stops the Orchestrator");
  h.confirmStop();
  assert.equal(h.budget().state, "active", "the campaign itself has allowance left");
  assert.equal(h.db.getSession("worker")!.status, "running");
  return h;
}

test("a stopped, exhausted Orchestrator recovers through its owner's reallocation and the ordinary restart", () => {
  const h = exhausted();
  try {
    const refused = h.svc.restart("root");
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /Orchestrator used its own campaign allocation.*owner can raise it.*Guardrails or Campaign Status/u);
    assert.doesNotMatch(refused.error!, /allocate_campaign_budget|envelope/u, "the owner is never sent to an internal command");

    // Every ordinary Guardrails edit of an allocated limit is still refused, and says where to go.
    for (const config of [{ costBudgetUsd: 50 }, { costBudgetUsd: 0 }, { maxToolCalls: 0 }, { costCheckpointsUsd: [1] }]) {
      const edit = h.svc.setConfig("root", config, { kind: "human", id: h.owner.userId });
      assert.equal(edit.ok, false);
      assert.match(edit.error!, /campaign allocation/u);
      assert.doesNotMatch(edit.error!, /allocate_campaign_budget/u);
    }
    assert.ok(h.svc.setConfig("root", { maxChildSessions: 3 }, { kind: "human", id: h.owner.userId }).ok, "an independent limit still saves");
    assert.equal(h.svc.restart("root").ok, false, "and does not address the exhaustion");

    const before = h.budget();
    assert.equal(before.rootUsage!.costUsd, 30);
    assert.equal(before.rootUsage!.includesEstimate, true);
    assert.deepEqual(h.db.getSession("root")!.campaignAllocation?.exhausted, ["cost"]);
    const result = h.reallocate({ costUsd: 50 });
    assert.ok(result.ok, result.error ?? "reallocation refused");
    const after = h.budget();
    assert.equal(after.rootAllocation!.costUsd, 50);
    assert.equal(after.rootAllocation!.toolCalls, before.rootAllocation!.toolCalls, "the other limit is untouched");
    assert.deepEqual(after.authority, before.authority, "the campaign's ceilings are untouched");
    assert.deepEqual(after.actual, before.actual, "no spend is refunded");
    assert.deepEqual(h.db.campaignBudgets.allocation("worker"), { sessionId: "worker", costUsd: 30, toolCalls: 100 }, "the worker keeps its reservation");
    assert.ok(after.actual.costUsd + after.outstanding.costUsd + after.remaining.costUsd! <= 90 + 1e-6);
    assert.equal(h.db.getSession("root")!.status, "stopped", "reallocating launches nothing");
    assert.equal(h.sent.filter((message) => message.type === "start_session").length, 0);
    assert.deepEqual(after.rootReallocations?.map((change) => [change.changedByUserId, change.from.costUsd, change.to.costUsd]),
      [[h.owner.userId, 30, 50]]);
    assert.ok(h.logs.some((line) => line.includes("campaign_root_allocation_changed")));

    const generation = h.db.getSession("root")!.campaignAllocation!.generation;
    const restarted = h.svc.restart("root", { expectedCampaignGeneration: generation });
    assert.ok(restarted.ok, restarted.error ?? "restart refused");
    const launches = h.sent.filter((message) => message.type === "start_session");
    assert.equal(launches.length, 1);
    assert.equal(launches[0]!.spec!.config.costBudgetUsd, 50, "the launch carries the new allocation");
    const again = h.svc.restart("root", { expectedCampaignGeneration: generation });
    assert.equal(again.ok, false, "a second restart of the state both tabs saw starts nothing");
    assert.match(again.error!, /already restarted/u);
    assert.equal(h.sent.filter((message) => message.type === "start_session").length, 1);
    assert.equal(h.sent.filter((message) => message.type === "prompt_session").length, 0, "no prompt is replayed");
    const view = h.budget();
    assert.ok(view.actual.costUsd + view.outstanding.costUsd <= 90 + 1e-6);
  } finally { h.db.close(); }
});

test("a settled root's reallocation is refused past what other sessions reserve, exactly at the boundary", () => {
  const h = exhausted();
  try {
    assert.ok(h.settle(), "the root's own reservation settles");
    const maximum = h.budget().rootAllocationMaximum!;
    assert.equal(maximum.costUsd, 60, "$90 less the worker's $30, whatever the root spent");
    const over = h.reallocate({ costUsd: maximum.costUsd! + 0.01 });
    assert.equal(over.ok, false);
    assert.equal(over.status, 409);
    assert.match(over.error!, /at most \$60\.00/u);
    assert.match(over.error!, /no session has reserved/u);
    assert.equal(h.budget().rootReallocations, undefined, "a refusal records and changes nothing");
    assert.ok(h.reallocate({ costUsd: maximum.costUsd! }).ok, "the boundary itself is available");
    assert.ok(h.svc.restart("root").ok);
    assert.ok(h.budget().remaining.costUsd! < 1e-6, "and leaves nothing unallocated");
    assert.throws(() => h.make("second", "worker", { costBudgetUsd: 1, maxToolCalls: 1 }), /unreserved/u, "so no one can take it twice");
  } finally { h.db.close(); }
});

test("capacity a worker takes after a reallocation refuses the restart, and names the owner's next step", () => {
  const h = exhausted();
  try {
    assert.ok(h.settle());
    assert.ok(h.reallocate({ costUsd: 60 }).ok);
    // A stopped, settled root reserves nothing, so another session can still take the capacity first.
    h.make("second", "worker", { costBudgetUsd: 20, maxToolCalls: 50 });
    const refused = h.svc.restart("root");
    assert.equal(refused.ok, false, "never a double allocation");
    assert.match(refused.error!, /campaign's owner can lower it/u);
    assert.doesNotMatch(refused.error!, /allocate_campaign_budget/u);
    assert.ok(h.reallocate({ costUsd: 40 }).ok, "a settled allocation can be lowered to what is left");
    assert.ok(h.svc.restart("root").ok);
  } finally { h.db.close(); }
});

test("an Orchestrator that used up both allocations needs both raised", () => {
  const h = exhausted();
  try {
    for (let n = 0; n < 100; n += 1) h.db.appendEvent("root", { kind: "tool_call", toolCallId: `t${n}`, title: "Read", status: "completed" }, 6);
    assert.deepEqual(h.db.getSession("root")!.campaignAllocation?.exhausted, ["cost", "tool_calls"]);
    const partial = h.reallocate({ costUsd: 50 });
    assert.equal(partial.ok, false);
    assert.match(partial.error!, /tool-call allocation above the 100 tool calls/u);
    for (const toolCalls of [100, 99]) assert.equal(h.reallocate({ costUsd: 50, toolCalls }).ok, false, "never at or below spent usage");
    assert.match(h.reallocate({ costUsd: 50, toolCalls: 201 }).error!, /at most 200 tool calls/u);
    assert.ok(h.reallocate({ costUsd: 50, toolCalls: 150 }).ok);
    assert.ok(h.svc.restart("root").ok);
  } finally { h.db.close(); }
});

test("only the campaign's owner may reallocate, and only for its root", () => {
  const h = exhausted();
  try {
    h.db.createIdentityMember({ userId: "other", displayName: "Other", organizationId: h.owner.organizationId, role: "admin", now: 1 });
    const other: HumanPrincipal = { ...h.owner, userId: "other", actorId: "other", role: "admin", localBootstrap: false };
    const byOther = h.reallocate({ costUsd: 50 }, other);
    assert.equal(byOther.ok, false);
    assert.equal(byOther.status, 404, "another person learns nothing about the campaign");
    const byAgent = h.svc.setCampaignRootAllocation("root", { costUsd: 50, basis: h.basis() }, { ...h.owner, kind: "agent" } as never);
    assert.equal(byAgent.status, 404);
    const worker = h.svc.setCampaignRootAllocation("worker", { costUsd: 50, basis: h.basis() }, h.owner);
    assert.equal(worker.ok, false, "a worker's allocation stays the Orchestrator's");
    for (const request of [{}, { costUsd: -1 }, { costUsd: Number.NaN }, { toolCalls: 1.5 }, { costUsd: 50, extra: 1 }, { costUsd: "50" }]) {
      assert.equal(h.reallocate(request as never).status, 400, JSON.stringify(request));
    }
    assert.equal(h.svc.setCampaignRootAllocation("root", { costUsd: 50 } as never, h.owner).status, 400, "a change must say what it was based on");
    assert.equal(h.budget().rootReallocations, undefined);
  } finally { h.db.close(); }
});

test("a choice made from stale amounts is refused, while the same change sent twice applies once", () => {
  const h = exhausted();
  try {
    const seen = h.basis();
    assert.ok(h.reallocate({ costUsd: 50 }, h.owner, seen).ok);
    assert.ok(h.reallocate({ costUsd: 50 }, h.owner, seen).ok, "a lost answer can be retried");
    assert.equal(h.budget().rootReallocations?.length, 1);
    const stale = h.reallocate({ costUsd: 60 }, h.owner, seen);
    assert.equal(stale.status, 409);
    assert.match(stale.error!, /Review the current amounts/u);
    assert.equal(h.budget().rootAllocation!.costUsd, 50);

    assert.equal(h.reallocate({ costUsd: 60 }, h.owner, { ...h.basis(), policyRevision: h.basis().policyRevision - 1 }).status, 409, "a changed boundary is stale too");
    const beforeRestart = h.basis();
    assert.ok(h.svc.restart("root").ok);
    assert.equal(h.reallocate({ costUsd: 60 }, h.owner, beforeRestart).status, 409, "and so is a restart");
    assert.ok(h.reallocate({ costUsd: 60 }).ok, "the current amounts apply to the running Orchestrator");
    assert.match(h.reallocate({ costUsd: 55 }).error!, /can't go below \$60\.00 until/u);
  } finally { h.db.close(); }
});

test("a delayed copy of an earlier change never undoes a later one that returned to the same amounts", () => {
  const h = exhausted();
  try {
    assert.ok(h.settle(), "a settled allocation can be lowered again");
    assert.ok(h.reallocate({ costUsd: 40 }).ok);
    const first = h.basis();
    assert.ok(h.reallocate({ costUsd: 50 }, h.owner, first).ok);
    assert.ok(h.reallocate({ costUsd: 40 }).ok, "the owner reconsiders");
    assert.equal(h.reallocate({ costUsd: 50 }, h.owner, first).status, 409);
    assert.equal(h.reallocate({ costUsd: 40 }, h.owner, first).status, 409, "nor does it count as the change that is current");
    assert.equal(h.budget().rootAllocation!.costUsd, 40);
    assert.equal(h.budget().rootReallocations?.length, 3);
  } finally { h.db.close(); }
});

test("an Orchestrator that was assigned no tool calls can be given the campaign's last one", () => {
  const h = harness({ authority: { costUsd: undefined, toolCalls: 1, concurrency: 1 } });
  try {
    assert.equal(h.budget().rootAllocation!.toolCalls, 0, "a one-call ceiling splits to nothing");
    assert.deepEqual(h.db.getSession("root")!.campaignAllocation?.exhausted, ["tool_calls"]);
    h.db.updateSessionStatus("root", "stopped", 5, RUNNER_REPORTED_STOP);
    assert.equal(h.svc.restart("root").ok, false);
    const given = h.reallocate({ toolCalls: 1 });
    assert.ok(given.ok, given.error ?? "refused");
    const restarted = h.svc.restart("root");
    assert.ok(restarted.ok, restarted.error ?? "restart refused");
  } finally { h.db.close(); }
});

test("a stopped root's change survives an unreachable machine; a running one's waits for it", () => {
  const h = exhausted();
  try {
    h.state.online = false; h.state.delivers = false;
    const saved = h.reallocate({ costUsd: 50 });
    assert.ok(saved.ok, saved.error ?? "an offline machine blocked the owner's change");
    assert.equal(h.db.getSession("root")!.costBudgetUsd, 50, "the session's limit and the ledger agree");
    assert.match(h.svc.restart("root").error!, /offline/u, "the restart keeps its own check");
    h.state.online = true; h.state.delivers = true;
    assert.ok(h.svc.restart("root").ok);

    h.state.delivers = false; // The connection drops between admission and delivery.
    const pending = h.reallocate({ costUsd: 60 });
    assert.ok(pending.ok);
    assert.equal(pending.data!.allocationDelivery, "pending");
    h.state.delivers = true;
    h.sent.length = 0;
    h.svc.recoverCampaignBudgetAllocations("r");
    assert.deepEqual(h.sent.filter((message) => message.sessionId === "root").map((message) => message.config?.costBudgetUsd), [60],
      "reconnecting delivers it once");
    h.state.online = false;
    assert.match(h.reallocate({ costUsd: 61 }).error!, /offline/u);
  } finally { h.db.close(); }
});

test("a reallocation never passes the Orchestrator's own session limit", () => {
  const h = exhausted({ rootCostLimit: 25 });
  try {
    assert.equal(h.budget().sessionLimits?.costBudgetUsd, 25);
    const refused = h.reallocate({ costUsd: 40 });
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /own session limit of \$25\.00/u);
  } finally { h.db.close(); }
});

test("a campaign whose own allowance is used up or revoked is not resumed by a reallocation", () => {
  for (const [stop, pattern] of [["exhausted", /reached/u], ["accounting_unavailable", /Unpriced/u]] as const) {
    const h = exhausted();
    try {
      h.db.campaignBudgets.stop("root", stop, stop === "exhausted" ? "Campaign allowance reached." : "Unpriced campaign usage detected.");
      const refused = h.reallocate({ costUsd: 50 });
      assert.equal(refused.ok, false);
      assert.match(refused.error!, pattern);
      assert.equal(h.budget().state, stop);
    } finally { h.db.close(); }
  }
});

test("changing an ended root's allocation keeps the final usage evidence its reservation settles from", () => {
  const h = exhausted();
  try {
    const generation = h.db.campaignBudgets.dispatch("root")!.generation;
    // History the control plane has not hydrated yet: the checkpoint can't settle.
    h.db.campaignBudgets.recordCheckpoint("root", { generation, historyEpoch: 0, throughSeq: 1_000, costUsd: 34 });
    assert.ok(h.reallocate({ costUsd: 50 }).ok);
    assert.equal(h.db.campaignBudgets.active("root"), true);
    assert.ok(h.db.campaignBudgets.settleCheckpoint("root", { historyEpoch: 0, hydratedSeq: 1_000 }), "it settles once history arrives");
    assert.equal(h.db.campaignBudgets.active("root"), false);
  } finally { h.db.close(); }
});

test("which limits an allowance governs is part of each session's view, and an ordinary session has none", () => {
  const h = harness({ authority: { costUsd: undefined } });
  try {
    const root = h.db.getSession("root")!;
    assert.deepEqual([root.campaignAllocation?.cost, root.campaignAllocation?.toolCalls], ["independent", "allocated"]);
    assert.ok(h.svc.setConfig("root", { costBudgetUsd: 5 }, { kind: "human", id: h.owner.userId }).ok, "a limit the campaign does not allocate stays editable");
    assert.match(h.reallocate({ costUsd: 50 }).error!, /no cost ceiling/u);
    h.make("worker", "root", { maxToolCalls: 10 });
    assert.equal(h.db.getSession("worker")!.campaignAllocation?.rootSessionId, "root");
    const before = h.db.getSession("worker")!.campaignAllocation;
    h.svc.onSessionEvent("worker", live(1_000));
    assert.deepEqual(h.db.getSession("worker")!.campaignAllocation, before, "a running turn's usage does not change the whole session for every reader");

    h.make("ordinary-parentless");
    const ordinary = h.db.getSession("ordinary-parentless")!;
    assert.equal(ordinary.campaignAllocation, undefined);
    for (const config of [{ costBudgetUsd: 9, maxToolCalls: 4, costCheckpointsUsd: [2] }, { costBudgetUsd: 0, maxToolCalls: 0, costCheckpointsUsd: [] }]) {
      assert.ok(h.svc.setConfig(ordinary.id, config, { kind: "human", id: h.owner.userId }).ok, "ordinary guardrails are unchanged");
    }
    assert.equal(h.db.getSession(ordinary.id)!.costBudgetUsd ?? null, null);
    h.db.updateSessionStatus(ordinary.id, "stopped", 9, RUNNER_REPORTED_STOP);
    assert.ok(h.svc.restart(ordinary.id).ok);
  } finally { h.db.close(); }
});

test("the Orchestrator's own limit bounds the change exactly, however fine it is", () => {
  for (const own of [30.009995, 30.0000005]) {
    const h = exhausted({ rootCostLimit: own });
    try {
      assert.equal(h.budget().rootAllocationMaximum!.costUsd, own);
      const refused = h.reallocate({ costUsd: 30.01 });
      assert.equal(refused.ok, false, "not the next cent");
      assert.match(refused.error!, /own session limit/u);
      const result = h.reallocate({ costUsd: own });
      assert.ok(result.ok, result.error ?? "refused");
      assert.equal(h.budget().rootAllocation!.costUsd, own);
    } finally { h.db.close(); }
  }
});
