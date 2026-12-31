/** Suggestions Wollipog asks a provider for itself (#5539): when the control plane says yes, and how
 * the usage they cost counts. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { accrueRatePricedUsage, DEFAULT_ORCHESTRATOR_DEFAULTS, PROMPT_SUGGESTION_USAGE_PARENT, PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL,
  type AgentCapabilities, type PromptSuggestionUsageRecord, type SessionConfig, type SessionEventPayload, type SessionSnapshot } from "@wollipog/protocol";
import { correctionFrame } from "./claude-cost-reconciliation.js";
import { harness as campaign } from "./campaign-allocation-test-fixture.js";
import { parseRateTable } from "./usage-pricing.js";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import type { HumanPrincipal } from "./identity.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { startPromptSuggestionRecovery } from "./prompt-suggestion-recovery.js";
import { SessionsService } from "./sessions.js";

const SUPPORTED = RUNNER_CAPABILITY_MIN_PROTOCOL.promptSuggestionRequests;
const NOW = Date.now();
type Status = Exclude<Parameters<ControlPlaneDb["updateSessionStatus"]>[1], "stopped">;
type Frame = { type: string; sessionId?: string; turnId?: string; personMessage?: boolean };

function harness(protocolVersion = PROTOCOL_VERSION) {
  const db = ControlPlaneDb.open(":memory:");
  const local = db.localIdentityContext();
  const principal: HumanPrincipal = { kind: "human", actorId: local.userId, ...local };
  db.registerRunner({ runnerId: "r", hostname: "h", os: "linux", version: "1",
    agents: [{ id: "a", name: "Codex", available: true, driver: "codex-app-server", command: "codex", args: [], env: {}, context: { kind: "native" },
      capabilities: { models: [], effortLevels: [], permissionModes: [], slashCommands: [] } as unknown as AgentCapabilities }],
    workspaces: [{ id: "ws", name: "Repo", path: "/repo" }] }, NOW, protocolVersion);
  const rate = { inputCostPerToken: 0.001, outputCostPerToken: 0.001, cacheReadCostPerToken: 0.001, cacheCreationCostPerToken: 0.001 };
  db.setUsageRateTable(new Map([["rated", rate]]));
  const create = (id: string, config: SessionConfig = {}, extra: Partial<Parameters<ControlPlaneDb["createSession"]>[0]> = {}) => {
    db.createSession({ id, runnerId: "r", workspaceId: "ws", agentId: "a", title: id, useWorktree: false,
      driver: "codex-app-server", config, now: NOW, scope: { organizationId: local.organizationId, owner: { kind: "user", userId: local.userId } }, ...extra });
    if (config.costBudgetUsd) db.updateSessionCostBudget(id, config.costBudgetUsd, NOW);
    if (config.costCheckpointsUsd) db.updateSessionCostCheckpoints(id, config.costCheckpointsUsd, NOW);
    db.updateSessionStatus(id, "idle", NOW);
  };
  /** The input and output tokens a session's totals hold. */
  const tokens = (id: string) => {
    const row = db.raw().prepare("SELECT input_tokens, output_tokens FROM sessions WHERE id=?").get(id) as Record<string, number>;
    return [row.input_tokens, row.output_tokens];
  };
  const sent: Frame[] = [];
  const hub = new Hub(db);
  hub.attachRunner("r", { send: (data: string) => { sent.push(JSON.parse(data) as Frame); } }, protocolVersion);
  const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} });
  /** The turns the runner was told to ask about, since the last call. */
  const asked = () => sent.splice(0).filter((frame) => frame.type === "request_prompt_suggestion").map((frame) => `${frame.sessionId}:${frame.turnId}`);
  const child = (id: string, parentSessionId: string, status: Status) => {
    create(id, {}, { parentSessionId });
    db.updateSessionStatus(id, status, NOW);
  };
  const status = (id: string, next: Status) => { svc.onSessionStatus(id, next); svc.retryDuePrompts(); };
  return { db, hub, svc, sent, local, principal, create, child, status, asked, tokens };
}

test("a turn a person started is asked about at once, whatever its child sessions do", () => {
  const h = harness();
  h.create("s"); h.child("worker", "s", "running");
  try {
    h.svc.onPromptSuggestionReady("r", "s", "t1", false);
    assert.deepEqual(h.asked(), ["s:t1"]);
  } finally { h.db.close(); }
});

test("a turn that started by itself waits for every child session, then is asked about once", () => {
  const h = harness();
  h.create("s"); h.child("worker", "s", "idle"); h.child("nested", "worker", "running");
  try {
    h.svc.onPromptSuggestionReady("r", "s", "t1", true);
    h.status("worker", "running"); h.status("worker", "completed");
    assert.deepEqual(h.asked(), [], "a grandchild still works");
    h.status("nested", "idle");
    assert.deepEqual(h.asked(), ["s:t1"]);
    h.svc.retryDuePrompts();
    assert.deepEqual(h.asked(), []);
    h.svc.onPromptSuggestionReady("r", "s", "t2", true);
    assert.deepEqual(h.asked(), ["s:t2"], "nothing is running now");
  } finally { h.db.close(); }
});

for (const state of ["running", "provider_running", "continuation_pending"] as const) {
  test(`a child's background work (${state}) holds its parent's automatic turn back`, () => {
    const h = harness();
    h.create("s"); h.child("worker", "s", "idle");
    const background = h.db.raw().prepare("UPDATE sessions SET background_work_state=? WHERE id='worker'");
    try {
      background.run(state);
      h.svc.onPromptSuggestionReady("r", "s", "t1", true);
      assert.deepEqual(h.asked(), []);
      background.run(null); h.svc.retryDuePrompts();
      assert.deepEqual(h.asked(), ["s:t1"]);
    } finally { h.db.close(); }
  });
}

test("a review the session asked for holds its automatic turn back until the review ends", () => {
  const h = harness();
  h.create("s");
  try {
    h.db.raw().prepare(`INSERT INTO review_sessions (review_session_id,requester_session_id,runner_id,repository,pr_number,head_sha,reviewer,state,
      created_at,updated_at) VALUES ('v','s','r','example/repo',1,'abc','codex','running',1,1)`).run();
    h.svc.onPromptSuggestionReady("r", "s", "t1", true);
    assert.deepEqual(h.asked(), []);
    h.db.raw().exec("UPDATE review_sessions SET state='completed'");
    h.svc.retryDuePrompts();
    assert.deepEqual(h.asked(), ["s:t1"]);
  } finally { h.db.close(); }
});

test("while a turn waits for child sessions, a newer turn replaces it and a new turn or a card drops it", () => {
  const h = harness();
  h.create("s"); h.child("worker", "s", "running");
  try {
    h.svc.onPromptSuggestionReady("r", "s", "t1", true);
    h.svc.onPromptSuggestionReady("other", "s", "t1", true);
    h.svc.retryDuePrompts();
    h.db.updateSessionStatus("worker", "idle", NOW); h.svc.retryDuePrompts();
    assert.deepEqual(h.asked(), ["s:t1"], "another runner's offer changes nothing");
    h.db.updateSessionStatus("worker", "running", NOW);
    h.svc.onPromptSuggestionReady("r", "s", "t2", true);
    h.status("s", "running"); h.status("worker", "idle"); h.status("s", "idle");
    assert.deepEqual(h.asked(), [], "the session moved on while it waited");
    h.db.updateSessionStatus("worker", "running", NOW);
    h.svc.onPromptSuggestionReady("r", "s", "t3", true);
    h.svc.onPromptSuggestionReady("r", "s", "t4", true);
    h.status("worker", "idle");
    assert.deepEqual(h.asked(), ["s:t4"]);
  } finally { h.db.close(); }
});

test("an Orchestrator is asked about while its campaign runs and after it completes, once nothing works", () => {
  const h = harness();
  const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
  h.create("root", {}, { role: "orchestrator", orchestratorPolicy: policy });
  h.child("worker", "root", "running");
  try {
    h.svc.onPromptSuggestionReady("r", "root", "t1", true);
    assert.deepEqual(h.asked(), []);
    h.status("worker", "completed");
    assert.deepEqual(h.asked(), ["root:t1"]);
    h.db.raw().exec("UPDATE sessions SET archived=1 WHERE id='worker'");
    h.svc.onPromptSuggestionReady("r", "root", "t2", true);
    assert.deepEqual(h.asked(), ["root:t2"]);
  } finally { h.db.close(); }
});

test("nothing is asked when a suggestion could not be shown or sent", () => {
  const h = harness();
  const refuses = (label: string, prepare: (id: string) => void) => {
    h.create(label); prepare(label);
    h.svc.onPromptSuggestionReady("r", label, "t", false);
    assert.deepEqual(h.asked(), [], label);
  };
  try {
    refuses("a new turn runs", (id) => h.db.updateSessionStatus(id, "running", NOW));
    refuses("archived", (id) => h.db.raw().prepare("UPDATE sessions SET archived=1 WHERE id=?").run(id));
    refuses("a question waits", (id) => h.db.setPendingApproval(id, { requestId: "q", title: "Which?", kind: "question", options: [] } as never));
    h.create("s");
    h.svc.onPromptSuggestionReady("other", "s", "t", false);
    h.svc.onPromptSuggestionReady("r", "missing", "t", false);
    for (const turnId of [undefined, 7, "", "x".repeat(257)]) h.svc.onPromptSuggestionReady("r", "s", turnId, false);
    assert.deepEqual(h.asked(), []);
    h.db.setPromptSuggestionsEnabled(h.local.userId, false);
    h.svc.onPromptSuggestionReady("r", "s", "t", false);
    assert.deepEqual(h.asked(), [], "the setting is off");
    h.db.setPromptSuggestionsEnabled(h.local.userId, true);
    h.svc.onPromptSuggestionReady("r", "s", "t", false);
    assert.deepEqual(h.asked(), ["s:t"]);
  } finally { h.db.close(); }
});

test("a runner that cannot ask is never told to", () => {
  const h = harness(SUPPORTED - 1);
  h.create("s");
  try {
    h.svc.onPromptSuggestionReady("r", "s", "t", false);
    assert.deepEqual(h.asked(), []);
  } finally { h.db.close(); }
});

test("once a budget over the session is reached, nothing is asked", () => {
  const spend = { kind: "token_usage", model: "rated", inputTokens: 100, costUsd: 1 } as const;
  for (const [label, config, daily] of [["its own budget", { costBudgetUsd: 1 }, null], ["a checkpoint", { costCheckpointsUsd: [1] }, null],
    ["the daily budget", {}, 1], ["a budget above what was spent", { costBudgetUsd: 2 }, 2]] as const) {
    const h = harness();
    h.create("s", config as SessionConfig);
    h.db.setUsageDailyBudget(h.local.organizationId, daily, NOW);
    try {
      h.db.appendEvent("s", spend, Date.now(), { accrueUsage: true });
      h.svc.onPromptSuggestionReady("r", "s", "t", false);
      assert.deepEqual(h.asked(), label.startsWith("a budget") ? ["s:t"] : [], label);
      assert.equal(h.db.getSession("s")!.pendingApproval, null, "and asking raises no card");
    } finally { h.db.close(); }
  }
});

test("a campaign that is paused or out of allowance asks for nothing", () => {
  for (const [label, prepare] of [["running", () => {}],
    ["paused", (h) => assert.ok(h.svc.setCampaignPause("root", { action: "pause" }, h.owner).ok)],
    ["out of allowance", (h) => h.db.appendEvent("root", { kind: "token_usage", inputTokens: 1,
      costUsd: h.db.campaignBudgets.allocation("root")!.costUsd! }, NOW, { accrueUsage: true })]] as Array<[string, (h: ReturnType<typeof campaign>) => void]>) {
    const h = campaign();
    try {
      h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(PROTOCOL_VERSION);
      h.db.updateSessionStatus("root", "idle", NOW);
      prepare(h);
      h.sent.length = 0;
      h.svc.onPromptSuggestionReady("r", "root", "t", false);
      assert.equal(h.sent.filter((frame) => frame.type === "request_prompt_suggestion").length, label === "running" ? 1 : 0, label);
    } finally { h.db.close(); }
  }
});

test("only a message a signed-in person sends is marked as one, and only for a runner that knows the mark", async () => {
  for (const [protocol, expected] of [[PROTOCOL_VERSION, true], [SUPPORTED - 1, undefined]] as const) {
    const h = harness(protocol);
    h.create("s");
    const prompts = () => h.sent.splice(0).filter((frame) => frame.type === "prompt_session").map((frame) => frame.personMessage);
    try {
      assert.ok((await h.svc.promptFromHuman(h.principal, "s", "Look at this")).ok);
      assert.deepEqual(prompts(), [expected]);
      h.db.updateSessionStatus("s", "idle", NOW);
      assert.ok(h.svc.prompt("s", "Continue").ok);
      assert.deepEqual(prompts(), [undefined], "an automation, a child's report or a continuation");
    } finally { h.db.close(); }
  }
});

/** What a suggestion used, as a turn's record or one of its own carries it. */
const used = (usage: Partial<PromptSuggestionUsageRecord> = {}): PromptSuggestionUsageRecord => ({ id: "a", at: NOW,
  model: "rated", inputTokens: 900, outputTokens: 100, pricingContext: { requestInputTokens: 900 }, ...usage });
const suggestion = (usage?: Partial<PromptSuggestionUsageRecord>): SessionEventPayload =>
  ({ kind: "token_usage", parentToolUseId: PROMPT_SUGGESTION_USAGE_PARENT, promptSuggestions: [used(usage)] });

test("a turn's record that carries a suggestion is checked at once against both, and its own figures stay its own", () => {
  for (const [label, config, daily, card, holds] of [["session budget", { costBudgetUsd: 1 }, null, "cost_budget", 0],
    ["checkpoint", { costCheckpointsUsd: [1] }, null, "cost_checkpoint", 1], ["daily budget", {}, 1, "daily_budget", 1]] as const) {
    const h = harness();
    h.create("s", config as SessionConfig);
    h.db.setUsageDailyBudget(h.local.organizationId, daily, NOW);
    try {
      h.db.updateSessionStatus("s", "running", NOW);
      h.svc.onSessionEvent("s", { kind: "token_usage", model: "rated", inputTokens: 500, outputTokens: 0, promptSuggestions: [used({ inputTokens: 500 })] });
      const session = h.db.getSession("s")!;
      assert.deepEqual([session.costUsd, h.tokens("s"), session.pendingApproval?.kind], [1.1, [1_000, 100], card], label);
      const frames = (type: string) => h.sent.filter((frame) => frame.type === type) as unknown as Array<{ costUsd: number; promptSuggestionCostUsd?: number }>;
      assert.deepEqual(frames("priced_session_cost").map(({ costUsd, promptSuggestionCostUsd }) => [costUsd, promptSuggestionCostUsd]), [[1.1, 0.6]], `${label}: one price`);
      assert.equal(frames("rearm_governance").length, holds, `${label}: the queue is held where the runner does not check the limit itself`);
    } finally { h.db.close(); }
  }
});

test("a suggestion's usage joins the session's totals and passes a budget without a card; the next real usage is gated", () => {
  for (const [label, config, daily, card] of [["session budget", { costBudgetUsd: 1 }, null, "cost_budget"],
    ["checkpoint", { costCheckpointsUsd: [1] }, null, "cost_checkpoint"], ["daily budget", {}, 1, "daily_budget"]] as const) {
    const h = harness();
    h.create("s", config as SessionConfig); h.create("sibling");
    h.db.setUsageDailyBudget(h.local.organizationId, daily, NOW);
    try {
      h.db.updateSessionStatus("s", "running", NOW);
      const before = h.db.getSession("s")!;
      h.svc.onSessionEvent("s", suggestion());
      const after = h.db.getSession("s")!;
      assert.equal(after.costUsd, 1, `${label}: the cost counts`);
      assert.deepEqual(h.tokens("s"), [900, 100]);
      assert.deepEqual([after.status, after.pendingApproval, after.contextTokensUsed, after.contextWindow],
        ["running", null, before.contextTokensUsed, before.contextWindow], `${label}: nothing else changes`);
      assert.equal(h.db.getSession("sibling")!.pendingApproval, null, "nor any other session of the person");
      assert.deepEqual(h.sent.filter((frame) => ["cancel_turn", "stop_session"].includes(frame.type)), []);
      h.svc.onSessionEvent("s", { kind: "token_usage", model: "rated", inputTokens: 1, outputTokens: 0 });
      assert.equal(h.db.getSession("s")!.pendingApproval?.kind, card, `${label}: the next real usage sees the total`);
    } finally { h.db.close(); }
  }
});

test("a suggestion without a rate adds its tokens and never an unpriced-cost card", () => {
  for (const [config, daily] of [[{ costBudgetUsd: 5 }, null], [{}, 5], [{ costCheckpointsUsd: [5] }, null]] as const) {
    const h = harness();
    h.create("s", config as SessionConfig); h.create("sibling");
    h.db.setUsageDailyBudget(h.local.organizationId, daily, NOW);
    try {
      h.db.updateSessionStatus("s", "running", NOW);
      h.svc.onSessionEvent("s", suggestion({ model: "no-rate" }));
      h.svc.onSessionEvent("s", { kind: "token_usage", model: "rated", inputTokens: 10, outputTokens: 0 });
      h.svc.onSessionStatus("s", "idle");
      const session = h.db.getSession("s")!;
      assert.deepEqual([h.tokens("s"), session.pendingApproval, session.status], [[910, 100], null, "idle"]);
      assert.equal(h.db.getSession("sibling")!.pendingApproval, null);
      h.svc.onPromptSuggestionReady("r", "s", "t", false);
      assert.deepEqual(h.asked(), ["s:t"], "nor does it stop later suggestions");
    } finally { h.db.close(); }
  }
});

test("a suggestion that spends a campaign's allowance stops nothing by itself; the next real usage does", () => {
  const h = campaign();
  try {
    const limit = h.db.campaignBudgets.allocation("root")!.costUsd!;
    h.svc.onSessionEvent("root", suggestion({ model: "claude-opus-5-5", inputTokens: 1, costUsd: limit }));
    assert.equal(h.db.getSession("root")!.status, "running");
    assert.equal(h.db.getSession("root")!.costUsd, limit);
    h.svc.onSessionEvent("root", { kind: "token_usage", model: "claude-opus-5-5", inputTokens: 1, outputTokens: 0 });
    assert.equal(h.db.getSession("root")!.status, "stopped");
  } finally { h.db.close(); }
});

test("a parked pull request watch, a child's or the session's own, holds an automatic turn back until it ends", () => {
  for (const parked of ["worker", "s"]) {
    const h = harness();
    h.create("s"); h.child("worker", "s", "idle");
    try {
      const request = h.svc.requestPullRequestWatch(parked, { repository: "example/repo", number: 1, headSha: "a".repeat(40) });
      assert.ok(request.ok, request.error);
      h.svc.onPromptSuggestionReady("r", "s", "t1", true);
      h.svc.retryDuePrompts();
      assert.deepEqual(h.asked(), [], parked);
      h.db.raw().exec("UPDATE pull_request_watches SET state='cancelled'");
      h.svc.retryDuePrompts();
      assert.deepEqual(h.asked(), ["s:t1"], parked);
    } finally { h.db.close(); }
  }
});

test("a suggestion made yesterday and reported today counts toward yesterday's budget", () => {
  const h = harness();
  h.create("s");
  h.db.setUsageDailyBudget(h.local.organizationId, 1, NOW);
  try {
    h.db.updateSessionStatus("s", "running", NOW);
    h.svc.onSessionEvent("s", suggestion({ at: Date.now() - 86_400_000 }));
    assert.ok(h.db.getSession("s")!.updatedAt >= NOW, "the session itself changed now");
    h.svc.onSessionEvent("s", { kind: "token_usage", model: "rated", inputTokens: 1, outputTokens: 0 });
    const session = h.db.getSession("s")!;
    assert.deepEqual([session.costUsd, session.pendingApproval], [1.001, null]);
    assert.equal(h.db.userCostTodayUsd(h.local.organizationId, h.local.userId), 0.001);
  } finally { h.db.close(); }
});

const SNAPSHOT: SessionSnapshot = { id: "s", workspaceId: "ws", agentId: "a", title: "s", status: "stopped", driver: "codex-app-server", useWorktree: false,
  worktreePath: null, config: { model: "no-rate" }, preview: null, pendingApproval: null, tokensIn: 0, tokensOut: 0, costUsd: 0, seq: 0, historyEpoch: 20,
  createdAt: NOW, updatedAt: NOW };

test("however a control plane gets a history, each suggestion counts once, on its own day, and never through a snapshot", () => {
  const yesterday = NOW - 86_400_000;
  const turn = (inputTokens: number, extra = {}): SessionEventPayload => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 100, ...extra });
  const made = (at: number, extra = {}) => suggestion({ id: `s${at}`, at, ...extra });
  const carrying = (...ats: number[]) => ({ promptSuggestions: ats.map((at) => used({ id: `s${at}`, at })) });
  const histories: Array<[string, SessionEventPayload[]]> = [
    ["only a suggestion", [made(yesterday)]],
    ["a turn, then a suggestion", [turn(900), made(yesterday)]],
    ["suggestions between and after turns", [turn(900), made(yesterday), turn(1_900), made(yesterday + 1)]],
    ["a cost the provider reports for both", [turn(900, { costUsd: 0.25 }), made(yesterday, { costUsd: 0.125 }), turn(400, { costUsd: 0.5 })]],
    ["a suggestion without a rate", [turn(900), made(yesterday, { model: "no-rate" }), turn(400)]],
    ["one the runner recorded twice around a crash", [turn(900), made(yesterday), made(yesterday), turn(400)]],
    ["a turn that carries one", [turn(900), turn(1_900, carrying(yesterday)), turn(400)]],
    ["a turn that carries two, whose costs its provider reports", [turn(900, { costUsd: 0.25, ...carrying(yesterday, yesterday + 1) }), made(yesterday + 2)]],
    ["one carried again after a crash, then once more on its own", [turn(900, carrying(yesterday)), turn(400, carrying(yesterday, yesterday + 1)), made(yesterday)]],
  ];
  const live = harness(), restored = harness(); // one session for each case
  let cases = 0;
  try { for (const [label, events] of histories) for (let kept = 0; kept <= events.length; kept++) for (const mode of ["entries", "no entries", "incomplete"] as const) {
      const id = `s${++cases}`;
      const today = (h: typeof live) => h.db.userCostTodayUsd(h.local.organizationId, h.local.userId);
      const spentBefore = new Map([live, restored].map((h) => [h, today(h)]));
      let ordinary: ReturnType<typeof accrueRatePricedUsage> = [], tokensIn = 0, tokensOut = 0;
      let acknowledged: { costUsd: number; promptSuggestionCostUsd?: number } = { costUsd: 0 };
      const base = { ...SNAPSHOT, id, config: { model: "rated" }, ...(mode === "no entries" ? {} : { ratePricedUsage: [] }) };
      for (const h of [live, restored]) {
        h.create(id, { model: "rated" });
        h.db.updateSessionFromSnapshot(id, base, NOW);
        if (mode === "incomplete") h.db.raw().prepare("UPDATE usage_session_state SET rate_priced_status=1 WHERE session_id=?").run(id);
      }
      const page = (h: typeof live, from: number, to: number, historyEpoch = 20) => assert.equal(h.db.appendHydratedPage(id,
        { afterSeq: from, historyEpoch, eventEpoch: h.db.getSession(id)!.eventEpoch ?? 0 },
        events.slice(from, to).map((payload, index) => ({ seq: from + index + 1, ts: NOW, payload }))).applied, true);
      page(restored, 0, kept);
      const seen = new Set<string>();
      let turnTokens = 0, spentToday = 0, spent = 0;
      for (const payload of events) {
        live.sent.splice(0);
        live.svc.onSessionEvent(id, payload);
        const usage = payload as Extract<SessionEventPayload, { kind: "token_usage" }>;
        const count = (one: PromptSuggestionUsageRecord | typeof usage) => {
          const cost = one.costUsd ?? (one.model === "rated" ? (one.inputTokens! + one.outputTokens!) / 1_000 : 0);
          spent += cost; tokensIn += one.inputTokens!; tokensOut += one.outputTokens!;
          return cost;
        };
        const frames = live.sent.filter((sent) => sent.type === "priced_session_cost") as unknown as Array<typeof acknowledged>;
        assert.equal(frames.length, usage.parentToolUseId ? 0 : 1, "the runner learns the whole total with each turn's usage, in one price");
        if (frames[0]) acknowledged = frames[0];
        if (!usage.parentToolUseId) {
          // What the runner's own record holds: turns' usage, and the price it was last told.
          ordinary = accrueRatePricedUsage(ordinary!, payload); turnTokens += usage.inputTokens!;
          spentToday += count(usage);
        }
        for (const one of usage.promptSuggestions ?? []) if (!seen.has(one.id)) { seen.add(one.id); count(one); }
      }
      const costUsd = acknowledged.costUsd - (acknowledged.promptSuggestionCostUsd ?? 0);
      const snapshot = (h: typeof live, historyEpoch = 20) => h.db.updateSessionFromSnapshot(id, { ...base, seq: events.length, historyEpoch,
        tokensIn: turnTokens, tokensOut: tokensOut - seen.size * 100, costUsd, acknowledgedCostUsd: costUsd,
        ...(mode === "no entries" ? {} : { ratePricedUsage: [...ordinary!] }) }, NOW);
      const check = (h: typeof live, step: string) => {
        const unpriced = (h.db.raw().prepare("SELECT unpriced_records AS n FROM usage_session_state WHERE session_id=?").get(id) as { n: number }).n;
        const near = (value: number) => Math.round(value * 1e9) / 1e9;
        assert.deepEqual([h.tokens(id), near(h.db.getSession(id)!.costUsd), near(today(h) - spentBefore.get(h)!), unpriced],
          [[tokensIn, tokensOut], near(spent), near(spentToday), 0], `${label}, ${kept} kept, ${mode}: ${step}`);
      };
      assert.equal(near9(live.db.getSession(id)!.costUsd), near9(spent), `${label}: the live totals`);
      snapshot(restored);
      const before = restored.db.getSession(id)!;
      assert.equal(near9(before.costUsd - restored.db.sessionSuggestionUsage(id).costUsd), near9(spentToday), `${label}, ${kept} kept, ${mode}: the snapshot adds turns only`);
      page(restored, kept, events.length);
      check(restored, "restored, then read the rest");
      snapshot(restored);
      check(restored, "the same snapshot again");
      snapshot(restored, 21);
      page(restored, 0, events.length, 21);
      snapshot(restored, 21);
      check(restored, "a replaced history read from its start");
  } } finally { live.db.close(); restored.db.close(); }
});

/** What a runner that does not name the suggestions' part of a price can report, for each event that did or did not
 * bring it one: its turns' usage, and a cost of the last price it got plus what its provider reported since. */
function unnamedRunner(events: readonly SessionEventPayload[], priced: (index: number) => boolean) {
  const usd = (one: { model?: string; inputTokens?: number; outputTokens?: number; costUsd?: number }) =>
    one.costUsd ?? (one.model === "rated" ? ((one.inputTokens ?? 0) + (one.outputTokens ?? 0)) / 1_000 : 0);
  const seen = new Set<string>();
  let entries: ReturnType<typeof accrueRatePricedUsage> = [], tokensIn = 0, total = 0, costUsd = 0, acknowledgedCostUsd: number | undefined;
  for (const [index, payload] of events.entries()) {
    const usage = payload as Extract<SessionEventPayload, { kind: "token_usage" }>;
    if (!usage.parentToolUseId) {
      entries = accrueRatePricedUsage(entries!, payload); tokensIn += usage.inputTokens ?? 0; total += usd(usage); costUsd += usage.costUsd ?? 0;
    }
    for (const one of usage.promptSuggestions ?? []) if (!seen.has(one.id)) { seen.add(one.id); total += usd(one); }
    if (priced(index)) costUsd = acknowledgedCostUsd = total;
  }
  return { total, snapshot: { tokensIn, costUsd, ...(acknowledgedCostUsd === undefined ? {} : { acknowledgedCostUsd }), ratePricedUsage: [...entries!] } };
}

/* A restored control plane has lost some events. The price in a snapshot may include their suggestions and does not say. */
test("a price that names no suggestions is reconciled with the history: each counts once, whether the price came or not", () => {
  const turn = (inputTokens: number, extra = {}): SessionEventPayload => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 0, ...extra });
  const one = (id: string, inputTokens: number, extra = {}) => used({ id, inputTokens, outputTokens: 0, at: Date.now(), ...extra });
  const alone = (id: string, inputTokens: number, extra = {}): SessionEventPayload =>
    ({ kind: "token_usage", parentToolUseId: PROMPT_SUGGESTION_USAGE_PARENT, promptSuggestions: [one(id, inputTokens, extra)] });
  const histories: Array<[string, SessionEventPayload[]]> = [
    ["turns only", [turn(2_000), turn(1_000), turn(500)]],
    ["one reported at a stop", [turn(2_000), alone("a", 1_000), turn(500)]],
    ["one the runner recorded twice", [turn(2_000), alone("a", 1_000), alone("a", 1_000), turn(500)]],
    ["several, carried and alone", [turn(2_000, { promptSuggestions: [one("a", 100), one("b", 200)] }), alone("c", 400), turn(500, { promptSuggestions: [one("d", 800)] }), alone("e", 1_600)]],
    ["costs its provider reports", [turn(2_000, { costUsd: 2 }), alone("a", 1_000, { costUsd: 0.25 }), turn(500, { costUsd: 0.5, promptSuggestions: [one("b", 10, { costUsd: 0.125 })] })]],
    ["one without a rate", [turn(2_000), alone("a", 1_000, { model: "no-rate" }), turn(500)]],
  ];
  const failures: string[] = [];
  let cases = 0;
  const h = harness(); // one session for each case
  const speak = h.db.raw().prepare("UPDATE runners SET protocol_version=?");
  const today = () => h.db.userCostTodayUsd(h.local.organizationId, h.local.userId);
  /** The session's total and the day's, less what the events really cost: after the last page, and after the snapshot came twice more. */
  const off = (events: readonly SessionEventPayload[], kept: number, prices: number, older: "runner" | "control plane", entries: boolean, order: string) => {
    const id = `s${++cases}`;
    speak.run(PROTOCOL_VERSION);
    h.create(id, { model: "rated" });
    const before = today();
    const { total, snapshot: { ratePricedUsage, ...flat } } = unnamedRunner(events, (index) => !!(prices >> index & 1));
    const apply = () => h.db.updateSessionFromSnapshot(id, { ...SNAPSHOT, id, ...flat, config: { model: "rated" }, seq: events.length, updatedAt: Date.now(),
      ...(entries ? { ratePricedUsage } : {}), ...(older === "control plane" ? { costIncludesSuggestions: true as const } : {}) }, NOW);
    const read = (from: number, to: number) => { if (to > from) assert.equal(h.db.appendHydratedPage(id, { afterSeq: from, historyEpoch: 20, eventEpoch: h.db.getSession(id)!.eventEpoch ?? 0 },
      events.slice(from, to).map((payload, index) => ({ seq: from + index + 1, ts: Date.now(), payload }))).applied, true); };
    h.db.updateSessionFromSnapshot(id, { ...SNAPSHOT, id, config: { model: "rated" }, ...(entries ? { ratePricedUsage: [] } : {}) }, NOW);
    read(0, kept);
    if (older === "runner") speak.run(SUPPORTED - 1);
    const middle = order === "snapshot first" ? kept : order === "history first" ? events.length : Math.min(events.length, kept + 1);
    read(kept, middle);
    apply();
    read(middle, events.length);
    const totals = () => [near9(h.db.getSession(id)!.costUsd - total), near9(today() - before - total)];
    const first = totals();
    apply(); apply();
    return [...first, ...totals()];
  };
  try {
    for (const [label, events] of histories) {
      const turnsOnly = events.map((payload) => ({ ...payload, promptSuggestions: [] }) as SessionEventPayload);
      for (let kept = 0; kept <= events.length; kept++) for (let prices = 0; prices < 1 << events.length; prices++)
        for (const older of ["runner", "control plane"] as const) for (const entries of [true, false]) for (const order of ["snapshot first", "between pages", "history first"]) {
          const got = off(events, kept, prices, older, entries, order);
          // A runner that sends no entries loses a turn whose price it never got, as it did before suggestions. They add no loss.
          const least = entries || got.every((value) => value === 0) ? 0 : Math.min(...off(turnsOnly, kept, prices, older, entries, order));
          if (got.some((value) => value > 0 || value < least)) {
            failures.push(`${label}, ${kept} kept, prices ${prices.toString(2)}, older ${older}, entries ${entries}, ${order}: off by ${got}, allowed ${least}`);
          }
        }
    }
    const left = h.db.raw().prepare(`SELECT (SELECT COUNT(*) FROM usage_session_unread) + (SELECT COUNT(*) FROM usage_session_suggestions WHERE cost_pending=1)
      + (SELECT COUNT(*) FROM usage_session_unread_bookings) + (SELECT COUNT(*) FROM usage_uncounted_suggestion_events) AS n`).get() as { n: number };
    assert.equal(left.n, 0, "nothing is left open");
    const below = h.db.raw().prepare("SELECT (SELECT COUNT(*) FROM usage_hourly WHERE cost_microusd<0) + (SELECT COUNT(*) FROM usage_session_models WHERE cost_microusd<0) AS n").get() as { n: number };
    assert.equal(below.n, 0, "no hour or model holds less than nothing");
  } finally { h.db.close(); }
  assert.deepEqual(failures.slice(0, 12), [], `${failures.length} of ${cases}`);
});

test("a suggestion counts on the day it was spent, even if the clock stepped back to the day before", () => {
  const at = (Math.floor(NOW / 86_400_000) + 1) * 86_400_000 + 300_000, ts = at - 600_000;
  for (const live of [true, false]) {
    const h = harness();
    h.create("s");
    try {
      const payload = suggestion({ at });
      if (live) h.svc.onSessionEvent("s", payload, 1, ts, "r");
      else {
        h.db.updateSessionFromSnapshot("s", SNAPSHOT, NOW);
        assert.equal(h.db.appendHydratedPage("s", { afterSeq: 0, historyEpoch: 20, eventEpoch: h.db.getSession("s")!.eventEpoch ?? 0 }, [{ seq: 1, ts, payload }]).applied, true);
      }
      assert.equal(h.db.userCostTodayUsd(h.local.organizationId, h.local.userId, at), 1, live ? "live" : "history");
    } finally { h.db.close(); }
  }
});

test("suggestions are told apart by their ids, whatever the runner's clock did", () => {
  const h = harness();
  h.create("s");
  const SIZE = { a: 100, b: 200, c: 400, d: 800 };
  // Each event's own time, and the time its suggestion says it was spent.
  const events = ([["a", NOW, NOW + 9_000], ["b", NOW, NOW + 9_000], ["c", NOW - 60_000, NOW + 5], ["d", NOW - 60_000, NOW + 7],
    ["a", NOW - 120_000, NOW + 9_000], ["c", NOW + 60_000, NOW + 5]] as const)
    .map(([id, ts, at], index) => ({ seq: index + 1, ts, payload: suggestion({ id, at, inputTokens: SIZE[id], outputTokens: 0 }) }));
  const read = (historyEpoch: number) => assert.equal(h.db.appendHydratedPage("s",
    { afterSeq: 0, historyEpoch, eventEpoch: h.db.getSession("s")!.eventEpoch ?? 0 }, events).applied, true);
  const check = (step: string) => assert.deepEqual([h.tokens("s"), h.db.getSession("s")!.costUsd], [[1_500, 0], 1.5], step);
  try {
    h.db.updateSessionFromSnapshot("s", SNAPSHOT, NOW);
    read(20);
    check("a clock that stepped back, and two events repeated around a crash");
    h.svc.onSessionEvent("s", events[1]!.payload);
    check("one of them again, live");
    h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, seq: events.length, historyEpoch: 21 }, NOW);
    read(21);
    check("a replaced history");
  } finally { h.db.close(); }
});

test("reading a history that adds only a suggestion publishes the session's new total and no card", async () => {
  const h = harness();
  h.create("s", { costBudgetUsd: 1 });
  try {
    h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, status: "idle", seq: 1 }, NOW);
    h.hub.requestFromRunner = (async (_runner: string, requestId: string) => ({ type: "session_history_page_result", requestId, sessionId: "s", ok: true,
      events: [{ seq: 1, ts: NOW, payload: suggestion() }], page: { logEpoch: 20, throughSeq: 1, nextAfterSeq: 1, hasMore: false } })) as never;
    const published: number[] = [];
    const publish = h.hub.sessionChangedById.bind(h.hub);
    h.hub.sessionChangedById = (id) => { published.push(h.db.getSession(id)!.costUsd); publish(id); };
    await h.svc.hydrateHistory("s");
    assert.deepEqual([published.at(-1), h.db.getSession("s")!.pendingApproval], [1, null]);
  } finally { h.db.close(); }
});

test("a corrected session's acknowledged price names the suggestions' part too", () => {
  const h = harness();
  h.create("s");
  try {
    h.svc.onSessionEvent("s", suggestion());
    const { costUsd, promptSuggestionCostUsd } = correctionFrame(h.db, "s");
    assert.deepEqual([costUsd, promptSuggestionCostUsd], [1, 1]);
  } finally { h.db.close(); }
});

test("reading a snapshot after a suggestion passed the budget raises no card; the turn's own usage does", () => {
  const h = harness();
  h.create("s", { costBudgetUsd: 1 });
  const snapshot = (seq: number, inputTokens: number) => h.svc.applySessionRuntimeUpdate("r", { ...SNAPSHOT, config: { model: "rated", costBudgetUsd: 1 }, status: "running",
    ratePricedUsage: inputTokens ? [...accrueRatePricedUsage([], { kind: "token_usage", model: "rated", inputTokens, outputTokens: 0 })!] : [], tokensIn: inputTokens, seq });
  try {
    snapshot(0, 0);
    snapshot(1, 0);
    assert.deepEqual([h.tokens("s"), h.db.getSession("s")!.pendingApproval], [[0, 0], null]);
    assert.equal(h.db.appendHydratedPage("s", { afterSeq: 0, historyEpoch: 20, eventEpoch: h.db.getSession("s")!.eventEpoch ?? 0 }, [{ seq: 1, ts: NOW, payload: suggestion() }]).applied, true);
    snapshot(1, 0);
    const session = h.db.getSession("s")!;
    assert.deepEqual([h.tokens("s"), session.costUsd, session.status, session.pendingApproval], [[900, 100], 1, "running", null]);
    h.svc.onSessionEvent("s", { kind: "token_usage", model: "rated", inputTokens: 1, outputTokens: 0 }, 2, NOW, "r");
    assert.equal(h.db.getSession("s")!.pendingApproval?.kind, "cost_budget");
  } finally { h.db.close(); }
});

/** A reconnected runner whose last turn's usage, with a suggestion's, this control plane has yet to read. */
function behind(turn: number, budget = 1) {
  const h = harness();
  h.create("s", { costBudgetUsd: budget });
  const base = { ...SNAPSHOT, status: "idle" as const, config: { model: "rated", costBudgetUsd: budget } };
  h.db.updateSessionFromSnapshot("s", { ...base, ratePricedUsage: [] }, NOW);
  const payload: SessionEventPayload = { kind: "token_usage", model: "rated", inputTokens: turn, outputTokens: 0, promptSuggestions: [used({ inputTokens: 600, outputTokens: 0 })] };
  let answer!: (read: boolean) => void;
  const page = new Promise<boolean>((resolve) => { answer = resolve; });
  h.hub.requestFromRunner = (async (_runner: string, requestId: string) => await page
    ? { type: "session_history_page_result", requestId, sessionId: "s", ok: true, events: [{ seq: 1, ts: NOW, payload }],
      page: { logEpoch: 20, throughSeq: 1, nextAfterSeq: 1, hasMore: false } }
    : { type: "session_history_page_result", requestId, sessionId: "s", ok: false, error: "unavailable" }) as never;
  h.svc.applySessionRuntimeUpdate("r", { ...base, seq: 1, tokensIn: turn, ratePricedUsage: [...accrueRatePricedUsage([], payload)!] });
  h.sent.splice(0);
  /** Lets the history read end, in any number of steps. */
  const read = async (ok = true) => { answer(ok); for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  return { ...h, read };
}

test("after a reconnect, nothing is asked until the events that name the last suggestion's cost are read", async () => {
  for (const [label, turn, expected] of [["the budget is reached with it", 500, []], ["the budget still has room", 300, ["s:t1"]]] as const) {
    const h = behind(turn);
    try {
      h.svc.onPromptSuggestionReady("r", "s", "t1", false);
      h.svc.retryDuePrompts();
      assert.deepEqual(h.asked(), [], `${label}: the snapshot alone shows $${turn / 1_000}`);
      await h.read();
      assert.deepEqual([near9(h.db.getSession("s")!.costUsd), h.asked()], [near9((turn + 600) / 1_000), expected], label);
      h.svc.retryDuePrompts();
      assert.deepEqual(h.asked(), [], "once");
    } finally { h.db.close(); }
  }
});

test("while history is read, a newer turn replaces the offer, other work still holds an automatic turn, and a new turn drops it", async () => {
  const replaced = behind(300);
  try {
    replaced.svc.onPromptSuggestionReady("r", "s", "t1", false);
    replaced.svc.onPromptSuggestionReady("r", "s", "t2", false);
    await replaced.read();
    assert.deepEqual(replaced.asked(), ["s:t2"]);
  } finally { replaced.db.close(); }
  for (const automatic of [true, false]) {
    const h = behind(300);
    h.child("worker", "s", "running");
    try {
      h.svc.onPromptSuggestionReady("r", "s", "t1", automatic);
      await h.read();
      assert.deepEqual(h.asked(), automatic ? [] : ["s:t1"]);
      h.status("worker", "idle");
      assert.deepEqual(h.asked(), automatic ? ["s:t1"] : []);
    } finally { h.db.close(); }
  }
  const moved = behind(300);
  try {
    moved.svc.onPromptSuggestionReady("r", "s", "t1", false);
    moved.db.updateSessionStatus("s", "running", NOW);
    await moved.read();
    moved.db.updateSessionStatus("s", "idle", NOW);
    moved.svc.retryDuePrompts();
    assert.deepEqual(moved.asked(), []);
  } finally { moved.db.close(); }
});

test("a history that can't be read leaves the offer waiting until it is, without asking for it again each sweep", async () => {
  const h = behind(300);
  let reads = 0;
  const request = h.hub.requestFromRunner;
  h.hub.requestFromRunner = ((...args: Parameters<typeof request>) => { reads++; return request.apply(h.hub, args); }) as never;
  try {
    h.svc.onPromptSuggestionReady("r", "s", "t1", false);
    await h.read(false);
    const before = reads;
    h.svc.retryDuePrompts(); h.svc.retryDuePrompts();
    assert.deepEqual([h.asked(), reads], [[], before]);
    assert.equal(h.db.appendHydratedPage("s", { afterSeq: 0, historyEpoch: 20, eventEpoch: h.db.getSession("s")!.eventEpoch ?? 0 },
      [{ seq: 1, ts: NOW, payload: { kind: "token_usage", model: "rated", inputTokens: 300, outputTokens: 0 } }]).applied, true);
    h.svc.retryDuePrompts();
    assert.deepEqual(h.asked(), ["s:t1"]);
  } finally { h.db.close(); }
});

/** Sessions of a reconnected runner whose one event, a turn's cost with a suggestion's, is still unread. Lets each be read. */
function unread(h: Pick<ReturnType<typeof harness>, "db" | "svc" | "hub">) {
  const events = new Map<string, SessionEventPayload>();
  const requested: string[] = [];
  const waiting: Array<(ok: boolean) => void> = []; // a machine's histories are read one at a time
  const steps = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  h.hub.requestFromRunner = ((_runner: string, requestId: string, { sessionId }: { sessionId: string }) => new Promise((resolve) => {
    requested.push(sessionId);
    waiting.push((ok) => resolve({ type: "session_history_page_result", requestId, sessionId, ...(ok
      ? { ok, events: [{ seq: 1, ts: Date.now(), payload: events.get(sessionId)! }], page: { logEpoch: 20, throughSeq: 1, nextAfterSeq: 1, hasMore: false } }
      : { ok, error: "unavailable" }) }));
  })) as never;
  return {
    requested,
    add: (id: string, turnUsd: number, suggestionUsd: number, updatedAt = Date.now()) => {
      const base = { ...SNAPSHOT, id, status: "idle" as const, config: { model: "rated" }, updatedAt };
      h.db.updateSessionFromSnapshot(id, base, updatedAt);
      events.set(id, { kind: "token_usage", model: "rated", inputTokens: 1, outputTokens: 0, costUsd: turnUsd,
        promptSuggestions: [used({ inputTokens: 1, outputTokens: 0, costUsd: suggestionUsd, at: updatedAt })] });
      h.svc.applySessionRuntimeUpdate("r", { ...base, seq: 1, tokensIn: 1, costUsd: turnUsd });
    },
    steps,
    /** Answers the request under way, and lets the next one start. */
    read: async (ok = true) => { waiting.shift()!(ok); await steps(); },
  };
}

test("under a daily budget, a suggestion waits for what the person's other sessions spent today, on either side of it", async () => {
  for (const [limit, expected] of [[1.7, []], [1.71, ["s:t1"]]] as const) {
    const h = harness();
    h.create("s"); h.create("b"); h.create("c");
    const other = unread(h);
    h.db.setUsageDailyBudget(h.local.organizationId, limit, NOW);
    other.add("b", 0.5, 0.6); other.add("c", 0.5, 0.1);
    h.sent.splice(0);
    try {
      h.svc.onPromptSuggestionReady("r", "s", "t1", false);
      h.svc.retryDuePrompts();
      await other.steps();
      assert.deepEqual([h.asked(), other.requested], [[], ["b"]], "the snapshots alone show $1.00");
      await other.read();
      h.svc.retryDuePrompts();
      assert.deepEqual([h.asked(), other.requested], [[], ["b", "c"]], "the other one is still unread");
      await other.read();
      const asked = h.asked();
      h.svc.retryDuePrompts();
      await other.steps();
      assert.deepEqual([asked, h.asked(), near9(h.db.userCostTodayUsd(h.local.organizationId, h.local.userId))], [expected, [], 1.7], `$${limit}`);
      assert.deepEqual(other.requested, ["b", "c"], "each history is asked for once");
    } finally { h.db.close(); }
  }
});

test("under a campaign's cost ceiling, the Orchestrator's suggestion waits for what a worker spent, on either side of it", async () => {
  for (const [suggestionUsd, expected] of [[61, 0], [60, 1]] as const) {
    const h = campaign();
    const other = unread(h);
    try {
      h.make("worker", "root", { costBudgetUsd: 30, maxToolCalls: 100 });
      h.db.raw().exec("UPDATE sessions SET driver='codex-app-server'");
      for (const id of ["root", "worker"]) h.db.updateSessionStatus(id, "idle", NOW);
      other.add("worker", 29, suggestionUsd, NOW - 2 * 86_400_000);
      const asked = () => h.sent.filter((frame) => frame.type === "request_prompt_suggestion").length;
      h.svc.onPromptSuggestionReady("r", "root", "t1", false);
      await other.steps();
      assert.deepEqual([asked(), other.requested], [0, ["worker"]], "a ceiling has no day: when it was spent does not matter");
      await other.read();
      assert.deepEqual([asked(), h.budget().actual.costUsd], [expected, 29 + suggestionUsd], `$${29 + suggestionUsd} of $90`);
    } finally { h.db.close(); }
  }
});

test("a session whose unread history can't count toward a budget over the offer holds nothing back", async () => {
  type H = ReturnType<typeof harness>;
  const sql = (statement: string) => (h: H) => void h.db.raw().exec(statement);
  for (const [label, daily, updatedAt, prepare] of [["no daily budget", null, NOW, () => {}],
    ["last active yesterday", 5, NOW - 86_400_000, () => {}],
    ["another person's", 5, NOW, sql("UPDATE session_ownership SET owner_id='someone-else' WHERE session_id='b'")],
    ["Claude Code, whose own suggestions no event names", 5, NOW, sql("UPDATE sessions SET driver='claude-code' WHERE id='b'")],
    ["the person's, today", 5, NOW, () => {}]] as Array<[string, number | null, number, (h: H) => void]>) {
    const h = harness();
    h.create("s"); h.create("b");
    const other = unread(h);
    try {
      h.db.setUsageDailyBudget(h.local.organizationId, daily, NOW);
      other.add("b", 0.5, 0.5, updatedAt);
      prepare(h);
      h.sent.splice(0);
      h.svc.onPromptSuggestionReady("r", "s", "t1", false);
      await other.steps();
      const holds = label === "the person's, today";
      assert.deepEqual([h.asked(), other.requested], holds ? [[], ["b"]] : [["s:t1"], []], label);
    } finally { h.db.close(); }
  }
  for (const costUsd of [undefined, 90]) {
    const h = campaign({ authority: { costUsd } });
    const other = unread(h);
    try {
      h.make("worker", "root", costUsd ? { costBudgetUsd: 30, maxToolCalls: 100 } : { maxToolCalls: 100 });
      h.db.raw().exec("UPDATE sessions SET driver='codex-app-server'");
      for (const id of ["root", "worker"]) h.db.updateSessionStatus(id, "idle", NOW);
      other.add("worker", 1, 1);
      h.svc.onPromptSuggestionReady("r", "root", "t1", false);
      await other.steps();
      assert.deepEqual(other.requested, costUsd ? ["worker"] : [], costUsd ? "a cost ceiling" : "a campaign without one");
    } finally { h.db.close(); }
  }
});

test("another session's history that can't be read keeps the offer waiting, and a later offer asks for it again", async () => {
  const h = harness();
  h.create("s"); h.create("b");
  const other = unread(h);
  try {
    h.db.setUsageDailyBudget(h.local.organizationId, 5, NOW);
    other.add("b", 0.5, 0.5);
    h.sent.splice(0);
    h.svc.onPromptSuggestionReady("r", "s", "t1", false);
    await other.steps();
    await other.read(false);
    h.svc.retryDuePrompts(); h.svc.retryDuePrompts();
    await other.steps();
    assert.deepEqual([h.asked(), other.requested], [[], ["b"]]);
    h.svc.onPromptSuggestionReady("r", "s", "t2", false);
    await other.steps();
    assert.deepEqual([h.asked(), other.requested], [[], ["b", "b"]]);
    await other.read();
    assert.deepEqual(h.asked(), ["s:t2"]);
  } finally { h.db.close(); }
});

test("a suggestion whose cost had to wait for the history counts on the day it was spent, its turn's hidden cost when it is found", () => {
  const h = harness();
  h.create("s", { model: "rated" });
  const at = NOW - 86_400_000;
  const base = { ...SNAPSHOT, config: { model: "rated" } };
  const events: SessionEventPayload[] = [suggestion({ id: "a", inputTokens: 250, outputTokens: 0, at }),
    { kind: "token_usage", model: "rated", inputTokens: 500, outputTokens: 0, costUsd: 0.5, promptSuggestions: [used({ id: "b", inputTokens: 125, outputTokens: 0, at })] }];
  const read = (from: number, to: number) => assert.equal(h.db.appendHydratedPage("s", { afterSeq: from, historyEpoch: 20, eventEpoch: h.db.getSession("s")!.eventEpoch ?? 0 },
    events.slice(from, to).map((payload, index) => ({ seq: from + index + 1, ts: Date.now(), payload }))).applied, true);
  const totals = () => [h.db.getSession("s")!.costUsd, h.db.userCostTodayUsd(h.local.organizationId, h.local.userId)].map(near9);
  try {
    h.db.updateSessionFromSnapshot("s", base, NOW);
    read(0, 1);
    h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
    h.db.updateSessionFromSnapshot("s", { ...base, seq: 2, tokensIn: 500, costUsd: 0.5, updatedAt: Date.now() }, Date.now());
    assert.deepEqual(totals(), [0.5, 0.25], "the $0.50 might include the first suggestion's $0.25");
    read(1, 2);
    assert.deepEqual(totals(), [0.875, 0.5], "it did not: the turn's own $0.50 is today's, both suggestions yesterday's");
  } finally { h.db.close(); }
});

test("a history replaced, cleared or renumbered before it was read to its end still counts everything once", () => {
  const events: SessionEventPayload[] = [
    { kind: "token_usage", model: "rated", inputTokens: 2_000, outputTokens: 0, promptSuggestions: [used({ id: "a", inputTokens: 100, outputTokens: 0, at: Date.now() })] },
    suggestion({ id: "b", inputTokens: 200, outputTokens: 0, at: Date.now() }),
    { kind: "token_usage", model: "rated", inputTokens: 500, outputTokens: 0, promptSuggestions: [used({ id: "c", inputTokens: 400, outputTokens: 0, at: Date.now() })] }];
  const h = harness();
  const today = () => h.db.userCostTodayUsd(h.local.organizationId, h.local.userId);
  let cases = 0;
  try {
    for (const change of ["replaced", "cleared", "renumbered"]) for (let kept = 0; kept < events.length; kept++) for (let first = kept; first <= events.length; first++)
      for (let prices = 0; prices < 1 << events.length; prices++) {
        const id = `s${++cases}`, before = today();
        h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(PROTOCOL_VERSION);
        h.create(id, { model: "rated" });
        const { total, snapshot } = unnamedRunner(events, (index) => !!(prices >> index & 1));
        const read = (from: number, to: number, historyEpoch = 20) => { if (to > from) assert.equal(h.db.appendHydratedPage(id, { afterSeq: from, historyEpoch, eventEpoch: h.db.getSession(id)!.eventEpoch ?? 0 },
          events.slice(from, to).map((payload, index) => ({ seq: from + index + 1, ts: Date.now(), payload }))).applied, true); };
        const apply = (historyEpoch = 20) => h.db.updateSessionFromSnapshot(id, { ...SNAPSHOT, ...snapshot, id, historyEpoch, config: { model: "rated" }, seq: events.length, updatedAt: Date.now() }, NOW);
        h.db.updateSessionFromSnapshot(id, { ...SNAPSHOT, id, config: { model: "rated" }, ratePricedUsage: [] }, NOW);
        read(0, kept);
        h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
        apply();
        read(kept, first);
        if (change === "cleared") h.db.clearSessionEvents(id);
        if (change === "renumbered") renumber(h.db, id);
        const epoch = change === "replaced" ? 21 : 20, from = change === "renumbered" ? first : 0;
        apply(epoch);
        read(from, 2, epoch); read(Math.max(from, 2), events.length, epoch);
        apply(epoch);
        assert.deepEqual([near9(h.db.getSession(id)!.costUsd), near9(today() - before)], [near9(total), near9(total)],
          `${change} after ${kept} kept and ${first} read, prices ${prices.toString(2)}`);
      }
  } finally { h.db.close(); }
});

const DAY = 86_400_000, HOUR = 3_600_000;
const MIDNIGHT = Math.floor(NOW / DAY) * DAY;

/** Every cost bucket, in micro-dollars: by hour (or day, once rolled up) and model, by launcher's day, and by session and model. */
function buckets(db: ControlPlaneDb) {
  const rows = (sql: string) => Object.fromEntries((db.raw().prepare(sql).all() as Array<{ key: string; cost: number }>)
    .filter(({ cost }) => cost !== 0).map(({ key, cost }) => [key, cost]));
  return {
    hours: rows(`SELECT ((bucket_ts - ${MIDNIGHT}) / ${HOUR}) || 'h ' || model AS key, SUM(cost_microusd) AS cost FROM usage_hourly GROUP BY 1`),
    days: rows(`SELECT ((bucket_ts - ${MIDNIGHT}) / ${DAY}) || 'd ' || model AS key, SUM(cost_microusd) AS cost
      FROM (SELECT (bucket_ts / ${DAY}) * ${DAY} AS bucket_ts, model, cost_microusd FROM usage_hourly UNION ALL SELECT bucket_ts, model, cost_microusd FROM usage_daily) GROUP BY 1`),
    launcher: rows(`SELECT ((bucket_ts - ${MIDNIGHT}) / ${DAY}) || 'd' AS key, SUM(cost_microusd) AS cost FROM usage_launcher_daily GROUP BY 1`),
    models: rows("SELECT session_id || ' ' || model AS key, SUM(cost_microusd) AS cost FROM usage_session_models GROUP BY 1"),
    session: rows("SELECT session_id AS key, cost_microusd AS cost FROM usage_session_state"),
  };
}

const reader = (h: Pick<ReturnType<typeof harness>, "db">, id: string, events: readonly SessionEventPayload[]) =>
  (from: number, to: number, historyEpoch = 20) => { if (to > from) assert.equal(h.db.appendHydratedPage(id, { afterSeq: from, historyEpoch, eventEpoch: h.db.getSession(id)!.eventEpoch ?? 0 },
    events.slice(from, to).map((payload, index) => ({ seq: from + index + 1, ts: MIDNIGHT, payload }))).applied, true); };

/** What the first event replayed after a crash of the host does: the log stays, dashboards see new numbers. */
function renumber(db: ControlPlaneDb, id: string): void {
  const inner = db as unknown as { atomic(work: () => void): void; advanceEventEpochInTransaction(id: string): number };
  const before = db.getSession(id)!.eventEpoch ?? 0;
  inner.atomic(() => { inner.advanceEventEpochInTransaction(id); });
  assert.equal(db.getSession(id)!.eventEpoch, before + 1);
}

/* Whenever a runner's price came and however much was read by then, a turn stays where its price was booked and a suggestion ends in its own hour. */
test("cost booked before its suggestion was read moves to the suggestion's own hour and model, and nothing else does", () => {
  const turn = (costUsd: number, ...promptSuggestions: PromptSuggestionUsageRecord[]): SessionEventPayload =>
    ({ kind: "token_usage", model: "turns", inputTokens: 10, outputTokens: 0, costUsd, promptSuggestions });
  const made = (id: string, at: number, costUsd: number, model = "asks") => used({ id, at, costUsd, model, inputTokens: 1, outputTokens: 0 });
  // Fractions of a micro-dollar, both sides of midnight, two in one hour, one model that also ran turns.
  const events = [turn(2.0000004), turn(1.2345678, made("a", MIDNIGHT - 26 * HOUR, 0.1000003)),
    turn(0.5, made("b", MIDNIGHT - HOUR, 0.2500007), made("c", MIDNIGHT - 1, 0.0312504, "turns")), turn(0.25), turn(0.125, made("d", MIDNIGHT, 0.0625))];
  const at = (index: number) => MIDNIGHT + (index - 2) * 5 * HOUR; // when the price through each event comes: -10, -5, 0, 5 and 10 hours
  const h = harness();
  let cases = 0;
  try {
    for (const entries of [true, false]) for (let priced = 1 << 4; priced < 1 << 5; priced++) for (let kept = 0; kept < events.length; kept++) for (const between of [false, true]) {
      const label = `prices ${priced.toString(2)}, ${kept} kept, entries ${entries}, read between ${between}`;
      const id = `s${++cases}`;
      h.db.raw().exec("DELETE FROM usage_hourly");
      h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(PROTOCOL_VERSION);
      h.create("other" + id, { model: "turns" });
      h.create(id, { model: "turns" });
      const base = { ...SNAPSHOT, config: { model: "turns" } };
      // Another session spends in every hour and model this one can touch.
      for (let index = 0; index < events.length; index++) h.db.updateSessionFromSnapshot("other" + id, { ...base, id: "other" + id, costUsd: 7 * (index + 1) }, at(index));
      h.db.updateSessionFromSnapshot(id, { ...base, id, ...(entries ? { ratePricedUsage: [] } : {}) }, at(0));
      const read = reader(h, id, events);
      read(0, kept);
      h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
      const expected: Record<string, number> = {};
      const add = (hour: number, model: string, usd: number) => { const key = `${hour}h ${model}`; expected[key] = (expected[key] ?? 0) + usd * 1e6; };
      for (let index = 0; index < events.length; index++) add((at(index) - MIDNIGHT) / HOUR, "turns", 7);
      let done = kept, covered = kept, costUsd = 0;
      const usage = events as Array<Extract<SessionEventPayload, { kind: "token_usage" }>>;
      for (const [index, event] of usage.entries()) {
        for (const one of event.promptSuggestions!) add(Math.floor((one.at - MIDNIGHT) / HOUR), one.model!, one.costUsd!);
        if (index < kept) add(0, "turns", event.costUsd!);
      }
      for (let index = 0; index < events.length; index++) {
        costUsd += usage[index]!.costUsd! + usage[index]!.promptSuggestions!.reduce((total, one) => total + one.costUsd!, 0);
        if (!(priced >> index & 1) || index < kept) continue;
        h.db.updateSessionFromSnapshot(id, { ...base, id, seq: index + 1, tokensIn: 10 * (index + 1), costUsd, acknowledgedCostUsd: costUsd, ...(entries ? { ratePricedUsage: [] } : {}) }, at(index));
        for (; covered <= index; covered++) add((at(index) - MIDNIGHT) / HOUR, "turns", usage[covered]!.costUsd!);
        if (between && index + 1 < events.length) { read(done, index); done = Math.max(done, index); }
      }
      const total = h.db.raw().prepare("SELECT cost_microusd AS cost FROM usage_session_state WHERE session_id=?");
      read(done, events.length);
      const { hours } = buckets(h.db);
      assert.deepEqual(Object.keys(hours).sort(), Object.keys(expected).sort(), label);
      for (const [key, cost] of Object.entries(hours)) assert.ok(Math.abs(cost - expected[key]!) < 3, `${label}: ${key} holds ${cost}, not ${expected[key]}`);
      assert.equal(near9(h.db.getSession(id)!.costUsd), near9(costUsd), label);
      const own = (total.get(id) as { cost: number }).cost;
      assert.equal(Object.values(hours).reduce((all, cost) => all + cost, 0), own + 35e6, `${label}: hours and session agree to the micro-dollar`);
      const models = buckets(h.db).models;
      assert.equal(models[`${id} turns`]! + models[`${id} asks`]!, own, `${label}: so do its models`);
      assert.ok(Math.abs(models[`${id} asks`]! - 412_501) < 3, `${label}: the suggestions' model holds ${models[`${id} asks`]}`);
      assert.equal(models[`other${id} turns`], 35e6, `${label}: the other session keeps its own`);
    }
    assert.equal(cases, 320);
  } finally { h.db.close(); }
});

test("a move keeps a launcher's days, rolled-up and pruned buckets, and leaves cost no suggestion explains where it was", () => {
  const events: SessionEventPayload[] = [{ kind: "token_usage", model: "turns", inputTokens: 10, outputTokens: 0, costUsd: 1,
    promptSuggestions: [used({ id: "a", at: MIDNIGHT - HOUR, costUsd: 0.5, model: "asks", inputTokens: 1, outputTokens: 0 })] }];
  for (const [label, later, costUsd, days, launcher] of [
    ["at once", 0, 1.5, { "-1d asks": 500_000, "0d turns": 1_000_000 }, { "-1d": 500_000, "0d": 1_000_000 }],
    ["after its hours were rolled up", 60 * DAY, 1.5, { "-1d asks": 500_000, "0d turns": 1_000_000 }, { "-1d": 500_000, "0d": 1_000_000 }],
    ["after its days were pruned", 500 * DAY, 1.5, {}, {}],
    ["with ordinary cost no event explains", 0, 1.75, { "-1d asks": 500_000, "0d turns": 1_250_000 }, { "-1d": 500_000, "0d": 1_250_000 }],
    ["with only ordinary cost", 0, 1, { "-1d asks": 500_000, "0d turns": 1_000_000 }, { "-1d": 500_000, "0d": 1_000_000 }],
  ] as Array<[string, number, number, Record<string, number>, Record<string, number>]>) {
    const h = harness();
    try {
      // An organization's session: its launcher's daily spend is a row of its own.
      h.create("s", { model: "turns" }, { scope: { organizationId: h.local.organizationId, owner: { kind: "organization", organizationId: h.local.organizationId } }, launcherUserId: h.local.userId });
      const base = { ...SNAPSHOT, config: { model: "turns" } };
      h.db.updateSessionFromSnapshot("s", base, MIDNIGHT);
      h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
      h.db.updateSessionFromSnapshot("s", { ...base, seq: 1, tokensIn: 10, costUsd }, MIDNIGHT);
      assert.deepEqual(buckets(h.db).launcher, { "0d": costUsd * 1e6 }, `${label}: a budget sees all of it meanwhile`);
      if (later) h.db.maintainUsageAggregation(MIDNIGHT + later);
      reader(h, "s", events)(0, 1);
      if (later) h.db.maintainUsageAggregation(MIDNIGHT + later);
      const after = buckets(h.db);
      assert.deepEqual([after.days, after.launcher], [days, launcher], label);
      assert.equal(h.db.getSession("s")!.costUsd, Math.max(1.5, costUsd), label);
    } finally { h.db.close(); }
  }
});

test("a suggestion its runner recorded again belongs to the price that came first", () => {
  const turn = (costUsd: number): SessionEventPayload => ({ kind: "token_usage", model: "turns", inputTokens: 10, outputTokens: 0, costUsd,
    promptSuggestions: [used({ id: "a", at: MIDNIGHT - HOUR, costUsd: 0.5, model: "asks", inputTokens: 1, outputTokens: 0 })] });
  const h = harness();
  try {
    h.create("s", { model: "turns" });
    const base = { ...SNAPSHOT, config: { model: "turns" } };
    h.db.updateSessionFromSnapshot("s", base, MIDNIGHT);
    h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
    h.db.updateSessionFromSnapshot("s", { ...base, seq: 1, tokensIn: 10, costUsd: 1.5 }, MIDNIGHT);
    h.db.updateSessionFromSnapshot("s", { ...base, seq: 2, tokensIn: 20, costUsd: 3.5 }, MIDNIGHT + HOUR);
    reader(h, "s", [turn(1), turn(2)])(0, 2);
    assert.deepEqual([buckets(h.db).hours, h.db.getSession("s")!.costUsd], [{ "-1h asks": 500_000, "0h turns": 1_000_000, "1h turns": 2_000_000 }, 3.5]);
  } finally { h.db.close(); }
});

test("a move leaves a campaign's totals as they were", () => {
  const h = campaign();
  try {
    h.make("worker", "root", { costBudgetUsd: 30, maxToolCalls: 100 });
    const base = { ...SNAPSHOT, id: "worker", workspaceId: "w", agentId: "claude", config: { model: "turns" } };
    h.db.updateSessionFromSnapshot("worker", base, MIDNIGHT);
    h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
    h.db.updateSessionFromSnapshot("worker", { ...base, seq: 1, tokensIn: 10, costUsd: 1.5 }, MIDNIGHT);
    const attributed = () => (h.db.raw().prepare("SELECT SUM(cost_microusd) AS cost, MIN(cost_microusd) AS least FROM campaign_usage_attribution").get());
    const before = [{ ...attributed() }, h.budget().actual.costUsd];
    assert.deepEqual(before, [{ cost: 1_500_000, least: 1_500_000 }, 1.5]);
    reader(h, "worker", [{ kind: "token_usage", model: "turns", inputTokens: 10, outputTokens: 0, costUsd: 1,
      promptSuggestions: [used({ id: "a", at: MIDNIGHT - HOUR, costUsd: 0.5, model: "asks", inputTokens: 1, outputTokens: 0 })] }])(0, 1);
    assert.deepEqual([{ ...attributed() }, h.budget().actual.costUsd], before);
    assert.deepEqual(buckets(h.db).days, { "-1d asks": 500_000, "0d turns": 1_000_000 });
  } finally { h.db.close(); }
});

test("a history replaced, cleared or renumbered before it was read still tells which booked cost was a suggestion's", () => {
  const turn = (costUsd: number, ...promptSuggestions: PromptSuggestionUsageRecord[]): SessionEventPayload =>
    ({ kind: "token_usage", model: "turns", inputTokens: 10, outputTokens: 0, costUsd, promptSuggestions });
  const events = [turn(1, used({ id: "a", at: MIDNIGHT - HOUR, costUsd: 0.5, model: "asks", inputTokens: 1, outputTokens: 0 })), turn(2)];
  for (const change of ["replaced", "cleared", "renumbered"] as const) for (const read of [0, 1]) {
    const h = harness();
    try {
      h.create("s", { model: "turns" });
      const base = { ...SNAPSHOT, config: { model: "turns" } };
      h.db.updateSessionFromSnapshot("s", base, MIDNIGHT);
      h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
      const last = { ...base, seq: 2, tokensIn: 20, costUsd: 3.5 };
      h.db.updateSessionFromSnapshot("s", last, MIDNIGHT);
      reader(h, "s", events)(0, read);
      if (change === "cleared") h.db.clearSessionEvents("s");
      if (change === "renumbered") renumber(h.db, "s");
      const epoch = change === "replaced" ? 21 : 20;
      h.db.updateSessionFromSnapshot("s", { ...last, historyEpoch: epoch }, MIDNIGHT + HOUR);
      reader(h, "s", events)(change === "renumbered" ? read : 0, 2, epoch);
      assert.deepEqual([buckets(h.db).hours, h.db.getSession("s")!.costUsd], [{ "-1h asks": 500_000, "0h turns": 3_000_000 }, 3.5], `${change}, ${read} read`);
    } finally { h.db.close(); }
  }
});

test("a replaced history that numbers its events anew neither adds a turn again nor charges a later price for an earlier suggestion", () => {
  const message: SessionEventPayload = { kind: "agent_message", text: "x" };
  const turn = (costUsd: number, suggestionUsd = 0): SessionEventPayload => ({ kind: "token_usage", model: "turns", inputTokens: 10, outputTokens: 0, costUsd,
    promptSuggestions: suggestionUsd ? [used({ id: "a", at: MIDNIGHT - HOUR, costUsd: suggestionUsd, model: "asks", inputTokens: 1, outputTokens: 0 })] : [] });
  for (const [label, events, kept, first, extra, expected] of [
    ["same numbers", [turn(1, 0.5), turn(2)], 0, 1, 0, { "-1h asks": 500_000, "0h turns": 1_000_000, "1h turns": 2_000_000 }],
    // Nothing shows which of the two paid for it: it stays where it was booked.
    ["other numbers", [turn(1, 0.5), turn(2)], 0, 1, 2, { "0h turns": 1_500_000, "1h turns": 2_000_000 }],
    ["one turn read before", [turn(1), turn(2, 0.5)], 1, 2, 2, { "-1h asks": 500_000, "0h turns": 3_000_000 }],
  ] as Array<[string, SessionEventPayload[], number, number, number, Record<string, number>]>) {
    const h = harness();
    try {
      h.create("s", { model: "turns" });
      const base = { ...SNAPSHOT, config: { model: "turns" } };
      h.db.updateSessionFromSnapshot("s", base, MIDNIGHT);
      reader(h, "s", events)(0, kept);
      if (kept) h.db.raw().prepare("UPDATE usage_hourly SET bucket_ts=?").run(MIDNIGHT);
      h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
      h.db.updateSessionFromSnapshot("s", { ...base, seq: first, tokensIn: 10 * first, costUsd: first === 1 ? 1.5 : 3.5 }, MIDNIGHT);
      h.db.updateSessionFromSnapshot("s", { ...base, historyEpoch: 21, seq: 2 + extra, tokensIn: 20, costUsd: 3.5 }, MIDNIGHT + HOUR);
      reader(h, "s", [...Array<SessionEventPayload>(extra).fill(message), ...events])(0, 2 + extra, 21);
      assert.deepEqual([buckets(h.db).hours, h.db.getSession("s")!.costUsd], [expected, 3.5], label);
    } finally { h.db.close(); }
  }
});

test("rates that changed before the history was read never move a turn's cost, or add more than the suggestions' own", () => {
  const usage = (inputTokens: number, ...promptSuggestions: PromptSuggestionUsageRecord[]): SessionEventPayload => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 0, promptSuggestions });
  const at = MIDNIGHT - HOUR;
  const rates = (h: Pick<ReturnType<typeof harness>, "db">, usd: number) => h.db.setUsageRateTable(new Map([["rated",
    { inputCostPerToken: usd, outputCostPerToken: usd, cacheReadCostPerToken: usd, cacheCreationCostPerToken: usd }]]));
  const h = harness();
  try {
    const start = (id: string) => {
      h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(PROTOCOL_VERSION);
      rates(h, 0.001);
      h.create(id, { model: "rated" });
      h.db.updateSessionFromSnapshot(id, { ...SNAPSHOT, id, config: { model: "rated" }, ratePricedUsage: [] }, MIDNIGHT);
      h.db.raw().exec("DELETE FROM usage_hourly");
      h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
    };
    start("later");
    const later = { ...SNAPSHOT, id: "later", config: { model: "rated" } };
    const events = [usage(2_000), usage(500, used({ id: "a", at, inputTokens: 500, outputTokens: 0 }))];
    h.db.updateSessionFromSnapshot("later", { ...later, seq: 1, tokensIn: 2_000, costUsd: 2 }, MIDNIGHT);
    h.db.updateSessionFromSnapshot("later", { ...later, seq: 2, tokensIn: 2_500, costUsd: 3 }, MIDNIGHT + HOUR);
    rates(h, 0.0005);
    reader(h, "later", events)(0, 2);
    assert.deepEqual(buckets(h.db).hours, { "-1h rated": 250_000, "0h rated": 2_000_000, "1h rated": 750_000 }, "the first price came before the suggestion");
    start("capped");
    const priced = [usage(2_500, used({ id: "b", at, inputTokens: 1, outputTokens: 0, costUsd: 0.5 }))];
    h.db.updateSessionFromSnapshot("capped", { ...SNAPSHOT, id: "capped", config: { model: "rated" }, seq: 1, tokensIn: 2_500, costUsd: 2.6, acknowledgedCostUsd: 2.6,
      ratePricedUsage: [...accrueRatePricedUsage([], priced[0]!)!] }, MIDNIGHT);
    rates(h, 0.0005);
    reader(h, "capped", priced)(0, 1);
    assert.deepEqual(buckets(h.db).hours, { "-1h rated": 100_000, "0h rated": 2_500_000 }, "that price booked only $0.10 beyond the turn");
  } finally { h.db.close(); }
  onDisk((open, create) => {
    let db = open();
    create(db, "s");
    const events = ["known", "new"].map((id) => usage(500, used({ id, at, inputTokens: 100, outputTokens: 0 })));
    reader({ db }, "s", events)(0, 1);
    db = asOlder(open());
    reader({ db }, "s", events)(1, 2);
    db = open();
    rates({ db }, 0.002);
    recover(db);
    assert.equal(near9(db.getSession("s")!.costUsd), 1.3, "$1.00 of turns, $0.10 known and the new one's $0.20");
  });
});

test("a session last heard of yesterday counts as used today once an event of today shows unread history, whatever older news follows", async () => {
  const yesterday = MIDNIGHT - HOUR;
  for (const [label, eventAt, stale, holds] of [["an event of today", NOW, false, true], ["then a snapshot made before it", NOW, true, true],
    ["control: an event of yesterday", yesterday, false, false]] as const) for (const read of [true, false]) {
    const h = harness();
    try {
      h.create("s"); h.create("b");
      h.db.setUsageDailyBudget(h.local.organizationId, 1, NOW);
      const base = { ...SNAPSHOT, id: "b", status: "idle" as const, config: { model: "rated" }, updatedAt: yesterday, seq: 1 };
      h.db.updateSessionFromSnapshot("b", { ...base, seq: 0 }, yesterday);
      h.db.updateSessionFromSnapshot("b", base, yesterday);
      const old: SessionEventPayload = { kind: "agent_message", text: "old" };
      if (read) reader(h, "b", [old])(0, 1);
      h.db.raw().prepare("UPDATE sessions SET updated_at=? WHERE id='b'").run(yesterday);
      const live: SessionEventPayload = { kind: "token_usage", model: "rated", inputTokens: 500, outputTokens: 0, promptSuggestions: [used({ inputTokens: 600, outputTokens: 0, at: eventAt })] };
      const answers: Array<() => void> = [];
      const pageEvents = [old, { kind: "agent_message", text: "new" } as SessionEventPayload, live].map((payload, index) => ({ seq: index + 1, ts: eventAt, payload }));
      h.hub.requestFromRunner = ((_runner: string, requestId: string, { sessionId, afterSeq }: { sessionId: string; afterSeq: number }) => new Promise((resolve) => {
        answers.push(() => resolve({ type: "session_history_page_result", requestId, sessionId, ok: true, page: { logEpoch: 20, throughSeq: 3, nextAfterSeq: 3, hasMore: false },
          events: pageEvents.filter(({ seq }) => seq > afterSeq) }));
      })) as never;
      const steps = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
      h.svc.onSessionEvent("b", live, 3, eventAt, "r");
      if (stale) { h.db.updateSessionFromSnapshot("b", base, NOW); h.db.raw().prepare("UPDATE sessions SET updated_at=? WHERE id='b'").run(yesterday); }
      h.sent.splice(0);
      h.svc.onPromptSuggestionReady("r", "s", "t1", false);
      await steps();
      assert.deepEqual(h.asked(), holds ? [] : ["s:t1"], `${label}, first event read ${read}`);
      for (const answer of answers.splice(0)) answer();
      await steps();
      assert.deepEqual([h.asked(), h.db.suggestionBudgetUnread("s")], [[], []], `${label}: $1.10 of the $1 is spent`);
    } finally { h.db.close(); }
  }
});

test("a gap filled up to an older end keeps what is known of today until the rest is read", () => {
  const h = harness();
  try {
    h.create("s"); h.create("b");
    h.db.setUsageDailyBudget(h.local.organizationId, 5, NOW);
    const base = { ...SNAPSHOT, id: "b", config: { model: "rated" }, updatedAt: MIDNIGHT - HOUR };
    h.db.updateSessionFromSnapshot("b", base, NOW);
    h.db.updateSessionFromSnapshot("b", { ...base, seq: 2 }, NOW);
    const message: SessionEventPayload = { kind: "agent_message", text: "x" };
    const read = (from: number, to: number) => { reader(h, "b", [message, message, message, message])(from, to); h.db.raw().prepare("UPDATE sessions SET updated_at=? WHERE id='b'").run(MIDNIGHT - HOUR); };
    read(0, 1);
    assert.deepEqual(h.db.suggestionBudgetUnread("s", NOW), []);
    h.db.reconcileRunnerHistory("b", 20, 4, NOW);
    assert.deepEqual(h.db.suggestionBudgetUnread("s", NOW), ["b"]);
    read(1, 3); // a page asked for before the event came
    assert.deepEqual(h.db.suggestionBudgetUnread("s", NOW), ["b"]);
    read(3, 4);
    assert.deepEqual(h.db.suggestionBudgetUnread("s", NOW), []);
  } finally { h.db.close(); }
});

/** What a control plane from before suggestions does with the same database: it stores them and counts none. */
function asOlder(db: ControlPlaneDb): ControlPlaneDb {
  return Object.assign(db, {
    recordUsageEventInTransaction(this: Record<string, (...args: unknown[]) => void>, ...args: unknown[]) { this.accrueUsageEventInTransaction!(...args); },
    noteUnreadHistoryInTransaction() {}, noteUnnamedBookingInTransaction() {}, noteRealUsageInTransaction() {},
  });
}
const OLDER = ["recordUsageEventInTransaction", "noteUnreadHistoryInTransaction", "noteUnnamedBookingInTransaction", "noteRealUsageInTransaction"];
/** A database from before suggestions has none of the tables, and no trigger. */
const BEFORE_SUGGESTIONS = `DROP TRIGGER usage_uncounted_suggestion_event; DROP TABLE usage_uncounted_suggestion_events; DROP TABLE usage_session_real; DROP TABLE usage_session_unread_bookings;
  DROP TABLE usage_session_unread; DROP TABLE usage_session_suggestions; DROP TABLE usage_session_replay; DROP TABLE usage_deleted_sessions; DROP TABLE usage_count_order;
  DELETE FROM control_plane_metadata WHERE key='prompt_suggestion_scan_before'`;
const recover = (db: ControlPlaneDb, limit = 2_000) => { let steps = 0; for (; db.recoverPromptSuggestions(limit).pending; steps++) assert.ok(steps < 1_000); return steps; };

function onDisk(work: (open: () => ControlPlaneDb, create: (db: ControlPlaneDb, id: string) => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), "prompt-suggestions-"));
  const rate = { inputCostPerToken: 0.001, outputCostPerToken: 0.001, cacheReadCostPerToken: 0.001, cacheCreationCostPerToken: 0.001 };
  let db: ControlPlaneDb | undefined;
  try {
    work(() => { db?.close(); db = ControlPlaneDb.open(join(dir, "cp.db")); db.setUsageRateTable(new Map([["rated", rate]])); return db; }, (one, id) => {
      const local = one.localIdentityContext();
      one.registerRunner({ runnerId: "r", hostname: "h", os: "linux", version: "1", agents: [], workspaces: [{ id: "ws", name: "Repo", path: "/repo" }] }, NOW, PROTOCOL_VERSION);
      one.createSession({ id, runnerId: "r", workspaceId: "ws", agentId: "a", title: id, useWorktree: false, driver: "codex-app-server", config: { model: "rated" }, now: NOW,
        scope: { organizationId: local.organizationId, owner: { kind: "user", userId: local.userId } } });
      one.updateSessionFromSnapshot(id, { ...SNAPSHOT, id, config: { model: "rated" }, ratePricedUsage: [] }, NOW);
    });
  } finally { db?.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("suggestions an older control plane stored are counted once after every upgrade, on their own day, as no activity", () => {
  const yesterday = MIDNIGHT - HOUR;
  const turn = (index: number): SessionEventPayload => ({ kind: "token_usage", model: "rated", inputTokens: 500, outputTokens: 0,
    promptSuggestions: [used({ id: `a${index}`, inputTokens: 100, outputTokens: 0, at: yesterday })] });
  const events = Array.from({ length: 6 }, (_, index) => turn(index));
  // Each letter reads one event with that version: N counts suggestions, o does not.
  for (const versions of ["ooNNNN", "oNoNoN", "NoooNN", "Noooooo", "NNoNoo"]) for (const change of ["none", "cleared", "replaced"] as const) onDisk((open, create) => {
    let db = open();
    create(db, "s");
    const label = `${versions}, ${change}`;
    let epoch = 20, read = 0;
    for (const [index, version] of [...versions].entries()) {
      if (index && versions[index - 1] !== version) {
        db = open();
        if (version === "N") {
          // A crash after any step, and new events before the recovery is over, change nothing.
          if (change !== "none") {
            if (change === "cleared") db.clearSessionEvents("s"); else epoch++;
            db.updateSessionFromSnapshot("s", { ...SNAPSHOT, config: { model: "rated" }, seq: read, historyEpoch: epoch, tokensIn: 500 * read, costUsd: 0.5 * read, acknowledgedCostUsd: 0.5 * read,
              ratePricedUsage: [...events.slice(0, read).reduce((all, event) => accrueRatePricedUsage(all, event)!, [] as NonNullable<ReturnType<typeof accrueRatePricedUsage>>)] }, NOW);
            reader({ db }, "s", events)(0, read, epoch);
          }
          const active = db.raw().prepare("SELECT updated_at FROM sessions WHERE id='s'").get();
          db.recoverPromptSuggestions(1);
          db = open();
          assert.deepEqual(db.raw().prepare("SELECT updated_at FROM sessions WHERE id='s'").get(), active);
        }
      }
      if (version === "o") asOlder(db);
      if (index < events.length) { reader({ db }, "s", events)(index, index + 1, epoch); read = index + 1; }
      if (version === "N") {
        recover(db);
        assert.deepEqual(buckets(db).hours, { "-1h rated": 100_000 * read, "0h rated": 500_000 * read }, `${label} after ${read}`);
      }
    }
    db = open();
    recover(db);
    assert.deepEqual([buckets(db).hours, near9(db.getSession("s")!.costUsd), db.getSession("s")!.tokensIn], [{ "-1h rated": 600_000, "0h rated": 3_000_000 }, 3.6, 3_600], label);
    db = open();
    assert.equal(db.promptSuggestionRecoveryPending(), false, `${label}: a later start has nothing to look through`);
  });
});

test("an older control plane that finishes a history leaves nothing open, and a price that already held a suggestion stays the only one", () => {
  const turn: SessionEventPayload = { kind: "token_usage", model: "rated", inputTokens: 500, outputTokens: 0 };
  const event = (id: string): SessionEventPayload => ({ ...turn, promptSuggestions: [used({ id, inputTokens: 100, outputTokens: 0, at: NOW })] } as SessionEventPayload);
  const events = [event("a"), event("b")];
  for (const [label, finish, rest] of [["the older one read the rest", 1, "b"], ["the rest had no suggestion", 1, ""], ["the older one read all of it", 0, "b"],
    ["a snapshot came before it was recovered", 0, "snapshot"], ["the older one had read half when the price came", -1, "b"]] as const) onDisk((open, create) => {
    let db = open();
    create(db, "s");
    if (rest === "") events[1] = turn; else events[1] = event("b");
    const cost = rest === "" ? 1.1 : 1.2;
    const priced = { ...SNAPSHOT, config: { model: "rated" }, seq: 2, tokensIn: 1_000, costUsd: cost, costIncludesSuggestions: true as const };
    if (finish <= 0) asOlder(db);
    if (finish < 0) {
      // Its price covers the second event, which only the newer version reads.
      events[0] = turn;
      reader({ db }, "s", events)(0, 1);
      db.updateSessionFromSnapshot("s", { ...priced, costUsd: 1.1 }, NOW);
      db = open();
      db.updateSessionFromSnapshot("s", { ...priced, seq: 3, tokensIn: 1_500, costUsd: 1.6 }, NOW);
      reader({ db }, "s", [...events, turn])(1, 3);
      recover(db);
      assert.equal(near9(db.getSession("s")!.costUsd), 1.6, `${label}: its $1.10 held the suggestion`);
      return;
    }
    db.updateSessionFromSnapshot("s", priced, NOW);
    reader({ db }, "s", events)(0, finish);
    db = asOlder(open());
    reader({ db }, "s", events)(finish, 2);
    db = open();
    assert.equal(db.promptSuggestionRecoveryPending(), true, label);
    const next = rest === "snapshot" ? 0.5 : 0;
    if (next) db.updateSessionFromSnapshot("s", { ...priced, seq: 3, tokensIn: 1_500, costUsd: cost + next }, NOW);
    recover(db);
    if (next) reader({ db }, "s", [...events, turn])(2, 3);
    const total = near9(db.getSession("s")!.costUsd);
    db = open();
    recover(db);
    assert.deepEqual([total, near9(db.getSession("s")!.costUsd), db.sessionSuggestionUsage("s").tokensIn], [near9(cost + next), near9(cost + next), rest === "" ? 100 : 200], label);
    assert.deepEqual(db.raw().prepare("SELECT * FROM usage_session_unread").all(), [], label);
  });
});

test("a database from before suggestions is looked through once, in bounded steps, for those it already stored", () => onDisk((open, create) => {
  let db = open();
  create(db, "s"); create(db, "quiet");
  asOlder(db);
  const filler: SessionEventPayload = { kind: "agent_message", text: 'says "promptSuggestions"' };
  const events: SessionEventPayload[] = Array.from({ length: 95 }, () => filler);
  for (const index of [3, 50, 90]) events[index] = { kind: "token_usage", model: "rated", inputTokens: 500, outputTokens: 0, promptSuggestions: [used({ id: `a${index}`, inputTokens: 100, outputTokens: 0, at: NOW })] };
  reader({ db }, "s", events)(0, events.length);
  reader({ db }, "quiet", [filler])(0, 1);
  db.raw().exec(BEFORE_SUGGESTIONS);
  db = open();
  assert.equal(db.promptSuggestionRecoveryPending(), true);
  const scanned = () => Number((db.raw().prepare("SELECT value FROM control_plane_metadata WHERE key='prompt_suggestion_scan_before'").get() as { value: string }).value);
  assert.deepEqual([db.recoverPromptSuggestions(10), scanned()], [{ pending: true }, 87], "ten events, newest first");
  db = open(); // a restart continues
  assert.equal(recover(db, 10), 10, "nine more looks, and one session");
  assert.equal(near9(db.getSession("s")!.costUsd), 1.8);
  db = open();
  assert.equal(db.promptSuggestionRecoveryPending(), false);
}));

test("entries that are no records are ignored however they are read, and a session that can't be recovered holds up no other", () => onDisk((open, create) => {
  const mixed = { kind: "token_usage", model: "rated", inputTokens: 500, outputTokens: 0,
    promptSuggestions: [null, 7, "x", { id: { toString: null } }, used({ id: "a", inputTokens: 100, outputTokens: 0, at: NOW })] } as unknown as SessionEventPayload;
  let db = open();
  for (const id of ["bad", "live", "older"]) create(db, id);
  reader({ db }, "live", [mixed])(0, 1);
  assert.equal(near9(db.getSession("live")!.costUsd), 0.6);
  asOlder(db);
  reader({ db }, "bad", [mixed])(0, 1);
  reader({ db }, "older", [mixed])(0, 1);
  const payload = db.raw().prepare("SELECT payload FROM session_events WHERE session_id='bad'").get() as { payload: string };
  db.raw().exec("UPDATE session_events SET payload='null' WHERE session_id='bad'");
  db = open();
  const first = db.recoverPromptSuggestions(10);
  assert.deepEqual([first.pending, first.sessionId, first.error instanceof TypeError], [true, "bad", true]);
  recover(db);
  assert.deepEqual([near9(db.getSession("older")!.costUsd), near9(db.getSession("bad")!.costUsd), db.promptSuggestionRecoveryPending()], [0.6, 0.5, false]);
  const local = db.localIdentityContext();
  assert.deepEqual([db.suggestionBudgetUnread("bad"), db.suggestionBudgetUnread("older")], [["bad"], []], "what it spent is not known");
  db.setUsageDailyBudget(local.organizationId, 5, NOW);
  assert.deepEqual(db.suggestionBudgetUnread("older"), ["bad"], "nor what is left of a budget it counts toward");
  db.raw().prepare("UPDATE session_events SET payload=? WHERE session_id='bad'").run(payload.payload);
  db = open();
  recover(db);
  assert.deepEqual(db.suggestionBudgetUnread("older"), []);
  assert.equal(near9(db.getSession("bad")!.costUsd), 0.6, "the next start tries again");
}));

test("while older suggestions are recovered no offer is answered; past a budget they raise no card and stop nothing", async () => {
  const h = harness();
  try {
    h.create("s", { model: "rated", costBudgetUsd: 1 });
    h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, status: "idle", config: { model: "rated" } }, NOW);
    const older = h.db as unknown as Record<string, unknown>;
    asOlder(h.db);
    reader(h, "s", [{ kind: "token_usage", model: "rated", inputTokens: 500, outputTokens: 0, promptSuggestions: [used({ inputTokens: 600, outputTokens: 0 })] }])(0, 1);
    for (const name of OLDER) delete older[name];
    (older.preparePromptSuggestionRecovery as () => void).call(h.db); // what opening the database does
    const published: string[] = [], logged: string[] = [];
    let ready!: () => void;
    const stop = startPromptSuggestionRecovery(h.db, new Promise<void>((resolve) => { ready = resolve; }), (id) => published.push(id), { info: (_, line) => logged.push(line), warn: (_, line) => logged.push(line) });
    h.svc.onPromptSuggestionReady("r", "s", "t1", false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual([h.asked(), published, h.db.getSession("s")!.costUsd], [[], [], 0.5], "its cost is counted only once rates are there");
    ready();
    for (let i = 0; i < 100 && !logged.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual([published, logged], [["s"], ["suggested follow-ups stored by an older version are counted"]]);
    h.svc.retryDuePrompts();
    const session = h.db.getSession("s")!;
    assert.deepEqual([h.asked(), near9(session.costUsd), session.status, session.pendingApproval ?? null], [[], 1.1, "idle", null], "$1.10 of its $1");
    h.svc.onSessionEvent("s", { kind: "token_usage", model: "rated", inputTokens: 1, outputTokens: 0 });
    assert.ok(h.db.getSession("s")!.pendingApproval, "the next real usage is gated");
    stop();
  } finally { h.db.close(); }
});

/** A session, or a campaign's worker, at rest at half of one budget, and what is spent on it from there. */
function atHalf(budget: "session" | "checkpoint" | "daily" | "campaign" | "allocation") {
  const ofCampaign = budget === "campaign" || budget === "allocation";
  const h = ofCampaign ? { ...campaign({ authority: { costUsd: 90 } }), tokens: undefined } as unknown as ReturnType<typeof harness> : harness();
  const id = ofCampaign ? "worker" : "s", limit = ofCampaign ? 90 : 1;
  const config: SessionConfig = { model: "rated", ...(budget === "session" ? { costBudgetUsd: 1 } : budget === "checkpoint" ? { costCheckpointsUsd: [1] } : {}) };
  if (ofCampaign) {
    (h as unknown as ReturnType<typeof campaign>).make(id, "root", { costBudgetUsd: 30, maxToolCalls: 100 });
    h.db.raw().prepare("UPDATE sessions SET driver='codex-app-server', model='rated', cost_budget_usd=NULL WHERE id<>?").run("");
    // A campaign at its end with room in the worker's own part, and the other way round.
    h.db.raw().prepare("UPDATE campaign_budget_members SET cost_limit=? WHERE session_id=?").run(budget === "campaign" ? 1_000 : 90, id);
    if (budget === "allocation") h.db.raw().prepare("UPDATE campaign_budgets SET authority=json_set(authority, '$.costUsd', 1000)").run();
    const rate = { inputCostPerToken: 0.001, outputCostPerToken: 0.001, cacheReadCostPerToken: 0.001, cacheCreationCostPerToken: 0.001 };
    h.db.setUsageRateTable(new Map([["rated", rate]]));
    for (const one of ["root", id]) h.db.updateSessionStatus(one, "idle", NOW);
  } else {
    h.create(id, config);
    if (budget === "daily") h.db.setUsageDailyBudget(h.local.organizationId, 1, NOW);
  }
  h.hub.requestFromRunner = (() => new Promise(() => {})) as never;
  const base: SessionSnapshot = { ...SNAPSHOT, id, ...(ofCampaign ? { workspaceId: "w", agentId: "claude" } : {}), status: "idle", config, updatedAt: NOW };
  h.db.updateSessionFromSnapshot(id, base, NOW);
  const turn = (share: number): SessionEventPayload => ({ kind: "token_usage", model: "rated", inputTokens: limit * 1_000 * share, outputTokens: 0 });
  const page = (seq: number, payload: SessionEventPayload) => assert.equal(h.db.appendHydratedPage(id,
    { afterSeq: seq - 1, historyEpoch: 20, eventEpoch: h.db.getSession(id)!.eventEpoch ?? 0 }, [{ seq, ts: NOW, payload }]).applied, true);
  page(1, turn(0.5));
  /** The runner's snapshot once it has priced this share of the limit. */
  const priced = (seq: number, share: number): SessionSnapshot => ({ ...base, seq, tokensIn: limit * 1_000 * share, costUsd: limit * share, acknowledgedCostUsd: limit * share });
  const state = () => { const session = h.db.getSession(id)!; return [session.status, session.pendingApproval?.kind ?? null]; };
  const card = { session: "cost_budget", checkpoint: "cost_checkpoint", daily: "daily_budget" }[budget as string];
  return { h, id, limit, turn, page, priced, state, lone: suggestion({ id: "x", model: "rated", inputTokens: limit * 600, outputTokens: 0, at: NOW + 1 }),
    resting: ["idle", null], reached: card ? ["input_required", card] : ["stopped", null] };
}

test("suggestions alone never raise a card on a session at rest or stop it, whatever looks at its budgets again; the next real usage does", () => {
  for (const budget of ["session", "checkpoint", "daily", "campaign", "allocation"] as const) for (const arrival of ["reported when the session ended", "stored by an older version", "a real turn"] as const) {
    const { h, id, limit, turn, page, priced, state, lone, resting, reached } = atHalf(budget);
    const label = `${budget}, ${arrival}`;
    try {
      if (arrival === "stored by an older version") {
        asOlder(h.db);
        page(2, lone);
        for (const name of OLDER) delete (h.db as unknown as Record<string, unknown>)[name];
        recover(h.db);
      } else page(2, arrival === "a real turn" ? turn(0.6) : lone);
      const snapshot = priced(2, arrival === "a real turn" ? 1.1 : 0.5);
      for (const [again, look] of [["an idle status", () => h.svc.onSessionStatus(id, "idle")], ["a snapshot", () => h.svc.applySessionRuntimeUpdate("r", snapshot)],
        ["a reconnect", () => h.svc.hydrateRunnerSessions("r", [snapshot])]] as const) {
        look();
        assert.deepEqual([near9(h.db.getSession(id)!.costUsd), ...state()], [near9(limit * 1.1), ...(arrival === "a real turn" ? reached : resting)], `${label}, ${again}`);
      }
      if (arrival === "a real turn") continue;
      h.sent.length = 0;
      h.svc.onPromptSuggestionReady("r", id, "t", false);
      assert.deepEqual(h.sent.filter((frame) => frame.type === "request_prompt_suggestion"), [], `${label}: and no other is asked for`);
      h.db.updateSessionStatus(id, "running", NOW);
      h.svc.onSessionEvent(id, turn(0.001), 3, NOW, "r");
      assert.deepEqual(state(), reached, `${label}: the next real usage meets the whole total`);
      if (reached[0] === "stopped") continue;
      // What it raised is found again after the runner was away.
      h.db.setPendingApproval(id, null);
      h.db.updateSessionStatus(id, "idle", NOW);
      h.svc.hydrateRunnerSessions("r", [priced(3, 0.501)]);
      assert.deepEqual(state(), reached, `${label}: and so does every later look`);
    } finally { h.db.close(); }
  }
});

test("a price that may hold unread suggestions raises no card on a session at rest until its history says so; a running turn's does", async () => {
  for (const budget of ["session", "checkpoint", "daily", "campaign", "allocation"] as const) {
    for (const [label, status, driver, unread, before, after] of [
      ["a suggestion", "idle", "codex-app-server", "suggestion", false, false],
      ["a turn", "idle", "codex-app-server", "turn", false, true],
      ["a turn, then a suggestion", "idle", "codex-app-server", "both", false, false],
      ["a running turn", "running", "codex-app-server", "turn", true, true],
      ["a provider whose suggestions are in no price", "idle", "claude-code", "turn", true, true]] as const) {
      const { h, id, limit, turn, priced, state, lone, reached } = atHalf(budget);
      try {
        h.db.raw().prepare("UPDATE sessions SET driver=? WHERE id=?").run(driver, id);
        h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
        const snapshot = { ...priced(3, 1.1), status };
        h.svc.applySessionRuntimeUpdate("r", snapshot);
        assert.equal(near9(h.db.getSession(id)!.costUsd), near9(limit * 1.1), `${budget}, ${label}: it counts`);
        assert.deepEqual(state(), before ? reached : [status, null], `${budget}, ${label}: before its history is read`);
        if (before) continue;
        h.svc.hydrateRunnerSessions("r", [snapshot]);
        assert.deepEqual(state(), ["idle", null], `${budget}, ${label}: nor when the runner reconnects`);
        // The usage is read first; the end of the history, which has none, only by a later read.
        // Its runner's clock is ahead: a turn read now is still no usage that came after the price.
        const events: SessionEventPayload[] = unread === "both" ? [turn(0.1), suggestion({ id: "x", model: "rated", inputTokens: limit * 500, outputTokens: 0, at: NOW })]
          : [unread === "turn" ? turn(0.6) : lone, { kind: "agent_message", text: "x" }];
        let fails = true;
        h.hub.requestFromRunner = (async (_runner: string, requestId: string, { afterSeq }: { afterSeq: number }) => {
          const ok = afterSeq === 1 || !fails;
          return { type: "session_history_page_result", requestId, sessionId: id, ok, ...(ok ? { events: [{ seq: afterSeq + 1, ts: NOW + HOUR, payload: events[afterSeq - 1] }],
            page: { logEpoch: 20, throughSeq: 3, nextAfterSeq: afterSeq + 1, hasMore: afterSeq < 2 } } : { error: "unavailable" }) };
        }) as never;
        await h.svc.hydrateHistory(id);
        assert.deepEqual([h.db.getHydratedSeq(id), ...state()], [2, "idle", null], `${budget}, ${label}: with its end unread`);
        fails = false;
        await h.svc.hydrateHistory(id);
        assert.equal(near9(h.db.getSession(id)!.costUsd), near9(limit * 1.1));
        assert.deepEqual(state(), after ? reached : ["idle", null], `${budget}, ${label}: once it is read`);
      } finally { h.db.close(); }
    }
  }
});

test("a suggestion held from a daily budget meets the person's next real usage in any session, and nobody else's", () => {
  for (const [label, act, expected] of [
    ["another session's turn", (h) => h.svc.onSessionEvent("t", { kind: "token_usage", model: "rated", inputTokens: 1, outputTokens: 0 }), true],
    ["another session's later turn, read only now", (h) => assert.equal(h.db.appendHydratedPage("t", { afterSeq: 0, historyEpoch: 20, eventEpoch: h.db.getSession("t")!.eventEpoch ?? 0 },
      [{ seq: 1, ts: NOW + HOUR, payload: { kind: "token_usage", model: "rated", inputTokens: 1, outputTokens: 0 } }]).applied, true), true],
    ["an older turn of today, counted only now", (h) => reader(h, "t", [{ kind: "token_usage", model: "rated", inputTokens: 1, outputTokens: 0 }])(0, 1), true],
    ["a turn of yesterday, counted only now", (h) => h.svc.onSessionEvent("t", { kind: "token_usage", model: "rated", inputTokens: 1, outputTokens: 0 }, 1, MIDNIGHT - 1, "r"), false],
    ["another person's turn", (h) => h.svc.onSessionEvent("other", { kind: "token_usage", model: "rated", inputTokens: 1, outputTokens: 0 }), false],
    ["a turn this budget refuses", (h) => assert.equal(h.svc.prompt("s", "go").ok, false), true],
  ] as Array<[string, (h: ReturnType<typeof harness>) => void, boolean]>) {
    const h = harness();
    try {
      h.create("s", { model: "rated" }); h.create("t", { model: "rated" });
      h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", status: "idle", config: { model: "rated" } }, NOW);
      h.create("other", { model: "rated" }, { scope: { organizationId: h.local.organizationId, owner: { kind: "organization", organizationId: h.local.organizationId } } });
      h.db.setUsageDailyBudget(h.local.organizationId, 1, NOW);
      h.svc.onSessionEvent("s", suggestion({ model: "rated", inputTokens: 1_100, outputTokens: 0, at: NOW }));
      h.svc.onSessionStatus("s", "idle");
      assert.equal(h.db.getSession("s")!.pendingApproval, null);
      act(h);
      for (const id of ["s", "t"]) h.svc.onSessionStatus(id, "idle");
      assert.deepEqual(["s", "t", "other"].map((id) => h.db.getSession(id)!.pendingApproval?.kind ?? null),
        [expected ? "daily_budget" : null, expected ? "daily_budget" : null, null], label);
    } finally { h.db.close(); }
  }
});

test("a suggestion held from a campaign's allowance meets the next real usage of any member, and refuses new work at once", () => {
  for (const [label, by, expected] of [["the Orchestrator's turn", "root", "stopped"], ["nothing", null, "idle"]] as const) {
    const { h, id, page, turn, lone } = atHalf("campaign");
    try {
      page(2, lone);
      h.svc.onSessionStatus(id, "idle");
      assert.equal(h.db.campaignBudgets.view("root")!.state, "active", "reading it ends nothing");
      const refused = h.svc.prompt(id, "go");
      assert.deepEqual([refused.ok, refused.ok ? null : refused.error], [false, "Campaign allowance reached; unfinished work remains incomplete."]);
      if (by) h.svc.onSessionEvent(by, turn(0.001));
      h.svc.onSessionStatus(id, "idle");
      assert.equal(h.db.getSession(id)!.status, expected, label);
    } finally { h.db.close(); }
  }
});

test("a live estimate and its settlement read from history are published, like any usage", async () => {
  for (const [label, payload] of [["an estimate", { kind: "token_usage", model: "rated", inputTokens: 20, outputTokens: 20, liveUsage: "provisional" }],
    ["its settlement", { kind: "token_usage", liveUsage: "settled" }]] as Array<[string, SessionEventPayload]>) {
    const h = harness();
    try {
      h.create("s", { model: "rated" });
      if (label === "its settlement") h.svc.onSessionEvent("s", { kind: "token_usage", model: "rated", inputTokens: 20, outputTokens: 20, liveUsage: "provisional" });
      h.db.reconcileRunnerHistory("s", 20, 1);
      h.hub.requestFromRunner = (async (_runner: string, requestId: string, { sessionId }: { sessionId: string }) => ({ type: "session_history_page_result", requestId, sessionId, ok: true,
        events: [{ seq: 1, ts: NOW, payload }], page: { logEpoch: 20, throughSeq: 1, nextAfterSeq: 1, hasMore: false } })) as never;
      const published: unknown[] = [];
      h.hub.sessionChangedById = (id: string) => { published.push(h.db.getSession(id)!.liveUsage?.costUsd ?? null); };
      await h.svc.hydrateHistory("s");
      assert.deepEqual(published, [label === "an estimate" ? 0.04 : null], label);
    } finally { h.db.close(); }
  }
});

function near9(value: number): number { return Math.round(value * 1e9) / 1e9; }

test("a missing cost goes to the suggestions it is for, whatever lies between them", () => {
  // The last price held $1.00 of turns and the first suggestion; the newest suggestion has no rate.
  const h = harness();
  try {
    h.create("s", { model: "turns" });
    const asks = (id: string, at: number, costUsd?: number) => used({ id, at, model: "asks", inputTokens: 1, outputTokens: 0, ...(costUsd === undefined ? {} : { costUsd }) });
    h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
    h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, status: "idle", config: { model: "turns" }, seq: 3, tokensIn: 10, costUsd: 1.5, acknowledgedCostUsd: 1.5 }, MIDNIGHT);
    reader(h, "s", [{ kind: "token_usage", model: "turns", inputTokens: 10, outputTokens: 0, costUsd: 1, promptSuggestions: [asks("a", MIDNIGHT - HOUR, 0.5)] },
      suggestion(asks("b", MIDNIGHT - 1, 0.5)), suggestion(asks("c", MIDNIGHT))])(0, 3);
    assert.deepEqual([near9(h.db.getSession("s")!.costUsd), buckets(h.db).hours], [2, { "-1h asks": 1_000_000, "0h turns": 1_000_000 }]);
  } finally { h.db.close(); }
});

test("a suggestion an older version stored without its cost is added whole, whatever the turns' rates did since", () => {
  for (const later of [0.0005, 0.001, 0.002]) onDisk((open, create) => {
    let db = open();
    create(db, "s");
    db = asOlder(open());
    reader({ db }, "s", [{ kind: "token_usage", model: "rated", inputTokens: 1_000, outputTokens: 0, promptSuggestions: [used({ inputTokens: 100, outputTokens: 0, costUsd: 0.1 })] }])(0, 1);
    assert.equal(near9(db.getSession("s")!.costUsd), 1);
    for (let start = 0; start < 2; start++) {
      db = open();
      const rate = { inputCostPerToken: later, outputCostPerToken: later, cacheReadCostPerToken: later, cacheCreationCostPerToken: later };
      db.setUsageRateTable(new Map([["rated", rate]]));
      recover(db);
      assert.equal(near9(db.getSession("s")!.costUsd), 1.1, `at ${later}, start ${start + 1}`);
    }
  });
});

test("real usage a snapshot books meets the whole total while its history can't be read", () => {
  for (const budget of ["session", "checkpoint", "daily", "campaign", "allocation"] as const) for (const status of ["running", "idle"] as const) {
    const { h, id, page, priced, state, lone, resting, reached } = atHalf(budget);
    try {
      page(2, lone);
      h.svc.applySessionRuntimeUpdate("r", priced(2, 0.5));
      assert.deepEqual(state(), resting, `${budget}: no new usage`);
      h.svc.applySessionRuntimeUpdate("r", { ...priced(3, 0.51), status });
      assert.deepEqual(state(), reached, `${budget}, ${status}`);
    } finally { h.db.close(); }
  }
});

test("a message is no way past a budget a suggestion reached: it raises the card and starts nothing", () => {
  for (const budget of ["checkpoint", "session", "daily"] as const) {
    const { h, id, page, state, lone, resting, reached } = atHalf(budget);
    try {
      page(2, lone);
      h.svc.onSessionStatus(id, "idle");
      assert.deepEqual(state(), resting);
      h.sent.length = 0;
      assert.equal(h.svc.prompt(id, "go").ok, false, budget);
      assert.deepEqual([state(), h.sent.filter((frame) => frame.type === "prompt_session")], [reached, []], budget);
    } finally { h.db.close(); }
  }
});

test("a suggestion is held from the day it counts toward, even if its event is dated the day before", () => {
  const h = harness();
  try {
    h.create("s", { model: "rated" });
    h.db.setUsageDailyBudget(h.local.organizationId, 1, NOW);
    h.svc.onSessionEvent("s", suggestion({ at: MIDNIGHT + 1 }), 1, MIDNIGHT - 600_000, "r");
    h.svc.onSessionStatus("s", "idle");
    assert.deepEqual([h.db.userCostTodayUsd(h.local.organizationId, h.local.userId, NOW), h.db.getSession("s")!.pendingApproval], [1, null]);
  } finally { h.db.close(); }
});

test("what a day's budget holds back is that day's, and new usage of any turn ends it", () => {
  const yesterday = MIDNIGHT - 1;
  for (const [label, before, status, costUsd, expected] of [
    ["a suggestion of today, then a turn that is over", "today", "idle", 0.5, "daily_budget"], ["a suggestion of today, then a running turn", "today", "running", 0.5, "daily_budget"],
    ["a suggestion of yesterday", "yesterday", "idle", 1.05, "daily_budget"], ["a price of yesterday", "price", "idle", 1.05, "daily_budget"],
  ] as const) {
    const h = harness();
    try {
      h.create("s", { model: "rated" }); h.create("t", { model: "rated" });
      h.db.setUsageDailyBudget(h.local.organizationId, 1, NOW);
      if (before === "price") {
        h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
        h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, status: "idle", config: { model: "rated" }, seq: 3, tokensIn: 0, costUsd: 1.1, acknowledgedCostUsd: 1.1 }, yesterday);
        h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(PROTOCOL_VERSION);
      } else {
        const at = before === "today" ? NOW : yesterday;
        h.svc.onSessionEvent("s", suggestion({ model: "rated", inputTokens: 1_100, outputTokens: 0, at }), 1, at, "r");
      }
      h.svc.applySessionRuntimeUpdate("r", { ...SNAPSHOT, id: "t", status, config: { model: "rated" }, seq: 3, tokensIn: 100, costUsd, acknowledgedCostUsd: costUsd, updatedAt: NOW + 1 });
      h.svc.onSessionStatus("t", "idle");
      assert.equal(h.db.getSession("t")!.pendingApproval?.kind ?? null, expected, label);
    } finally { h.db.close(); }
  }
});

test("a price of a session at rest waits on its own after a running turn's, until a message to the session", () => {
  const h = harness();
  try {
    const config = { model: "rated", costBudgetUsd: 1 };
    h.create("s", config);
    h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
    for (const [seq, costUsd, status] of [[2, 0.5, "running"], [3, 1.1, "idle"]] as const) h.svc.applySessionRuntimeUpdate("r", { ...SNAPSHOT, status, config, seq, tokensIn: 100, costUsd, acknowledgedCostUsd: costUsd });
    h.svc.onSessionStatus("s", "idle");
    assert.deepEqual([near9(h.db.heldSuggestionCostUsd("s")), h.db.getSession("s")!.pendingApproval], [0.6, null]);
    h.sent.length = 0;
    assert.equal(h.svc.prompt("s", "go").ok, false);
    assert.deepEqual([h.db.getSession("s")!.pendingApproval?.kind, h.sent.filter((frame) => frame.type === "prompt_session")], ["cost_budget", []]);
  } finally { h.db.close(); }
});

test("a suggestion first read in a replaced history is not taken for one before the older history's turns", () => {
  const h = harness();
  try {
    const config = { model: "rated", costBudgetUsd: 1 };
    h.create("s", config);
    h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, status: "idle", config }, NOW);
    reader(h, "s", Array.from({ length: 20 }, (): SessionEventPayload => ({ kind: "token_usage", model: "rated", inputTokens: 25, outputTokens: 0 })))(0, 20);
    assert.equal(h.db.reconcileRunnerHistory("s", 21, 1)!.reset, true);
    assert.equal(h.db.appendHydratedPage("s", { afterSeq: 0, historyEpoch: 21, eventEpoch: h.db.getSession("s")!.eventEpoch ?? 0 },
      [{ seq: 1, ts: NOW + 1, payload: suggestion({ model: "rated", inputTokens: 600, outputTokens: 0, at: NOW + 1 }) }]).applied, true);
    h.svc.onSessionStatus("s", "idle");
    assert.deepEqual([near9(h.db.getSession("s")!.costUsd), h.db.getSession("s")!.pendingApproval], [1.1, null]);
  } finally { h.db.close(); }
});

test("a replaced history gives its own order: neither its numbers nor its turns are compared with the older one's", () => {
  const h = harness();
  try {
    const config = { model: "rated", costBudgetUsd: 1 };
    const turn = (inputTokens: number): SessionEventPayload => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 0 });
    const made = (id: string, inputTokens: number, at: number) => suggestion({ id, model: "rated", inputTokens, outputTokens: 0, at });
    h.create("s", config);
    h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, status: "idle", config }, NOW);
    reader(h, "s", [...Array.from({ length: 20 }, () => turn(25)), made("old", 550, NOW + 1)])(0, 21);
    assert.equal(h.db.reconcileRunnerHistory("s", 21, 2)!.reset, true);
    const page = (seq: number, ts: number, payload: SessionEventPayload) => {
      assert.equal(h.db.appendHydratedPage("s", { afterSeq: seq - 1, historyEpoch: 21, eventEpoch: h.db.getSession("s")!.eventEpoch ?? 0 }, [{ seq, ts, payload }]).applied, true);
      h.svc.onSessionStatus("s", "idle");
      return [near9(h.db.getSession("s")!.costUsd), h.db.getSession("s")!.pendingApproval?.kind ?? null];
    };
    assert.deepEqual(page(1, NOW, turn(500)), [1.05, null], "a turn known before, read again");
    // The clock stepped back between the two.
    assert.deepEqual(page(2, NOW - 5_000, made("new", 600, NOW - 5_000)), [1.65, null], "a suggestion after it");
    assert.deepEqual(page(3, NOW - 4_000, turn(1)), [1.651, "cost_budget"], "the next turn");
  } finally { h.db.close(); }
});

/** One session with a $1.00 budget whose log is read event by event; what it cost, what is held and its card after each. */
function logReader(h: ReturnType<typeof harness>, config: SessionConfig = { model: "rated", costBudgetUsd: 1 }) {
  h.create("s", config);
  const snapshot = (extra: Partial<SessionSnapshot> = {}) => h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, status: "idle", config, ...extra }, NOW);
  snapshot();
  const look = () => { h.svc.onSessionStatus("s", "idle"); const { costUsd, pendingApproval } = h.db.getSession("s")!; return [near9(costUsd), near9(h.db.heldSuggestionCostUsd("s")), pendingApproval?.kind ?? null]; };
  const read = (seq: number, ts: number, payload: SessionEventPayload, historyEpoch = 20) => {
    assert.equal(h.db.appendHydratedPage("s", { afterSeq: seq - 1, historyEpoch, eventEpoch: h.db.getSession("s")!.eventEpoch ?? 0 }, [{ seq, ts, payload }]).applied, true);
    return look();
  };
  return { snapshot, look, read };
}
const ratedTurn = (inputTokens: number): SessionEventPayload => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 0 });
const ratedSuggestion = (inputTokens: number, at: number, id = "a") => suggestion({ id, model: "rated", inputTokens, outputTokens: 0, at });

test("a replay after a crash goes on in the same log, whatever number its events get here", () => {
  const h = harness();
  try {
    const { read } = logReader(h);
    read(1, NOW, ratedTurn(500));
    renumber(h.db, "s");
    assert.deepEqual(read(2, NOW - HOUR, ratedSuggestion(600, NOW - HOUR)), [1.1, 0.6, null], "a suggestion after the turn, whose clock stepped back");
    renumber(h.db, "s");
    assert.deepEqual(read(3, NOW - 2 * HOUR, ratedTurn(1)), [1.101, 0, "cost_budget"], "the next turn");
  } finally { h.db.close(); }
});

for (const learned of ["here", "by an older control plane"]) test(`what a session counted before its log's epoch was known belongs to that log, learned ${learned}`, () => {
  const h = harness();
  try {
    h.create("s", { model: "rated", costBudgetUsd: 1 });
    h.svc.onSessionEvent("s", ratedTurn(500), 1, NOW, "r");
    assert.equal(h.db.getRunnerHistoryState("s")!.historyEpoch, null);
    if (learned !== "here") h.db.raw().exec("UPDATE sessions SET runner_history_epoch=20, runner_history_tail_seq=1");
    h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, status: "idle", seq: 1, tokensIn: 500, costUsd: 0.5, acknowledgedCostUsd: 0.5, config: { model: "rated", costBudgetUsd: 1 } }, NOW);
    h.svc.onSessionEvent("s", ratedSuggestion(600, NOW - HOUR), 2, NOW - HOUR, "r");
    h.svc.onSessionStatus("s", "idle");
    assert.deepEqual([near9(h.db.getSession("s")!.costUsd), near9(h.db.heldSuggestionCostUsd("s")), h.db.getSession("s")!.pendingApproval], [1.1, 0.6, null]);
  } finally { h.db.close(); }
});

test("a turn and its suggestion read again in a replaced log, split in two there, are no new usage", () => {
  const h = harness();
  try {
    const { read, snapshot } = logReader(h);
    read(1, NOW - 50, ratedTurn(500)); read(2, NOW - 20, ratedSuggestion(600, NOW - 20));
    assert.equal(h.db.reconcileRunnerHistory("s", 21, 3)!.reset, true);
    snapshot({ historyEpoch: 21, seq: 3, tokensIn: 500, costUsd: 0.5, acknowledgedCostUsd: 0.5 });
    assert.deepEqual([read(1, NOW - 50, ratedTurn(250), 21), read(2, NOW - 49, ratedTurn(250), 21), read(3, NOW - 20, ratedSuggestion(600, NOW - 20), 21)].map(([, ...rest]) => rest),
      [[0.6, null], [0.6, null], [0.6, null]]);
    assert.deepEqual(read(4, NOW - HOUR, ratedTurn(1), 21), [1.101, 0, "cost_budget"], "the next turn, whose clock stepped back");
  } finally { h.db.close(); }
});

test("a suggestion read again in a new log is neither held anew nor let go", () => {
  for (const met of [false, true]) {
    const h = harness();
    try {
      const { read, snapshot, look } = logReader(h);
      // The clock stepped back after the turn, which the new log no longer has.
      read(1, NOW, ratedTurn(500)); read(2, NOW - HOUR, ratedSuggestion(600, NOW - HOUR));
      if (met) snapshot({ seq: 3, tokensIn: 501, costUsd: 0.501, acknowledgedCostUsd: 0.501 });
      const before = look();
      assert.deepEqual(before.slice(1), met ? [0, "cost_budget"] : [0.6, null]);
      assert.equal(h.db.reconcileRunnerHistory("s", 21, 1)!.reset, true);
      assert.deepEqual(read(1, NOW - HOUR, ratedSuggestion(600, NOW - HOUR), 21), before);
    } finally { h.db.close(); }
  }
});


test("a turn meets the suggestions it carries", () => {
  const h = harness();
  const clock = mock.method(Date, "now", () => NOW);
  try {
    h.create("s", { model: "rated" });
    h.svc.onSessionEvent("s", { ...ratedTurn(1), promptSuggestions: [used({ id: "own", model: "rated", inputTokens: 600, outputTokens: 0, at: NOW })] } as SessionEventPayload, 1, NOW, "r");
    assert.deepEqual([h.db.heldSuggestionCostUsd("s"), h.db.heldSuggestionCostTodayUsd(h.local.organizationId, h.local.userId, NOW)], [0, 0]);
  } finally { clock.mock.restore(); h.db.close(); }
});

/** Two sessions of one person and one outside their daily budget of $1.00, all at one stopped clock. */
function sharedDay(outside = false) {
  const h = harness();
  let at = NOW;
  const clock = mock.method(Date, "now", () => at);
  for (const id of ["s", "t"]) h.create(id, { model: "rated" });
  if (outside) h.create("o", { model: "rated" }, { scope: { organizationId: h.local.organizationId, owner: { kind: "organization", organizationId: h.local.organizationId } } });
  h.db.setUsageDailyBudget(h.local.organizationId, 1, NOW);
  const snapshot = (id: string, extra: Partial<SessionSnapshot> = {}) => h.svc.applySessionRuntimeUpdate("r", { ...SNAPSHOT, id, status: "idle", config: { model: "rated" }, ...extra });
  const page = (id: string, seq: number, payload: SessionEventPayload, ts = NOW, historyEpoch = 20) => assert.equal(h.db.appendHydratedPage(id,
    { afterSeq: seq - 1, historyEpoch, eventEpoch: h.db.getSession(id)!.eventEpoch ?? 0 }, [{ seq, ts, payload }]).applied, true);
  /** Today's total, the part that is held, and the card of a session that reports idle. */
  const look = (id = "s") => {
    h.svc.onSessionStatus(id, "idle");
    return [near9(h.db.userCostTodayUsd(h.local.organizationId, h.local.userId, at)), near9(h.db.heldSuggestionCostTodayUsd(h.local.organizationId, h.local.userId, at)), h.db.getSession(id)!.pendingApproval?.kind ?? null];
  };
  const clear = () => { for (const id of ["s", "t"]) h.db.setPendingApproval(id, null); };
  return { h, snapshot, page, look, clear, wait: (ms: number) => { at += ms; }, close: () => { clock.mock.restore(); h.db.close(); } };
}

test("a suggestion counts toward a card from the next real usage counted after it, whatever time either was spent", () => {
  // Which session spends it, and how far from the suggestion's time.
  for (const id of ["s", "t"]) for (const away of [-HOUR / 60, 0, HOUR]) {
    const { h, look, close } = sharedDay();
    try {
      h.svc.onSessionEvent(id, ratedTurn(1), 1, NOW + away, "r");
      h.svc.onSessionEvent("s", ratedSuggestion(1_100, NOW), id === "s" ? 2 : 1, NOW, "r");
      assert.deepEqual(look(), [1.101, 1.1, null], `${id}, ${away}: usage counted before it`);
      h.svc.onSessionEvent(id, ratedTurn(1), id === "s" ? 3 : 2, NOW + away, "r");
      assert.deepEqual(look(), [1.102, 0, "daily_budget"], `${id}, ${away}: counted after it`);
    } finally { close(); }
  }
});

for (const outside of [false, true]) test(`a refused message meets what was counted by then and nothing after it, ${outside ? "with" : "without"} usage outside the budget in the same millisecond`, () => {
  const { h, look, wait, close } = sharedDay(outside);
  try {
    h.db.updateSessionCostBudget("t", 0.5, NOW);
    for (const id of ["s", "t"]) h.svc.onSessionEvent(id, ratedTurn(1), 1, NOW, "r");
    h.svc.onSessionEvent("t", ratedSuggestion(600, NOW), 2, NOW, "r");
    assert.deepEqual(look(), [0.602, 0.6, null]);
    if (outside) { h.svc.onSessionEvent("o", ratedTurn(1), 1, NOW, "r"); h.svc.onSessionEvent("o", ratedSuggestion(10, NOW), 2, NOW, "r"); }
    assert.equal(h.svc.prompt("t", "go").ok, false);
    assert.equal(h.db.getSession("t")!.pendingApproval?.kind, "cost_budget");
    assert.deepEqual(look(), [0.602, 0, null]);
    for (const ms of [0, 1]) {
      wait(ms);
      h.svc.onSessionEvent("s", ratedSuggestion(300, NOW + ms, `later${ms}`), 2 + ms, NOW + ms, "r");
      assert.deepEqual(look(), [near9(0.902 + 0.3 * ms), near9(0.3 + 0.3 * ms), null], `${ms} ms later`);
    }
    if (outside) h.svc.onSessionEvent("o", ratedTurn(1), 3, NOW + 1, "r");
    assert.equal(look()[1], 0.6, "nobody else's usage meets it");
    h.svc.onSessionEvent("s", ratedTurn(1), 4, NOW + 1, "r");
    assert.deepEqual(look(), [1.203, 0, "daily_budget"]);
  } finally { close(); }
});

test("older usage of a machine that was away counts as new once, and never again when it is replayed", () => {
  const { h, snapshot, page, look, clear, close } = sharedDay();
  try {
    snapshot("t");
    h.svc.onSessionEvent("s", ratedSuggestion(1_100, NOW), 1, NOW, "r");
    assert.deepEqual(look(), [1.1, 1.1, null]);
    page("t", 1, ratedTurn(1), NOW - 60_000);
    assert.deepEqual(look(), [1.101, 0, "daily_budget"], "spent before the suggestion, counted after it");
    clear();
    h.svc.onSessionEvent("s", ratedSuggestion(100, NOW, "b"), 2, NOW, "r");
    const held = [0.1, null];
    h.db.setUsageDailyBudget(h.local.organizationId, 1.15, NOW);
    assert.deepEqual(look().slice(1), held);
    const same = { seq: 1, tokensIn: 1, costUsd: 0.001, acknowledgedCostUsd: 0.001 };
    for (const [label, again] of [
      ["the same snapshot", () => snapshot("t", same)],
      ["the same snapshot of a running session", () => snapshot("t", { ...same, status: "running" })],
      ["a higher price for the same tokens", () => snapshot("t", { ...same, costUsd: 0.002, acknowledgedCostUsd: 0.002 })],
      ["a reconnect", () => h.svc.hydrateRunnerSessions("r", [{ ...SNAPSHOT, status: "idle", config: { model: "rated" } }, { ...SNAPSHOT, id: "t", status: "idle", config: { model: "rated" }, ...same, costUsd: 0.002, acknowledgedCostUsd: 0.002 }])],
      ["its cleared history", () => { h.db.clearSessionEvents("t"); snapshot("t", same); page("t", 1, ratedTurn(1), NOW + HOUR); }],
      ["a replaced history", () => { assert.equal(h.db.reconcileRunnerHistory("t", 21, 1)!.reset, true); snapshot("t", { ...same, historyEpoch: 21 }); page("t", 1, ratedTurn(1), NOW + HOUR, 21); }],
      ["a suggestion told of again", () => h.svc.onSessionEvent("s", ratedSuggestion(100, NOW, "b"), 3, NOW, "r")],
      ["a record of no usage", () => h.svc.onSessionEvent("s", { kind: "token_usage", model: "rated", inputTokens: 0, outputTokens: 0, costUsd: 0 }, 4, NOW, "r")],
    ] as Array<[string, () => void]>) {
      again();
      assert.deepEqual(look().slice(1), held, label);
    }
    snapshot("t", { ...same, seq: 2, historyEpoch: 21, tokensIn: 2, costUsd: 0.003, acknowledgedCostUsd: 0.003 });
    assert.deepEqual(look().slice(1), [0, "daily_budget"], "one more token");
  } finally { close(); }
});

test("a turn that a snapshot counted first meets nothing that its history tells of later", () => {
  const { h, snapshot, page, look, close } = sharedDay();
  try {
    snapshot("s");
    snapshot("s", { status: "running", seq: 3, tokensIn: 510, costUsd: 0.51, acknowledgedCostUsd: 0.51 });
    // The second turn carries the suggestion made after the first.
    page("s", 1, ratedTurn(500));
    page("s", 2, { ...ratedTurn(10), promptSuggestions: [used({ id: "a", model: "rated", inputTokens: 600, outputTokens: 0, at: NOW })] } as SessionEventPayload);
    assert.deepEqual(look(), [1.11, 0.6, null], "read again, the turn is no new usage");
    page("s", 3, { kind: "agent_message", text: "x" });
    h.svc.onSessionEvent("s", ratedTurn(1), 4, NOW, "r");
    assert.deepEqual(look(), [1.111, 0, "daily_budget"], "the next one");
  } finally { close(); }
});

test("a daily budget meets only usage booked today, a session's and a campaign's any", () => {
  const { h, look, clear, wait, close } = sharedDay();
  try {
    h.svc.onSessionEvent("s", ratedSuggestion(1_100, NOW), 1, NOW, "r");
    h.svc.onSessionEvent("s", ratedTurn(1), 2, MIDNIGHT - 1, "r");
    assert.deepEqual([look(), h.db.heldSuggestionCostUsd("s")], [[1.1, 1.1, null], 0], "a turn of yesterday, counted now");
    h.svc.onSessionEvent("s", ratedTurn(1), 3, NOW, "r");
    assert.deepEqual(look(), [1.101, 0, "daily_budget"]);
    clear();
    h.svc.onSessionEvent("s", ratedTurn(1), 4, MIDNIGHT - 1, "r");
    assert.equal(look()[1], 0, "yesterday's usage takes nothing back");
    h.svc.onSessionEvent("s", ratedSuggestion(100, NOW, "b"), 5, NOW, "r");
    h.svc.onSessionEvent("s", ratedTurn(1), 6, MIDNIGHT - 1, "r");
    assert.equal(look()[1], 0.1, "and meets no later suggestion of today");
    clear();
    wait(24 * HOUR);
    h.svc.onSessionEvent("t", ratedSuggestion(1_100, NOW + 24 * HOUR), 1, NOW + 24 * HOUR, "r");
    h.svc.onSessionEvent("t", ratedTurn(1), 2, NOW, "r");
    assert.deepEqual(look("t"), [1.1, 1.1, null], "the day before is over");
    h.svc.onSessionEvent("s", ratedTurn(1), 7, NOW + 24 * HOUR, "r");
    assert.deepEqual(look("t"), [1.101, 0, "daily_budget"]);
  } finally { close(); }
});

test("a price that waits for its history meets the next usage counted in any session, and its own turns only by what they prove", () => {
  for (const next of ["s", "t", "wanted"]) {
    const { h, snapshot, page, look, close } = sharedDay();
    try {
      h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
      snapshot("s", { seq: 3, tokensIn: 100, costUsd: 1.1, acknowledgedCostUsd: 1.1 });
      assert.deepEqual(look(), [1.1, 1.1, null]);
      page("s", 1, ratedTurn(100));
      assert.deepEqual(look(), [1.1, 1.1, null], "a turn that price already covers");
      if (next === "wanted") h.db.noteTurnWanted("t", NOW);
      else snapshot(next, next === "s" ? { seq: 4, tokensIn: 101, costUsd: 1.1, acknowledgedCostUsd: 1.1 } : { tokensIn: 1 });
      // What the snapshot itself adds without naming a suggestion waits again.
      assert.deepEqual(look().slice(1), [next === "s" ? 0.001 : 0, "daily_budget"], next);
    } finally { close(); }
  }
});

test("the order of counting outlives a restart, and a restart counts nothing", () => onDisk((open, create) => {
  let db = open();
  create(db, "s");
  const count = (payload: SessionEventPayload, seq: number) => db.appendEvent("s", payload, NOW, { runnerSeq: seq, accrueUsage: true });
  count(ratedTurn(1), 1); count(ratedSuggestion(600, NOW), 2);
  db = open();
  assert.equal(near9(db.heldSuggestionCostUsd("s")), 0.6);
  count(ratedSuggestion(100, NOW, "b"), 3);
  assert.equal(near9(db.heldSuggestionCostUsd("s")), 0.7);
  db = open();
  count(ratedTurn(1), 4);
  assert.equal(db.heldSuggestionCostUsd("s"), 0);
  db = open();
  count(ratedSuggestion(200, NOW, "c"), 5);
  assert.equal(near9(db.heldSuggestionCostUsd("s")), 0.2);
}));

test("a campaign's allowance meets a member's older turn once it is counted, and no usage outside the campaign", () => {
  for (const [by, expected] of [["root", "stopped"], ["other", "idle"]] as const) {
    const { h, id, page, turn, lone } = atHalf("campaign");
    try {
      if (by === "other") {
        (h as unknown as ReturnType<typeof campaign>).make("other");
        h.db.raw().prepare("UPDATE sessions SET driver='codex-app-server', model='rated' WHERE id='other'").run();
      }
      page(2, lone);
      h.svc.onSessionStatus(id, "idle");
      assert.equal(h.db.getSession(id)!.status, "idle");
      h.svc.onSessionEvent(by, turn(0.001), 1, MIDNIGHT - HOUR, "r");
      h.svc.onSessionStatus(id, "idle");
      assert.equal(h.db.getSession(id)!.status, expected, by);
    } finally { h.db.close(); }
  }
});

test("a price of a session at rest is held on the day it was booked, not on the day after", () => {
  const { h, snapshot, look, close } = sharedDay();
  try {
    h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
    snapshot("t", { seq: 3, tokensIn: 100, costUsd: 0.9, acknowledgedCostUsd: 0.9 });
    h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, status: "idle", config: { model: "rated" }, seq: 3, tokensIn: 0, costUsd: 0.6, acknowledgedCostUsd: 0.6 }, MIDNIGHT - 1);
    assert.deepEqual([look().slice(0, 2), h.db.heldSuggestionCostUsd("s")], [[0.9, 0.9], 0.6]);
  } finally { close(); }
});

test("what a price adds to a running session is not held, though it follows one that is", () => {
  const { h, snapshot, look, close } = sharedDay();
  try {
    h.db.setUsageDailyBudget(h.local.organizationId, 5, NOW);
    h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
    snapshot("s", { seq: 3, tokensIn: 100, costUsd: 0.6, acknowledgedCostUsd: 0.6 });
    assert.equal(look()[1], 0.6);
    snapshot("s", { status: "running", seq: 3, tokensIn: 100, costUsd: 0.7, acknowledgedCostUsd: 0.7 });
    assert.deepEqual(look(), [0.7, 0.6, null]);
  } finally { close(); }
});

test("a daily budget and a campaign keep what they held, and what they met, when its session is deleted", () => {
  for (const what of ["a suggestion", "a price that waits", "the real usage"]) {
    const { h, snapshot, look, wait, close } = sharedDay();
    try {
      if (what === "a price that waits") {
        h.db.raw().prepare("UPDATE runners SET protocol_version=?").run(SUPPORTED - 1);
        snapshot("t", { seq: 3, tokensIn: 100, costUsd: 1.1, acknowledgedCostUsd: 1.1 });
      } else h.svc.onSessionEvent(what === "a suggestion" ? "t" : "s", ratedSuggestion(1_100, NOW), 1, NOW, "r");
      if (what === "the real usage") h.svc.onSessionEvent("t", ratedTurn(1), 1, NOW, "r");
      h.db.deleteSession("t");
      assert.deepEqual(look(), what === "the real usage" ? [1.101, 0, "daily_budget"] : [1.1, 1.1, null], what);
      if (what !== "the real usage") {
        h.svc.onSessionEvent("s", ratedTurn(1), 1, NOW, "r");
        assert.deepEqual(look(), [1.101, 0, "daily_budget"], `${what}, then real usage`);
      }
      // Nothing of it is needed the day after.
      wait(24 * HOUR);
      h.db.deleteSession("s");
      h.db.maintainUsageAggregation(NOW + 24 * HOUR);
      for (const table of ["usage_session_suggestions", "usage_session_real", "usage_deleted_sessions"]) {
        assert.equal((h.db.raw().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
      }
    } finally { close(); }
  }
  const { h, id, page, turn, lone } = atHalf("campaign");
  try {
    page(2, lone);
    h.svc.onSessionStatus("root", "idle");
    assert.equal(h.db.getSession("root")!.status, "idle");
    h.db.deleteSession(id);
    h.svc.onSessionStatus("root", "idle");
    assert.equal(h.db.getSession("root")!.status, "idle", "the campaign goes on");
    h.svc.onSessionEvent("root", turn(0.001), 1, NOW, "r");
    h.svc.onSessionStatus("root", "idle");
    assert.equal(h.db.getSession("root")!.status, "stopped");
  } finally { h.db.close(); }
});

test("a Claude request is new usage when it is shown live and when its settlement is counted, and a mark without usage never", () => {
  const settled = { liveUsage: "settled" };
  type Usage = [input: number, output: number, cached: number, extra?: object];
  for (const [label, records, held] of [
    ["as shown", [[100, 10, 100, settled]], 0],
    ["with more read from cache", [[100, 10, 200, settled]], 0],
    ["with a subagent's usage", [[100, 10, 100], [50, 5, 0, { ...settled, model: "other" }]], 0],
    ["read from cache only", [[0, 0, 100, settled]], 0],
    ["counted as shown", [[100, 10, 100, { liveUsage: "republished", costUsd: undefined }], [0, 0, 0, { ...settled, costUsd: undefined }]], 0],
    ["closed without a figure", [[0, 0, 0, { ...settled, costUsd: undefined }]], 0.9],
  ] as Array<[string, Usage[], number]>) for (const by of ["events", "a snapshot, then events"]) {
    const { h, look, snapshot, close } = sharedDay();
    try {
      h.db.raw().prepare("UPDATE sessions SET driver='claude-code' WHERE id='t'").run();
      snapshot("t", { driver: "claude-code" });
      const usage = ([inputTokens, outputTokens, cachedInputTokens, extra]: Usage) => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens, cachedInputTokens,
        costUsd: 0.01, costIsEstimate: true, ...extra }) as SessionEventPayload;
      h.svc.onSessionEvent("s", ratedSuggestion(5, NOW, "before"), 1, NOW, "r");
      h.svc.onSessionEvent("t", usage([100, 10, 100, { liveUsage: "provisional", costUsd: undefined }]), 1, NOW, "r");
      assert.equal(look()[1], 0, `${label}: shown live`);
      h.svc.onSessionEvent("s", ratedSuggestion(900, NOW), 2, NOW, "r");
      const total = (at: 0 | 1) => records.reduce((sum, record) => sum + record[at], 0);
      // A snapshot names no tokens read from cache.
      const costUsd = total(0) ? 0.01 * records.length : 0;
      if (by !== "events") snapshot("t", { driver: "claude-code", status: "running", seq: 1 + records.length, tokensIn: total(0), tokensOut: total(1), costUsd, acknowledgedCostUsd: costUsd });
      records.forEach((record, index) => h.svc.onSessionEvent("t", usage(record), 2 + index, NOW, "r"));
      if (by === "events" || label !== "read from cache only") assert.equal(look()[1], held, `${label}, by ${by}`);
      h.svc.onSessionEvent("s", ratedSuggestion(50, NOW, "b"), 3, NOW, "r");
      h.svc.onSessionEvent("t", usage([20, 3, 0]), 2 + records.length, NOW, "r");
      assert.equal(look()[1], 0, `${label}, by ${by}: the next turn, never shown live`);
    } finally { close(); }
  }
});

test("a replaced history read in many pages before any snapshot charges nothing again and is no new usage", () => {
  for (const pages of [[1, 1, 1], [2, 1], [1, 2], [3]]) {
    const { h, snapshot, look, clear, close } = sharedDay();
    try {
      const log: SessionEventPayload[] = [{ kind: "agent_message", text: "x" }, ratedTurn(10), ratedTurn(5)];
      h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", status: "idle", config: { model: "rated" } }, NOW);
      const read = (sizes: number[], historyEpoch: number) => {
        let after = 0;
        for (const size of sizes) {
          assert.equal(h.db.appendHydratedPage("t", { afterSeq: after, historyEpoch, eventEpoch: h.db.getSession("t")!.eventEpoch ?? 0 },
            log.slice(after, after + size).map((payload, index) => ({ seq: after + index + 1, ts: NOW, payload }))).applied, true);
          after += size;
        }
      };
      read([3], 20);
      h.svc.onSessionEvent("s", ratedSuggestion(1_100, NOW), 1, NOW, "r");
      const before = look();
      assert.deepEqual(before, [1.115, 1.1, null]);
      assert.equal(h.db.reconcileRunnerHistory("t", 21, 3)!.reset, true);
      read(pages, 21);
      assert.deepEqual([look(), near9(h.db.getSession("t")!.costUsd)], [before, 0.015], `${pages}`);
      // Usage past that log is new, by its event or by a snapshot.
      for (const [by, count] of [["event", () => h.svc.onSessionEvent("t", ratedTurn(1), 4, NOW, "r")],
        ["snapshot", () => snapshot("t", { historyEpoch: 21, seq: 5, tokensIn: 17, costUsd: 0.017, acknowledgedCostUsd: 0.017 })]] as Array<[string, () => void]>) {
        count();
        assert.deepEqual(look().slice(1), [0, "daily_budget"], `${pages}: by ${by}`);
        clear();
        h.svc.onSessionEvent("s", ratedSuggestion(100, NOW, by), by === "event" ? 2 : 3, NOW, "r");
        assert.equal(look()[1], 0.1, `${pages}: after ${by}`);
        clear();
      }
      assert.equal(near9(h.db.getSession("t")!.costUsd), 0.017);
    } finally { close(); }
  }
});

test("a replaced history charges what it has beyond the usage counted, each at its exact price, on whatever page it is", () => {
  const rates = { input_cost_per_token: 0.000003, output_cost_per_token: 0.000015, cache_read_input_token_cost: 0.0000003, cache_creation_input_token_cost: 0.00000375,
    input_cost_per_token_above_200k_tokens: 0.000006, output_cost_per_token_above_200k_tokens: 0.0000225, cache_read_input_token_cost_above_200k_tokens: 0.0000006,
    cache_creation_input_token_cost_above_200k_tokens: 0.0000075 };
  const request = (cachedInputTokens: number) => ({ kind: "token_usage", model: "tiered", inputTokens: 10, outputTokens: 5, cachedInputTokens, cacheCreationInputTokens: 0,
    pricingContext: { requestInputTokens: 10 + cachedInputTokens } }) as Extract<SessionEventPayload, { kind: "token_usage" }>;
  const low = request(1_000), high = request(240_000);
  const settled = { kind: "token_usage", liveUsage: "settled" } as SessionEventPayload;
  const log: SessionEventPayload[] = [{ ...low, liveUsage: "provisional" }, { ...low, liveUsage: "republished" }, settled,
    { ...high, liveUsage: "provisional" }, { ...high, liveUsage: "republished" }, settled];
  const priced: number[] = [];
  for (const [known, sizes] of [[6, [6]], [3, [6]], [3, [3, 3]], [3, [1, 1, 1, 1, 1, 1]], [6, [2, 2, 2]], [0, [2, 4]]] as Array<[number, number[]]>) {
    const { h, look, close } = sharedDay();
    try {
      h.db.setUsageRateTable(parseRateTable({ tiered: rates, rated: { input_cost_per_token: 0.001, output_cost_per_token: 0.001 } }));
      h.db.raw().prepare("UPDATE sessions SET driver='claude-code' WHERE id='t'").run();
      h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", driver: "claude-code", status: "running", config: { model: "tiered" }, ratePricedUsage: [] }, NOW);
      const read = (through: number, pages: number[], historyEpoch: number) => {
        let after = 0;
        for (const size of pages) {
          const part = log.slice(after, Math.min(through, after + size));
          if (part.length) assert.equal(h.db.appendHydratedPage("t", { afterSeq: after, historyEpoch, eventEpoch: h.db.getSession("t")!.eventEpoch ?? 0 },
            part.map((payload, index) => ({ seq: after + index + 1, ts: NOW, payload }))).applied, true);
          after += size;
        }
      };
      read(known, [6], 20);
      const acknowledged = h.db.getSession("t")!.costUsd;
      h.svc.onSessionEvent("s", ratedSuggestion(100, NOW), 1, NOW, "r");
      assert.equal(h.db.reconcileRunnerHistory("t", 21, 6)!.reset, true);
      read(6, sizes, 21);
      const label = `${known} known, pages of ${sizes}`;
      assert.equal(look()[1], known === 6 ? 0.1 : 0, label);
      const cost = h.db.getSession("t")!.costUsd;
      priced.push(near9(cost));
      const all = [...accrueRatePricedUsage(accrueRatePricedUsage([], low)!, high)!];
      for (let again = 0; again < 2; again++) {
        h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", driver: "claude-code", status: "running", config: { model: "tiered" }, historyEpoch: 21, seq: 6, tokensIn: 20, tokensOut: 10,
          costUsd: acknowledged, acknowledgedCostUsd: acknowledged, ratePricedUsage: all }, NOW);
        assert.equal(near9(h.db.getSession("t")!.costUsd), near9(cost), `${label}: its snapshot adds nothing`);
      }
    } finally { close(); }
  }
  assert.deepEqual(priced, priced.map(() => priced[0]), "all as if read once");
});

test("what a replaced history has beyond the usage counted is told from what it shows again", () => {
  const turn = (tokens: number, extra = {}) => ({ kind: "token_usage", inputTokens: tokens, outputTokens: 0, costUsd: tokens / 1_000, ...extra }) as SessionEventPayload;
  const fee = turn(0, { costUsd: 0.5 }), live = turn(10, { costUsd: undefined, model: "rated", liveUsage: "provisional" });
  const cases: Array<[string, SessionEventPayload[], SessionEventPayload[], number | undefined, number]> = [
    ["a cost without tokens after the known turns", [turn(10), fee], [], undefined, 0],
    ["a cost without tokens after a new turn", [turn(10)], [turn(5), fee], undefined, 0.505],
    ["a turn after a suggestion of its session", [turn(10), ratedSuggestion(100, NOW, "own")], [turn(5)], undefined, 0.005],
    ["a turn a snapshot ahead of the events did not have", [turn(10)], [turn(5)], 1, 0.005],
    ["a live request with its settlement", [live, turn(10, { liveUsage: "settled" })], [], undefined, 0],
    ["a live request after the known turns", [turn(10)], [live], undefined, 0.01],
  ];
  for (const [label, known, fresh, snapshotSeq, charged] of cases) {
    const { h, page, close } = sharedDay();
    try {
      h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", status: "running" }, NOW);
      known.forEach((payload, index) => page("t", index + 1, payload));
      const cost = () => near9(Number((h.db.raw().prepare("SELECT cost_usd+live_cost_usd AS cost FROM sessions WHERE id='t'").get() as { cost: number }).cost));
      const before = cost(), log = [...known, ...fresh];
      assert.equal(h.db.reconcileRunnerHistory("t", 21, log.length)!.reset, true);
      if (snapshotSeq) h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", status: "running", historyEpoch: 21, seq: snapshotSeq, tokensIn: 10, costUsd: 0.01 }, NOW);
      log.forEach((payload, index) => {
        page("t", index + 1, payload, NOW, 21);
        assert.ok(near9(cost() - before) <= charged, `${label}: nothing is there twice on the way`);
      });
      assert.equal(near9(cost() - before), charged, label);
    } finally { close(); }
  }
});

test("while a replaced history is read again, an open request is no new usage, and a snapshot ends it", () => {
  const turn = (tokens: number, extra = {}) => ({ kind: "token_usage", inputTokens: tokens, outputTokens: 0, costUsd: tokens / 1_000, ...extra }) as SessionEventPayload;
  const open = turn(10, { costUsd: undefined, model: "rated", liveUsage: "provisional" }), message = { kind: "agent_message", text: "x" } as SessionEventPayload;
  for (const snapshotFirst of [false, true]) {
    const { h, page, look, close } = sharedDay();
    try {
      h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", status: "running" }, NOW);
      page("t", 1, turn(20));
      page("t", 2, open);
      h.svc.onSessionEvent("s", ratedSuggestion(100, NOW), 1, NOW, "r");
      assert.equal(h.db.reconcileRunnerHistory("t", 21, 4)!.reset, true);
      page("t", 1, message, NOW, 21);
      if (snapshotFirst) h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", status: "running", historyEpoch: 21, seq: 2, tokensIn: 20, costUsd: 0.02 }, NOW);
      page("t", 2, turn(20), NOW, 21);
      if (snapshotFirst) {
        page("t", 3, turn(5), NOW, 21);
        assert.deepEqual([near9(h.db.getSession("t")!.costUsd), look()[1]], [0.025, 0], "beyond the snapshot it is new");
      } else {
        page("t", 3, open, NOW, 21);
        assert.deepEqual([near9(h.db.getSession("t")!.costUsd), look()[1]], [0.02, 0.1], "shown before");
        page("t", 4, turn(10, { liveUsage: "settled" }), NOW, 21);
        assert.deepEqual([near9(h.db.getSession("t")!.costUsd), look()[1]], [0.03, 0], "its settlement is new");
      }
    } finally { close(); }
  }
});

test("a snapshot of any part of a replaced history leaves what the ledger has beyond it to be read again", () => {
  const turn = (tokens: number) => ({ kind: "token_usage", inputTokens: tokens, outputTokens: 0, costUsd: tokens / 1_000 }) as SessionEventPayload;
  const log = [turn(10), turn(20), turn(30), turn(5)], sums = [0, 10, 30, 60];
  // How many turns are read when the snapshot comes, and how many it has: behind, level and ahead of the reading.
  for (const [read, told] of [[0, 0], [0, 1], [1, 1], [1, 2], [2, 1], [2, 0], [1, 3]] as const) {
    const { h, page, look, clear, close } = sharedDay();
    try {
      const label = `${read} read, ${told} in the snapshot`;
      const snapshot = (seq: number, historyEpoch = 21) => h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", status: "running", historyEpoch, seq,
        tokensIn: sums[seq]!, costUsd: sums[seq]! / 1_000 }, NOW);
      snapshot(0, 20);
      [1, 2, 3].forEach((seq) => page("t", seq, log[seq - 1]!));
      h.svc.onSessionEvent("s", ratedSuggestion(990, NOW), 1, NOW, "r");
      assert.equal(h.db.reconcileRunnerHistory("t", 21, 4)!.reset, true);
      for (let seq = 1; seq <= 3; seq++) {
        if (seq === read + 1) snapshot(told);
        page("t", seq, log[seq - 1]!, NOW, 21);
      }
      assert.deepEqual([near9(h.db.getSession("t")!.costUsd), ...look()], [0.06, 1.05, 0.99, null], label);
      clear();
      page("t", 4, log[3]!, NOW, 21);
      assert.deepEqual([near9(h.db.getSession("t")!.costUsd), ...look()], [0.065, 1.055, 0, "daily_budget"], `${label}: a new turn`);
    } finally { close(); }
  }
});

test("a replaced history's new record with cache tokens only is charged at its exact price, a known one is not again", () => {
  const rate = { inputCostPerToken: 0.000003, outputCostPerToken: 0.000015, cacheReadCostPerToken: 0.0000003, cacheCreationCostPerToken: 0.00000375 };
  const record = (inputTokens: number, outputTokens: number, cachedInputTokens: number) => ({ kind: "token_usage", model: "tiered", liveUsage: "settled", inputTokens, outputTokens, cachedInputTokens,
    pricingContext: { serviceTier: "standard", requestInputTokens: inputTokens + cachedInputTokens } }) as SessionEventPayload;
  const log = [record(10, 5, 1_000), record(0, 0, 240_000)];
  // How many of them were counted, whether a snapshot of the first comes between, and whether every price key was.
  for (const [known, between, complete] of [[1, false, true], [2, false, true], [1, true, true], [2, true, true], [1, false, false], [2, false, false]] as const) {
    const { h, page, look, close } = sharedDay();
    try {
      const label = `${known} known${between ? ", a snapshot between" : ""}${complete ? "" : ", keys incomplete"}`;
      h.db.setUsageRateTable(new Map([["tiered", { ...rate, requestRates: [{ serviceTier: "default", inputThreshold: 200_000, rate: { ...rate, cacheReadCostPerToken: 0.0000006 } }] }],
        ["rated", { ...rate, inputCostPerToken: 0.001 }]]));
      h.db.raw().prepare("UPDATE sessions SET driver='claude-code' WHERE id='t'").run();
      const snapshot = (seq: number, historyEpoch = 21) => h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", driver: "claude-code", status: "running", config: { model: "tiered" }, historyEpoch, seq,
        tokensIn: seq ? 10 : 0, tokensOut: seq ? 5 : 0, ratePricedUsage: [...log.slice(0, seq).reduce((all: ReturnType<typeof accrueRatePricedUsage>, one) => accrueRatePricedUsage(all!, one), [])!] }, NOW);
      snapshot(0, 20);
      log.slice(0, known).forEach((payload, index) => page("t", index + 1, payload));
      h.svc.onSessionEvent("s", ratedSuggestion(100, NOW), 1, NOW, "r");
      if (!complete) h.db.raw().prepare("UPDATE usage_session_state SET rate_priced_status=1 WHERE session_id='t'").run();
      assert.equal(h.db.reconcileRunnerHistory("t", 21, 2)!.reset, true);
      page("t", 1, log[0]!, NOW, 21);
      if (between) snapshot(1);
      page("t", 2, log[1]!, NOW, 21);
      const all = known === 2 || complete;
      assert.deepEqual([near9(h.db.getSession("t")!.costUsd), look()[1]], [all ? 0.144405 : 0.000405, known === 1 && all ? 0 : 0.1], label);
      if (complete) snapshot(2);
      if (complete) assert.equal(near9(h.db.getSession("t")!.costUsd), 0.144405, `${label}: its snapshot adds nothing`);
    } finally { close(); }
  }
});

test("a replaced Claude history: what is new counts when it is booked, a running request only with its settlement", () => {
  const usage = (inputTokens: number, liveUsage: "provisional" | "settled", extra = {}) => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 0, liveUsage, ...extra }) as SessionEventPayload;
  const old = usage(10, "settled", { costUsd: 0.01 }), open = usage(20, "provisional"), closed = usage(20, "settled", { costUsd: 0.02 });
  const cached = usage(0, "settled", { cachedInputTokens: 20 }), message = { kind: "agent_message", text: "x" } as SessionEventPayload;
  // What was read before, the new log, the snapshot (after how many of its events, how many it has, its tokens),
  // whether it names price keys, and then: cost, live cost, whether the suggestion still waits.
  const cases: Array<[string, SessionEventPayload[], SessionEventPayload[], [number, number, number] | null, boolean, [number, number, boolean]]> = [
    ["a record with cache tokens only, no price keys in the snapshot", [old], [old, cached], [1, 1, 10], false, [0.03, 0, false]],
    ["a new request after a snapshot of all that was counted", [old], [old, open], [1, 1, 10], true, [0.01, 0.02, true]],
    ["a new request without any snapshot", [old], [old, open], null, true, [0.01, 0.02, true]],
    ["a new request with its settlement", [old], [old, open, closed], null, true, [0.03, 0, false]],
    ["a new request after a new turn", [old], [old, closed, open], null, true, [0.03, 0.02, false]],
    ["an open request again", [old, open], [old, open], null, true, [0.01, 0.02, true]],
    ["an open request again, after a snapshot", [old, open], [old, open], [1, 1, 10], true, [0.01, 0.02, true]],
    ["an open request again, and a new one", [old, open], [old, open, open], null, true, [0.01, 0.04, true]],
    ["an open request again under a snapshot, and another", [old, open, open], [old, open, open], [0, 2, 10], true, [0.01, 0.02, true]],
    ["an open request that a snapshot settled", [old, open], [old, open, closed, message], [0, 3, 30], true, [0.03, 0, false]],
  ];
  for (const [label, known, log, told, keys, [cost, live, waits]] of cases) {
    const { h, page, look, close } = sharedDay();
    try {
      h.db.raw().prepare("UPDATE sessions SET driver='claude-code' WHERE id='t'").run();
      const snapshot = (seq: number, tokensIn: number, historyEpoch = 21) => h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", driver: "claude-code", status: "running", config: { model: "rated" },
        historyEpoch, seq, tokensIn, costUsd: tokensIn / 1_000, ...(keys ? { ratePricedUsage: [] } : {}) }, NOW);
      snapshot(0, 0, 20);
      known.forEach((payload, index) => page("t", index + 1, payload));
      h.svc.onSessionEvent("s", ratedSuggestion(980, NOW), 1, NOW, "r");
      assert.equal(h.db.reconcileRunnerHistory("t", 21, log.length)!.reset, true);
      log.forEach((payload, index) => {
        if (told?.[0] === index) snapshot(told[1], told[2]);
        page("t", index + 1, payload, NOW, 21);
      });
      assert.deepEqual([near9(h.db.getSession("t")!.costUsd), near9(h.db.getSession("t")!.liveUsage?.costUsd ?? 0), Number(look()[1]) > 0], [cost, live, waits], label);
    } finally { close(); }
  }
});

test("a replaced Claude history: first new usage at the end of what is read again, and beyond it", () => {
  const usage = (inputTokens: number, liveUsage: "provisional" | "settled", extra = {}) => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 0, liveUsage, ...extra }) as SessionEventPayload;
  const old = usage(10, "settled", { costUsd: 0.01 }), open = usage(20, "provisional"), closed = usage(20, "settled", { costUsd: 0.02 });
  // The event after the old one, whether it is beyond the end that was known, and whether the suggestion still waits.
  for (const [payload, beyond, waits] of [[open, false, true], [open, true, false], [closed, false, false], [closed, true, false]] as const) {
    const { h, page, look, close } = sharedDay();
    const label = `${(payload as { liveUsage?: string }).liveUsage}, ${beyond ? "beyond" : "at"} the end`;
    try {
      h.db.raw().prepare("UPDATE sessions SET driver='claude-code' WHERE id='t'").run();
      const snapshot = (historyEpoch: number, seq: number, tokensIn: number, costUsd: number) => h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", driver: "claude-code", status: "running",
        config: { model: "rated" }, historyEpoch, seq, tokensIn, costUsd, ratePricedUsage: [] }, NOW);
      snapshot(20, 0, 0, 0);
      page("t", 1, old);
      h.svc.onSessionEvent("s", ratedSuggestion(980, NOW), 1, NOW, "r");
      assert.equal(h.db.reconcileRunnerHistory("t", 21, beyond ? 1 : 2)!.reset, true);
      page("t", 1, old, NOW, 21);
      assert.deepEqual(look(), [0.99, 0.98, null], `${label}: a settlement read again is nothing new`);
      snapshot(21, 1, 10, 0.012);
      assert.deepEqual(look(), [0.992, 0.98, null], `${label}: nor is a later price for it`);
      h.svc.onPromptSuggestionReady("r", "s", "t0", false);
      assert.deepEqual(h.asked(), ["s:t0"], `${label}: the budget has room`);
      page("t", 2, payload, NOW, 21);
      const live = payload === open;
      // The whole total refuses new sessions and further suggestions at once, whatever is held.
      h.svc.onPromptSuggestionReady("r", "s", "t1", false);
      assert.deepEqual(h.asked(), [], label);
      const admission = h.svc as unknown as { dailyBudgetAdmissionError(scope: unknown): string | null };
      assert.match(admission.dailyBudgetAdmissionError({ organizationId: h.local.organizationId, owner: { kind: "user", userId: h.local.userId } })!, /^daily budget reached/, label);
      // The live cost is in what every budget looks at from the start; what was held joins it with new usage.
      assert.deepEqual([near9(h.db.ownerLiveCostUsd(h.local.organizationId, h.local.userId, NOW)), ...look()],
        [live ? 0.02 : 0, live ? 0.992 : 1.012, waits ? 0.98 : 0, waits ? null : "daily_budget"], label);
      if (!live) continue;
      page("t", 3, closed, NOW, 21);
      assert.deepEqual([near9(h.db.getSession("t")!.costUsd), h.db.getSession("t")!.liveUsage ?? null, ...look()], [0.032, null, 1.012, 0, "daily_budget"], `${label}: charged once`);
    } finally { close(); }
  }
});

test("a database from before suggestions reads a replaced history like any other", () => {
  onDisk((open, create) => {
    let db = open();
    create(db, "s");
    const turn = (inputTokens: number): SessionEventPayload => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 0 });
    reader({ db }, "s", [turn(10), turn(20)])(0, 2, 20);
    db.raw().exec(BEFORE_SUGGESTIONS);
    db = open();
    recover(db);
    assert.equal(db.reconcileRunnerHistory("s", 21, 3)!.reset, true);
    reader({ db }, "s", [turn(10), turn(20), turn(40)])(0, 3, 21);
    assert.deepEqual([near9(db.getSession("s")!.costUsd), db.getSession("s")!.tokensIn], [0.07, 70]);
  });
});

test("a new turn in a replaced history ends nothing: a running request after it still waits for its settlement", () => {
  const usage = (inputTokens: number, liveUsage: "provisional" | "settled", extra = {}) => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 0, liveUsage, ...extra }) as SessionEventPayload;
  const old = usage(10, "settled", { costUsd: 0.01 }), open = usage(20, "provisional"), closed = usage(20, "settled", { costUsd: 0.02 });
  const paid = usage(0, "settled", { costUsd: 0.02 });
  // Beyond the end that was known, a running request is new. After a new turn, so is a record with a cost only.
  for (const [end, payload, waits] of [[4, open, true], [3, open, false], [4, paid, false]] as const) {
    const { h, page, look, close } = sharedDay();
    const label = `${(payload as { liveUsage?: string }).liveUsage} at 4 of ${end}`;
    try {
      h.db.raw().prepare("UPDATE sessions SET driver='claude-code' WHERE id='t'").run();
      h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", driver: "claude-code", status: "running", config: { model: "rated" }, ratePricedUsage: [] }, NOW);
      page("t", 1, old);
      assert.equal(h.db.reconcileRunnerHistory("t", 21, end)!.reset, true);
      [old, open, closed].forEach((one, index) => page("t", index + 1, one, NOW, 21));
      h.svc.onSessionEvent("s", ratedSuggestion(960, NOW), 1, NOW, "r");
      assert.deepEqual(look(), [0.99, 0.96, null], label);
      page("t", 4, payload, NOW, 21);
      h.svc.onPromptSuggestionReady("r", "s", "t1", false);
      assert.deepEqual(h.asked(), [], `${label}: the whole total refuses the next suggestion`);
      assert.deepEqual([near9(h.db.ownerLiveCostUsd(h.local.organizationId, h.local.userId, NOW)), ...look()],
        payload === open ? [0.02, 0.99, waits ? 0.96 : 0, waits ? null : "daily_budget"] : [0, 1.01, 0, "daily_budget"], label);
      if (payload !== open) continue;
      page("t", 5, closed, NOW, 21);
      assert.deepEqual([near9(h.db.getSession("t")!.costUsd), ...look()], [0.05, 1.01, 0, "daily_budget"], label);
    } finally { close(); }
  }
});

test("a replaced history cleared while it is read again uses up nothing twice", () => {
  const usage = (inputTokens: number) => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 0, liveUsage: "settled", costUsd: inputTokens / 1_000 }) as SessionEventPayload;
  const log = [10, 20, 5, 7].map(usage), costs = [0, 0.01, 0.03, 0.035, 0.042];
  // How many of them were counted before, and how far the new history was read when it was cleared.
  for (const known of [1, 2, 3]) for (const stops of [[1], [2], [3], [4], [1, 1], [2, 1], [3, 2]]) {
    const { h, page, look, close } = sharedDay();
    const label = `${known} counted, cleared after ${stops}`;
    try {
      h.db.raw().prepare("UPDATE sessions SET driver='claude-code' WHERE id='t'").run();
      h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", driver: "claude-code", status: "running", config: { model: "rated" }, ratePricedUsage: [] }, NOW);
      const read = (count: number, epoch: number) => log.slice(0, count).forEach((one, index) => page("t", index + 1, one, NOW, epoch));
      read(known, 20);
      h.svc.onSessionEvent("s", ratedSuggestion(100, NOW), 1, NOW, "r");
      assert.equal(h.db.reconcileRunnerHistory("t", 21, 4)!.reset, true);
      for (const stop of stops) {
        read(stop, 21);
        h.db.clearSessionEvents("t");
        h.db.reconcileRunnerHistory("t", 21, 4);
      }
      read(known, 21);
      const counted = Math.max(known, ...stops);
      assert.deepEqual([near9(h.db.getSession("t")!.costUsd), look()[1]], [costs[counted], counted > known ? 0 : 0.1], label);
      for (let seq = known + 1; seq <= 4; seq++) page("t", seq, log[seq - 1]!, NOW, 21);
      assert.deepEqual([near9(h.db.getSession("t")!.costUsd), look()[1]], [0.042, 0], label);
    } finally { close(); }
  }
});

test("what is known of a replaced history is not taken for the next one that an older version accepted", () => {
  const usage = (inputTokens: number, liveUsage: "provisional" | "settled") => ({ kind: "token_usage", model: "rated", inputTokens, outputTokens: 0, liveUsage, ...(liveUsage === "settled" ? { costUsd: inputTokens / 1_000 } : {}) }) as SessionEventPayload;
  // How far the first replaced history was read, and then the next event of the second one: new either way.
  for (const read of [1, 2]) for (const payload of [usage(20, "provisional"), usage(20, "settled")]) {
    const { h, page, look, close } = sharedDay();
    try {
      h.db.raw().prepare("UPDATE sessions SET driver='claude-code' WHERE id='t'").run();
      const snapshot = (historyEpoch: number, seq: number, tokensIn: number) => h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", driver: "claude-code", status: "running", config: { model: "rated" },
        historyEpoch, seq, tokensIn, costUsd: tokensIn / 1_000, ratePricedUsage: [] }, NOW);
      const log = [usage(10, "settled"), usage(20, "settled")];
      snapshot(20, 0, 0);
      log.forEach((one, index) => page("t", index + 1, one));
      assert.equal(h.db.reconcileRunnerHistory("t", 21, 20)!.reset, true);
      log.slice(0, read).forEach((one, index) => page("t", index + 1, one, NOW, 21));
      const older = Object.assign(h.db, { replayUsageInTransaction() {} });
      snapshot(22, 2, 30);
      Reflect.deleteProperty(older, "replayUsageInTransaction");
      log.forEach((one, index) => page("t", index + 1, one, NOW, 22));
      h.svc.onSessionEvent("s", ratedSuggestion(960, NOW), 1, NOW, "r");
      assert.deepEqual(look(), [0.99, 0.96, null]);
      page("t", 3, payload, NOW, 22);
      const live = (payload as { liveUsage?: string }).liveUsage === "provisional";
      assert.deepEqual([near9(h.db.ownerLiveCostUsd(h.local.organizationId, h.local.userId, NOW)), ...look()],
        live ? [0.02, 0.99, 0, "daily_budget"] : [0, 1.01, 0, "daily_budget"], `${read} read, ${live ? "running" : "settled"}`);
    } finally { close(); }
  }
});

test("a request shown live is not new again in a replaced history after a snapshot cleared it", () => {
  const open = { kind: "token_usage", model: "rated", inputTokens: 20, outputTokens: 0, liveUsage: "provisional" } as SessionEventPayload;
  const { h, page, look, close } = sharedDay();
  try {
    h.db.raw().prepare("UPDATE sessions SET driver='claude-code' WHERE id='t'").run();
    const snapshot = (seq: number) => h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", driver: "claude-code", status: "running", config: { model: "rated" }, historyEpoch: 20, seq, ratePricedUsage: [] }, NOW);
    snapshot(0);
    page("t", 1, open);
    h.svc.onSessionEvent("s", ratedSuggestion(980, NOW), 1, NOW, "r");
    snapshot(2);
    assert.equal(h.db.reconcileRunnerHistory("t", 21, 2)!.reset, true);
    page("t", 1, open, NOW, 21);
    page("t", 2, { kind: "agent_message", text: "x" }, NOW, 21);
    assert.deepEqual([near9(h.db.getSession("t")!.liveUsage!.costUsd), look()[1]], [0.02, 0.98]);
    page("t", 3, { ...open, liveUsage: "settled", costUsd: 0.02 } as SessionEventPayload, NOW, 21);
    assert.deepEqual([near9(h.db.getSession("t")!.costUsd), ...look()], [0.02, 1, 0, "daily_budget"]);
  } finally { close(); }
});

test("an event that tells of a replaced history before its tail is known is not charged again", () => {
  for (const [seq, inputTokens] of [[3, 10], [3, 400], [5, 10]] as const) {
    const { h, look, close } = sharedDay();
    try {
      const turn = (tokens: number) => ({ kind: "token_usage", inputTokens: tokens, outputTokens: 0, costUsd: tokens / 1_000 }) as SessionEventPayload;
      const event = (tokens: number, runnerSeq: number, historyEpoch: number) =>
        h.db.appendEvent("t", turn(tokens), NOW, { accrueUsage: true, runnerSeq, historyEpoch });
      h.db.updateSessionFromSnapshot("t", { ...SNAPSHOT, id: "t", status: "running", historyEpoch: 20, seq: 0 }, NOW);
      event(10, 1, 20);
      event(20, 2, 20);
      const before = h.db.getSession("t")!.costUsd;
      h.svc.onSessionEvent("s", ratedSuggestion(100, NOW), 1, NOW, "r");
      event(inputTokens, seq, 21);
      assert.deepEqual([h.db.getSession("t")!.costUsd, look()[1]], [before, 0.1], `${inputTokens} tokens at ${seq}`);
      // What follows it is new.
      event(7, seq + 1, 21);
      assert.deepEqual([near9(h.db.getSession("t")!.costUsd - before), look()[1]], [0.007, 0]);
    } finally { close(); }
  }
});
