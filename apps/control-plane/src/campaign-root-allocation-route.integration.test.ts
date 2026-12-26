/** An exhausted, stopped Orchestrator's recovery against the real control plane process: its owner's
 * device, another person's device, the Orchestrator's own credential, and a synthetic runner that
 * records every launch it is sent. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startControlPlaneProcess, type StartedControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, HUMAN_ONLY_PARENT_CONTROL_POLICY, PROTOCOL_VERSION, WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
  type CampaignControl, type RunnerMetadata, type SessionView } from "@wollipog/protocol";
import { hashToken } from "./auth.js";
import { ControlPlaneDb, RUNNER_REPORTED_STOP } from "./db.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const RUNNER_ID = "runner-root-allocation";
const WORKSPACE_ID = "workspace-root-allocation";
const RUNNER_TOKEN = `wollipogr_${"a".repeat(43)}`;
const OWNER_TOKEN = "device-root-allocation-owner";
const OTHER_TOKEN = "device-root-allocation-other";
const AGENT_TOKEN = "agent_root_allocation_orchestrator_token";
const REPOSITORY = "example/repo";
const ROOT = "campaign-root-allocation";
const WORKER = "campaign-root-allocation-worker";
// A cached fixture table for this source is fresh, so the process fetches no live prices.
const PRICING_URL = "http://127.0.0.1:9/fixture-prices.json";
const RATE = 0.000001;
const ROUTE = `/api/sessions/${ROOT}/orchestrator-campaign/root-allocation`;
const INCREASE_ROUTE = `/api/sessions/${ROOT}/orchestrator-campaign/budget-increase`;

function runnerMetadata(): RunnerMetadata {
  return { runnerId: RUNNER_ID, hostname: "root-allocation-host", os: "linux", version: "integration",
    workspaces: [{ id: WORKSPACE_ID, name: "Example", path: "/workspace" }],
    agents: [{ id: "claude-agent", name: "Claude Code", command: "claude", args: [], env: {}, driver: "claude-code", context: { kind: "native" }, available: true,
      capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: true, orchestratorAdditive: true } }] };
}

/** A $90, 300-call campaign whose Orchestrator spent its whole $30 share and stopped, while a worker
 * still reserves $30 and $30 is unallocated. */
function seed(database: string): { userId: string; assistantToken: string } {
  const db = ControlPlaneDb.open(database);
  try {
    const now = Date.now();
    const identity = db.localIdentityContext();
    db.setUsageRateTable(new Map([["claude-opus-5-5", { inputCostPerToken: RATE, outputCostPerToken: RATE,
      cacheReadCostPerToken: RATE, cacheCreationCostPerToken: RATE }]]));
    db.registerRunner(runnerMetadata(), now, PROTOCOL_VERSION);
    db.issueRunnerCredential({ credentialId: `rcred_${"rootallocation".padEnd(32, "0")}`, runnerId: RUNNER_ID, organizationId: identity.organizationId,
      ownerKind: "organization", ownerId: identity.organizationId, label: "Root allocation route fixture",
      tokenHash: hashToken(RUNNER_TOKEN), createdByUserId: identity.userId, now, expiresAt: now + 120_000 });
    db.createDevice({ id: "device-owner", name: "Owner Browser", tokenHash: hashToken(OWNER_TOKEN), userId: identity.userId,
      organizationId: identity.organizationId, now });
    db.createIdentityMember({ userId: "other", displayName: "Other", organizationId: identity.organizationId, role: "operator", now });
    db.createDevice({ id: "device-other", name: "Other Browser", tokenHash: hashToken(OTHER_TOKEN), userId: "other",
      organizationId: identity.organizationId, now });
    const budgetAuthority = { version: 1 as const, costUsd: 90, toolCalls: 300, concurrency: 2, accounting: "managed_workers_only" as const, unpriced: "stop" as const };
    const control: CampaignControl = { mode: "full_control", boundary: { version: 1, revision: 2, issueScopeRevision: 2, repository: REPOSITORY,
      objective: "Finish the work", authorizedByUserId: identity.userId, authorizedAt: now, operations: ["implementation_question"],
      delegatablePolicyIds: [], budgetAuthority } };
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policy.issueScope = { repository: REPOSITORY, issueNumbers: [1], revision: 2, authorizedByUserId: identity.userId, authorizedAt: now };
    policy.issueNumbers = [1];
    policy.control = control;
    const scope = { organizationId: identity.organizationId, owner: { kind: "user" as const, userId: identity.userId } };
    db.createSession({ id: ROOT, runnerId: RUNNER_ID, workspaceId: WORKSPACE_ID, agentId: "claude-agent", title: ROOT, useWorktree: false,
      driver: "claude-code", config: { model: "claude-opus-5-5" }, role: "orchestrator", orchestratorPolicy: policy, creationActor: "human",
      parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } }, scope, now });
    db.raw().prepare("UPDATE sessions SET parent_control_policy_revision=2 WHERE id=?").run(ROOT);
    db.updateSessionStatus(ROOT, "running", now + 1);
    db.campaignBudgets.authorize(ROOT, budgetAuthority);
    const share = db.campaignBudgets.allocation(ROOT)!;
    db.updateSessionCostBudget(ROOT, share.costUsd!, now + 1);
    db.updateSessionMaxToolCalls(ROOT, share.toolCalls!, now + 1);
    assert.equal(db.setAgentControlCredential(ROOT, RUNNER_ID, hashToken(AGENT_TOKEN), now + 2), true);
    db.createSession({ id: WORKER, runnerId: RUNNER_ID, workspaceId: WORKSPACE_ID, agentId: "claude-agent", title: WORKER, useWorktree: false,
      driver: "claude-code", config: { model: "claude-opus-5-5", costBudgetUsd: 30, maxToolCalls: 100 }, parentSessionId: ROOT, creationActor: "agent", scope, now: now + 3 });
    db.updateSessionStatus(WORKER, "idle", now + 4);
    db.appendEvent(ROOT, { kind: "token_usage", inputTokens: 1, costUsd: 30 }, now + 5, { accrueUsage: true });
    db.updateSessionStatus(ROOT, "stopped", now + 6, RUNNER_REPORTED_STOP);
    const assistant = db.assistantConnections.create({ ...identity, kind: "human", actorId: identity.userId }, "Fixture Assistant", { operations: "all", projects: "all" });
    return { userId: identity.userId, assistantToken: assistant.token };
  } finally { db.close(); }
}

async function startControlPlane(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-root-allocation-"));
  const database = join(temp, "control-plane.db");
  let cp: StartedControlPlaneProcess | undefined;
  let runner: WebSocket | null = null;
  t.after(async () => { runner?.close(); await cp?.stop(); rmSync(temp, { recursive: true, force: true }); });
  const seeded = seed(database);
  const prices = join(temp, "prices.json");
  writeFileSync(prices, JSON.stringify({ version: 1, source: PRICING_URL, fetchedAt: Date.now(),
    document: { "claude-opus-5-5": { input_cost_per_token: RATE, output_cost_per_token: RATE } } }));
  cp = await startControlPlaneProcess({
    cwd: REPO_ROOT,
    env: { ...process.env, CONTROL_PLANE_DB: database, CONTROL_PLANE_LOCAL_TOKEN_FILE: join(temp, "local-device.token"),
      CONTROL_PLANE_USAGE_PRICING_URL: PRICING_URL, CONTROL_PLANE_USAGE_PRICING_CACHE: prices },
    timeoutMs: 15_000,
  });
  const { port } = cp;
  runner = new WebSocket(`ws://127.0.0.1:${port}/runner`);
  const messages: Array<Record<string, unknown>> = [];
  runner.addEventListener("message", (event) => {
    if (typeof event.data === "string") messages.push(JSON.parse(event.data) as Record<string, unknown>);
  });
  await new Promise<void>((done, reject) => {
    runner!.addEventListener("open", () => done(), { once: true });
    runner!.addEventListener("error", () => reject(new Error("runner websocket failed to open")), { once: true });
  });
  const snapshot = (id: string, status: string, costUsd: number) => ({ id, workspaceId: WORKSPACE_ID, agentId: "claude-agent", title: id, status,
    driver: "claude-code", useWorktree: false, worktreePath: null, config: { model: "claude-opus-5-5" }, preview: null, pendingApproval: null,
    tokensIn: 0, tokensOut: 0, costUsd, seq: 0, historyEpoch: 0, createdAt: 1, updatedAt: 1 });
  runner.send(JSON.stringify({ type: "register", token: RUNNER_TOKEN, protocolVersion: PROTOCOL_VERSION, runner: runnerMetadata(),
    sessionSnapshots: [snapshot(ROOT, "stopped", 30), snapshot(WORKER, "idle", 0)] }));
  for (let waited = 0; !messages.some((message) => message.type === "registered"); waited += 25) {
    if (waited > 10_000) throw new Error(`runner was not registered:\n${cp.logs()}`);
    await delay(25);
  }
  const call = (token: string, agent = false) => async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(agent ? { [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: ROOT } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* Not every refusal has a body. */ }
    return { status: response.status, json, text };
  };
  return { database, ...seeded, owner: call(OWNER_TOKEN), other: call(OTHER_TOKEN), orchestrator: call(AGENT_TOKEN, true),
    assistant: call(seeded.assistantToken), runnerCredential: call(RUNNER_TOKEN),
    launches: () => messages.filter((message) => message.type === "start_session"),
    prompts: () => messages.filter((message) => message.type === "prompt_session"), logs: cp.logs };
}

const basisOf = (session: SessionView) => ({ generation: session.campaignAllocation!.generation,
  revision: session.campaignAllocation!.revision, policyRevision: session.orchestratorCampaign!.policyRevision });

test("the owner recovers a stopped, exhausted Orchestrator over HTTP; no agent or other person can", { timeout: 90_000 }, async (t) => {
  const cp = await startControlPlane(t);
  const read = async () => (await cp.owner(`/api/sessions/${ROOT}`)).json.session as SessionView;
  const context = (result: { text: string }) => `${result.text}\n${cp.logs()}`;

  const before = await read();
  assert.equal(before.status, "stopped");
  assert.deepEqual(before.campaignAllocation?.exhausted, ["cost"]);
  assert.equal(before.orchestratorCampaign?.budget?.state, "active");
  assert.equal(before.orchestratorCampaign?.budget?.remaining.costUsd, 30);

  const blocked = await cp.owner(`/api/sessions/${ROOT}/restart`, {});
  assert.equal(blocked.status, 409);
  assert.match(String(blocked.json.error), /used its own campaign allocation.*Campaign Allocation/u);
  const config = await cp.owner(`/api/sessions/${ROOT}/config`, { costBudgetUsd: 50 });
  assert.equal(config.status, 409);
  assert.doesNotMatch(String(config.json.error), /allocate_campaign_budget/u);

  const change = { costUsd: 50, basis: basisOf(before) };
  const asOrchestrator = await cp.orchestrator(ROUTE, change);
  assert.equal(asOrchestrator.status, 401, context(asOrchestrator));
  const asOther = await cp.other(ROUTE, change);
  assert.ok([403, 404].includes(asOther.status), context(asOther));
  assert.equal((await cp.owner(ROUTE, { ...change, costUsd: 60.01 })).status, 409, "past the unallocated amount");
  assert.equal((await cp.owner(ROUTE, { costUsd: 50 })).status, 400);
  assert.equal((await read()).orchestratorCampaign?.budget?.rootReallocations, undefined, "no refusal changed anything");

  // Two tabs submit different amounts from the same view: exactly one applies.
  const race = await Promise.all([cp.owner(ROUTE, change), cp.owner(ROUTE, { ...change, costUsd: 45 })]);
  assert.deepEqual(race.map((result) => result.status).sort(), [200, 409], race.map(context).join("\n"));
  const after = await read();
  assert.equal(after.orchestratorCampaign?.budget?.rootReallocations?.length, 1);
  assert.equal(after.costBudgetUsd, after.orchestratorCampaign?.budget?.rootAllocation?.costUsd);
  assert.equal(after.status, "stopped");
  assert.equal(cp.launches().length, 0);

  // Both tabs restart from the same state: exactly one launch, and no prompt is sent.
  const restart = { expectedCampaignGeneration: after.campaignAllocation!.generation };
  const restarts = await Promise.all([cp.owner(`/api/sessions/${ROOT}/restart`, restart), cp.owner(`/api/sessions/${ROOT}/restart`, restart)]);
  assert.deepEqual(restarts.map((result) => result.status).sort(), [200, 409], restarts.map(context).join("\n"));
  for (let waited = 0; cp.launches().length === 0 && waited < 5_000; waited += 25) await delay(25);
  await delay(100);
  assert.equal(cp.launches().length, 1);
  const spec = cp.launches()[0]!.spec as { config: { costBudgetUsd?: number } };
  assert.equal(spec.config.costBudgetUsd, after.costBudgetUsd);
  assert.equal(cp.prompts().length, 0);

  const db = ControlPlaneDb.attach(cp.database);
  try {
    const view = db.campaignBudgets.view(ROOT)!;
    assert.equal(view.actual.costUsd, 30, "no spend was refunded");
    assert.ok(view.actual.costUsd + view.outstanding.costUsd <= 90);
    assert.equal(view.rootReallocations?.[0]?.changedByUserId, cp.userId);
    assert.equal(db.campaignBudgets.allocation(WORKER)?.costUsd, 30);
    const audited = db.raw().prepare("SELECT COUNT(*) AS n FROM mutation_audit WHERE route LIKE '%/root-allocation'").get() as { n: number };
    assert.ok(audited.n >= 1, "each attempt is in the mutation audit");
  } finally { db.close(); }
});

test("the owner grants an exhausted Orchestrator $200 and 10,000 calls over HTTP by increasing both campaign limits; no one else can", { timeout: 90_000 }, async (t) => {
  const cp = await startControlPlane(t);
  const read = async () => (await cp.owner(`/api/sessions/${ROOT}`)).json.session as SessionView;
  const context = (result: { text: string }) => `${result.text}\n${cp.logs()}`;
  const before = await read();
  const basis = { ...basisOf(before), ceilingRevision: before.orchestratorCampaign!.budget!.ceilingRevision! };
  // The worker's $30 and 100 calls, and the Orchestrator's $200 and 10,000.
  const grant = { costUsd: 230, toolCalls: 10_100, rootAllocation: { costUsd: 200, toolCalls: 10_000 }, basis };
  assert.equal((await cp.owner(ROUTE, { costUsd: 200, toolCalls: 10_000, basis: basisOf(before) })).status, 409, "redistribution can't exceed the limits");

  for (const [who, send] of [["Orchestrator", cp.orchestrator], ["Assistant", cp.assistant], ["runner", cp.runnerCredential], ["another person", cp.other]] as const) {
    const refused = await send(INCREASE_ROUTE, grant);
    assert.ok([401, 403, 404].includes(refused.status), `${who}: ${refused.status} ${context(refused)}`);
  }
  for (const [body, status] of [[{ ...grant, costUsd: 229.99 }, 409], [{ ...grant, toolCalls: 10_099 }, 409], [{ costUsd: 230 }, 400], [{ basis }, 400]] as const) {
    assert.equal((await cp.owner(INCREASE_ROUTE, body)).status, status, JSON.stringify(body));
  }
  assert.deepEqual((await read()).orchestratorCampaign?.budget, before.orchestratorCampaign?.budget, "no refusal changed anything");

  // Two different confirmations and a double submission from the same view: one increase.
  const race = await Promise.all([cp.owner(INCREASE_ROUTE, grant), cp.owner(INCREASE_ROUTE, { ...grant, costUsd: 300 }), cp.owner(INCREASE_ROUTE, grant)]);
  const applied = (await read()).orchestratorCampaign!.budget!;
  assert.equal(applied.ceilingIncreases?.length, 1, race.map(context).join("\n"));
  assert.ok(race.some((result) => result.status === 200) && race.some((result) => result.status === 409), race.map((result) => result.status).join());
  assert.equal(applied.rootAllocation?.costUsd, 200);
  assert.equal(applied.actual.costUsd, 30, "no spend was refunded");
  assert.equal(cp.launches().length, 0, "an increase starts nothing");

  // After a reload the saved state is all a new page needs to restart.
  const after = await read();
  const restarted = await cp.owner(`/api/sessions/${ROOT}/restart`, { expectedCampaignGeneration: after.campaignAllocation!.generation });
  assert.equal(restarted.status, 200, context(restarted));
  for (let waited = 0; cp.launches().length === 0 && waited < 5_000; waited += 25) await delay(25);
  assert.equal(cp.launches().length, 1);
  const spec = cp.launches()[0]!.spec as { config: { costBudgetUsd?: number; maxToolCalls?: number } };
  assert.deepEqual([spec.config.costBudgetUsd, spec.config.maxToolCalls], [200, 10_000]);

  const db = ControlPlaneDb.attach(cp.database);
  try {
    assert.equal(db.campaignBudgets.view(ROOT)?.ceilingIncreases?.[0]?.increasedByUserId, cp.userId);
    assert.deepEqual(db.campaignBudgets.allocation(WORKER), { sessionId: WORKER, costUsd: 30, toolCalls: 100 });
    const audited = db.raw().prepare("SELECT COUNT(*) AS n FROM mutation_audit WHERE route LIKE '%/budget-increase'").get() as { n: number };
    assert.ok(audited.n >= 1, "each attempt is in the mutation audit");
  } finally { db.close(); }
});
