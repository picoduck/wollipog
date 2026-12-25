/** A synthetic Full Control campaign whose allowance tests change: real service and storage, fixture
 * prices and a runner that records what it is sent. */
import assert from "node:assert/strict";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, HUMAN_ONLY_PARENT_CONTROL_POLICY, PROTOCOL_VERSION, type CampaignAllocationBasis,
  type CampaignBudgetAuthority, type RunnerMetadata, type SessionEventPayload } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import type { HumanPrincipal } from "./identity.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { SessionsService } from "./sessions.js";

type Sent = { type: string; sessionId?: string; config?: Record<string, unknown>;
  spec?: { sessionId: string; config: Record<string, unknown>; campaignBudgetDispatch?: { generation: string } } };

export const live = (inputTokens: number): SessionEventPayload => ({ kind: "token_usage", model: "claude-opus-5-5", inputTokens, outputTokens: 0,
  pricingContext: { requestInputTokens: inputTokens }, liveUsage: "provisional" });

/** A running campaign: $90 and 300 tool calls, of which the root and one worker each reserve $30 and
 * 100 at first. */
export function harness(options: { authority?: Partial<CampaignBudgetAuthority>; rootCostLimit?: number; database?: string } = {}) {
  const db = ControlPlaneDb.open(options.database ?? ":memory:");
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
export function exhausted(options: Parameters<typeof harness>[0] = {}) {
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
