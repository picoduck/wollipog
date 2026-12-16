import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import Fastify from "fastify";
import {
  ASSISTANT_OWNER_CONFIRMATION_TTL_MS,
  PROTOCOL_VERSION,
  type AgentDefinition,
  type AssistantOwnerConfirmation,
  type AssistantThread,
  type AutomationSpec,
  type ControlPlaneToRunner,
  type WollipogPromptOrigin,
} from "@wollipog/protocol";
import { hashToken } from "./auth.js";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import { SessionsService } from "./sessions.js";
import { AutomationsService } from "./automations.js";
import { OrchestratorSettings } from "./orchestrator-settings.js";
import { ScheduledCampaignRuntime } from "./scheduled-campaigns.js";
import { scheduledAssistantOwner } from "./assistant-automation-authority.js";
import { registerAssistantAutomations } from "./assistant-automations.js";
import { registerAssistantAutomationPropose } from "./assistant-automation-propose.js";
import { AssistantCommandConfirmations } from "./assistant-command-confirmations.js";
import { assistantRequestDigest } from "./assistant-command-receipts.js";
import { ManagementMutations } from "./assistant-management-command.js";
import { ASSISTANT_DISCOVERY_MAX_BYTES, createAssistantOperations } from "./assistant-routes.js";
import { registerAssistantSessionOperations } from "./assistant-session-operations.js";
import { createAssistantOwnerConfirmationService, createAssistantThreads } from "./assistant-threads.js";
import { registerAssistantThreadRoutes } from "./assistant-thread-routes.js";
import { signAutomationTrigger } from "./automation-trigger-ingress.js";
import { executionTargetsForRunner } from "./execution-targets.js";
import type { HumanPrincipal } from "./identity.js";

const claude: AgentDefinition = {
  id: "claude", name: "Claude", driver: "claude-code", context: { kind: "native" },
  command: "claude", args: [], env: {}, available: true,
  installation: { id: "claude-native-1", path: "/usr/local/bin/claude", via: "path" },
  capabilities: {
    models: [{ id: "claude-opus-5-5", displayName: "Opus", default: true, efforts: ["medium", "high"] },
      { id: "claude-sonnet-4-6", displayName: "Sonnet", efforts: ["medium", "high"] }],
    effortLevels: ["medium", "high"],
    slashCommands: [], supportsImages: true, imageToolResults: true,
    supportsApprovals: true, orchestratorAdditive: true, permissionModes: ["default", "read-only", "orchestrator"],
  },
};

async function harness() {
  let clock = Date.UTC(2026, 10, 28, 8, 0, 0);
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };

  const db = ControlPlaneDb.open(":memory:");
  const rate = { inputCostPerToken: 0.000001, outputCostPerToken: 0.000001, cacheReadCostPerToken: 0.000001, cacheCreationCostPerToken: 0.000001 };
  db.setUsageRateTable(new Map([["claude-opus-5-5", rate], ["claude-sonnet-4-6", rate]]));
  const identity = db.localIdentityContext();
  const owner = db.operatingHumanPrincipal(identity.userId, identity.organizationId)!;
  db.registerRunner({
    runnerId: "r-primary", hostname: "primary-host", os: "linux", version: "fixture",
    workspaces: [
      { id: "w-main", name: "Main Repo", path: "/srv/main-repo" },
      { id: "w-other", name: "Other Repo", path: "/srv/other-repo" },
    ],
    agents: [claude],
    runtime: { dataDir: "/fixture", worktreeRoot: "/fixture/worktrees", maxConcurrentSessions: 4, campaignLaunchInspection: { version: 3 } },
  }, now(), PROTOCOL_VERSION);

  const projectA = db.createProject({ name: "Core Platform" });
  const locationA = db.addProjectLocation(projectA.id, { runnerId: "r-primary", workspaceId: "w-main" });
  const projectB = db.createProject({ name: "Billing Service" });
  const locationB = db.addProjectLocation(projectB.id, { runnerId: "r-primary", workspaceId: "w-other" });

  const hub = new Hub(db);
  hub.isRunnerOnline = () => true;
  const sent: ControlPlaneToRunner[] = [];
  hub.sendToRunner = (_id, message) => { sent.push(message); return true; };

  const logger = { info() {}, warn() {}, error() {} };
  const svc = new SessionsService(db, hub, logger);
  const orchestratorSettings = new OrchestratorSettings(db);
  const scheduledCampaigns = new ScheduledCampaignRuntime(db, hub, svc, orchestratorSettings);
  const automations = new AutomationsService(db, hub, svc, logger, undefined, scheduledCampaigns);

  const threads = createAssistantThreads(db, hub, svc);
  const operations = createAssistantOperations(db);
  const receipts = registerAssistantSessionOperations(operations, db, svc);
  const managementMutations = new ManagementMutations(
    receipts, db.instanceId(), assistantRequestDigest,
    (id) => db.assistantConnections.get(id)!,
    (id) => db.assistantConnections.destructiveConfirmation(id),
    new AssistantCommandConfirmations(db.raw(), db.assistantOwnerConfirmations),
  );
  registerAssistantAutomations(operations, db, automations, managementMutations);
  registerAssistantAutomationPropose(operations, { db, campaigns: scheduledCampaigns, receipts, now });

  const told: Array<{ sessionId: string; text: string; origin: WollipogPromptOrigin }> = [];
  const confirmations = createAssistantOwnerConfirmationService(db, {
    promptWollipogNotice: (sessionId, text, origin) => {
      const result = svc.promptWollipogNotice(sessionId, text, origin);
      if (result.ok) told.push({ sessionId, text, origin });
      return result;
    },
  }, operations);
  // Keep confirmation service clock synced with test clock.
  (confirmations as unknown as { deps: { now: () => number } }).deps.now = now;

  let requester: HumanPrincipal | null = owner;
  const app = Fastify();
  registerAssistantThreadRoutes(app, { threads, confirmations, requestHuman: () => requester });
  await app.ready();

  const ownerCall = async (method: "GET" | "POST" | "PUT", url: string, payload?: object) => {
    const response = await app.inject({ method, url, ...(payload !== undefined ? { payload } : {}) });
    return { status: response.statusCode, body: response.json() as any };
  };

  const thread = (await ownerCall("POST", "/api/assistant-threads")).body.thread as AssistantThread;
  const token = `wollipoga_${randomBytes(32).toString("base64url")}`;
  assert.equal(threads.registerCredential("r-primary", thread.sessionId, hashToken(token)).accepted, true);
  db.updateSessionStatus(thread.sessionId, "idle", now());
  const credential = db.assistantConnections.authenticate(token)!;
  const call = (name: string, args: Record<string, unknown> = {}) => operations.call(credential, name, args) as Promise<any>;

  const outsideIssued = db.assistantConnections.create(owner, "Outside Assistant", { operations: "all", projects: "all" });
  const outsideCred = db.assistantConnections.authenticate(outsideIssued.token)!;
  const outsideCall = (name: string, args: Record<string, unknown> = {}) => operations.call(outsideCred, name, args) as Promise<any>;

  const pending = () => db.assistantOwnerConfirmations.pendingForThread(thread.id, now());

  const standaloneSpec = (overrides: Partial<AutomationSpec> = {}): AutomationSpec => ({
    name: "Weekly Read-Only Review",
    cron: "0 9 * * 1",
    timezone: "UTC",
    enabled: true,
    misfirePolicy: { kind: "skip" },
    runnerPolicy: { kind: "wait" },
    concurrencyPolicy: "skip",
    limits: { maxCostUsd: 3, maxToolCalls: 40 },
    notifications: { pushEvents: ["succeeded", "failed"] },
    action: {
      kind: "create_session",
      request: {
        runnerId: "r-primary",
        workspaceId: "w-main",
        projectId: projectA.id,
        projectLocationId: locationA.id,
        agentId: "claude",
        useWorktree: true,
        config: { model: "claude-sonnet-4-6", effort: "high", permissionMode: "read-only" },
        prompt: "Review repository health without making edits.",
      },
    },
    ...overrides,
  });

  const campaignSpec = (controlMode: "custom" | "full_control" = "full_control"): AutomationSpec => ({
    name: "Nightly Maintenance Campaign",
    cron: "0 2 * * *",
    timezone: "UTC",
    enabled: true,
    misfirePolicy: { kind: "skip" },
    runnerPolicy: { kind: "wait" },
    concurrencyPolicy: "wait",
    limits: { maxCostUsd: 12, maxToolCalls: 120 },
    notifications: { pushEvents: ["succeeded", "failed"] },
    action: {
      kind: "create_session",
      request: {
        runnerId: "r-primary",
        workspaceId: "w-main",
        projectId: projectA.id,
        projectLocationId: locationA.id,
        agentId: "claude",
        role: "orchestrator",
        useWorktree: false,
        prompt: "Coordinate nightly read-only checks.",
        orchestrator: {
          delegation: {
            parentControl: "questions",
            decisions: { pr_merge: "human", implementation_question: "orchestrator" },
          },
        },
        campaign: {
          controlMode,
          repository: "picoduck/wollipog",
          tasks: [
            { key: "dead-code", title: "Dead Code Sweep", prompt: "Report unused exports without editing." },
            { key: "flaky-tests", title: "Flaky Tests Check", prompt: "Summarize recent intermittent failures." },
          ],
          ...(controlMode === "full_control" ? {
            fullControl: {
              objective: "Keep the main repository healthy.",
              operations: ["implementation_question", "follow_up_issue_publication"],
              budget: { costUsd: 10, toolCalls: 100, concurrency: 2, acceptedFollowUps: 1 },
              issues: { relatedFollowUps: false, maxIssues: 5, closureReasons: ["completed"] },
            },
          } : {}),
        },
      },
    },
  });

  return {
    db, owner, hub, svc, automations, orchestratorSettings, scheduledCampaigns, threads, operations,
    receipts, confirmations, thread, call, outsideCall, outsideIssued, ownerCall, pending, sent, told,
    projectA, locationA, projectB, locationB, now, advance, standaloneSpec, campaignSpec,
    setRequester: (principal: HumanPrincipal | null) => { requester = principal; },
    close: async () => { await app.close(); db.close(); },
  };
}

const strings = (value: unknown): string[] => typeof value === "string" ? [value]
  : Array.isArray(value) ? value.flatMap(strings)
  : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];

test("AC1: thread discovery exposes auto_propose and omits thread-excluded automation mutations", async () => {
  const h = await harness();
  try {
    // Collect all operations returned by paged discovery for the built-in thread.
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await h.call("assistant_discover", cursor ? { cursor } : {});
      const escapedBytes = Buffer.byteLength(JSON.stringify(JSON.stringify(page))) - 2;
      assert.ok(escapedBytes <= ASSISTANT_DISCOVERY_MAX_BYTES, `page exceeded byte limit: ${escapedBytes}`);
      names.push(...page.operations.map((op: { name: string }) => op.name));
      cursor = page.nextCursor;
    } while (cursor);

    assert.ok(names.includes("auto_propose"), "built-in thread discovers auto_propose");
    assert.ok(names.includes("auto_edit"));
    const edit = await h.call("assistant_discover", {operations: ["auto_edit"]});
    assert.deepEqual(edit.operations[0].inputSchema.required, ["commandId", "updates"]);
    assert.ok(names.includes("auto_list") && names.includes("auto_get"), "read tools remain discoverable");
    for (const excluded of ["auto_create", "auto_update", "auto_enable", "auto_test", "session_role", "session_adopt", "session_fork"]) {
      assert.equal(names.includes(excluded), false, `thread discovery must omit ${excluded}`);
    }

    // Schema discovery fits within Codex's tool-result byte bound.
    const schemaResult = await h.call("assistant_discover", { operations: ["auto_propose"] });
    const schemaBytes = Buffer.byteLength(JSON.stringify(JSON.stringify(schemaResult))) - 2;
    assert.ok(schemaBytes <= ASSISTANT_DISCOVERY_MAX_BYTES, `auto_propose schema exceeded byte limit: ${schemaBytes}`);
    assert.equal(schemaResult.operations[0].name, "auto_propose");
    assert.deepEqual(schemaResult.operations[0].inputSchema.required, ["commandId", "payload"]);

    // Guide names auto_propose for built-in threads.
    const skill = await h.call("assistant_discover", { skill: true });
    assert.match(skill.skill.content, /auto_propose/);

    // Calling auto_create directly is still refused, pointing to auto_propose.
    await assert.rejects(
      h.call("auto_create", { operationId: "direct-1", payload: h.standaloneSpec() }),
      /cannot call auto_create.*auto_propose/u,
    );

    // External Assistant connections still discover auto_create and cannot see or call auto_propose.
    const outsideNames = h.operations.list(h.outsideIssued.connection).map((op) => op.name);
    assert.ok(outsideNames.includes("auto_create"));
    assert.equal(outsideNames.includes("auto_propose"), false);
    await assert.rejects(
      h.outsideCall("auto_propose", { commandId: "outside-1", payload: h.standaloneSpec() }),
      /requires an explicit grant to a Wollipog Assistant thread/u,
    );
  } finally {
    await h.close();
  }
});

type Harness = Awaited<ReturnType<typeof harness>>;
function seed(h: Harness, spec = h.standaloneSpec()) {
  const result = h.automations.create(spec, { kind: "human", id: h.owner.userId }, h.now());
  assert.ok(result.ok, result.error);
  const { automationId, revision: expectedRevision } = result.data!;
  return { automationId, expectedRevision };
}

function approveEdit(h: Harness, card = h.pending()[0]!) {
  return h.confirmations.approve(h.owner, h.thread.id, card.id, { kind: "automation", digest: card.automationEdit!.digest });
}

test("auto_edit uses standing access only for metadata and reconciles concurrent retries", async () => {
  const h = await harness();
  try {
    const id = seed(h);
    const original = h.db.getAutomation(id.automationId)!;
    const args = { commandId: "rename", updates: [{ ...id, changes: { name: "New Name" } }] };
    await assert.rejects(h.outsideCall("auto_edit", args), /Assistant thread/);
    const [first, retry] = await Promise.all([h.call("auto_edit", args), h.call("auto_edit", args)]);
    assert.equal(first.receipt.status, "succeeded");
    assert.deepEqual(first.receipt, retry.receipt);
    assert.equal(h.pending().length, 0);
    const saved = h.db.getAutomation(id.automationId)!;
    assert.equal(saved.name, "New Name");
    const history = h.db.listAutomationEvents(id.automationId);
    assert.equal(history.filter(event => event.kind === "metadata_updated").length, 1);
    assert.equal(history[0]?.actor.id, h.thread.connectionId);
    assert.equal(saved.nextFireAt, original.nextFireAt);
    assert.equal(saved.revision, original.revision + 1);
    assert.equal(h.db.automationSoleHumanAuthor(id.automationId), h.owner.userId);
    await assert.rejects(h.call("auto_edit", { ...args, commandId: "stale" }), /revision changed/);
    await assert.rejects(h.call("auto_edit", { ...args, updates: [{ ...id, changes: {enabled: false} }] }), /another request/);
  } finally { await h.close(); }
});

test("auto_edit reviews and applies a standalone and Full Control expansion together exactly once", async () => {
  const h = await harness();
  try {
    const a = seed(h), b = seed(h, h.campaignSpec());
    const original = h.db.getAutomation(b.automationId)!;
    const action = structuredClone(original.action);
    assert.ok(action.kind === "create_session" && action.request.campaign);
    action.request.campaign.fullControl!.operations!.push("pr_merge");
    action.request.orchestrator!.behavior = { followUps: "execute_approved" };
    action.request.prompt = "Coordinate the updated tasks.";
    const args = { commandId: "pair", updates: [
      { ...a, changes: {enabled: false} },
      { ...b, changes: {action, cron: "0 5 * * *", limits: {maxCostUsd: 20, maxToolCalls: 180}} },
    ] };
    const preview = await h.call("auto_edit", args);
    assert.equal(preview.ownerConfirmationRequired, true);
    await h.call("auto_edit", args);
    assert.equal(h.pending().length, 1);
    const card = h.pending()[0]!;
    const edit = card.automationEdit!;
    assert.equal(edit.updates.length, 2);
    assert.deepEqual(edit.updates[1]!.before.action, original.action);
    assert.equal(edit.updates[1]!.campaign?.decisionOwners?.pr_merge, "orchestrator");
    assert.equal(edit.updates[1]!.campaign?.decisions.pr_merge, "human");
    assert.equal(edit.updates[1]!.beforeNextFireAt, Date.UTC(2026, 10, 29, 2));
    assert.equal(edit.updates[1]!.nextFireAt, Date.UTC(2026, 10, 29, 5));
    await assert.rejects(h.call("auto_edit", {...args, confirmationId: card.id}), /Only the owner/);
    await assert.rejects(h.confirmations.approve(h.owner, h.thread.id, card.id), /Review/);
    await assert.rejects(h.confirmations.approve(h.owner, h.thread.id, card.id, {kind: "automation", digest: "bad"}), /Review/);
    assert.equal(h.db.getAutomation(a.automationId)!.enabled, true);
    const [one, two] = await Promise.all([approveEdit(h, card), approveEdit(h, card)]);
    assert.equal(one.status, "executed", one.outcome?.reason);
    assert.equal(two.status, "executed");
    const receipt = (await h.call("command_get", {commandId: args.commandId})).receipt;
    assert.deepEqual(receipt, (await h.call("auto_edit", args)).receipt);
    assert.equal(receipt.automationRevisions.length, 2);
    assert.equal(h.db.getAutomation(a.automationId)!.enabled, false);
    const read = await h.call("auto_get", {automationId: b.automationId});
    assert.equal(read.automation.revision, b.expectedRevision + 1);
    assert.equal(read.automation.nextFireAt, edit.updates[1]!.nextFireAt);
    assert.equal(read.effectiveCampaign.behavior.followUps, "execute_approved");
    assert.equal(read.effectiveCampaign.decisionOwners.pr_merge, "orchestrator");
    assert.deepEqual(read.automation.notifications, original.notifications);
    assert.equal(read.executions.length, 0);
    assert.ok(read.events.some((event: {kind: string}) => event.kind === "created"));
  } finally { await h.close(); }
});

test("auto_edit rechecks the whole grant, preserves Custom inheritance and recovers an interrupted approval", async () => {
  const h = await harness();
  try {
    const campaign = seed(h, h.campaignSpec("custom"));
    const originalAction = h.db.getAutomation(campaign.automationId)!.action;
    const otherAction = h.standaloneSpec().action;
    assert.ok(otherAction.kind === "create_session");
    Object.assign(otherAction.request, {workspaceId: "w-other", projectId: h.projectB.id, projectLocationId: h.locationB.id});
    const other = seed(h, h.standaloneSpec({action: otherAction}));
    const updates = [campaign, other].map(id => ({ ...id, changes: { cron: "0 7 * * *" } }));
    await h.call("auto_edit", {commandId: "narrow", updates});
    const stale = h.pending()[0]!;
    const grant = (projects: string[] | "all") => h.db.assistantConnections.configure(h.thread.connectionId!, {
      operations: "all", projects, destructiveConfirmation: "confirm",
    });
    grant([h.projectA.id]);
    assert.equal((await approveEdit(h, stale)).status, "refused");
    await assert.rejects(h.call("auto_edit", {commandId: "excluded", updates}), /outside/);
    const standalone = seed(h);
    await assert.rejects(h.call("auto_edit", {commandId: "move", updates: [
      {...standalone, changes: {action: otherAction}},
    ]}), /outside/);
    grant("all");
    await h.call("auto_edit", {commandId: "drift", updates});
    const defaults = h.orchestratorSettings.view(h.owner).defaults;
    h.orchestratorSettings.update(h.owner, {defaults: {...defaults, delegation: {...defaults.delegation,
      decisions: {...defaults.delegation.decisions, follow_up_issue_publication: "orchestrator"}}}});
    assert.equal((await approveEdit(h)).status, "refused");
    assert.equal(h.db.getAutomation(campaign.automationId)!.revision, campaign.expectedRevision);
    await h.call("auto_edit", {commandId: "resume", updates});
    const pending = h.pending()[0]!;
    assert.ok(h.db.assistantOwnerConfirmations.approve(pending.id, h.owner, h.now()));
    await h.confirmations.resumeInterrupted();
    await h.confirmations.resumeInterrupted();
    const saved = h.db.getAutomation(campaign.automationId)!;
    assert.equal(saved.revision, campaign.expectedRevision + 1, h.db.assistantOwnerConfirmations.get(pending.id)?.outcome?.reason);
    assert.ok(saved.action.kind === "create_session");
    assert.deepEqual(saved.action, originalAction);
    const readback = await h.call("auto_get", {automationId: campaign.automationId});
    assert.equal(readback.effectiveCampaign.delegation.decisions.follow_up_issue_publication, "orchestrator");
    grant([h.projectA.id]);
    await assert.rejects(h.call("command_get", {commandId: "resume"}), /excluded/);
  } finally { await h.close(); }
});

test("auto_edit shows the UTC fire time and applies the smaller schedule or campaign allowance", async () => {
  const h = await harness();
  try {
    const { automationId } = seed(h, h.campaignSpec());
    const next = Date.UTC(2026, 10, 29, 2);
    for (const [maxCostUsd, maxToolCalls, costUsd, toolCalls] of [[17, 120, 10, 100], [8, 90, 8, 90]] as const) {
      const previous = h.db.getAutomation(automationId)!;
      const limits = { maxCostUsd, maxToolCalls };
      await h.call("auto_edit", {commandId: `limits-${maxCostUsd}`, updates: [
        {automationId, expectedRevision: previous.revision, changes: {limits}},
      ]});
      const card = h.pending()[0]!;
      const preview = card.automationEdit!.updates[0]!;
      assert.equal(preview.beforeNextFireAt, next);
      assert.equal(preview.nextFireAt, next);
      assert.deepEqual(preview.after.limits, limits);
      assert.equal(preview.campaign?.budget.costUsd, costUsd);
      assert.equal(preview.campaign?.budget.toolCalls, toolCalls);
      const result = await approveEdit(h, card);
      assert.equal(result.status, "executed", result.outcome?.reason);
      const read = await h.call("auto_get", {automationId});
      assert.equal(read.automation.nextFireAt, next);
      assert.deepEqual(read.automation.limits, limits);
      assert.deepEqual(read.automation.action, previous.action);
      assert.deepEqual(read.effectiveCampaign.budget, preview.campaign!.budget);
      assert.equal(read.executions.length, 0);
    }
  } finally { await h.close(); }
});

test("auto_edit refuses a changed occurrence but permits an approved pause after capability drift", async () => {
  const h = await harness();
  try {
    const id = seed(h);
    await h.call("auto_edit", {commandId: "fast", updates: [{...id, changes: {cron: "* * * * *"}}]});
    h.advance(61_000);
    const stale = await approveEdit(h);
    assert.equal(stale.status, "refused");
    assert.match(stale.outcome?.reason ?? "", /occurrence/);
    h.db.registerRunner({
      runnerId: "r-primary", hostname: "primary-host", os: "linux", version: "fixture",
      workspaces: [{id: "w-main", name: "Main Repo", path: "/srv/main-repo"}], agents: [],
    }, h.now(), PROTOCOL_VERSION);
    await h.call("auto_edit", {commandId: "stop", updates: [{...id, changes: {enabled: false}}]});
    assert.equal(h.db.getAutomation(id.automationId)!.enabled, true);
    assert.equal((await approveEdit(h)).status, "executed");
    assert.equal(h.db.getAutomation(id.automationId)!.enabled, false);
    await assert.rejects(h.call("auto_edit", {commandId: "start", updates: [
      {...id, expectedRevision: id.expectedRevision + 1, changes: {enabled: true}},
    ]}), /unavailable/);
  } finally { await h.close(); }
});

test("auto_edit permits a pure pause after a scheduler tick, but rechecks other edits", async () => {
  const h = await harness();
  try {
    const pause = seed(h, h.standaloneSpec({cron: "* * * * *"}));
    const edit = seed(h, h.standaloneSpec({cron: "* * * * *"}));
    const propose = async (commandId: string, schedule: typeof pause, changes: Partial<AutomationSpec>) => {
      await h.call("auto_edit", {commandId, updates: [{...schedule, changes}]});
      return h.pending().find(card => card.target.id === schedule.automationId)!;
    };
    const pauseCard = await propose("pause", pause, {enabled: false});
    const editCard = await propose("change", edit, {enabled: false, cron: "0 9 * * 1"});
    const due = pauseCard.automationEdit!.updates[0]!.beforeNextFireAt!;
    h.advance(due - h.now());
    h.automations.tick(h.now());
    for (const schedule of [pause, edit]) {
      const fired = h.db.getAutomation(schedule.automationId)!;
      assert.equal(fired.nextFireAt, due + 60_000);
      assert.equal(fired.revision, schedule.expectedRevision);
    }
    const result = await approveEdit(h, pauseCard);
    assert.equal(result.status, "executed", result.outcome?.reason);
    assert.equal(h.db.getAutomation(pause.automationId)!.nextFireAt, undefined);
    assert.equal(h.db.listAutomationExecutions(pause.automationId).length, 1);
    const stale = await approveEdit(h, editCard);
    assert.equal(stale.status, "refused");
    assert.match(stale.outcome?.reason ?? "", /occurrence/);
    assert.equal(h.db.getAutomation(edit.automationId)!.enabled, true);
  } finally { await h.close(); }
});

test("auto_edit preserves a live campaign, occurrence snapshot and history", async () => {
  const h = await harness();
  try {
    const schedule = seed(h, h.campaignSpec("custom"));
    const { automationId } = schedule;
    h.hub.sendToRunner = (runnerId, message) => {
      if (message.type === "campaign_launch_inspect") queueMicrotask(() => h.hub.resolveRunnerRequest({
        type: "campaign_launch_inspection_result", requestId: message.requestId, workspaceId: message.workspaceId,
        ok: true, repository: "picoduck/wollipog", issueNumbers: [], digest: "d".repeat(64),
      }, runnerId));
      return true;
    };
    h.advance(h.db.getAutomation(automationId)!.nextFireAt! - h.now());
    h.automations.tick(h.now());
    for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
    const execution = h.db.listAutomationExecutions(automationId)[0]!;
    assert.ok(execution.sessionId, execution.error);
    const campaign = h.db.getSession(execution.sessionId)!.orchestratorCampaign;
    assert.ok(campaign);
    await h.call("auto_edit", {commandId: "pause", updates: [{...schedule, changes: {enabled: false}}]});
    const result = await approveEdit(h);
    assert.equal(result.status, "executed", result.outcome?.reason);
    assert.equal(h.db.getAutomation(automationId)!.nextFireAt, undefined);
    assert.deepEqual(h.db.listAutomationExecutions(automationId), [execution]);
    assert.deepEqual(h.db.getSession(execution.sessionId)!.orchestratorCampaign, campaign);
  } finally { await h.close(); }
});

test("auto_edit rejects stale, superseded, denied and expired batches, and rolls back a late write failure", async () => {
  const h = await harness();
  try {
    const a = seed(h), b = seed(h);
    const updates = [a,b].map(id => ({...id, changes: {enabled: false}}));
    const propose = async (commandId: string) => {
      await h.call("auto_edit", { commandId, updates });
      return h.pending()[0]!;
    };
    const older = await propose("old");
    const newer = await propose("new");
    assert.equal((await approveEdit(h, older)).status, "refused");
    assert.equal(h.confirmations.deny(h.owner, h.thread.id, newer.id).status, "denied");
    await assert.rejects(propose("new"), /denied/);
    const expired = await propose("expired");
    h.advance(ASSISTANT_OWNER_CONFIRMATION_TTL_MS + 1);
    assert.equal((await approveEdit(h, expired)).status, "expired");
    const fault = await propose("fault");
    h.db.raw().exec(`CREATE TEMP TRIGGER reject_second BEFORE UPDATE ON automations
      WHEN OLD.automation_id='${b.automationId}' BEGIN SELECT RAISE(ABORT,'fixture'); END`);
    assert.equal((await approveEdit(h, fault)).status, "refused");
    assert.equal((await h.call("command_get", {commandId: "fault"})).receipt, null);
    h.db.raw().exec("DROP TRIGGER reject_second");
    const raced = await propose("race");
    await h.call("auto_edit", {commandId: "rename", updates: [{...b, changes: {name: "Intervening edit"}}]});
    assert.equal((await approveEdit(h, raced)).status, "refused");
    assert.equal(h.db.getAutomation(a.automationId)!.revision, a.expectedRevision);
    assert.equal(h.db.getAutomation(b.automationId)!.enabled, true);
  } finally { await h.close(); }
});

test("AC2 & AC3: standalone automation approval saves exact owner-authorized schedule once and supports readback without a test run", async () => {
  const h = await harness();
  try {
    const spec = h.standaloneSpec();
    const proposal = await h.call("auto_propose", { commandId: "review-1", payload: spec });
    assert.equal(proposal.ownerConfirmationRequired, true);
    assert.equal(proposal.confirmationId, undefined);
    assert.equal(proposal.enabled, true);
    assert.ok(proposal.nextFireAt > h.now());
    assert.equal(h.db.listAutomations().length, 0, "proposing must not create a schedule");

    const [card] = h.pending();
    assert.ok(card);
    assert.equal(card.title, "Create Automation");
    assert.equal(card.operation, "auto_propose");
    assert.ok(card.automation);
    assert.equal(card.automation.snapshot.spec.name, "Weekly Read-Only Review");
    assert.equal(card.automation.snapshot.spec.enabled, true);
    assert.equal(card.automation.snapshot.spec.limits.maxCostUsd, 3);
    assert.equal(card.automation.snapshot.spec.limits.maxToolCalls, 40);
    assert.equal(card.automation.targetDisplay?.projectName, "Core Platform");
    assert.equal(card.automation.targetDisplay?.runnerName, "primary-host");
    assert.equal(card.automation.targetDisplay?.workspaceName, "Main Repo");
    assert.equal(card.automation.targetDisplay?.workspacePath, "/srv/main-repo");
    assert.ok(!strings(proposal).includes(card.id), "confirmation id must never leak to the thread");

    // Forged confirmationId from the assistant cannot self-approve.
    for (const forged of [card.id, "owner-approved", card.automation.digest]) {
      await assert.rejects(
        h.call("auto_propose", { commandId: "review-1", payload: spec, confirmationId: forged }),
        /Only the owner can approve this automation/u,
      );
    }
    assert.equal(h.db.listAutomations().length, 0);

    // Legacy /approve endpoint and wrong digest refuse.
    const legacy = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${card.id}/approve`);
    assert.equal(legacy.status, 409);
    const wrongDigest = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${card.id}/approve-automation`, {
      digest: "f".repeat(64),
    });
    assert.equal(wrongDigest.status, 409);
    assert.equal(h.db.listAutomations().length, 0);

    // Non-owner is refused.
    h.setRequester({ ...h.owner, role: "admin" });
    const nonOwner = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${card.id}/approve-automation`, {
      digest: card.automation.digest,
    });
    assert.equal(nonOwner.status, 403);
    h.setRequester(h.owner);

    // Owner approves with exact digest; concurrent repeat creates exactly one schedule.
    const [first, second] = await Promise.all([
      h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${card.id}/approve-automation`, {
        digest: card.automation.digest,
      }),
      h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${card.id}/approve-automation`, {
        digest: card.automation.digest,
      }),
    ]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body.confirmation.status, "executed");
    assert.equal(first.body.confirmation.outcome.receiptStatus, "succeeded");
    const automationId = first.body.confirmation.outcome.automationId as string;
    assert.match(automationId, /^auto_/u);
    assert.equal(second.body.confirmation.outcome.automationId, automationId);
    assert.equal(h.db.listAutomations().length, 1);

    // Thread receives outcome notice with Automation ID.
    assert.equal(h.told.length, 1);
    assert.match(h.told[0]!.text, new RegExp(`Automation ID: ${automationId}`));

    // Assistant verifies receipt and exact saved schedule + next occurrence without firing a test run.
    const receipt = await h.call("command_get", { commandId: "review-1" });
    assert.equal(receipt.receipt.status, "succeeded");
    assert.equal(receipt.receipt.resourceId, automationId);

    const readback = await h.call("auto_get", { automationId });
    assert.equal(readback.automation.automationId, automationId);
    assert.equal(readback.automation.name, "Weekly Read-Only Review");
    assert.equal(readback.automation.enabled, true);
    assert.ok(readback.automation.nextFireAt > h.now());
    assert.deepEqual(readback.automation.limits, { maxCostUsd: 3, maxToolCalls: 40 });
    assert.deepEqual(readback.executions, [], "no test run was fired");

    // Saved as owner-authorized human schedule, with no assistant_automation_authority binding.
    assert.equal(h.db.automationSoleHumanAuthor(automationId, true), h.owner.userId);
    assert.equal(scheduledAssistantOwner(h.db, readback.automation), null);
    assert.equal(
      (h.db.raw().prepare("SELECT COUNT(*) AS n FROM assistant_automation_authority WHERE automation_id=?").get(automationId) as { n: number }).n,
      0,
    );

    // Retrying auto_propose with same commandId after approval reconciles receipt only, no duplicate or live content leak.
    const retry = await h.call("auto_propose", { commandId: "review-1", payload: spec });
    assert.equal(retry.receipt.status, "succeeded");
    assert.equal(retry.receipt.resourceId, automationId);
    assert.equal(retry.automation, undefined, "retry returns receipt only; use auto_get for authorized readback");
    assert.equal(h.db.listAutomations().length, 1);

    // Reusing the same commandId with different arguments refuses.
    await assert.rejects(
      h.call("auto_propose", { commandId: "review-1", payload: h.standaloneSpec({ name: "Different Name" }) }),
      /already belongs to another request/u,
    );
  } finally {
    await h.close();
  }
});

test("AC2, AC3 & AC5: scheduled Orchestrator campaign works even when thread launches are paused and runs after thread closes", async () => {
  const h = await harness();
  try {
    // Pause thread launches and set tiny thread budget to prove schedule is independent of thread limits.
    h.threads.setLimits(h.owner, h.thread.id, { costUsd: 1, launchedSessions: 0, launchPaused: true });

    const spec = h.campaignSpec("full_control");
    const proposal = await h.call("auto_propose", { commandId: "campaign-auto-1", payload: spec });
    assert.equal(proposal.ownerConfirmationRequired, true);
    assert.ok(proposal.campaignDecisions);
    assert.equal(proposal.campaignDecisions.controlMode, "full_control");
    assert.equal(proposal.campaignDecisions.parentControl, "questions");
    assert.equal(proposal.campaignDecisions.decisions.pr_merge, "human");
    assert.equal(proposal.campaignDecisions.decisions.follow_up_issue_publication, "human");
    assert.equal(proposal.campaignDecisions.decisionOwners.follow_up_issue_publication, "orchestrator");
    assert.equal(proposal.campaignDecisions.decisions.implementation_question, "orchestrator");
    assert.deepEqual(proposal.campaignDecisions.fullControlOperations, ["implementation_question", "follow_up_issue_publication"]);
    assert.equal(proposal.campaignDecisions.budget.costUsd, 10);

    const [card] = h.pending();
    assert.ok(card?.automation?.campaignDecisions);
    assert.equal(card.automation.snapshot.spec.action.kind, "create_session");
    assert.equal(card.automation.snapshot.spec.action.request.campaign?.tasks.length, 2);

    const approved = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${card.id}/approve-automation`, {
      digest: card.automation.digest,
    });
    assert.equal(approved.status, 200);
    const automationId = approved.body.confirmation.outcome.automationId as string;

    // Thread can verify effectiveCampaign via auto_get without firing a test run.
    const readback = await h.call("auto_get", { automationId });
    assert.equal(readback.automation.automationId, automationId);
    assert.equal(readback.effectiveCampaign.controlMode, "full_control");
    assert.equal(readback.effectiveCampaign.repository, "picoduck/wollipog");
    assert.equal(readback.effectiveCampaign.tasks.length, 2);
    assert.equal(readback.effectiveCampaign.delegation.decisions.pr_merge, "human");
    assert.equal(readback.automation.action.request.orchestrator.delegation.decisions.follow_up_issue_publication, "human");
    assert.deepEqual(readback.effectiveCampaign.delegation.decisions, proposal.campaignDecisions.decisions);
    assert.deepEqual(readback.effectiveCampaign.decisionOwners, proposal.campaignDecisions.decisionOwners);
    assert.equal(readback.effectiveCampaign.budget.costUsd, 10);
    assert.deepEqual(readback.executions, []);

    // Close / archive the originating Assistant thread (which revokes its Assistant connection).
    h.threads.archive(h.owner, h.thread.id);
    assert.equal(h.db.assistantConnections.get(h.thread.connectionId!)?.revoked, true);

    // Schedule remains owner-authorized and runnable after thread closure.
    const saved = h.db.getAutomation(automationId)!;
    assert.equal(h.db.automationSoleHumanAuthor(automationId, true), h.owner.userId);
    assert.equal(scheduledAssistantOwner(h.db, saved), null);
    const previewAfterClose = h.automations.campaignPreview(saved, h.owner);
    assert.ok(previewAfterClose && !("error" in previewAfterClose));
    assert.equal(previewAfterClose.budget.costUsd, 10);

    // If owner is later suspended, schedule authority is revoked (subject to owner's current authority).
    h.db.raw().prepare("UPDATE identity_users SET status='suspended' WHERE user_id=?").run(h.owner.userId);
    const previewSuspended = h.automations.campaignPreview(saved, h.owner);
    assert.ok(previewSuspended && "error" in previewSuspended);
  } finally {
    await h.close();
  }
});

test("AC5: standalone approved schedule fires and runs with its own limits after originating thread closes", async () => {
  const h = await harness();
  try {
    const spec = h.standaloneSpec({ enabled: true, limits: { maxCostUsd: 4, maxToolCalls: 25 } });
    await h.call("auto_propose", { commandId: "standalone-run-1", payload: spec });
    const [card] = h.pending();
    const approved = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${card!.id}/approve-automation`, {
      digest: card!.automation!.digest,
    });
    const automationId = approved.body.confirmation.outcome.automationId as string;

    // Archive originating thread -> revokes thread's Assistant connection.
    h.threads.archive(h.owner, h.thread.id);
    assert.equal(h.db.assistantConnections.get(h.thread.connectionId!)?.revoked, true);

    // Advance clock to nextFireAt and run scheduler tick.
    const saved = h.db.getAutomation(automationId)!;
    assert.ok(saved.nextFireAt);
    h.automations.tick(saved.nextFireAt);

    const executions = h.db.listAutomationExecutions(automationId);
    assert.equal(executions.length, 1);
    assert.ok(executions[0]!.sessionId, "automation dispatched a session after thread closed");
    const launched = h.db.getSession(executions[0]!.sessionId!)!;
    assert.equal(launched.costBudgetUsd, 4);
    assert.equal(launched.maxToolCalls, 25);
  } finally {
    await h.close();
  }
});

test("AC4: declined, expired, materially changed, and out-of-scope requests create no schedule", async () => {
  const h = await harness();
  try {
    // 1. Declined proposal creates no schedule, and retrying same commandId is refused.
    await h.call("auto_propose", { commandId: "declined-1", payload: h.standaloneSpec() });
    const [declinedCard] = h.pending();
    const denied = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${declinedCard!.id}/deny`);
    assert.equal(denied.status, 200);
    assert.equal(denied.body.confirmation.status, "denied");
    assert.equal(h.db.listAutomations().length, 0);
    await assert.rejects(
      h.call("auto_propose", { commandId: "declined-1", payload: h.standaloneSpec() }),
      /denied automation proposal/u,
    );

    // 2. Duplicate pending call with identical payload returns existing card; different payload refuses.
    await h.call("auto_propose", { commandId: "dup-pending", payload: h.standaloneSpec() });
    await h.call("auto_propose", { commandId: "dup-pending", payload: h.standaloneSpec() });
    assert.equal(h.pending().length, 1);
    await assert.rejects(
      h.call("auto_propose", { commandId: "dup-pending", payload: h.standaloneSpec({ name: "Changed" }) }),
      /different automation proposal/u,
    );

    // 3. Expired proposal creates no schedule.
    h.advance(ASSISTANT_OWNER_CONFIRMATION_TTL_MS + 1_000);
    const expiredCard = h.db.assistantOwnerConfirmations.get(h.db.raw().prepare("SELECT id FROM assistant_owner_confirmations WHERE command_id='dup-pending'").get()!.id as string)!;
    const expiredRes = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${expiredCard.id}/approve-automation`, {
      digest: expiredCard.automation!.digest,
    });
    assert.equal(expiredRes.status, 200);
    assert.equal(expiredRes.body.confirmation.status, "expired");
    assert.equal(h.db.listAutomations().length, 0);

    // 4. Materially changed campaign delegated decisions before approval refuses.
    await h.call("auto_propose", { commandId: "drift-decisions", payload: h.campaignSpec("custom") });
    const [driftCard] = h.pending();
    const currentDefaults = h.orchestratorSettings.view(h.owner).defaults;
    h.orchestratorSettings.update(h.owner, {
      defaults: {
        behavior: currentDefaults.behavior,
        execution: currentDefaults.execution,
        delegation: {
          ...currentDefaults.delegation,
          decisions: { ...currentDefaults.delegation.decisions, follow_up_issue_publication: "orchestrator" },
        },
      },
    });
    const driftRes = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${driftCard!.id}/approve-automation`, {
      digest: driftCard!.automation!.digest,
    });
    assert.equal(driftRes.status, 200);
    assert.equal(driftRes.body.confirmation.status, "refused");
    assert.equal(h.db.listAutomations().length, 0);

    // 5. Materially changed workspace path before approval refuses.
    await h.call("auto_propose", { commandId: "drift-workspace", payload: h.standaloneSpec() });
    const [wsCard] = h.pending();
    h.db.registerRunner({
      runnerId: "r-primary", hostname: "primary-host", os: "linux", version: "fixture",
      workspaces: [
        { id: "w-main", name: "Main Repo", path: "/srv/relocated-repo" },
        { id: "w-other", name: "Other Repo", path: "/srv/other-repo" },
      ],
      agents: [claude],
      runtime: { dataDir: "/fixture", worktreeRoot: "/fixture/worktrees", maxConcurrentSessions: 4, campaignLaunchInspection: { version: 3 } },
    }, h.now(), PROTOCOL_VERSION);
    const wsRes = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${wsCard!.id}/approve-automation`, {
      digest: wsCard!.automation!.digest,
    });
    assert.equal(wsRes.status, 200);
    assert.equal(wsRes.body.confirmation.status, "refused");
    assert.equal(h.db.listAutomations().length, 0);

    // 6. Selected-project connection grant refuses out-of-scope target.
    h.db.assistantConnections.configure(h.thread.connectionId!, {
      operations: "all", projects: [h.projectA.id], destructiveConfirmation: "confirm",
    });
    await assert.rejects(
      h.call("auto_propose", {
        commandId: "out-of-scope",
        payload: h.standaloneSpec({
          action: {
            kind: "create_session",
            request: {
              runnerId: "r-primary", workspaceId: "w-other",
              projectId: h.projectB.id, projectLocationId: h.locationB.id,
              agentId: "claude", useWorktree: true, prompt: "Out of scope.",
            },
          },
        }),
      }),
      /target project is excluded|outside the selected projects/u,
    );
    assert.equal(h.db.listAutomations().length, 0);
  } finally {
    await h.close();
  }
});

test("AC3 & AC4: paused schedule stays paused and restart recovery finishes an interrupted approval once", async () => {
  const h = await harness();
  try {
    await h.call("auto_propose", { commandId: "paused-1", payload: h.standaloneSpec({ enabled: false }) });
    const [card] = h.pending();
    // Simulate approval recorded right before a control-plane crash.
    assert.equal(h.db.assistantOwnerConfirmations.approve(card!.id, h.owner, h.now()), true);
    assert.equal(h.db.listAutomations().length, 0);

    // On restart, resumeInterrupted executes it once and notifies the thread.
    await h.confirmations.resumeInterrupted();
    assert.equal(h.db.listAutomations().length, 1);
    const settled = h.db.assistantOwnerConfirmations.get(card!.id)!;
    assert.equal(settled.status, "executed");
    const automationId = settled.outcome?.automationId!;
    assert.ok(automationId);
    const saved = h.db.getAutomation(automationId)!;
    assert.equal(saved.enabled, false);
    assert.equal(saved.nextFireAt ?? null, null);

    // Running resumeInterrupted again does nothing.
    await h.confirmations.resumeInterrupted();
    assert.equal(h.db.listAutomations().length, 1);
  } finally {
    await h.close();
  }
});

test("review fixes: retry never discloses re-targeted schedule; suspended author stops standalone dispatch; campaign delegation stays pinned; cron boundary drift refuses; execution targets validate", async () => {
  const h = await harness();
  try {
    // 1. Finding 1: Project-scoped retry must not disclose an edited schedule moved to another project.
    h.db.assistantConnections.configure(h.thread.connectionId!, {
      operations: "all", projects: [h.projectA.id], destructiveConfirmation: "confirm",
    });
    const projectASpec = h.standaloneSpec();
    await h.call("auto_propose", { commandId: "retarget-1", payload: projectASpec });
    const [retargetCard] = h.pending();
    const approvedRetarget = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${retargetCard!.id}/approve-automation`, {
      digest: retargetCard!.automation!.digest,
    });
    const retargetAutoId = approvedRetarget.body.confirmation.outcome.automationId as string;
    const editedToB = h.automations.update(retargetAutoId, h.standaloneSpec({
      action: {
        kind: "create_session",
        request: {
          runnerId: "r-primary", workspaceId: "w-other",
          projectId: h.projectB.id, projectLocationId: h.locationB.id,
          agentId: "claude", useWorktree: true, prompt: "SECRET PROJECT B PROMPT",
        },
      },
    }), { kind: "human", id: h.owner.userId }, h.now());
    assert.equal(editedToB.ok, true);
    await assert.rejects(h.call("auto_get", { automationId: retargetAutoId }), /excluded|selected projects/u);
    const retryRetarget = await h.call("auto_propose", { commandId: "retarget-1", payload: projectASpec });
    assert.equal(retryRetarget.receipt.resourceId, retargetAutoId);
    assert.equal(retryRetarget.automation, undefined);
    assert.ok(!JSON.stringify(retryRetarget).includes("SECRET PROJECT B PROMPT"));

    // Restore Full Access for the remaining checks.
    h.db.assistantConnections.configure(h.thread.connectionId!, {
      operations: "all", projects: "all", destructiveConfirmation: "confirm",
    });

    // 2. Finding 3 (R1) + Finding 2 (R2): Approved custom campaign keeps its reviewed delegation AND allowance
    // (concurrency & accepted follow-ups) even after owner Orchestrator defaults change.
    await h.call("auto_propose", { commandId: "pinned-delegation", payload: h.campaignSpec("custom") });
    const [campaignCard] = h.pending();
    assert.equal(campaignCard!.automation!.campaignDecisions!.decisions.follow_up_issue_publication, "human");
    const reviewedConcurrency = campaignCard!.automation!.campaignDecisions!.budget.concurrency;
    const reviewedFollowUps = campaignCard!.automation!.campaignDecisions!.budget.acceptedFollowUps;
    const approvedCampaign = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${campaignCard!.id}/approve-automation`, {
      digest: campaignCard!.automation!.digest,
    });
    const campaignAutoId = approvedCampaign.body.confirmation.outcome.automationId as string;
    const defaultsBefore = h.orchestratorSettings.view(h.owner).defaults;
    h.orchestratorSettings.update(h.owner, {
      defaults: {
        behavior: {
          ...defaultsBefore.behavior,
          maximumConcurrentChildren: 8,
          followUps: "execute_approved",
        },
        execution: defaultsBefore.execution,
        delegation: {
          ...defaultsBefore.delegation,
          decisions: { ...defaultsBefore.delegation.decisions, follow_up_issue_publication: "orchestrator" },
        },
      },
    });
    const campaignReadback = await h.call("auto_get", { automationId: campaignAutoId });
    assert.equal(campaignReadback.effectiveCampaign.delegation.decisions.follow_up_issue_publication, "human");
    assert.equal(campaignReadback.effectiveCampaign.budget.concurrency, reviewedConcurrency);
    assert.equal(campaignReadback.effectiveCampaign.budget.acceptedFollowUps, reviewedFollowUps);
    assert.equal(campaignReadback.effectiveCampaign.behavior.followUps, "recommend_only");

    // 3. Finding 4: Crossing the reviewed first-occurrence cron boundary before approval refuses.
    // Clock is 08:00 UTC; propose a schedule firing at 08:05 UTC, then advance to 08:06 UTC before approval.
    const boundarySpec = h.standaloneSpec({ cron: "5 8 * * *", name: "Boundary Review" });
    await h.call("auto_propose", { commandId: "boundary-1", payload: boundarySpec });
    const [boundaryCard] = h.pending();
    const countBeforeBoundary = h.db.listAutomations().length;
    h.advance(6 * 60_000);
    const boundaryRes = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${boundaryCard!.id}/approve-automation`, {
      digest: boundaryCard!.automation!.digest,
    });
    assert.equal(boundaryRes.status, 200);
    assert.equal(boundaryRes.body.confirmation.status, "refused");
    assert.equal(h.db.listAutomations().length, countBeforeBoundary);

    // 4. Finding 5: Unknown executionTargetId refuses before creating a card; valid worktree target with omitted useWorktree resolves useWorktree: true.
    await assert.rejects(
      h.call("auto_propose", {
        commandId: "bad-target",
        payload: h.standaloneSpec({
          action: {
            kind: "create_session",
            request: {
              runnerId: "r-primary", workspaceId: "w-main",
              projectId: h.projectA.id, projectLocationId: h.locationA.id,
              agentId: "claude", executionTargetId: "host:r-primary:nonexistent",
              prompt: "Should refuse.",
            },
          },
        }),
      }),
      /execution target is unknown/u,
    );
    assert.equal(h.pending().length, 0);

    const worktreeTargetId = executionTargetsForRunner(h.db.getRunner("r-primary")!, false)
      .find((candidate) => candidate.workspaceStrategy === "worktree")!.id;
    const worktreeTargetSpec: AutomationSpec = {
      ...h.standaloneSpec({ name: "Explicit Worktree Target" }),
      action: {
        kind: "create_session",
        request: {
          runnerId: "r-primary", workspaceId: "w-main",
          projectId: h.projectA.id, projectLocationId: h.locationA.id,
          agentId: "claude", executionTargetId: worktreeTargetId,
          prompt: "Use explicit worktree target without specifying useWorktree.",
        },
      },
    };
    await h.call("auto_propose", { commandId: "worktree-target-1", payload: worktreeTargetSpec });
    const [worktreeCard] = h.pending();
    assert.equal(worktreeCard!.automation!.snapshot.spec.action.kind, "create_session");
    assert.equal(worktreeCard!.automation!.snapshot.spec.action.request.useWorktree, true);
    const approvedWorktree = await h.ownerCall("POST", `/api/assistant-threads/${h.thread.id}/confirmations/${worktreeCard!.id}/approve-automation`, {
      digest: worktreeCard!.automation!.digest,
    });
    const worktreeAutoId = approvedWorktree.body.confirmation.outcome.automationId as string;
    const savedWorktree = h.db.getAutomation(worktreeAutoId)!;
    assert.equal(savedWorktree.action.kind, "create_session");
    assert.equal(savedWorktree.action.request.useWorktree, true);
    assert.equal(savedWorktree.action.request.executionTargetId, worktreeTargetId);

    // 5. Finding 3 (R2): Generic ACP agent on Linux provider-isolation host worktree refuses before creating a card.
    const geminiAgent: AgentDefinition = {
      id: "gemini", name: "Gemini CLI", driver: "acp", context: { kind: "native" }, source: "discovered",
      command: "gemini", args: ["--acp"], env: {}, available: true,
      capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: true, permissionModes: ["default"] },
    };
    h.db.registerRunner({
      runnerId: "r-provider-iso", hostname: "linux-provider", os: "linux", version: "fixture",
      workspaces: [{ id: "w-iso", name: "Iso Repo", path: "/srv/iso-repo" }],
      agents: [geminiAgent],
      runtime: {
        dataDir: "/fixture", worktreeRoot: "/fixture/worktrees", maxConcurrentSessions: 4,
        executionIsolation: { mode: "provider", network: "inherit" },
      },
    }, h.now(), PROTOCOL_VERSION);
    const isoWorktreeTargetId = executionTargetsForRunner(h.db.getRunner("r-provider-iso")!, false)
      .find((candidate) => candidate.workspaceStrategy === "worktree")!.id;
    await assert.rejects(
      h.call("auto_propose", {
        commandId: "acp-worktree-refused",
        payload: h.standaloneSpec({
          action: {
            kind: "create_session",
            request: {
              runnerId: "r-provider-iso", workspaceId: "w-iso", agentId: "gemini",
              executionTargetId: isoWorktreeTargetId, prompt: "Run in unsupported managed worktree.",
            },
          },
        }),
      }),
      /can't run in a managed worktree on this machine/u,
    );
    assert.equal(h.pending().length, 0);

    // 6. Finding 2 (R1) + Finding 1 (R2): Suspending the approving owner stops standalone schedule dispatch
    // AND outbox delivery after thread closes, even when a second active admin created/rotated a trigger.
    h.threads.archive(h.owner, h.thread.id);
    const secondAdminId = "user-second-admin";
    h.db.raw().prepare("INSERT INTO identity_users (user_id, display_name, status, created_at, updated_at, default_name) VALUES (?, ?, 'active', ?, ?, 0)")
      .run(secondAdminId, "Second Admin", h.now(), h.now());
    h.db.raw().prepare("INSERT INTO identity_memberships (organization_id, user_id, role, created_at, updated_at) VALUES (?, ?, 'admin', ?, ?)")
      .run(h.owner.organizationId, secondAdminId, h.now(), h.now());
    const triggerRes = h.automations.createTrigger(worktreeAutoId, { kind: "webhook", name: "CI Hook" }, { kind: "human", id: secondAdminId }, h.now());
    assert.equal(triggerRes.ok, true);
    const rotatedRes = h.automations.rotateTrigger(worktreeAutoId, triggerRes.data!.trigger.triggerId, { kind: "human", id: secondAdminId }, h.now());
    assert.equal(rotatedRes.ok, true);

    h.db.raw().prepare("UPDATE identity_users SET status='suspended' WHERE user_id=?").run(h.owner.userId);
    const sentBefore = h.sent.length;
    h.automations.tick(savedWorktree.nextFireAt!);
    const executions = h.db.listAutomationExecutions(worktreeAutoId);
    assert.equal(executions.length, 1);
    assert.equal(executions[0]!.status, "failed");
    assert.match(executions[0]!.error ?? "", /automation_author_inactive/u);
    assert.equal(executions[0]!.sessionId, undefined);
    assert.equal(h.db.listAutomationCommands(executions[0]!.executionId).length, 0);
    assert.equal(h.sent.length, sentBefore);

    // Also verify outbox recovery rejects an already-staged command when the approving owner is suspended
    // despite the second active admin's trigger rotation.
    h.db.raw().prepare("UPDATE identity_users SET status='active' WHERE user_id=?").run(h.owner.userId);
    const savedBeforeStaged = h.db.getAutomation(worktreeAutoId)!;
    const stagedStartSent = h.sent.length;
    h.hub.sendToRunner = () => false; // Keep staged/queued without delivery
    h.automations.tick(savedBeforeStaged.nextFireAt!);
    const afterStageExecs = h.db.listAutomationExecutions(worktreeAutoId);
    const stagedExec = afterStageExecs.find((e) => e.executionId !== executions[0]!.executionId)!;
    assert.ok(stagedExec);
    const stagedCmds = h.db.listAutomationCommands(stagedExec.executionId);
    assert.equal(stagedCmds.length, 1);
    // Simulate a command that was staged/queued before any send occurred, then owner is suspended before delivery.
    h.db.raw().prepare("UPDATE automation_commands SET state='pending' WHERE command_id=?").run(stagedCmds[0]!.commandId);
    h.db.raw().prepare("UPDATE identity_users SET status='suspended' WHERE user_id=?").run(h.owner.userId);
    h.hub.sendToRunner = (_id, message) => { h.sent.push(message); return true; };
    h.automations.tick(savedBeforeStaged.nextFireAt! + 60_000);
    assert.equal(h.sent.length, stagedStartSent, "suspended approving owner's queued command must never be sent");
    const settledCmd = h.db.listAutomationCommands(stagedExec.executionId)[0]!;
    assert.equal(settledCmd.state, "rejected");
    assert.match(settledCmd.lastError ?? "", /automation_author_inactive/u);

    // 7. Finding 1 (R3): Active schedule owner + suspended trigger issuer -> signed delivery produces
    // no runner command while the active owner's cron occurrence still dispatches.
    h.db.raw().prepare("UPDATE identity_users SET status='active' WHERE user_id=?").run(h.owner.userId);
    h.db.raw().prepare("UPDATE identity_users SET status='suspended' WHERE user_id=?").run(secondAdminId);
    const triggerSecret = rotatedRes.data!.secret;
    const triggerId = rotatedRes.data!.trigger.triggerId;
    const rawBody = Buffer.from(JSON.stringify({ eventId: "evt-suspended-issuer" }));
    const ts = String(Math.floor((savedBeforeStaged.nextFireAt! + 120_000) / 1000));
    const nonce = "nonce-suspended-issuer-1";
    const sig = signAutomationTrigger(triggerSecret, triggerId, ts, nonce, rawBody);
    const sentBeforeTrigger = h.sent.length;
    const delivered = h.automations.receiveTrigger(
      triggerId,
      { timestamp: ts, nonce, signature: sig },
      rawBody,
      savedBeforeStaged.nextFireAt! + 120_000,
    );
    assert.equal(delivered.ok, true);
    h.automations.tick(savedBeforeStaged.nextFireAt! + 120_000);
    assert.equal(h.sent.length, sentBeforeTrigger, "suspended trigger issuer's signed delivery must not dispatch");
    const triggerExecs = h.db.listAutomationExecutions(worktreeAutoId);
    const triggerExec = triggerExecs.find((e) => e.idempotencyKey === `trigger:${triggerId}:evt-suspended-issuer`);
    assert.ok(triggerExec);
    assert.equal(triggerExec.status, "failed");
    assert.match(triggerExec.error ?? "", /automation_author_inactive/u);
    assert.equal(h.db.listAutomationCommands(triggerExec.executionId).length, 0);

    // Meanwhile, the active schedule owner's next cron occurrence still dispatches normally.
    const nextCronAt = h.db.getAutomation(worktreeAutoId)!.nextFireAt!;
    assert.ok(nextCronAt);
    h.automations.tick(nextCronAt);
    assert.ok(h.sent.length > sentBeforeTrigger, "active schedule owner's cron occurrence still dispatches");

    // 8. Finding 1 (R4): A delivery signed by a suspended issuer and queued while the runner is
    // offline cannot be retroactively authorized by an active owner rotating the trigger secret,
    // while a delivery signed with the owner's rotated secret dispatches normally.
    // Settle the active cron execution and its un-ACKed command so concurrencyPolicy:'skip' doesn't
    // short-circuit before runner wait and the outbox doesn't retry the prior cron command.
    const activeCron = h.db.activeAutomationExecution(worktreeAutoId);
    if (activeCron) {
      for (const cmd of h.db.listAutomationCommands(activeCron.executionId)) {
        h.db.raw().prepare("UPDATE automation_commands SET state='completed', updated_at=? WHERE command_id=?")
          .run(nextCronAt + 1_000, cmd.commandId);
      }
      h.db.settleAutomationExecution({
        executionId: activeCron.executionId,
        status: "succeeded",
        actor: { kind: "system", id: `automation:${worktreeAutoId}` },
        now: nextCronAt + 1_000,
      });
    }
    const queuedAt = nextCronAt + 60_000;
    const queuedBody = Buffer.from(JSON.stringify({ eventId: "evt-queued-before-rotation" }));
    const queuedTs = String(Math.floor(queuedAt / 1000));
    const queuedNonce = "nonce-queued-before-rotation-1";
    const queuedSig = signAutomationTrigger(triggerSecret, triggerId, queuedTs, queuedNonce, queuedBody);
    h.hub.isRunnerOnline = () => false;
    const queuedDelivery = h.automations.receiveTrigger(
      triggerId,
      { timestamp: queuedTs, nonce: queuedNonce, signature: queuedSig },
      queuedBody,
      queuedAt,
    );
    assert.equal(queuedDelivery.ok, true);
    assert.equal(queuedDelivery.status, 202);
    assert.equal(queuedDelivery.data!.invocation.state, "pending");

    // Also queue a legacy pre-upgrade invocation (null provenance columns) and rotate at the exact
    // same wall-clock timestamp so timestamp-based fallback could never distinguish key generations.
    const legacyBody = Buffer.from(JSON.stringify({ eventId: "evt-legacy-before-rotation" }));
    const legacyNonce = "nonce-legacy-before-rotation-1";
    const legacySig = signAutomationTrigger(triggerSecret, triggerId, queuedTs, legacyNonce, legacyBody);
    const legacyDelivery = h.automations.receiveTrigger(
      triggerId,
      { timestamp: queuedTs, nonce: legacyNonce, signature: legacySig },
      legacyBody,
      queuedAt,
    );
    assert.equal(legacyDelivery.ok, true);
    assert.equal(legacyDelivery.status, 202);
    h.db.raw().prepare(
      "UPDATE automation_trigger_invocations SET trigger_generation=NULL, trigger_issuer_kind=NULL, trigger_issuer_id=NULL WHERE invocation_id=?",
    ).run(legacyDelivery.data!.invocation.invocationId);

    // Rotate as the active owner in the exact same millisecond as receipt.
    const ownerRotated = h.automations.rotateTrigger(
      worktreeAutoId,
      triggerId,
      { kind: "human", id: h.owner.userId },
      queuedAt,
    );
    assert.equal(ownerRotated.ok, true);
    const triggerIssuerRow = h.db.raw().prepare(
      "SELECT issuer_kind, issuer_id FROM automation_triggers WHERE trigger_id=?",
    ).get(triggerId) as { issuer_kind: string; issuer_id: string };
    assert.equal(triggerIssuerRow.issuer_kind, "human");
    assert.equal(triggerIssuerRow.issuer_id, h.owner.userId);

    h.hub.isRunnerOnline = () => true;
    const sentBeforeReconnect = h.sent.length;
    h.automations.tick(queuedAt + 2_000);
    const queuedExec = h.db.listAutomationExecutions(worktreeAutoId)
      .find((e) => e.idempotencyKey === `trigger:${triggerId}:evt-queued-before-rotation`);
    assert.ok(queuedExec);
    assert.equal(queuedExec.status, "failed");
    assert.match(queuedExec.error ?? "", /automation_author_inactive/u);
    assert.equal(h.db.listAutomationCommands(queuedExec.executionId).length, 0);
    assert.equal(
      h.sent.slice(sentBeforeReconnect).some((m) => m.type === "durable_session_command" && m.executionId === queuedExec.executionId),
      false,
      "rotation must not authorize a delivery signed by a suspended issuer",
    );

    const legacyExec = h.db.listAutomationExecutions(worktreeAutoId)
      .find((e) => e.idempotencyKey === `trigger:${triggerId}:evt-legacy-before-rotation`);
    assert.ok(legacyExec);
    assert.equal(legacyExec.status, "failed");
    assert.match(legacyExec.error ?? "", /automation_trigger_issuer_unknown/u);
    assert.equal(h.db.listAutomationCommands(legacyExec.executionId).length, 0);
    assert.equal(
      h.sent.slice(sentBeforeReconnect).some((m) => m.type === "durable_session_command" && m.executionId === legacyExec.executionId),
      false,
      "same-timestamp rotation must not authorize a pre-upgrade delivery lacking issuer provenance",
    );

    // A delivery signed with the active owner's rotated secret dispatches normally.
    const freshAt = queuedAt + 5_000;
    const freshBody = Buffer.from(JSON.stringify({ eventId: "evt-after-owner-rotation" }));
    const freshTs = String(Math.floor(freshAt / 1000));
    const freshNonce = "nonce-after-owner-rotation-1";
    const freshSig = signAutomationTrigger(ownerRotated.data!.secret, triggerId, freshTs, freshNonce, freshBody);
    const freshDelivery = h.automations.receiveTrigger(
      triggerId,
      { timestamp: freshTs, nonce: freshNonce, signature: freshSig },
      freshBody,
      freshAt,
    );
    assert.equal(freshDelivery.ok, true);
    const freshExec = h.db.listAutomationExecutions(worktreeAutoId)
      .find((e) => e.idempotencyKey === `trigger:${triggerId}:evt-after-owner-rotation`);
    assert.ok(freshExec);
    assert.notEqual(freshExec.status, "failed");
    assert.equal(h.db.listAutomationCommands(freshExec.executionId).length, 1);
    assert.equal(
      h.sent.slice(sentBeforeReconnect).some((m) => m.type === "durable_session_command" && m.executionId === freshExec.executionId),
      true,
      "delivery signed with the active owner's rotated secret dispatches",
    );

    // 9. Finding 3 (R4) + Finding 2 (R5): Trigger invocation lookup and webhook-ingress issuer
    // resolution use indexed/PK lookups and never scan retained webhook or audit history.
    const queryPlan = h.db.raw().prepare(
      "EXPLAIN QUERY PLAN SELECT trigger_id, trigger_issuer_kind, trigger_issuer_id FROM automation_trigger_invocations WHERE execution_id=? LIMIT 1",
    ).all(queuedExec.executionId) as Array<{ detail: string }>;
    assert.ok(
      queryPlan.some((step) => step.detail.includes("idx_automation_trigger_invocations_execution")),
      `expected indexed lookup for trigger invocation by execution_id, got: ${JSON.stringify(queryPlan)}`,
    );
    assert.equal(
      queryPlan.some((step) => step.detail.startsWith("SCAN ")),
      false,
      `unexpected table scan in query plan: ${JSON.stringify(queryPlan)}`,
    );
    const ingressPlan = h.db.raw().prepare(
      `EXPLAIN QUERY PLAN SELECT automation.*, trigger.generation AS trigger_generation,
         COALESCE(trigger.issuer_kind, trigger.created_by_kind) AS trigger_issuer_kind,
         CASE WHEN trigger.issuer_kind IS NOT NULL THEN trigger.issuer_id ELSE trigger.created_by_id END AS trigger_issuer_id
       FROM automation_triggers trigger JOIN automations automation ON automation.automation_id=trigger.automation_id
       WHERE trigger.trigger_id=? AND trigger.deleted_at IS NULL AND automation.deleted_at IS NULL`,
    ).all(triggerId) as Array<{ detail: string }>;
    assert.equal(
      ingressPlan.some((step) => step.detail.startsWith("SCAN ") || step.detail.includes("automation_events")),
      false,
      `webhook ingress issuer lookup must use primary keys without scanning audit history: ${JSON.stringify(ingressPlan)}`,
    );
  } finally {
    await h.close();
  }
});
