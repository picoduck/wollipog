import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, type AgentCapabilities, type SessionView,
  type SteerDisposition, type SteerRequest } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import { humanGlobalResourceAuthorizationError, mutationAuthorizationError, type AgentPrincipal, type AuthPrincipal, type HumanPrincipal } from "./identity.js";
import { registerPromptSuggestionSettingsRoutes } from "./prompt-suggestion-settings-route.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { withSessionCommandPermissions } from "./session-command-permissions.js";
import { registerSessionLookupRoute } from "./session-lookup-route.js";
import { SessionsService } from "./sessions.js";

const SUPPORTED = RUNNER_CAPABILITY_MIN_PROTOCOL.promptSuggestions;
type Frame = { type: string; sessionId?: string; requestId?: string; submissionId?: string; enabled?: boolean; promptSuggestions?: boolean;
  spec?: { sessionId: string; promptSuggestions?: boolean }; command?: { type: string }; session?: SessionView };

/** One session of every kind, an automation's origin included, on one connected runner. */
function harness(protocolVersion = PROTOCOL_VERSION, path = ":memory:", steeringTimeoutMs?: number) {
  const db = ControlPlaneDb.open(path);
  const local = db.localIdentityContext();
  const principal: HumanPrincipal = { kind: "human", actorId: local.userId, ...local };
  db.registerRunner({ runnerId: "r", hostname: "h", os: "linux", version: "1",
    agents: [{ id: "a", name: "Claude", available: true, driver: "claude-code", command: "claude", args: [], env: {}, context: { kind: "native" },
      capabilities: { models: [], effortLevels: [], permissionModes: [], slashCommands: [], supportsSteering: true } as unknown as AgentCapabilities }],
    workspaces: [{ id: "ws", name: "Repo", path: "/repo" }] }, 500, protocolVersion);
  const create = (id: string, extra: Partial<Parameters<ControlPlaneDb["createSession"]>[0]> = {}) => {
    db.createSession({ id, runnerId: "r", workspaceId: "ws", agentId: "a", title: id, useWorktree: false,
      driver: "claude-code", config: {}, now: 1000, ...extra });
    db.raw().prepare("UPDATE sessions SET status='idle' WHERE id=?").run(id);
  };
  const automated = (id: string, record: "origin" | "command" = "origin") => {
    create(id);
    db.raw().exec("PRAGMA foreign_keys=OFF");
    if (record === "origin") {
      db.raw().prepare(`INSERT INTO automation_session_origins (session_id,automation_id,execution_id,created_at) VALUES (?,'auto','x',1)`).run(id);
    } else {
      db.raw().prepare(`INSERT INTO automation_commands (command_id,execution_id,ordinal,runner_id,session_id,kind,payload_json,
        payload_sha256,state,created_at,updated_at) VALUES (?,'x',0,'r',?,'start_session','{}','d','completed',1,1)`).run(`c-${id}`, id);
    }
    db.raw().exec("PRAGMA foreign_keys=ON");
  };
  const sent: Frame[] = [];
  const hub = new Hub(db);
  const socket = { send: (data: string) => { sent.push(JSON.parse(data) as Frame); } };
  hub.attachRunner("r", socket, protocolVersion);
  const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} }, undefined, steeringTimeoutMs);
  /** The frames a dashboard signed in as `viewer` receives. */
  const dashboard = (viewer: AuthPrincipal) => {
    const frames: Array<Frame & { sessions?: SessionView[] }> = [];
    hub.addUiClient({ send: (data) => frames.push(JSON.parse(data) as Frame) },
      { deviceId: null, close: () => {}, principal: viewer });
    return { frames, shown: (id: string) => frames.filter((frame) => frame.type === "session_upsert" && frame.session?.id === id)
      .at(-1)?.session?.promptSuggestion };
  };
  return { db, hub, svc, sent, socket, principal, local, create, automated, dashboard };
}

test("Prompt Suggestions defaults on, including for an older database, and persists an explicit choice (#5536)", () => {
  const root = mkdtempSync(join(tmpdir(), "prompt-suggestion-settings-"));
  const path = join(root, "db.sqlite");
  try {
    let db = ControlPlaneDb.open(path);
    const user = db.localIdentityContext().userId;
    assert.equal(db.promptSuggestionsEnabled(user), true);
    db.close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE prompt_suggestion_settings; DROP TABLE session_person_messages; DROP INDEX idx_automation_commands_session");
    old.close();
    db = ControlPlaneDb.open(path);
    assert.equal(db.promptSuggestionsEnabled(user), true);
    assert.equal(db.promptSuggestionsEnabled(undefined), true);
    db.setPromptSuggestionsEnabled(user, false); db.close();
    db = ControlPlaneDb.open(path);
    assert.equal(db.promptSuggestionsEnabled(user), false);
    db.setPromptSuggestionsEnabled(user, true);
    assert.equal(db.promptSuggestionsEnabled(user), true);
    assert.throws(() => db.setPromptSuggestionsEnabled(user, "yes" as never), /invalid/);
    db.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("every signed-in member reads and saves their own setting through the API's authorization gates", async () => {
  const h = harness();
  let principal: AuthPrincipal | null = null;
  const app = Fastify();
  // The two gates every request passes before its handler, in the order the server applies them.
  app.addHook("onRequest", async (request, reply) => {
    const route = request.routeOptions.url!;
    const error = mutationAuthorizationError(request.method, route, principal) ??
      (principal?.kind === "human" ? humanGlobalResourceAuthorizationError(request.method, route, principal) : null);
    if (error) return reply.code(403).send({ error });
  });
  registerPromptSuggestionSettingsRoutes(app, h.db, h.hub, () => principal);
  const url = "/api/prompt-suggestion-settings";
  try {
    for (const role of ["viewer", "operator", "admin", "owner"] as const) {
      for (const organizationId of [h.local.organizationId, "org_shared"]) {
        const userId = `usr_${role}_${organizationId}`;
        h.db.createIdentityMember({ userId, displayName: role, organizationId: h.local.organizationId, role, now: 2 });
        principal = { ...h.principal, actorId: userId, userId, organizationId, role, localBootstrap: false };
        const saved = await app.inject({ method: "PUT", url, payload: { enabled: false } });
        assert.equal(saved.statusCode, 200, `${role} in ${organizationId} saves: ${saved.body}`);
        assert.deepEqual((await app.inject({ method: "GET", url })).json(), { enabled: false }, `${role} in ${organizationId} reads`);
      }
    }
    assert.equal(h.db.promptSuggestionsEnabled(h.local.userId), true, "nobody else's choice changed");
    principal = null;
    assert.equal((await app.inject({ method: "PUT", url, payload: { enabled: false } })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 403);
  } finally { await app.close(); h.db.close(); }
});

test("only a signed-in person reads and saves the setting, and a save reaches their sessions", async () => {
  const h = harness();
  let principal: AuthPrincipal | null = { ...h.principal, role: "viewer" };
  const synced: string[] = [];
  const app = Fastify();
  registerPromptSuggestionSettingsRoutes(app, h.db, { syncPromptSuggestions: (id: string) => synced.push(id) } as unknown as Hub, () => principal);
  const url = "/api/prompt-suggestion-settings";
  try {
    const read = await app.inject({ method: "GET", url });
    assert.deepEqual(read.json(), { enabled: true });
    assert.match(read.headers["cache-control"] as string, /private, no-store/);
    for (const enabled of [false, true, false]) {
      const response = await app.inject({ method: "PUT", url, payload: { enabled } });
      assert.equal(response.statusCode, 200); assert.deepEqual(response.json(), { enabled });
      assert.deepEqual((await app.inject({ method: "GET", url })).json(), { enabled });
    }
    assert.deepEqual(synced, Array(3).fill(h.local.userId));
    for (const payload of [{ enabled: "true" }, { enabled: 1 }, { enabled: true, extra: true }, [], {}, { enabled: null }]) {
      assert.equal((await app.inject({ method: "PUT", url, payload })).statusCode, 400);
    }
    const agent = { kind: "agent", actorId: "s", sessionId: "s", controllingUserId: h.local.userId } as unknown as AgentPrincipal;
    for (const other of [null, agent]) {
      principal = other;
      assert.equal((await app.inject({ method: "GET", url })).statusCode, 403);
      assert.equal((await app.inject({ method: "PUT", url, payload: { enabled: true } })).statusCode, 403);
    }
    assert.equal(h.db.promptSuggestionsEnabled(h.local.userId), false);
    assert.equal(synced.length, 3);
  } finally { await app.close(); h.db.close(); }
});

test("the runner learns which sessions may suggest: every kind, on launch, prompt, durable command, save, fork and reconnect", () => {
  const h = harness();
  const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
  h.create("ordinary");
  h.create("campaign", { role: "orchestrator", orchestratorPolicy: policy });
  h.create("orchestrator", { role: "orchestrator" });
  h.create("child", { parentSessionId: "ordinary" });
  h.create("campaign-child", { parentSessionId: "campaign" });
  h.create("review", { reviewRequesterSessionId: "ordinary" });
  h.db.reviewSessions.record({ reviewSessionId: "review", requesterSessionId: "ordinary", runnerId: "r",
    pullRequest: { repository: "fixture/repository", number: 1 }, headSha: "a".repeat(40), reviewer: "codex" }, 10);
  h.create("side"); h.db.recordSideChat("ordinary", "side", 5);
  const thread = h.db.assistantThreads.reserve(h.principal, "claude-code", null, 1);
  h.create("assistant", { role: "assistant", assistantThreadId: thread });
  h.automated("automation"); h.automated("automation-before-origins", "command");
  const expected: Record<string, boolean> = { ordinary: true, campaign: true, orchestrator: true, child: false, "campaign-child": false,
    review: false, side: false, assistant: false, automation: false, "automation-before-origins": false };
  const off = Object.fromEntries(Object.keys(expected).map((id) => [id, false]));
  const launched = () => Object.fromEntries(Object.keys(expected).map((sessionId) => {
    h.hub.sendToRunner("r", { type: "start_session", spec: { sessionId, workspaceId: "ws", workspacePath: "/repo", agentId: "a",
      command: "claude", args: [], env: {}, useWorktree: false } });
    return [sessionId, h.sent.at(-1)!.spec!.promptSuggestions];
  }));
  const synced = () => Object.fromEntries(h.sent.filter((m) => m.type === "set_session_prompt_suggestions").map((m) => [m.sessionId, m.enabled]));
  try {
    assert.deepEqual(launched(), expected, "a person who never chose has them on");
    // A campaign's own status is not consulted: only the kind of session is.
    h.db.raw().prepare("UPDATE sessions SET status='stopped' WHERE id='campaign-child'").run();
    assert.equal(h.db.sessionPromptSuggestions("campaign"), true);

    const command = { type: "prompt_session" as const, sessionId: "ordinary", text: "continue" };
    h.hub.sendToRunner("r", command);
    assert.equal(h.sent.at(-1)!.promptSuggestions, true);
    h.db.setPromptSuggestionsEnabled(h.local.userId, false);
    const durable = { type: "durable_session_command" as const, requestId: "q", commandId: "c", executionId: "e", expiresAt: 1000,
      payloadDigest: "pinned", command };
    h.hub.sendToRunner("r", durable);
    assert.equal(h.sent.at(-1)!.promptSuggestions, false, "a false is sent, never left out");
    assert.deepEqual(h.sent.at(-1)!.command, command, "outside the pinned command");
    assert.ok(!("promptSuggestions" in durable) && !("promptSuggestions" in command));
    assert.deepEqual(launched(), off);

    h.sent.length = 0;
    h.hub.syncPromptSuggestions(h.local.userId);
    assert.deepEqual(synced(), off);
    h.db.setPromptSuggestionsEnabled(h.local.userId, true);
    h.sent.length = 0;
    h.hub.syncPromptSuggestions(h.local.userId);
    assert.deepEqual(synced(), expected);
    h.sent.length = 0;
    h.hub.syncPromptSuggestions("usr_someone_else");
    assert.deepEqual(h.sent, [], "nobody else's sessions change");

    h.hub.syncProjectMemory(undefined, "r");
    assert.deepEqual(synced(), expected, "a reconnect restores every retained session's value");
    h.sent.length = 0;
    h.hub.sendToRunner("r", { type: "fork_session", sourceSessionId: "automation" } as Parameters<Hub["sendToRunner"]>[1]);
    assert.deepEqual(synced(), { automation: false }, "a fork copies its source's current value");
  } finally { h.db.close(); }
});

test("an automation's session starts qualifying with the first message a person writes, before that message is delivered", async () => {
  const h = harness();
  h.automated("automation"); h.automated("refused"); h.automated("steered");
  const carried = () => h.sent.filter((m) => m.type === "prompt_session" || m.type === "durable_session_command").map((m) => m.promptSuggestions);
  try {
    // An automation's or another agent's prompt, and the Assistant writing for its owner, are not a person writing.
    assert.ok(h.svc.prompt("automation", "Scheduled work").ok);
    assert.ok(h.svc.promptFromUser(h.principal.userId, "automation", "The Assistant's words").ok);
    assert.deepEqual(new Set(carried()), new Set([false]));
    assert.equal(h.db.sessionPromptSuggestions("automation"), false);

    h.sent.length = 0;
    assert.ok((await h.svc.promptFromHuman(h.principal, "automation", "Now look at this")).ok);
    assert.deepEqual(carried(), [true], "the message that makes it eligible already carries it");
    assert.equal(h.db.sessionPromptSuggestions("automation"), true);

    const prompt = h.svc.prompt.bind(h.svc);
    h.svc.prompt = () => ({ ok: false, error: "refused", status: 409 });
    assert.equal((await h.svc.promptFromHuman(h.principal, "refused", "Hello")).ok, false);
    assert.equal(h.db.sessionPromptSuggestions("refused"), false, "a refused message was never written");
    assert.equal((await h.svc.promptFromHuman(h.principal, "automation", "More")).ok, false);
    assert.equal(h.db.sessionPromptSuggestions("automation"), true, "a later refusal does not take back an earlier message");
    h.svc.prompt = () => { throw new Error("storage failed"); };
    await assert.rejects(h.svc.promptFromHuman(h.principal, "refused", "Hello"), /storage failed/);
    assert.equal(h.db.sessionPromptSuggestions("refused"), false);
    h.svc.prompt = prompt;

    h.db.setPromptSuggestionsEnabled(h.local.userId, false);
    assert.equal(h.db.sessionPromptSuggestions("automation"), false, "the setting still governs it");
    assert.equal(h.db.recordPersonMessage("missing", 1), false);
  } finally { h.db.close(); }
});

test("a steer or a provider command from a person qualifies an automation's session before it is delivered, and a rejected steer does not", async () => {
  const h = harness();
  const frames = () => h.sent.filter((m) => m.type !== "set_session_project_memory").map((m) => m.type === "set_session_prompt_suggestions" ? `${m.type}:${m.enabled}` : m.type);
  const steerable = (id: string) => {
    h.automated(id);
    h.db.raw().prepare("UPDATE sessions SET status='running' WHERE id=?").run(id);
    h.hub.setSessionQueue(id, [], false, "turn-1");
    h.sent.length = 0;
  };
  const steer = (id: string, submissionId: string, extra: Partial<SteerRequest> = { text: "Look here first" }) =>
    h.svc.steerFromHuman(id, { submissionId, turnId: "turn-1", ...extra } as SteerRequest);
  const answer = (submissionId: string, disposition: SteerDisposition) => {
    const frame = h.sent.find((m) => m.type === "steer_session" && m.submissionId === submissionId);
    assert.ok(frame, `${submissionId} reached the runner`);
    assert.ok(h.svc.onSteerSessionResult("r", { type: "steer_session_result", requestId: frame.requestId!, submissionId,
      sessionId: frame.sessionId!, turnId: "turn-1", disposition, reason: disposition === "accepted" ? "accepted" : "stale_turn" }));
  };
  const on = "set_session_prompt_suggestions:true", off = "set_session_prompt_suggestions:false";
  try {
    steerable("steered");
    const accepted = steer("steered", "one");
    assert.deepEqual(frames(), [on, "steer_session"], "the runner knows before the steer arrives");
    answer("one", "accepted");
    assert.ok((await accepted).ok);
    assert.equal(h.db.sessionPromptSuggestions("steered"), true);
    const later = steer("steered", "two");
    answer("two", "rejected");
    await later;
    assert.deepEqual(frames(), [on, "steer_session", on, "steer_session"], "each steer follows the current value");
    assert.equal(h.db.sessionPromptSuggestions("steered"), true, "a later rejection does not take back an earlier message");

    steerable("rejected");
    const rejected = steer("rejected", "three");
    answer("three", "rejected");
    assert.equal((await rejected).data?.state, "rejected");
    assert.deepEqual(frames(), [on, "steer_session", off]);
    assert.equal(h.db.sessionPromptSuggestions("rejected"), false);
    assert.equal((await h.svc.steerFromHuman("rejected", { submissionId: "four", turnId: "another", text: "Hi" })).ok, false);
    assert.equal(h.db.sessionPromptSuggestions("rejected"), false, "nor does one the server refuses");

    // Two first messages at once: a rejection must not undo the one that got through, in either order.
    for (const [id, first, second] of [["both-a", "rejected", "accepted"], ["both-b", "accepted", "rejected"]] as const) {
      steerable(id);
      const both = [steer(id, `${id}-1`), steer(id, `${id}-2`)];
      answer(`${id}-1`, first); answer(`${id}-2`, second);
      await Promise.all(both);
      assert.equal(h.db.sessionPromptSuggestions(id), true, id);
    }
    steerable("both-rejected");
    const both = [steer("both-rejected", "r1"), steer("both-rejected", "r2")];
    answer("r1", "rejected"); answer("r2", "rejected");
    await Promise.all(both);
    assert.equal(h.db.sessionPromptSuggestions("both-rejected"), false);

    // Sending an automation's queued message early writes nothing new.
    steerable("promoted");
    h.hub.setSessionQueue("promoted", [{ id: "q", text: "Scheduled work" }], false, "turn-1");
    const promoted = steer("promoted", "five", { promotePromptId: "q" });
    answer("five", "accepted");
    assert.ok((await promoted).ok);
    assert.equal(h.db.sessionPromptSuggestions("promoted"), false);

    h.automated("command"); h.automated("unknown-command");
    for (const id of ["command", "unknown-command"]) {
      h.db.raw().prepare("UPDATE sessions SET agent_capabilities=? WHERE id=?").run(JSON.stringify({ slashCommands: [{ name: "compact",
        description: "", source: "builtin", invocation: { id: "cmd", catalogRevision: "rev", executionMode: "passthrough" } }] }), id);
    }
    h.sent.length = 0;
    const command = (id: string, providerCommandId: string) =>
      h.svc.invokeSessionCommandFromHuman(id, { submissionId: "six", providerCommandId, catalogRevision: "rev", argumentText: "" });
    const invoked = command("command", "cmd");
    assert.ok(invoked.ok, invoked.error ?? "invoked");
    assert.deepEqual(frames(), [on, "invoke_session_command"]);
    assert.equal(h.db.sessionPromptSuggestions("command"), true);
    assert.equal(command("unknown-command", "missing").ok, false);
    assert.equal(h.db.sessionPromptSuggestions("unknown-command"), false);
  } finally { h.db.close(); }
});

test("a steer whose outcome arrives late settles whether its session qualifies", async () => {
  const h = harness(PROTOCOL_VERSION, ":memory:", 5);
  const late = (id: string, submissionId: string, disposition: SteerDisposition) => {
    const frame = h.sent.find((m) => m.type === "steer_session" && m.submissionId === submissionId)!;
    h.sent.length = 0;
    assert.ok(h.svc.onSteerSessionResult("r", { type: "steer_session_result", requestId: frame.requestId!, submissionId,
      sessionId: id, turnId: "turn-1", disposition, reason: disposition === "accepted" ? "accepted" : "stale_turn" }));
    return h.sent.filter((m) => m.type === "set_session_prompt_suggestions" && m.sessionId === id).map((m) => m.enabled);
  };
  const timedOut = async (id: string, submissionId: string) => {
    const result = await h.svc.steerFromHuman(id, { submissionId, turnId: "turn-1", text: "Look here first" });
    assert.equal(result.data?.state, "uncertain");
    assert.equal(h.db.sessionPromptSuggestions(id), true, "it may have arrived");
  };
  const steerable = (id: string) => {
    h.automated(id);
    h.db.raw().prepare("UPDATE sessions SET status='running' WHERE id=?").run(id);
    h.hub.setSessionQueue(id, [], false, "turn-1");
  };
  try {
    steerable("rejected"); await timedOut("rejected", "a");
    assert.deepEqual(late("rejected", "a", "rejected"), [false], "the runner is told");
    assert.equal(h.db.sessionPromptSuggestions("rejected"), false);

    steerable("accepted"); await timedOut("accepted", "b");
    assert.deepEqual(late("accepted", "b", "accepted"), []);
    assert.equal(h.db.sessionPromptSuggestions("accepted"), true);

    // Another message a person sent meanwhile keeps the session qualified.
    steerable("compacted"); await timedOut("compacted", "g");
    h.db.raw().prepare("UPDATE session_steering_attempts SET compacted_at=1 WHERE session_id='compacted'").run();
    assert.deepEqual(late("compacted", "g", "rejected"), [false], "its record is final, but the runner's answer still counts");
    assert.equal(h.db.sessionPromptSuggestions("compacted"), false);

    steerable("prompted"); await timedOut("prompted", "c");
    const steered = h.sent.find((m) => m.submissionId === "c")!;
    assert.ok((await h.svc.promptFromHuman(h.principal, "prompted", "And this")).ok);
    h.sent.push(steered);
    assert.deepEqual(late("prompted", "c", "rejected"), []);
    assert.equal(h.db.sessionPromptSuggestions("prompted"), true);
    steerable("two-steers"); await timedOut("two-steers", "d"); await timedOut("two-steers", "e");
    const second = h.sent.find((m) => m.submissionId === "e")!;
    assert.deepEqual(late("two-steers", "d", "rejected"), []);
    assert.equal(h.db.sessionPromptSuggestions("two-steers"), true, "the other one may have arrived");
    h.sent.push(second);
    assert.deepEqual(late("two-steers", "e", "rejected"), [false]);
    assert.equal(h.db.sessionPromptSuggestions("two-steers"), false);

    // An agent's steer is nobody's message, whatever becomes of it.
    steerable("agent");
    await h.svc.steer("agent", { submissionId: "f", turnId: "turn-1", text: "From an agent" });
    assert.deepEqual(late("agent", "f", "accepted"), []);
    assert.equal(h.db.sessionPromptSuggestions("agent"), false);
  } finally { h.db.close(); }
});

test("a provider command that waited for its runner arrives after the value it changed, and one never run does not count", async () => {
  const h = harness();
  const invocable = (id: string) => {
    h.automated(id);
    h.db.raw().prepare("UPDATE sessions SET agent_capabilities=? WHERE id=?").run(JSON.stringify({ slashCommands: [{ name: "compact",
      description: "", source: "builtin", invocation: { id: "cmd", catalogRevision: "rev", executionMode: "passthrough" } }] }), id);
  };
  const invoke = (id: string) => {
    const result = h.svc.invokeSessionCommandFromHuman(id, { submissionId: `${id}-1`, providerCommandId: "cmd", catalogRevision: "rev", argumentText: "" });
    assert.ok(result.ok, result.error ?? "invoked");
    return result.data!;
  };
  const receive = (id: string, state: "accepted" | "queued" | "started" | "completed" | "rejected", revision: number, userEventSeq?: number) => {
    const { invocationId, submissionId } = h.db.getSessionCommandInvocationBySubmission(id, `${id}-1`)!;
    assert.ok(h.svc.onSessionCommandInvocationReceipt("r", { type: "session_command_invocation_update", invocationId, submissionId,
      sessionId: id, state, revision, ...(userEventSeq === undefined ? {} : { userEventSeq }) }));
  };
  const values = (id: string) => h.sent.filter((m) => m.type === "set_session_prompt_suggestions" && m.sessionId === id).map((m) => m.enabled);
  try {
    for (const id of ["offline", "refused", "expired", "done", "interrupted", "late-evidence", "late-update", "expired-queued", "expired-run"]) invocable(id);
    const { socket } = h;
    h.hub.detachRunner("r", socket);
    invoke("offline");
    h.sent.length = 0;
    h.hub.attachRunner("r", socket, PROTOCOL_VERSION);
    // A reconnect replays waiting commands before it replays any setting.
    assert.ok(h.svc.recoverPendingSessionCommands("r") > 0);
    assert.deepEqual(h.sent.filter((m) => m.sessionId === "offline").map((m) => [m.type, m.enabled]),
      [["set_session_prompt_suggestions", true], ["invoke_session_command", undefined]]);

    invoke("refused");
    receive("refused", "accepted", 1);
    assert.equal(h.db.sessionPromptSuggestions("refused"), true);
    h.sent.length = 0;
    receive("refused", "rejected", 2);
    assert.deepEqual(values("refused"), [false]);
    assert.equal(h.db.sessionPromptSuggestions("refused"), false);

    invoke("done");
    receive("done", "completed", 1);
    assert.deepEqual(h.db.raw().prepare("SELECT source FROM session_person_messages WHERE session_id='done'").all().map((row) => row.source), [""],
      "one row is kept, however many messages follow");
    h.db.pruneSessionCommandInvocations(Number.MAX_SAFE_INTEGER);
    h.svc.maintainSessionCommands();
    assert.equal(h.db.sessionPromptSuggestions("done"), true, "a finished command's own record can go");

    // Interrupted after it entered the transcript: rejected in name, but the person did write it.
    invoke("interrupted");
    receive("interrupted", "started", 1, 7);
    receive("interrupted", "rejected", 2, 7);
    assert.equal(h.db.getSessionCommandInvocationBySubmission("interrupted", "interrupted-1")!.state, "rejected");
    assert.equal(h.db.sessionPromptSuggestions("interrupted"), true);

    // After a reconnect the rejection can be read before the transcript that shows the command ran.
    const appears = (id: string) => h.svc.onSessionEvent(id, { kind: "user_message", text: "/compact", final: true, commandInvocation: {
      invocationId: h.db.getSessionCommandInvocationBySubmission(id, `${id}-1`)!.invocationId, submissionId: `${id}-1`,
      providerCommandId: "cmd", catalogRevision: "rev", commandName: "compact", executionMode: "passthrough" } }, 1);
    invoke("late-evidence");
    receive("late-evidence", "rejected", 1);
    assert.equal(h.db.sessionPromptSuggestions("late-evidence"), false);
    h.sent.length = 0;
    appears("late-evidence");
    assert.deepEqual(values("late-evidence"), [true]);
    assert.equal(h.db.sessionPromptSuggestions("late-evidence"), true);
    invoke("late-update");
    receive("late-update", "rejected", 1);
    assert.equal(h.db.sessionPromptSuggestions("late-update"), false);
    h.sent.length = 0;
    receive("late-update", "rejected", 1, 4);
    assert.deepEqual([values("late-update"), h.db.sessionPromptSuggestions("late-update")], [[true], true]);

    // Expired here while it waited there: its record stays uncertain, and the runner's answer still counts.
    for (const id of ["expired-queued", "expired-run"]) {
      invoke(id);
      receive(id, "queued", 1);
      h.db.raw().prepare("UPDATE session_command_invocations SET expires_at=1 WHERE session_id=?").run(id);
      h.svc.maintainSessionCommands();
      assert.equal(h.db.getSessionCommandInvocationBySubmission(id, `${id}-1`)!.state, "uncertain");
      assert.equal(h.db.sessionPromptSuggestions(id), true, "it may have run");
    }
    h.sent.length = 0;
    receive("expired-queued", "rejected", 2);
    receive("expired-run", "rejected", 2, 9);
    assert.deepEqual([values("expired-queued"), h.db.sessionPromptSuggestions("expired-queued")], [[false], false]);
    assert.deepEqual([values("expired-run"), h.db.sessionPromptSuggestions("expired-run")], [[], true], "it ran");
    h.sent.length = 0;
    appears("expired-queued");
    assert.deepEqual([values("expired-queued"), h.db.sessionPromptSuggestions("expired-queued")], [[true], true], "it ran after all");

    h.hub.detachRunner("r", socket);
    invoke("expired");
    h.db.raw().prepare("UPDATE session_command_invocations SET expires_at=1 WHERE session_id='expired' AND state='pending'").run();
    h.svc.maintainSessionCommands();
    assert.equal(h.db.getSessionCommandInvocationBySubmission("expired", "expired-1")!.state, "rejected");
    assert.equal(h.db.sessionPromptSuggestions("expired"), false, "it never left");
    h.db.pruneSessionCommandInvocations(Number.MAX_SAFE_INTEGER);
    assert.equal(h.db.getSessionCommandInvocationBySubmission("expired", "expired-1"), null);
    assert.equal(h.db.sessionPromptSuggestions("expired"), false, "nor does it count once its record is pruned");
  } finally { h.db.close(); }
});

test("a rejection stored just before a restart still counts after it", async () => {
  const root = mkdtempSync(join(tmpdir(), "prompt-suggestion-restart-"));
  const path = join(root, "db.sqlite");
  const h = harness(PROTOCOL_VERSION, path, 5);
  h.automated("steer"); h.automated("command"); h.automated("written");
  h.db.raw().prepare("UPDATE sessions SET status='running' WHERE id='steer'").run();
  h.hub.setSessionQueue("steer", [], false, "turn-1");
  h.db.raw().prepare("UPDATE sessions SET agent_capabilities=? WHERE id IN ('command','written')").run(JSON.stringify({ slashCommands: [{ name: "compact",
    description: "", source: "builtin", invocation: { id: "cmd", catalogRevision: "rev", executionMode: "passthrough" } }] }));
  let db = h.db;
  try {
    assert.equal((await h.svc.steerFromHuman("steer", { submissionId: "one", turnId: "turn-1", text: "Look here" })).data?.state, "uncertain");
    const { requestId } = h.sent.find((m) => m.type === "steer_session")!;
    h.hub.detachRunner("r", h.socket);
    for (const id of ["command", "written"]) {
      assert.ok(h.svc.invokeSessionCommandFromHuman(id, { submissionId: "two", providerCommandId: "cmd", catalogRevision: "rev", argumentText: "" }).ok);
    }
    h.db.raw().prepare("UPDATE session_command_invocations SET state='pending',expires_at=1").run();
    // The process ends right after each outcome is stored, before anything else reads it.
    db.recordSteeringResult("r", { type: "steer_session_result", requestId: requestId!, submissionId: "one", sessionId: "steer",
      turnId: "turn-1", disposition: "rejected", reason: "stale_turn" }, 5);
    db.expireSessionCommandInvocations(5);
    db.raw().prepare("UPDATE session_command_invocations SET user_event_seq=3 WHERE session_id='written'").run();
    db.close();
    db = ControlPlaneDb.open(path);
    const sent: Frame[] = [];
    const hub = new Hub(db);
    new SessionsService(db, hub, { info() {}, warn() {}, error() {} });
    hub.attachRunner("r", { send: (data) => sent.push(JSON.parse(data) as Frame) }, PROTOCOL_VERSION);
    hub.syncProjectMemory(undefined, "r");
    assert.deepEqual(Object.fromEntries(sent.filter((m) => m.type === "set_session_prompt_suggestions").map((m) => [m.sessionId, m.enabled])),
      { steer: false, command: false, written: true });
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a side chat's own launch says it offers no suggestions, before its relationship is recorded", () => {
  for (const protocolVersion of [PROTOCOL_VERSION, SUPPORTED - 1]) {
    const h = harness(protocolVersion);
    h.create("parent");
    try {
      h.sent.length = 0;
      const side = h.svc.createSideChat("parent");
      assert.ok(side.ok, side.error ?? "side chat");
      const launches = h.sent.filter((m) => m.type === "start_session");
      assert.deepEqual(launches.map((m) => [m.spec!.sessionId, m.spec!.promptSuggestions]),
        [[side.data!.session.id, protocolVersion < SUPPORTED ? undefined : false]]);
      if (protocolVersion < SUPPORTED) assert.ok(!("promptSuggestions" in launches[0]!.spec!), "an older runner is sent nothing new");
      assert.equal(h.db.sessionPromptSuggestions(side.data!.session.id), false);
    } finally { h.db.close(); }
  }
});

test("a runner older than prompt suggestions receives nothing new", () => {
  const h = harness(SUPPORTED - 1);
  h.create("s");
  try {
    h.hub.sendToRunner("r", { type: "start_session", spec: { sessionId: "s", workspaceId: "ws", workspacePath: "/repo", agentId: "a",
      command: "claude", args: [], env: {}, useWorktree: false } });
    h.hub.sendToRunner("r", { type: "prompt_session", sessionId: "s", text: "continue" });
    h.hub.syncPromptSuggestions(h.local.userId); h.hub.syncProjectMemory(undefined, "r");
    assert.ok(!("promptSuggestions" in h.sent[0]!.spec!)); assert.ok(!("promptSuggestions" in h.sent[1]!));
    assert.equal(h.sent.filter((m) => m.type === "set_session_prompt_suggestions").length, 0);
  } finally { h.db.close(); }
});

test("a suggestion reaches dashboards only while its session is idle with nothing waiting", () => {
  const h = harness();
  h.create("s");
  const ui = h.dashboard(h.principal);
  const suggestion = { id: "turn-1", text: "Run the tests" };
  const set = (column: string, value: string | null) => h.db.raw().prepare(`UPDATE sessions SET ${column}=? WHERE id='s'`).run(value);
  const visible = () => { h.hub.sessionChangedById("s"); return ui.shown("s"); };
  try {
    assert.equal(h.svc.onPromptSuggestion("r", "s", { id: "turn-1", text: "  Run the tests " }), true);
    assert.deepEqual(ui.shown("s"), suggestion, "sent at once, normalized again");
    assert.deepEqual((h.dashboard(h.principal).frames[0] as { sessions?: SessionView[] }).sessions
      ?.find((session) => session.id === "s")?.promptSuggestion, suggestion, "a dashboard that connects later gets it in its snapshot");
    // Each state the runner withdraws it for is already hidden before the runner answers.
    for (const status of ["running", "awaiting_approval", "stopped", "failed", "completed"]) {
      set("status", status);
      assert.equal(visible(), undefined, status);
    }
    set("status", "idle");
    assert.deepEqual(visible(), suggestion);
    h.hub.setSessionQueue("s", [{ id: "q", text: "Queued" }]);
    assert.equal(ui.shown("s"), undefined, "a queued message");
    h.hub.setSessionQueue("s", []);
    assert.deepEqual(ui.shown("s"), suggestion);
    const base = h.db.getSession("s")!;
    assert.deepEqual(h.hub.withPromptSuggestion(base).promptSuggestion, suggestion);
    const waiting = ["pending", "sent", "accepted", "queued", "started"].map((state) => ({ pendingPrompts: [{ state }] }));
    for (const change of [{ pendingApproval: { requestId: "p" } }, ...waiting, { archived: true }, { projection: "summary" },
      { runnerId: "another-runner" }]) {
      assert.equal(h.hub.withPromptSuggestion({ ...base, ...change } as unknown as SessionView).promptSuggestion, undefined, JSON.stringify(change));
    }
    h.db.setPromptSuggestionsEnabled(h.local.userId, false); h.hub.syncPromptSuggestions(h.local.userId);
    assert.equal(ui.shown("s"), undefined, "turning the setting off withdraws it at once");
    h.db.setPromptSuggestionsEnabled(h.local.userId, true); h.hub.syncPromptSuggestions(h.local.userId);

    assert.equal(h.svc.onPromptSuggestion("r", "s", null), true);
    assert.equal(ui.shown("s"), undefined, "the runner withdrew it");
    for (const value of [undefined, "text", {}, { id: "t" }, { id: "", text: "x" }, { id: 4, text: "x" }, { id: "t", text: "two\nlines" },
      { id: "t", text: "x".repeat(241) }, { id: "t".repeat(257), text: "x" }]) {
      h.svc.onPromptSuggestion("r", "s", suggestion);
      h.svc.onPromptSuggestion("r", "s", value);
      assert.equal(ui.shown("s"), undefined, `malformed reads as none: ${JSON.stringify(value)}`);
    }
    assert.equal(h.svc.onPromptSuggestion("other", "s", suggestion), false, "only the owning runner may suggest");
    assert.equal(h.svc.onPromptSuggestion("r", "missing", suggestion), false);
    assert.equal(visible(), undefined);
  } finally { h.db.close(); }
});

test("an earlier prompt that failed or whose delivery is uncertain keeps its card and does not hide a later suggestion", () => {
  const h = harness();
  h.create("s");
  const ui = h.dashboard(h.principal);
  const suggestion = { id: "turn-2", text: "Run the tests" };
  try {
    h.db.raw().prepare(`INSERT INTO session_prompt_commands (command_id,session_id,runner_id,payload_json,payload_sha256,state,
      expires_at,created_at,updated_at) VALUES (?,'s','r',?,'d',?,9999,1,1)`)
      .run("old", JSON.stringify({ type: "prompt_session", sessionId: "s", text: "An earlier message" }), "failed");
    h.svc.onPromptSuggestion("r", "s", suggestion);
    for (const state of ["failed", "uncertain"]) {
      h.db.raw().prepare("UPDATE session_prompt_commands SET state=?").run(state);
      h.hub.sessionChangedById("s");
      assert.deepEqual(ui.shown("s"), suggestion, state);
      const view = h.hub.withPromptSuggestion(h.db.getSession("s")!);
      assert.deepEqual([view.promptSuggestion, view.pendingPrompts?.map((prompt) => prompt.state)], [suggestion, [state]]);
    }
    h.db.raw().prepare("UPDATE session_prompt_commands SET state='queued'").run();
    h.hub.sessionChangedById("s");
    assert.equal(ui.shown("s"), undefined, "one still on its way does");
  } finally { h.db.close(); }
});

test("a runner disconnect or a fresh registration drops its suggestions until it offers them again", () => {
  const h = harness();
  h.create("s"); h.create("busy");
  const ui = h.dashboard(h.principal);
  const suggestion = { id: "turn-1", text: "Run the tests" };
  try {
    h.svc.onPromptSuggestion("r", "s", suggestion);
    h.svc.onPromptSuggestion("r", "busy", suggestion);
    h.hub.setSessionQueue("busy", [], true);
    h.hub.clearRunnerQueues("r");
    assert.equal(ui.shown("s"), undefined);
    assert.equal(ui.shown("busy"), undefined);
    h.hub.sessionChangedById("s");
    assert.equal(ui.shown("s"), undefined, "nothing brings it back but the runner");
    h.svc.onPromptSuggestion("r", "s", suggestion);
    assert.deepEqual(ui.shown("s"), suggestion);
    h.hub.sessionRemoved("s");
    assert.equal(h.hub.withPromptSuggestion(h.db.getSession("s")!).promptSuggestion, undefined);
  } finally { h.db.close(); }
});

test("only a person who could send it sees a suggestion; agents, the Assistant and lists never do", async () => {
  const h = harness();
  h.db.createIdentityMember({ userId: "usr_viewer", displayName: "Viewer", organizationId: h.local.organizationId, role: "viewer", now: 2 });
  h.create("s", { scope: { organizationId: h.local.organizationId,
    owner: { kind: "organization", organizationId: h.local.organizationId } } });
  const viewer: HumanPrincipal = { ...h.principal, actorId: "usr_viewer", userId: "usr_viewer", role: "viewer", localBootstrap: false };
  const agent = { kind: "agent", actorId: "s", sessionId: "s", runnerId: "r", organizationId: h.local.organizationId,
    controllingUserId: h.local.userId } as unknown as AgentPrincipal;
  const suggestion = { id: "turn-1", text: "Run the tests" };
  const mine = h.dashboard(h.principal), theirs = h.dashboard(viewer);
  let requester: AuthPrincipal | null = h.principal;
  const app = Fastify();
  registerSessionLookupRoute(app, { db: h.db, requestPrincipal: () => requester,
    withQueue: (session) => h.hub.withPromptSuggestion(h.hub.withQueue(session, true)) });
  try {
    h.svc.onPromptSuggestion("r", "s", suggestion);
    assert.deepEqual(mine.shown("s"), suggestion);
    assert.ok(theirs.frames.some((frame) => frame.type === "session_upsert" || frame.type === "snapshot"), "the viewer does see the session");
    assert.doesNotMatch(JSON.stringify(theirs.frames), /Run the tests/);
    const read = async (as: AuthPrincipal) => {
      requester = as;
      const response = await app.inject({ method: "GET", url: "/api/sessions/lookup/by-id?id=s" });
      assert.equal(response.statusCode, 200);
      return (response.json() as { session: SessionView }).session.promptSuggestion;
    };
    assert.deepEqual(await read(h.principal), suggestion);
    assert.equal(await read(viewer), undefined);
    const view = h.hub.withPromptSuggestion(h.db.getSession("s")!);
    assert.deepEqual(view.promptSuggestion, suggestion);
    assert.equal(withSessionCommandPermissions(h.db, agent, view).promptSuggestion, undefined);
    assert.deepEqual(view.promptSuggestion, suggestion, "the shared view is not changed for one reader");
    // Every reader that is not a dashboard, the Assistant's tools included, goes through these two.
    assert.equal(h.db.getSession("s")!.promptSuggestion, undefined);
    assert.equal(h.hub.withQueue(h.db.getSession("s")!, true).promptSuggestion, undefined);
    assert.doesNotMatch(JSON.stringify(h.db.listSessions({ includeArchived: true })), /Run the tests/);
  } finally { await app.close(); h.db.close(); }
});

test("a suggestion is never written to the database, the transcript or prompt history", () => {
  const root = mkdtempSync(join(tmpdir(), "prompt-suggestion-storage-"));
  const path = join(root, "db.sqlite");
  const h = harness(PROTOCOL_VERSION, path);
  h.create("s");
  const text = "Zebra crossing suggestion marker";
  try {
    h.svc.onPromptSuggestion("r", "s", { id: "turn-1", text });
    h.hub.sessionChangedById("s");
    assert.equal(h.hub.withPromptSuggestion(h.db.getSession("s")!).promptSuggestion?.text, text);
    for (const { name } of h.db.raw().prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>) {
      assert.doesNotMatch(JSON.stringify(h.db.raw().prepare(`SELECT * FROM "${name}"`).all(), (_key, value: unknown) =>
        typeof value === "bigint" ? String(value) : value), /Zebra crossing/, name);
    }
    h.db.close();
    assert.equal(readFileSync(path).includes("Zebra crossing"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
