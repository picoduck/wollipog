import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import type { AuthPrincipal } from "./identity.js";
import { registerAgentQuestionSettingsRoutes } from "./agent-question-settings-route.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";

const SUPPORTED = RUNNER_CAPABILITY_MIN_PROTOCOL.agentQuestionGuidance;

test("Agent Questions defaults to Structured Questions and persists only an explicit choice (#5197)", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-question-settings-"));
  const path = join(root, "db.sqlite");
  try {
    let db = ControlPlaneDb.open(path);
    const user = db.localIdentityContext().userId;
    assert.equal(db.agentQuestionPreference(user), "structured");
    db.close();
    // An installation from before the preference has no table; opening it adds one, still defaulted.
    const old = new DatabaseSync(path); old.exec("DROP TABLE agent_question_settings"); old.close();
    db = ControlPlaneDb.open(path);
    assert.equal(db.agentQuestionPreference(user), "structured");
    assert.equal(db.agentQuestionPreference(undefined), "structured");
    db.setAgentQuestionPreference(user, "text"); db.close();
    db = ControlPlaneDb.open(path);
    assert.equal(db.agentQuestionPreference(user), "text");
    db.setAgentQuestionPreference(user, "none");
    assert.equal(db.agentQuestionPreference(user), "none");
    assert.throws(() => db.setAgentQuestionPreference(user, "anything" as never), /invalid/);
    db.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("only a signed-in human reads and saves an exact preference, and a save reaches their sessions", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const local = db.localIdentityContext();
  let principal: AuthPrincipal | null = { kind: "human", actorId: local.userId, userId: local.userId,
    userName: local.userName, organizationId: local.organizationId, organizationName: local.organizationName,
    role: "viewer", deviceId: "d", localBootstrap: false };
  const synced: string[] = [];
  const app = Fastify();
  registerAgentQuestionSettingsRoutes(app, db, { syncAgentQuestions: (id: string) => synced.push(id) } as unknown as Hub, () => principal);
  try {
    const read = await app.inject({ method: "GET", url: "/api/agent-question-settings" });
    assert.deepEqual(read.json(), { preference: "structured" });
    assert.match(read.headers["cache-control"] as string, /private, no-store/);
    for (const preference of ["text", "none", "structured"]) {
      const response = await app.inject({ method: "PUT", url: "/api/agent-question-settings", payload: { preference } });
      assert.equal(response.statusCode, 200); assert.deepEqual(response.json(), { preference });
      assert.equal(db.agentQuestionPreference(local.userId), preference);
    }
    assert.deepEqual(synced, [local.userId, local.userId, local.userId]);
    for (const payload of [{ preference: "bad" }, { preference: "text", extra: true }, [], { preference: null }]) {
      assert.equal((await app.inject({ method: "PUT", url: "/api/agent-question-settings", payload })).statusCode, 400);
    }
    principal = null;
    assert.equal((await app.inject({ method: "GET", url: "/api/agent-question-settings" })).statusCode, 403);
    assert.equal((await app.inject({ method: "PUT", url: "/api/agent-question-settings", payload: { preference: "none" } })).statusCode, 403);
    assert.equal(db.agentQuestionPreference(local.userId), "structured");
    assert.equal(synced.length, 3);
  } finally { await app.close(); db.close(); }
});

test("the runner receives each session's effective preference; review, Orchestrator and campaign sessions get none", () => {
  const db = ControlPlaneDb.open(":memory:");
  const local = db.localIdentityContext().userId;
  db.registerRunner({ runnerId: "r", hostname: "h", os: "linux", version: "1", agents: [],
    workspaces: [{ id: "ws", name: "Repo", path: "/repo" }] }, 500, PROTOCOL_VERSION);
  const create = (id: string, extra: Partial<Parameters<ControlPlaneDb["createSession"]>[0]> = {}) =>
    db.createSession({ id, runnerId: "r", workspaceId: "ws", agentId: "a", title: id, useWorktree: false,
      driver: "claude-code", config: {}, now: 1000, ...extra });
  const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
  create("ordinary");
  create("child-of-ordinary", { parentSessionId: "ordinary" });
  create("campaign-root", { role: "orchestrator", orchestratorPolicy: policy });
  create("campaign-child", { parentSessionId: "campaign-root" });
  create("campaign-grandchild", { parentSessionId: "campaign-child" });
  create("orchestrator", { role: "orchestrator" });
  create("orchestrator-child", { parentSessionId: "orchestrator" });
  create("review", { reviewRequesterSessionId: "ordinary" });
  db.reviewSessions.record({ reviewSessionId: "review", requesterSessionId: "ordinary", runnerId: "r",
    pullRequest: { repository: "fixture/repository", number: 1 }, headSha: "a".repeat(40), reviewer: "codex" }, 10);
  const ids = ["ordinary", "child-of-ordinary", "campaign-root", "campaign-child", "campaign-grandchild", "orchestrator",
    "orchestrator-child", "review"];
  const expectedFor = (preference: string) => [preference, preference, "none", "none", "none", "none", "none", "none"];
  const sent: string[] = [];
  const hub = new Hub(db);
  hub.attachRunner("r", { send: (data) => sent.push(data) });
  const launched = () => ids.map((sessionId) => {
    hub.sendToRunner("r", { type: "start_session", spec: { sessionId, workspaceId: "ws", workspacePath: "/repo", agentId: "a",
      command: "claude", args: [], env: {}, useWorktree: false } });
    return JSON.parse(sent.at(-1)!).spec.agentQuestions;
  });
  try {
    assert.deepEqual(launched(), expectedFor("structured"), "a user who never chose gets Structured Questions");
    db.setAgentQuestionPreference(local, "text");
    assert.deepEqual(launched(), expectedFor("text"));
    db.setAgentQuestionPreference(local, "none");
    assert.deepEqual(launched(), expectedFor("none"));

    // Prompts and durable commands carry the current preference outside the pinned command digest.
    db.setAgentQuestionPreference(local, "text");
    const command = { type: "prompt_session" as const, sessionId: "ordinary", text: "continue" };
    hub.sendToRunner("r", command);
    assert.equal(JSON.parse(sent.at(-1)!).agentQuestions, "text");
    const durable = { type: "durable_session_command" as const, requestId: "q", commandId: "c", executionId: "e", expiresAt: 1000,
      payloadDigest: "pinned", command };
    hub.sendToRunner("r", durable);
    const message = JSON.parse(sent.at(-1)!);
    assert.equal(message.agentQuestions, "text"); assert.deepEqual(message.command, command);
    assert.equal(message.payloadDigest, "pinned");
    assert.ok(!("agentQuestions" in durable) && !("agentQuestions" in command), "transport never mutates the stored command");

    // A save refreshes the stored preference of every session the user governs, for its next launch.
    sent.length = 0;
    hub.syncAgentQuestions(local);
    assert.deepEqual(sent.map((data) => JSON.parse(data)).filter((m) => m.type === "set_session_agent_questions")
      .map((m) => [m.sessionId, m.preference]), ids.map((id, index) => [id, expectedFor("text")[index]]));
    sent.length = 0;
    hub.syncAgentQuestions("usr_someone_else");
    assert.deepEqual(sent, [], "nobody else's sessions change");

    // Reconnect restores every retained session's preference alongside Artifact Uploads.
    sent.length = 0;
    hub.syncProjectMemory(undefined, "r");
    assert.deepEqual(sent.map((data) => JSON.parse(data)).filter((m) => m.type === "set_session_agent_questions")
      .map((m) => m.sessionId), ids);
  } finally { db.close(); }
});

test("a runner older than the preference receives nothing new, so its prompts are unchanged", () => {
  let protocolVersion = SUPPORTED - 1;
  const db = { getRunner: () => ({ protocolVersion }), getSession: () => ({ runnerId: "r", projectId: null }),
    projectMemorySharing: () => "separate", artifactUploadPreferenceUser: () => "owner", artifactUploadPreference: () => "manual",
    sessionAgentQuestionPreference: () => "structured", listSessions: () => [{ id: "s", runnerId: "r" }],
    runnerSessionInventory: () => [{ id: "s", runnerId: "r", projectId: null }] } as unknown as ControlPlaneDb;
  const sent: string[] = [];
  const hub = new Hub(db); hub.attachRunner("r", { send: (data) => sent.push(data) });
  const start = { type: "start_session" as const, spec: { sessionId: "s", workspaceId: null, workspacePath: "/workspace", agentId: "a",
    command: "codex", args: [], env: {}, useWorktree: false } };
  const prompt = { type: "prompt_session" as const, sessionId: "s", text: "continue" };
  hub.sendToRunner("r", start); hub.sendToRunner("r", prompt);
  hub.syncAgentQuestions("owner"); hub.syncProjectMemory(undefined, "r");
  const frames = sent.map((data) => JSON.parse(data));
  assert.ok(!("agentQuestions" in frames[0].spec)); assert.ok(!("agentQuestions" in frames[1]));
  assert.equal(frames.filter((m) => m.type === "set_session_agent_questions").length, 0);
  assert.ok(!("agentQuestions" in start.spec));
  protocolVersion = SUPPORTED;
  hub.sendToRunner("r", start);
  assert.equal(JSON.parse(sent.at(-1)!).spec.agentQuestions, "structured");
});

test("cooperative registration preference fan-out yields between batches and stops when superseded (#5219)", async () => {
  const sessions = Array.from({ length: 130 }, (_, index) => ({
    id: `s_${index}`,
    runnerId: "r",
    projectId: index % 2 === 0 ? "p_1" : null,
  }));
  let artifactPrefCalls = 0;
  let memoryCalls = 0;
  const db = {
    getRunner: () => ({ protocolVersion: SUPPORTED }),
    runnerSessionInventory: () => sessions,
    artifactUploadPreferenceUser: () => "owner",
    artifactUploadPreference: () => { artifactPrefCalls++; return "wollipog_automatic"; },
    sessionAgentQuestionPreference: () => "structured",
    projectMemorySharing: () => { memoryCalls++; return "shared"; },
  } as unknown as ControlPlaneDb;
  const sent: string[] = [];
  const hub = new Hub(db);
  hub.attachRunner("r", { send: (data) => sent.push(data) });

  let yields = 0;
  const completed = await hub.syncRunnerPreferencesCooperatively("r", {
    isCurrent: () => true,
    batchSize: 50,
    yieldToLoop: async () => { yields++; },
  });
  assert.equal(completed, true);
  assert.equal(yields, 2, "130 sessions at batchSize 50 yields between each batch");
  const frames = sent.map((raw) => JSON.parse(raw) as { type: string; sessionId: string });
  assert.equal(frames.filter((m) => m.type === "set_session_artifact_uploads").length, 130);
  assert.equal(frames.filter((m) => m.type === "set_session_agent_questions").length, 130);
  assert.equal(frames.filter((m) => m.type === "set_session_project_memory").length, 130);
  assert.equal(artifactPrefCalls, 3, "per-batch memoization collapses repeated per-user lookups");
  assert.equal(memoryCalls, 3, "per-batch memoization collapses repeated per-project lookups");

  sent.length = 0;
  let stillCurrent = true;
  let abortedYields = 0;
  const cancelled = await hub.syncRunnerPreferencesCooperatively("r", {
    isCurrent: () => stillCurrent,
    batchSize: 50,
    yieldToLoop: async () => {
      abortedYields++;
      stillCurrent = false;
    },
  });
  assert.equal(cancelled, false);
  assert.equal(abortedYields, 1);
  assert.equal(sent.length, 50 * 3, "superseded socket stops after the in-flight batch");

  // A session moved out of a Project or deleted during a yield must never receive its stale
  // initial Project Memory policy in a later batch.
  const routing = new Map<string, { runnerId: string; projectId: string | null }>(
    sessions.map((s) => [s.id, { runnerId: s.runnerId, projectId: s.projectId }]),
  );
  const liveDb = {
    ...db,
    sessionRouting: (id: string) => routing.get(id) ?? null,
    projectMemorySharing: (projectId: string) => projectId === "p_1" ? "shared" : "separate",
  } as unknown as ControlPlaneDb;
  sent.length = 0;
  const liveHub = new Hub(liveDb);
  liveHub.attachRunner("r", { send: (data) => sent.push(data) });
  const refreshed = await liveHub.syncRunnerPreferencesCooperatively("r", {
    isCurrent: () => true,
    batchSize: 50,
    yieldToLoop: async () => {
      // Simulate moving s_60 out of p_1 and deleting s_61 while batch 1 yields.
      routing.set("s_60", { runnerId: "r", projectId: null });
      routing.delete("s_61");
    },
  });
  assert.equal(refreshed, true);
  const refreshedFrames = sent.map((raw) => JSON.parse(raw) as { type: string; sessionId: string; projectMemory?: { projectId: string | null; sharing: string } });
  const movedFrame = refreshedFrames.find((m) => m.type === "set_session_project_memory" && m.sessionId === "s_60");
  assert.deepEqual(movedFrame?.projectMemory, { projectId: null, sharing: "separate" }, "post-yield batch sends live project assignment");
  assert.equal(
    refreshedFrames.some((m) => m.sessionId === "s_61"),
    false,
    "deleted session is skipped in post-yield batch",
  );

  // Active non-archived sessions (including an older active campaign behind a full batch of newer
  // unarchived completed sessions) must be synced in the first batch ahead of terminal history.
  const mixedSessions = [
    ...Array.from({ length: 64 }, (_, i) => ({
      id: `completed_${i}`,
      runnerId: "r",
      projectId: null,
      status: "completed",
      archived: false,
    })),
    { id: "archived_0", runnerId: "r", projectId: null, status: "stopped", archived: true },
    { id: "active_campaign", runnerId: "r", projectId: null, status: "idle", archived: false },
  ];
  sent.length = 0;
  let mixedCurrent = true;
  const mixedHub = new Hub({ ...db, runnerSessionInventory: () => mixedSessions } as unknown as ControlPlaneDb);
  mixedHub.attachRunner("r", { send: (data) => sent.push(data) });
  const mixedDone = await mixedHub.syncRunnerPreferencesCooperatively("r", {
    isCurrent: () => mixedCurrent,
    batchSize: 64,
    yieldToLoop: async () => { mixedCurrent = false; },
  });
  assert.equal(mixedDone, false, "superseded after first batch");
  const firstBatchIds = sent
    .map((raw) => JSON.parse(raw) as { type: string; sessionId: string })
    .filter((m) => m.type === "set_session_agent_questions")
    .map((m) => m.sessionId);
  assert.equal(firstBatchIds[0], "active_campaign", "older active campaign is sent first ahead of newer completed history");
  assert.equal(firstBatchIds.includes("archived_0"), false, "archived stopped session stays behind active and completed sessions");
});

test("fork_session pushes current source preferences ahead of the fork frame (#5219)", () => {
  const db = ControlPlaneDb.open(":memory:");
  const local = db.localIdentityContext().userId;
  db.registerRunner({ runnerId: "r", hostname: "h", os: "linux", version: "1", agents: [],
    workspaces: [{ id: "ws", name: "Repo", path: "/repo" }] }, 500, SUPPORTED);
  db.createSession({ id: "source", runnerId: "r", workspaceId: "ws", agentId: "a", title: "Source",
    useWorktree: false, driver: "claude-code", config: {}, now: 1000 });
  db.setArtifactUploadPreference(local, "wollipog_automatic");
  db.setAgentQuestionPreference(local, "text");
  const sent: string[] = [];
  const hub = new Hub(db);
  hub.attachRunner("r", { send: (data) => sent.push(data) });
  try {
    hub.sendToRunner("r", {
      type: "fork_session",
      requestId: "req_fork",
      sourceSessionId: "source",
      targetSessionId: "target",
      turn: 1,
    } as never);
    const frames = sent.map((raw) => JSON.parse(raw) as { type: string; sessionId?: string; sourceSessionId?: string; preference?: string });
    assert.deepEqual(
      frames.map((m) => m.type),
      [
        "set_session_artifact_uploads",
        "set_session_agent_questions",
        "set_session_project_memory",
        "fork_session",
      ],
      "source session preferences arrive ahead of fork_session",
    );
    assert.equal(frames[0]!.preference, "wollipog_automatic");
    assert.equal(frames[1]!.preference, "text");
    assert.equal(frames[3]!.sourceSessionId, "source");
  } finally {
    db.close();
  }
});
