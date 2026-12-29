/** Suggestions Wollipog asks a provider for itself (#5539): when the control plane says yes, and how
 * the usage they cost counts. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { accrueRatePricedUsage, DEFAULT_ORCHESTRATOR_DEFAULTS, PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, type AgentCapabilities,
  type SessionConfig, type SessionEventPayload, type SessionSnapshot } from "@wollipog/protocol";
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

const suggestion = (usage: Partial<Extract<SessionEventPayload, { kind: "token_usage" }>> = {}): SessionEventPayload => ({ kind: "token_usage",
  model: "rated", inputTokens: 900, outputTokens: 100, pricingContext: { requestInputTokens: 900 }, promptSuggestion: { at: NOW }, ...usage });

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
    h.svc.onSessionEvent("root", { ...suggestion({ model: "claude-opus-5-5" }), inputTokens: 1, costUsd: limit } as SessionEventPayload);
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
    h.svc.onSessionEvent("s", suggestion({ promptSuggestion: { at: Date.now() - 86_400_000 } }));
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

test("a snapshot that arrives before a suggestion's usage counts its tokens once and nothing as unpriced", () => {
  // The ledger prices ordinary usage exactly, or from flat totals: by its own state or because the runner sends no entries.
  for (const [incomplete, entries] of [[0, true], [1, true], [0, false]] as const) for (const order of ["snapshot", "event"] as const) {
    const h = harness();
    h.create("s", { model: "no-rate" });
    try {
      const usage = suggestion({ model: "no-rate" });
      const label = `${order} first, incomplete ${incomplete}, entries ${entries}`;
      h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, ...(entries ? { ratePricedUsage: [] } : {}) }, NOW);
      h.db.raw().prepare("UPDATE usage_session_state SET rate_priced_status=? WHERE session_id='s'").run(incomplete);
      const snapshot = () => h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, ...(entries ? { ratePricedUsage: [] } : {}), seq: 1, tokensIn: 900,
        tokensOut: 100, promptSuggestionTotals: [...accrueRatePricedUsage([], usage)!] }, NOW);
      const event = () => assert.equal(h.db.appendHydratedPage("s", { afterSeq: 0, historyEpoch: 20, eventEpoch: 0 }, [{ seq: 1, ts: NOW, payload: usage }]).applied, true);
      const unpriced = () => h.db.userUsageUnpricedToday(h.local.organizationId, h.local.userId, NOW);
      for (const step of order === "snapshot" ? [snapshot, event, snapshot] : [event, snapshot, snapshot]) {
        step();
        assert.deepEqual([h.tokens("s"), unpriced()], [[900, 100], false], label);
      }
      h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, seq: 2, tokensIn: 910, tokensOut: 100, promptSuggestionTotals: [...accrueRatePricedUsage([], usage)!] }, NOW);
      assert.deepEqual([h.tokens("s"), unpriced()], [[910, 100], true], `${label}: a turn's own usage without a rate still counts as unpriced`);
    } finally { h.db.close(); }
  }
});

test("a session keeps a bounded number of suggestion pricing keys, apart from its ordinary ones", () => {
  const h = harness();
  h.create("s");
  try {
    const rows = () => (h.db.raw().prepare(`SELECT SUM(entry_key LIKE '%prompt_suggestion"]') AS suggested, SUM(entry_key NOT LIKE '%prompt_suggestion"]') AS ordinary
      FROM usage_session_rate_priced WHERE session_id='s'`).get() as Record<string, number>);
    const incomplete = () => (h.db.raw().prepare("SELECT rate_priced_status AS n FROM usage_session_state WHERE session_id='s'").get() as { n: number }).n;
    for (let i = 0; i < 40; i++) h.svc.onSessionEvent("s", suggestion({ model: `event-${i}` }));
    assert.deepEqual([rows().suggested, incomplete()], [32, 0], "events");
    h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, ratePricedUsage: [], tokensIn: 36_900, tokensOut: 4_100, seq: 1,
      promptSuggestionTotals: [...accrueRatePricedUsage([], suggestion({ model: "snapshot" }))!] }, NOW);
    assert.equal(rows().suggested, 32, "snapshots");
    assert.deepEqual(h.tokens("s"), [36_900, 4_100], "the tokens still count");
    for (let i = 0; i < 64; i++) h.svc.onSessionEvent("s", { kind: "token_usage", model: `turn-${i}`, inputTokens: 1, outputTokens: 0 });
    assert.deepEqual([{ ...rows() }, incomplete()], [{ suggested: 32, ordinary: 64 }, 0], "ordinary keys keep their whole bound");
    h.create("other");
    for (let i = 0; i < 40; i++) {
      h.db.updateSessionFromSnapshot("other", { ...SNAPSHOT, id: "other", tokensIn: 900, tokensOut: 100, seq: i + 1,
        ratePricedUsage: [...accrueRatePricedUsage([], suggestion({ model: `misplaced-${i}` }))!],
        promptSuggestionTotals: [...accrueRatePricedUsage([], suggestion())!] }, NOW);
    }
    assert.equal((h.db.raw().prepare("SELECT COUNT(*) AS n FROM usage_session_rate_priced WHERE session_id='other'").get() as { n: number }).n, 1,
      "one in the ordinary list is malformed there");
    assert.deepEqual(h.tokens("other"), [900, 100], "and counts nothing twice");
  } finally { h.db.close(); }
});

test("a control plane restored to an earlier copy charges a turn and a suggestion once each", () => {
  const turn: SessionEventPayload = { kind: "token_usage", model: "rated", inputTokens: 900, outputTokens: 100 };
  const later: SessionEventPayload = { ...turn, inputTokens: 1_900 };
  type Step = SessionEventPayload | "suggestion";
  // What the first control plane saw, and how much of it the restored copy still has.
  const histories: Array<[string, Step[], number]> = [
    ["only a suggestion that nothing acknowledged", ["suggestion"], 0],
    ["a turn, then a suggestion that nothing acknowledged", [turn, "suggestion"], 0],
    ["the same, with the turn kept", [turn, "suggestion"], 1],
    ["a suggestion the next turn acknowledged", [turn, "suggestion", later], 0],
    ["the same, with the first turn kept", [turn, "suggestion", later], 1],
    ["the same, with the suggestion kept too", [turn, "suggestion", later], 2],
    ["a suggestion between two acknowledgements and one after", [turn, "suggestion", later, "suggestion"], 1],
  ];
  for (const [label, steps, kept] of histories) for (const mode of ["entries", "no entries", "incomplete"] as const) {
    const before = harness(), restored = harness();
    try {
      let ordinary: ReturnType<typeof accrueRatePricedUsage> = [], suggested: ReturnType<typeof accrueRatePricedUsage> = [];
      let tokensIn = 0, tokensOut = 0, acknowledged: { costUsd?: number; promptSuggestionCostUsd?: number } = {};
      for (const h of [before, restored]) {
        h.create("s", { model: "rated" });
        h.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, config: { model: "rated" }, ...(mode === "no entries" ? {} : { ratePricedUsage: [] }) }, NOW);
        if (mode === "incomplete") h.db.raw().exec("UPDATE usage_session_state SET rate_priced_status=1");
      }
      steps.forEach((step, index) => {
        const payload = step === "suggestion" ? suggestion() : step;
        before.sent.splice(0);
        before.svc.onSessionEvent("s", payload);
        if (index < kept) restored.svc.onSessionEvent("s", payload);
        const frame = before.sent.find((sent) => sent.type === "priced_session_cost") as typeof acknowledged | undefined;
        assert.equal(frame === undefined, step === "suggestion", "only a turn's usage is acknowledged");
        if (frame) acknowledged = frame;
        if (step === "suggestion") suggested = accrueRatePricedUsage(suggested!, payload); else ordinary = accrueRatePricedUsage(ordinary!, payload);
        const usage = payload as Extract<SessionEventPayload, { kind: "token_usage" }>;
        tokensIn += usage.inputTokens!; tokensOut += usage.outputTokens!;
      });
      const total = before.db.getSession("s")!.costUsd;
      assert.equal(total, (tokensIn + tokensOut) / 1_000);
      for (let i = 0; i < 2; i++) {
        restored.db.updateSessionFromSnapshot("s", { ...SNAPSHOT, config: { model: "rated" }, seq: steps.length, tokensIn, tokensOut,
          ...(mode === "no entries" ? {} : { ratePricedUsage: [...ordinary!] }), promptSuggestionTotals: [...suggested!], costUsd: acknowledged.costUsd ?? 0,
          ...(acknowledged.costUsd === undefined ? {} : { acknowledgedCostUsd: acknowledged.costUsd }),
          ...(acknowledged.promptSuggestionCostUsd === undefined ? {} : { acknowledgedSuggestionCostUsd: acknowledged.promptSuggestionCostUsd }) }, NOW);
        const unpriced = (restored.db.raw().prepare("SELECT unpriced_records AS n FROM usage_session_state WHERE session_id='s'").get() as { n: number }).n;
        assert.deepEqual([restored.tokens("s"), restored.db.getSession("s")!.costUsd, unpriced], [[tokensIn, tokensOut], total, 0], `${label}, ${mode}, pass ${i}`);
        assert.equal(restored.db.sessionSuggestionCostUsd("s"), before.db.sessionSuggestionCostUsd("s"), `${label}, ${mode}: the suggestions' part`);
      }
    } finally { before.db.close(); restored.db.close(); }
  }
});
