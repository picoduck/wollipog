/** The campaign owner's increase of a Full Control campaign's own cost and tool-call limits: a new
 * authorization, unlike the redistribution in campaign-root-allocation.test.ts. These cover the
 * grant and its use after a restart, what it keeps, who may give it, and stale or repeated requests. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CampaignControl, IncreaseCampaignBudgetRequest } from "@wollipog/protocol";
import { CampaignBudgetLedger } from "./campaign-budget.js";
import { exhausted, harness } from "./campaign-allocation-test-fixture.js";
import { ControlPlaneDb, RUNNER_REPORTED_STOP } from "./db.js";
import type { HumanPrincipal } from "./identity.js";

type Harness = ReturnType<typeof harness>;
type Amounts = Omit<IncreaseCampaignBudgetRequest, "basis">;

const basisOf = (h: Harness) => ({ ...h.basis(), ceilingRevision: h.budget().ceilingRevision! });
const increase = (h: Harness, amounts: Amounts, by: HumanPrincipal = h.owner, basis = basisOf(h)) =>
  h.svc.increaseCampaignBudget("root", { ...amounts, basis }, by);
const spend = (h: Harness, id: string, costUsd: number) => {
  h.svc.onSessionEvent(id, { kind: "token_usage", inputTokens: 1, costUsd });
};
const callTools = (h: Harness, id: string, from: number, to: number) => {
  for (let n = from; n < to; n += 1) h.db.appendEvent(id, { kind: "tool_call", toolCallId: `${id}-${n}`, title: "Read", status: "completed" }, 8);
};
const boundary = (h: Harness, id = "root") =>
  (h.db.sessionOrchestratorPolicy(id)!.control as Extract<CampaignControl, { mode: "full_control" }>).boundary;
/** The smallest campaign total that lets the root hold `allocation`, as the form computes it. */
const totalFor = (h: Harness, kind: "costUsd" | "toolCalls", allocation: number) => {
  const view = h.budget(), used = view.rootUsage![kind];
  const reserved = h.db.campaignBudgets.active("root") ? Math.max(0, view.rootAllocation![kind]! - used) : 0;
  return view.actual[kind] + view.outstanding[kind] - used - reserved + allocation;
};
/** The whole campaign used up its cost: its worker reached the rest of the allowance. */
function usedUp() {
  const h = harness();
  h.make("worker", "root", { costBudgetUsd: 60, maxToolCalls: 100 });
  spend(h, "root", 29);
  spend(h, "worker", 61);
  assert.equal(h.budget().state, "exhausted");
  for (const id of ["root", "worker"]) {
    assert.equal(h.db.getSession(id)!.status, "stopped");
    h.db.settleSessionStopIntent(id, Date.now(), "runner_terminal");
  }
  return h;
}

test("an exhausted Orchestrator gets $200 and 10,000 calls above both campaign limits, restarts, and uses them", () => {
  const h = exhausted();
  try {
    h.make("second", "worker", { costBudgetUsd: 10, maxToolCalls: 40 });
    spend(h, "worker", 12);
    assert.equal(h.reallocate({ costUsd: 200, toolCalls: 10_000 }).ok, false, "redistribution alone can't reach it");
    const before = h.budget(), worker = h.db.campaignBudgets.allocation("worker"), second = h.db.campaignBudgets.allocation("second");
    const cost = totalFor(h, "costUsd", 200), tools = totalFor(h, "toolCalls", 10_000);
    assert.deepEqual([cost, tools], [240, 10_140], "the workers' $30 and $10, and 100 and 40 calls, stay theirs");
    const rootAllocation = { costUsd: 200, toolCalls: 10_000 };
    for (const short of [{ costUsd: cost - 0.01, toolCalls: tools }, { costUsd: cost, toolCalls: tools - 1 }]) {
      const refused = increase(h, { ...short, rootAllocation });
      assert.equal(refused.status, 409);
      assert.match(refused.error!, /Nothing was changed\..*at most/u);
    }
    assert.deepEqual(h.budget(), before, "a refused increase changes nothing at all");

    h.sent.length = 0;
    const result = increase(h, { costUsd: cost, toolCalls: tools, rootAllocation });
    assert.ok(result.ok, result.error ?? "refused");
    const after = h.budget();
    assert.deepEqual([after.authority.costUsd, after.authority.toolCalls], [240, 10_140]);
    assert.deepEqual([after.rootAllocation!.costUsd, after.rootAllocation!.toolCalls], [200, 10_000]);
    assert.deepEqual(after.actual, before.actual, "recorded spend stays");
    assert.deepEqual([h.db.campaignBudgets.allocation("worker"), h.db.campaignBudgets.allocation("second")], [worker, second]);
    assert.deepEqual(after.ceilingIncreases?.map((entry) => [entry.increasedByUserId, entry.from, entry.to]),
      [[h.owner.userId, { costUsd: 90, toolCalls: 300 }, { costUsd: 240, toolCalls: 10_140 }]]);
    assert.equal(h.db.getSession("root")!.status, "stopped");
    assert.deepEqual(h.sent.filter((message) => ["start_session", "prompt_session"].includes(message.type)), [], "nothing starts by itself");
    assert.ok(h.logs.some((line) => line.includes("campaign_budget_increased")));

    const restarted = h.svc.restart("root", { expectedCampaignGeneration: h.db.getSession("root")!.campaignAllocation!.generation });
    assert.ok(restarted.ok, restarted.error ?? "restart refused");
    const launch = h.sent.find((message) => message.type === "start_session")!;
    assert.deepEqual([launch.spec!.config.costBudgetUsd, launch.spec!.config.maxToolCalls], [200, 10_000]);
    assert.ok(h.budget().remaining.costUsd! < 1e-6);
    h.db.updateSessionStatus("root", "running", 9);
    spend(h, "root", 150);
    callTools(h, "root", 0, 9_000);
    assert.ok(h.budget().rootUsage!.costUsd > 90, "it spends past the campaign's former limit");
    assert.equal(h.budget().rootUsage!.toolCalls, 9_000);
    assert.equal(h.db.campaignBudgets.admissionError("root"), null);
    assert.equal(h.db.getSession("root")!.status, "running");
    spend(h, "root", 60);
    assert.equal(h.db.getSession("root")!.status, "stopped", "and its new allocation still stops it");
  } finally { h.db.close(); }
});

test("a campaign that used up its limits resumes only by its owner's increase, and restarts nothing", () => {
  const h = usedUp();
  try {
    const blocked = h.svc.restart("root");
    assert.match(blocked.error!, /Campaign allowance reached.*owner can increase its limits/u);
    assert.equal(h.reallocate({ costUsd: 50 }).ok, false);
    for (const [costUsd, pattern] of [[90, /above the current \$90\.00/u], [90.5, /must cover the \$90\.00.*\$1\.00/u]] as const) {
      const refused = increase(h, { costUsd });
      assert.equal(refused.status, 409);
      assert.match(refused.error!, pattern);
    }
    const onlyCalls = increase(h, { toolCalls: 400 });
    assert.match(onlyCalls.error!, /also reached its cost limit of \$90\.00/u);
    assert.equal(h.budget().state, "exhausted");

    h.sent.length = 0;
    const result = increase(h, { costUsd: 150 });
    assert.ok(result.ok, result.error ?? "refused");
    assert.deepEqual([h.budget().state, h.budget().reason, h.budget().authority.costUsd, h.budget().authority.toolCalls], ["active", undefined, 150, 300]);
    assert.equal(h.budget().actual.costUsd, 90, "no spend is refunded");
    assert.deepEqual(h.sent.filter((message) => ["start_session", "prompt_session"].includes(message.type)), []);
    for (const id of ["root", "worker"]) assert.equal(h.db.getSession(id)!.status, "stopped");
    assert.ok(h.svc.restart("root").ok);
    assert.match(h.svc.restart("worker").error!, /allocation/u, "the worker's own used-up allocation still holds");
  } finally { h.db.close(); }
});

test("an increase keeps the campaign's authority, decisions and other limits, and its boundary agrees with the ledger", () => {
  const h = exhausted({ authority: { concurrency: 2, acceptedFollowUps: 3 } });
  try {
    const revision = h.basis().policyRevision;
    const { budgetAuthority: before, ...authority } = boundary(h);
    const snapshot = { category: "pr_merge" as const, repository: "example/repo", pullRequest: 7, headSha: "a".repeat(40), intendedClosures: [],
      reviewResult: "merge" as const, requiredChecks: { headSha: "a".repeat(40), checkedAt: 10, status: "passed" as const, checks: [] } };
    for (const [id, approved] of [["approved", true], ["pending", false]] as const) {
      assert.ok(h.db.createWorkflowDecision({ requestId: id, occurrenceId: id, sessionId: "worker", controllingSessionId: "root", category: "pr_merge",
        resourceKey: id, resourceSnapshot: snapshot, resourceDigest: id, policyRevision: revision, authority: "human", createdAt: 10 }));
      if (approved) assert.ok(h.db.resolveWorkflowDecision(id, "human", "approved", 11));
    }
    assert.ok(increase(h, { costUsd: 120 }).ok);
    const { budgetAuthority: after, ...kept } = boundary(h);
    assert.deepEqual(kept, authority, "nothing but the limit is authorized again");
    assert.deepEqual(after, { ...before, costUsd: 120 });
    assert.deepEqual(h.budget().authority, after, "the ledger and the boundary agree");
    assert.equal(h.basis().policyRevision, revision);
    assert.deepEqual(["approved", "pending"].map((id) => h.db.workflowDecisionByOccurrence(id)?.status), ["approved", "pending"]);
    assert.equal(h.db.campaignBudgets.admissionError("worker"), null);
  } finally { h.db.close(); }
});

test("a limit left as it is must still cover usage and reservations, or it has to be increased too", () => {
  const h = harness();
  try {
    h.make("worker", "root", { costBudgetUsd: 60, maxToolCalls: 200 });
    // The worker overshot its $60 while the Orchestrator holds its $30, and the campaign ran out of calls.
    h.db.appendEvent("worker", { kind: "token_usage", inputTokens: 1, costUsd: 61 }, 5, { accrueUsage: true });
    callTools(h, "root", 0, 100);
    callTools(h, "worker", 0, 200);
    const before = h.budget();
    assert.deepEqual([before.state, before.actual.costUsd, before.outstanding.costUsd], ["exhausted", 61, 30]);
    const refused = increase(h, { toolCalls: 450 });
    assert.equal(refused.status, 409);
    assert.match(refused.error!, /cost limit of \$90\.00 no longer covers the \$61\.00 .* \$30\.00 they still reserve\. Increase that limit too/u);
    assert.deepEqual(h.budget(), before, "still used up, and no increase recorded");
    assert.ok(increase(h, { costUsd: 91, toolCalls: 450 }).ok);
    assert.equal(h.budget().state, "active");
  } finally { h.db.close(); }
});

test("a nested Orchestrator keeps its stored launch snapshot, and reads the campaign's current limits", () => {
  const h = harness({ authority: { costUsd: 120, checkpointsUsd: [100] } });
  try {
    const launched = structuredClone(h.db.sessionOrchestratorPolicy("root")!);
    h.db.createSession({ id: "nested", parentSessionId: "root", runnerId: "r", workspaceId: "w", agentId: "claude", title: "nested", useWorktree: false,
      creationActor: "agent", scope: h.db.sessionScope("root")!, driver: "claude-code", role: "orchestrator", orchestratorPolicy: launched,
      config: { model: "claude-opus-5-5", costBudgetUsd: 10, maxToolCalls: 40 }, now: 2 });
    assert.ok(h.control({ costUsd: 70, checkpointsUsd: [60] }, 2).ok);
    const snapshot = h.db.sessionOrchestratorPolicy("nested");
    const result = increase(h, { costUsd: 80 });
    assert.ok(result.ok, result.error ?? "refused");
    assert.ok(snapshot, "the snapshot parses");
    assert.deepEqual(h.db.sessionOrchestratorPolicy("nested"), snapshot, "and is not rewritten, as in any control change");
    const control = h.db.campaignProjection("nested")!.control!;
    assert.deepEqual(control.mode === "full_control" && control.boundary.budgetAuthority, h.budget().authority);
    assert.equal(h.budget().authority.costUsd, 80);
  } finally { h.db.close(); }
});

test("what was bound to the campaign's authority before an increase still holds after it", () => {
  const h = harness();
  try {
    const digest = () => h.db.campaignContinuationAuthorityDigest("root");
    const before = digest();
    assert.ok(before);
    assert.ok(increase(h, { costUsd: 120 }).ok);
    assert.ok(increase(h, { costUsd: 150.25, toolCalls: 400 }).ok);
    assert.equal(digest(), before, "a queued continuation isn't mistaken for one of an earlier authority");
    const again = h.svc.setCampaignFollowUpLimit("root", { acceptedFollowUps: 3, expectedRevision: 2 }, h.owner);
    assert.ok(again.ok, again.error ?? "refused");
    assert.notEqual(digest(), before, "a new policy revision is a new authority");
  } finally { h.db.close(); }
});

test("only the person who authorized the campaign may increase its limits, and only for a Full Control root", () => {
  const h = exhausted();
  try {
    h.db.createIdentityMember({ userId: "other", displayName: "Other", organizationId: h.owner.organizationId, role: "admin", now: 1 });
    const other: HumanPrincipal = { ...h.owner, userId: "other", actorId: "other", role: "admin", localBootstrap: false };
    assert.equal(increase(h, { costUsd: 100 }, other).status, 404);
    assert.equal(increase(h, { costUsd: 100 }, { ...h.owner, kind: "agent" } as never).status, 404);
    assert.equal(h.svc.increaseCampaignBudget("worker", { costUsd: 100, basis: basisOf(h) }, h.owner).status, 409);
    for (const bad of [{}, { rootAllocation: { costUsd: 40 } }, { costUsd: 0 }, { costUsd: Number.POSITIVE_INFINITY }, { costUsd: "100" }, { toolCalls: 400.5 },
      { costUsd: 100, concurrency: 9 }, { costUsd: 100, rootAllocation: {} }, { costUsd: 100, rootAllocation: { costUsd: -1 } },
      { costUsd: 100, rootAllocation: { costUsd: 40, sessionId: "worker" } }]) {
      assert.equal(increase(h, bad as never).status, 400, JSON.stringify(bad));
    }
    const { ceilingRevision: _omitted, ...partial } = basisOf(h);
    assert.equal(increase(h, { costUsd: 100 }, h.owner, partial as never).status, 400);

    // A co-owner through a team can see and restart it, but did not give this authorization.
    const team = h.db.createIdentityTeam({ teamId: "team", organizationId: h.owner.organizationId, name: "Team", memberUserIds: [h.owner.userId, "other"], now: 1 });
    h.db.raw().prepare("UPDATE session_ownership SET owner_kind='team', owner_id=? WHERE session_id IN ('root','worker')").run(team.teamId);
    const byTeam = increase(h, { costUsd: 100 }, other);
    assert.equal(byTeam.status, 403, byTeam.error ?? "");
    assert.match(byTeam.error!, /owner who authorized/u);
    assert.equal(h.budget().authority.costUsd, 90);
    assert.equal(h.budget().ceilingIncreases, undefined);
    // Nor does the author keep it once a Viewer.
    h.db.raw().prepare("UPDATE identity_memberships SET role='viewer' WHERE user_id=?").run(h.owner.userId);
    assert.equal(increase(h, { costUsd: 100 }).status, 403);
  } finally { h.db.close(); }
});

test("an increase resumes neither a revoked allowance nor one that can't be accounted for", () => {
  const revoked = harness();
  try {
    const at = basisOf(revoked);
    assert.ok(revoked.svc.setCampaignControl("root", { mode: "custom" }, 2, revoked.owner).ok);
    assert.equal(increase(revoked, { costUsd: 100 }, revoked.owner, at).status, 409);
    assert.equal(revoked.budget().state, "revoked");
  } finally { revoked.db.close(); }
  for (const known of [true, false]) {
    const h = usedUp();
    try {
      if (known) h.db.raw().prepare("UPDATE campaign_budgets SET state='accounting_unavailable', reason='Unpriced campaign usage detected.'").run();
      // Unpriced usage that arrived after the campaign had already stopped is found as it would resume.
      else h.db.campaignBudgets.markCostUnpriced("root");
      const refused = increase(h, { costUsd: 150 });
      assert.equal(refused.status, 409);
      assert.match(refused.error!, /Unpriced.*can't resume it/u);
      assert.equal(h.budget().authority.costUsd, 90);
      assert.equal(h.budget().state, known ? "accounting_unavailable" : "exhausted");
    } finally { h.db.close(); }
  }
});

test("an increase respects the Orchestrator's own limit, its Assistant thread's cap, and a campaign without that limit", () => {
  const own = exhausted({ rootCostLimit: 25 });
  try {
    const refused = increase(own, { costUsd: 200, rootAllocation: { costUsd: 40 } });
    assert.match(refused.error!, /own session limit of \$25\.00/u);
    assert.equal(own.budget().authority.costUsd, 90, "the campaign limit isn't raised without the allocation confirmed with it");
  } finally { own.db.close(); }
  const capped = exhausted();
  try {
    const member = capped.db.assistantThreads.member.bind(capped.db.assistantThreads);
    capped.db.assistantThreads.member = (id) => id === "root" ? { allowanceUsd: 100, managedCapUsd: null, ownerCapUsd: null } : member(id);
    assert.match(increase(capped, { costUsd: 100.01 }).error!, /\$100\.00 its Assistant thread allows/u);
    assert.ok(increase(capped, { costUsd: 100 }).ok);
  } finally { capped.db.close(); }
  const callsOnly = harness({ authority: { costUsd: undefined } });
  try {
    assert.match(increase(callsOnly, { costUsd: 100 }).error!, /no cost limit to increase/u);
    assert.ok(increase(callsOnly, { toolCalls: 301 }).ok);
    assert.equal(callsOnly.budget().authority.costUsd, undefined);
  } finally { callsOnly.db.close(); }
});

test("of two increases chosen from the same limits one applies, and a repeated one applies once", () => {
  const h = exhausted();
  try {
    const seen = basisOf(h), first = { costUsd: 150, rootAllocation: { costUsd: 80 } };
    assert.ok(increase(h, first, h.owner, seen).ok);
    const again = increase(h, first, h.owner, seen);
    assert.ok(again.ok, again.error ?? "a lost answer can't be retried");
    assert.equal(h.budget().ceilingIncreases?.length, 1);
    assert.equal(h.budget().rootReallocations?.length, 1);
    for (const other of [{ costUsd: 160 }, { costUsd: 150 }, { ...first, rootAllocation: { costUsd: 81 } }, { ...first, toolCalls: 400 }]) {
      const stale = increase(h, other, h.owner, seen);
      assert.equal(stale.status, 409, JSON.stringify(other));
      assert.match(stale.error!, /Review the current amounts/u);
    }
    assert.ok(increase(h, { costUsd: 170 }).ok, "the current amounts can be raised again");
    assert.equal(increase(h, first, h.owner, seen).status, 409, "a delayed copy never applies again");
    const beforeRestart = basisOf(h);
    assert.ok(h.svc.restart("root").ok);
    assert.equal(increase(h, { costUsd: 180 }, h.owner, beforeRestart).status, 409, "a restart makes the choice stale");
    assert.equal(increase(h, { costUsd: 180 }, h.owner, { ...basisOf(h), policyRevision: 1 }).status, 409);
    // A worker that reserves capacity between the choice and its confirmation is never displaced.
    const chosen = basisOf(h), needed = totalFor(h, "costUsd", 200);
    h.make("late", "worker", { costBudgetUsd: 15, maxToolCalls: 10 });
    assert.match(increase(h, { costUsd: needed, rootAllocation: { costUsd: 200 } }, h.owner, chosen).error!, /at most/u);
    assert.equal(h.budget().authority.costUsd, 170);
    assert.equal(h.db.campaignBudgets.allocation("late")!.costUsd, 15);
  } finally { h.db.close(); }
});

test("a control change made from the limits before an increase can't lower them again", () => {
  const h = harness();
  try {
    assert.ok(increase(h, { costUsd: 140 }).ok);
    const stale = h.control({ costUsd: 95 }, 2);
    assert.equal(stale.status, 409);
    assert.match(stale.error!, /limits were increased since/u);
    assert.equal(h.budget().authority.costUsd, 140);
    const reviewed = h.svc.setCampaignControl("root", { mode: "full_control", objective: "Finish the work", operations: ["implementation_question"],
      delegatablePolicyIds: [], budgetAuthority: { ...boundary(h).budgetAuthority!, costUsd: 95 } }, 2, h.owner,
      undefined, undefined, undefined, undefined, h.budget().ceilingRevision);
    assert.ok(reviewed.ok, reviewed.error ?? "a proposal made from the current limits is the owner's choice");
    assert.equal(h.budget().authority.costUsd, 95);
    assert.equal(h.budget().ceilingRevision, 2, "and any change of the limits counts");
  } finally { h.db.close(); }
});

test("a running Orchestrator keeps its limit while its machine is offline, but the campaign's can still be raised", () => {
  const h = harness();
  try {
    h.state.online = false;
    assert.match(increase(h, { costUsd: 150, rootAllocation: { costUsd: 80 } }).error!, /offline/u);
    assert.ok(increase(h, { costUsd: 150 }).ok);
    h.state.online = true;
    h.sent.length = 0;
    assert.ok(increase(h, { costUsd: 160, rootAllocation: { costUsd: 80 } }).ok);
    assert.deepEqual(h.sent.filter((message) => message.type === "rearm_governance").map((message) => message.config?.costBudgetUsd), [80]);
    assert.equal(h.db.getSession("root")!.status, "running");
  } finally { h.db.close(); }
});

test("a campaign from before increases existed gets one after the upgrade, and it survives a restart of the server", () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-budget-increase-")), database = join(dir, "control-plane.db");
  try {
    const h = harness({ database });
    h.db.raw().exec(`DROP TRIGGER campaign_budget_ceiling_revision; ALTER TABLE campaign_budgets DROP COLUMN ceiling_revision;
      DROP TABLE campaign_ceiling_increases`);
    CampaignBudgetLedger.install(h.db.raw());
    assert.equal(h.budget().ceilingRevision, 0);
    h.db.updateSessionStatus("root", "stopped", 5, RUNNER_REPORTED_STOP);
    assert.ok(increase(h, { costUsd: 0.1 + 100.2, toolCalls: 301 }).ok);
    h.db.close();
    const reopened = ControlPlaneDb.open(database);
    try {
      const view = reopened.campaignBudgets.view("root")!;
      assert.deepEqual([view.authority.costUsd, view.authority.toolCalls, view.ceilingRevision, view.ceilingIncreases?.length], [0.1 + 100.2, 301, 1, 1]);
      assert.equal(reopened.getSession("root")!.orchestratorCampaign?.budget?.authority.costUsd, 0.1 + 100.2);
    } finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
