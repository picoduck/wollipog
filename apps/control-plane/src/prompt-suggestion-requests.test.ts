/** Suggestions Wollipog asks a provider for itself (#5539): when the control plane says yes, and how
 * the usage they cost counts. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { accrueRatePricedUsage, DEFAULT_ORCHESTRATOR_DEFAULTS, PROMPT_SUGGESTION_USAGE_PARENT, PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL,
  type AgentCapabilities, type PromptSuggestionUsageRecord, type SessionConfig, type SessionEventPayload, type SessionSnapshot } from "@wollipog/protocol";
import { correctionFrame } from "./claude-cost-reconciliation.js";
import { harness as campaign } from "./campaign-allocation-test-fixture.js";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import type { HumanPrincipal } from "./identity.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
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
  for (const [label, events] of histories) for (let kept = 0; kept <= events.length; kept++) for (const mode of ["entries", "no entries", "incomplete"] as const) {
    const live = harness(), restored = harness();
    try {
      let ordinary: ReturnType<typeof accrueRatePricedUsage> = [], tokensIn = 0, tokensOut = 0;
      let acknowledged: { costUsd: number; promptSuggestionCostUsd?: number } = { costUsd: 0 };
      const base = { ...SNAPSHOT, config: { model: "rated" }, ...(mode === "no entries" ? {} : { ratePricedUsage: [] }) };
      for (const h of [live, restored]) {
        h.create("s", { model: "rated" });
        h.db.updateSessionFromSnapshot("s", base, NOW);
        if (mode === "incomplete") h.db.raw().exec("UPDATE usage_session_state SET rate_priced_status=1");
      }
      const page = (h: typeof live, from: number, to: number, historyEpoch = 20) => assert.equal(h.db.appendHydratedPage("s",
        { afterSeq: from, historyEpoch, eventEpoch: h.db.getSession("s")!.eventEpoch ?? 0 },
        events.slice(from, to).map((payload, index) => ({ seq: from + index + 1, ts: NOW, payload }))).applied, true);
      page(restored, 0, kept);
      const seen = new Set<string>();
      let turnTokens = 0, spentToday = 0, spent = 0;
      for (const payload of events) {
        live.sent.splice(0);
        live.svc.onSessionEvent("s", payload);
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
      const snapshot = (h: typeof live, historyEpoch = 20) => h.db.updateSessionFromSnapshot("s", { ...base, seq: events.length, historyEpoch,
        tokensIn: turnTokens, tokensOut: tokensOut - seen.size * 100, costUsd, acknowledgedCostUsd: costUsd,
        ...(mode === "no entries" ? {} : { ratePricedUsage: [...ordinary!] }) }, NOW);
      const check = (h: typeof live, step: string) => {
        const unpriced = (h.db.raw().prepare("SELECT unpriced_records AS n FROM usage_session_state WHERE session_id='s'").get() as { n: number }).n;
        const near = (value: number) => Math.round(value * 1e9) / 1e9;
        assert.deepEqual([h.tokens("s"), near(h.db.getSession("s")!.costUsd), near(h.db.userCostTodayUsd(h.local.organizationId, h.local.userId)), unpriced],
          [[tokensIn, tokensOut], near(spent), near(spentToday), 0], `${label}, ${kept} kept, ${mode}: ${step}`);
      };
      assert.equal(near9(live.db.getSession("s")!.costUsd), near9(spent), `${label}: the live totals`);
      snapshot(restored);
      const before = restored.db.getSession("s")!;
      assert.equal(near9(before.costUsd - restored.db.sessionSuggestionUsage("s").costUsd), near9(spentToday), `${label}, ${kept} kept, ${mode}: the snapshot adds turns only`);
      page(restored, kept, events.length);
      check(restored, "restored, then read the rest");
      snapshot(restored);
      check(restored, "the same snapshot again");
      snapshot(restored, 21);
      page(restored, 0, events.length, 21);
      snapshot(restored, 21);
      check(restored, "a replaced history read from its start");
    } finally { live.db.close(); restored.db.close(); }
  }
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
    const left = h.db.raw().prepare("SELECT (SELECT COUNT(*) FROM usage_session_unread) + (SELECT COUNT(*) FROM usage_session_suggestions WHERE cost_pending=1) AS n").get() as { n: number };
    assert.equal(left.n, 0, "nothing is left open");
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

test("a history replaced or cleared before it was read to its end still counts everything once", () => {
  const events: SessionEventPayload[] = [
    { kind: "token_usage", model: "rated", inputTokens: 2_000, outputTokens: 0, promptSuggestions: [used({ id: "a", inputTokens: 100, outputTokens: 0, at: Date.now() })] },
    suggestion({ id: "b", inputTokens: 200, outputTokens: 0, at: Date.now() }),
    { kind: "token_usage", model: "rated", inputTokens: 500, outputTokens: 0, promptSuggestions: [used({ id: "c", inputTokens: 400, outputTokens: 0, at: Date.now() })] }];
  const h = harness();
  const today = () => h.db.userCostTodayUsd(h.local.organizationId, h.local.userId);
  let cases = 0;
  try {
    for (const change of ["replaced", "cleared"]) for (let kept = 0; kept < events.length; kept++) for (let first = kept; first <= events.length; first++)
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
        const epoch = change === "replaced" ? 21 : 20;
        apply(epoch);
        read(0, 2, epoch); read(2, events.length, epoch);
        apply(epoch);
        assert.deepEqual([near9(h.db.getSession(id)!.costUsd), near9(today() - before)], [near9(total), near9(total)],
          `${change} after ${kept} kept and ${first} read, prices ${prices.toString(2)}`);
      }
  } finally { h.db.close(); }
});

function near9(value: number): number { return Math.round(value * 1e9) / 1e9; }
