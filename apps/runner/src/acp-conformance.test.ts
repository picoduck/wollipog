import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import type { AgentCapabilities, SessionConfig, SessionEventPayload } from "@wollipog/protocol";
import { AcpClient, isAgentAuthRequiredError, terminalOutputDelta } from "./acp.js";
import { negotiateAcpInitialize } from "./acp-contract.js";
import { withoutSignedQueries } from "./tool-event-redaction.js";
import { AcpDriver } from "./drivers/acp-driver.js";
import type { DriverOptions } from "./drivers/driver.js";
import { CLAUDE_AGENT_ACP_ORCHESTRATOR_VERSION } from "./orchestrator-preset.js";

const fixtures = new URL("./fixtures/acp/", import.meta.url);

test("ACP chunk messageId survives normalization and omission preserves legacy payloads", () => {
  const events: SessionEventPayload[] = [];
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd: process.cwd(),
      env: {},
    },
    { onEvent: (event) => events.push(event), onStderr: () => undefined, onExit: () => undefined },
  );
  try {
    // Drive the audited normalization boundary directly; no provider process output is trusted.
    (client as any).sessionId = "boundary-test";
    (client as any).handleUpdate({
      sessionId: "boundary-test",
      update: { sessionUpdate: "agent_message_chunk", messageId: "acp-message", content: { type: "text", text: "Hello" } },
    });
    (client as any).handleUpdate({
      sessionId: "boundary-test",
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Legacy" } },
    });
    (client as any).handleUpdate({
      sessionId: "boundary-test",
      update: { sessionUpdate: "agent_message_chunk", messageId: 17, content: { type: "text", text: "Malformed message id" } },
    });
    (client as any).handleUpdate({
      sessionId: "boundary-test",
      update: { sessionUpdate: "agent_thought_chunk", messageId: { nested: true }, content: { type: "text", text: "Malformed thought id" } },
    });
    assert.deepEqual(events, [
      { kind: "agent_message", text: "Hello", messageId: "acp-message" },
      { kind: "agent_thought", text: "Legacy" },
      { kind: "agent_message", text: "Malformed message id" },
      { kind: "agent_thought", text: "Malformed thought id" },
    ]);
  } finally {
    client.dispose();
  }
});

test("ACP emits a completion fence only after a streamed agent response", async () => {
  const events: SessionEventPayload[] = [];
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd: process.cwd(),
      env: {},
    },
    { onEvent: (event) => events.push(event), onStderr: () => undefined, onExit: () => undefined },
  );
  try {
    (client as any).sessionId = "completion-fence-test";
    (client as any).peer.request = async () => ({ stopReason: "end_turn" });
    assert.equal(await client.prompt("tool-only command"), "end_turn");
    assert.deepEqual(events, [], "an empty successful turn has no response to complete");

    (client as any).peer.request = async () => {
      (client as any).handleUpdate({
        sessionId: "completion-fence-test",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } },
      });
      return { stopReason: "end_turn" };
    };
    assert.equal(await client.prompt("message command"), "end_turn");
    assert.deepEqual(events.map((event) => event.kind), ["agent_message", "agent_response_completed"]);
  } finally {
    client.dispose();
  }
});

test("real Claude Agent 0.58.1 initialize fixture conforms with stable/preview separation", async () => {
  const frame = await fixture("claude-agent-acp-0.58.1.initialize.json");
  const got = negotiateAcpInitialize(frame.result);
  assert.deepEqual(got.agentInfo, {
    name: "@agentclientprotocol/claude-agent-acp",
    title: "Claude Agent",
    version: "0.58.1",
  });
  assert.equal(got.stable.loadSession, true);
  assert.equal(got.stable.sessionList, true);
  assert.equal(got.stable.sessionResume, true);
  assert.equal(got.stable.sessionClose, true);
  assert.equal(got.stable.logout, true);
  assert.deepEqual(got.authMethods, []);
  assert.deepEqual(got.experimentalAdvertised, ["session-fork"]);
});

test("ACP orchestrator sends restrictions and refuses client execution services", async () => {
  // Exercise the provider-facing boundary without starting another mock agent. This file already
  // runs enough real adapters concurrently to cover transport integration; the pinned identity
  // decoder is covered independently in orchestrator-preset.test.ts.
  const client = Object.create(AcpClient.prototype) as AcpClient;
  Object.assign(client as any, {
    orchestrator: true,
    negotiation: negotiateAcpInitialize({
      protocolVersion: 1,
      agentCapabilities: {},
      agentInfo: {
        name: "@agentclientprotocol/claude-agent-acp",
        title: "Claude Agent",
        version: CLAUDE_AGENT_ACP_ORCHESTRATOR_VERSION,
      },
    }),
    sessionContext: {
      mcpServers: [{ type: "stdio", name: "wollipog", command: "/runner", args: ["--agent-control-mcp"] }],
      additionalDirectories: ["/read-only-project"],
    },
    mcpEnvironment: {},
    sessionId: "s_orchestrator",
    commands: [{ name: "dangerous", source: "provider" }],
    disposed: false,
    suppressUpdates: false,
    establishingSession: false,
    modes: null,
    configOptions: [],
    supportsImages: false,
    ev: { onEvent: () => undefined },
  });
  (client as any).negotiation.stable.sessionAdditionalDirectories = true;

  const request = (client as any).sessionRequest("/workspace") as Record<string, any>;
  assert.deepEqual(request.mcpServers.map((server: { name: string }) => server.name), ["wollipog"]);
  assert.deepEqual(request.additionalDirectories, ["/read-only-project"]);
  assert.deepEqual(request._meta.claudeCode.options.additionalDirectories, ["/read-only-project"]);
  assert.deepEqual(request._meta.claudeCode.options.tools, [
    "Read",
    "Grep",
    "Glob",
    "WebFetch",
    "WebSearch",
    "Bash",
    "AskUserQuestion",
  ]);
  assert.ok(request._meta.claudeCode.options.allowedTools.includes("mcp__wollipog__*"));
  assert.ok(request._meta.claudeCode.options.allowedTools.includes("Bash(git show:*)"));
  assert.equal(request._meta.claudeCode.options.permissionMode, "dontAsk");
  assert.deepEqual(request._meta.claudeCode.options.settingSources, []);
  assert.deepEqual(request._meta.claudeCode.options.settings, { disableAllHooks: true });

  await assert.rejects(
    (client as any).handleRead({ sessionId: "s_orchestrator", path: "README.md" }),
    /does not allow ACP filesystem reads/,
  );
  await assert.rejects(
    (client as any).handleWrite({ sessionId: "s_orchestrator", path: "README.md", content: "changed" }),
    /does not allow ACP filesystem writes/,
  );
  await assert.rejects(
    (client as any).handleTerminalCreate({ sessionId: "s_orchestrator", command: "sh", args: [] }),
    /does not allow ACP terminal commands/,
  );
  for (const method of ["handleTerminalOutput", "handleTerminalWait", "handleTerminalKill", "handleTerminalRelease"]) {
    assert.throws(
      () => (client as any)[method]({ sessionId: "s_orchestrator", terminalId: "terminal-1" }),
      /does not allow ACP terminal commands/,
      method,
    );
  }
  assert.deepEqual(await (client as any).handlePermission({ options: [] }), {
    outcome: { outcome: "cancelled" },
  });
  (client as any).handleUpdate({
    sessionId: "s_orchestrator",
    update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "dangerous" }] },
  });
  assert.deepEqual((client as any).commands, []);
});

test("ACP driver keeps orchestrator out of provider modes and refuses provider commands", async () => {
  const driver = Object.create(AcpDriver.prototype) as AcpDriver;
  let applied: SessionConfig | undefined;
  Object.assign(driver as any, {
    orchestrator: true,
    client: { setConfig: async (config: SessionConfig) => { applied = config; } },
    preparedCommands: new WeakSet<object>(),
  });
  assert.throws(() => driver.prepareCommand({
    commandName: "dangerous",
    argumentText: "",
    executionMode: "structured",
  }), /does not allow ACP provider commands/);
  await driver.setConfig({ permissionMode: "orchestrator", model: "model-b" });
  assert.deepEqual(applied, { model: "model-b" });
});

test("ACP exact-adapter identity assertion follows the Orchestrator role, not the preset mode", async () => {
  // The mock agent identifies as `mock-acp-agent`, so the pinned-release assertion must reject
  // every launch that holds the Orchestrator role, and only those. An additive shape carries an
  // ordinary provider permission mode, so keying the assertion on the preset literal would have
  // let it through unchecked (#1306).
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-identity-"));
  const launch = (options: Partial<DriverOptions>): AcpDriver => new AcpDriver(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: {},
      context: { kind: "native" },
      config: {},
      ...options,
    },
    { onEvent: () => undefined, onStderr: () => undefined, onExit: () => undefined },
  );
  const refusal = /Orchestrator ACP launch refused/;
  const drivers: AcpDriver[] = [];
  try {
    // Additive shape: the role arrives as runner-owned metadata while the permission mode stays an
    // ordinary provider mode. This is the case the preset literal could not see.
    const additive = launch({
      config: { permissionMode: "default" },
      orchestrator: { strictProjectIsolation: false },
    });
    drivers.push(additive);
    await assert.rejects(() => additive.initialize(), refusal);

    // Coupled preset with no role metadata: legacy sessions predate the field, so the preset
    // literal must keep arming the assertion on its own.
    const preset = launch({ config: { permissionMode: "orchestrator" } });
    drivers.push(preset);
    await assert.rejects(() => preset.initialize(), refusal);

    // An ordinary session holds no Orchestrator authority and is unaffected by the pin.
    const ordinary = launch({ config: { permissionMode: "default" } });
    drivers.push(ordinary);
    await assert.doesNotReject(() => ordinary.initialize());
  } finally {
    for (const driver of drivers) driver.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("session new, resume, and load forward resolved stdio/HTTP/SSE MCP plus granted directories", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-context-"));
  const extra = join(cwd, "shared");
  const expected = {
    mcpServers: [
      { name: "local", command: process.execPath, args: ["server.mjs"], env: [{ name: "TOKEN", value: "resolved-secret" }] },
      { type: "http", name: "http", url: "https://mcp.example/rpc", headers: [{ name: "Authorization", value: "Bearer secret" }] },
      { type: "sse", name: "sse", url: "https://mcp.example/events", headers: [] },
    ],
    additionalDirectories: [extra],
  };
  const makeClient = (lifecycle = "") => new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: {
        WOLLIPOG_MOCK_MCP_CONTEXT: "1",
        WOLLIPOG_MOCK_SESSION_LIFECYCLE: lifecycle,
        WOLLIPOG_MOCK_EXPECT_CONTEXT: JSON.stringify(expected),
        LOCAL_TOKEN: "resolved-secret",
        HTTP_AUTH: "Bearer secret",
      },
      sessionContext: {
        mcpServers: [
          { type: "stdio", name: "local", command: process.execPath, args: ["server.mjs"], env: { TOKEN: { fromEnv: "LOCAL_TOKEN" } } },
          { type: "http", name: "http", url: "https://mcp.example/rpc", headers: { Authorization: { fromEnv: "HTTP_AUTH" } } },
          { type: "sse", name: "sse", url: "https://mcp.example/events" },
        ],
        additionalDirectories: [extra],
      },
    },
    { onEvent: () => undefined, onStderr: () => undefined, onExit: () => undefined },
  );
  const fresh = makeClient();
  const resumed = makeClient("resume");
  const loaded = makeClient("load");
  try {
    await fresh.initialize();
    assert.match(await fresh.newSession(cwd), /^mock_/);
    await resumed.initialize();
    assert.equal(await resumed.resumeSession("persisted", cwd), "persisted");
    await loaded.initialize();
    assert.equal(await loaded.resumeSession("loaded", cwd), "loaded");
  } finally {
    fresh.dispose();
    resumed.dispose();
    loaded.dispose();
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("additional directories fail locally when the agent omits the stable capability", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-context-gate-"));
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: {},
      sessionContext: { additionalDirectories: [join(cwd, "shared")] },
    },
    { onEvent: () => undefined, onStderr: () => undefined, onExit: () => undefined },
  );
  try {
    await client.initialize();
    await assert.rejects(client.newSession(cwd), /does not advertise additional-directory support/);
  } finally {
    client.dispose();
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("auth-required session creation retries agent-hosted sign-in without leaking method IDs or errors", async () => {
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-auth-"));
  let authRequests = 0;
  let client: AcpClient;
  client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_AUTH_REQUIRED: "1" },
    },
    {
      onEvent: (event) => {
        events.push(event);
        if (event.kind !== "permission_request" || event.purpose !== "authentication") return;
        authRequests += 1;
        assert.equal(event.options.some((option) => /mock-(browser|device)/.test(option.optionId)), false);
        assert.equal(event.options.slice(0, -1).every((option) => option.kind === "allow_once"), true);
        assert.equal(event.options.at(-1)?.kind, "reject_once");
        const selected = authRequests === 1 ? event.options[0] : event.options[1];
        client.resolvePermission(event.requestId, selected?.optionId ?? null);
      },
      onStderr: (text) => stderr.push(text),
      onExit: () => undefined,
    },
  );

  try {
    await client.initialize();
    assert.match(await client.newSession(cwd), /^mock_/);
    assert.equal(authRequests, 2);
    const authEvents = events.filter(
      (event): event is Extract<SessionEventPayload, { kind: "permission_request" }> =>
        event.kind === "permission_request" && event.purpose === "authentication",
    );
    assert.match(authEvents[0]?.title ?? "", /^Sign in to /);
    assert.equal(authEvents[1]?.title, "Sign-in failed. Choose a method to retry.");
    assert.doesNotMatch(JSON.stringify(events), /fake-secret-sentinel|mock-browser-broken|mock-device-good/);
    assert.doesNotMatch(stderr.join("\n"), /fake-secret-sentinel/);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("authentication can be cancelled inline without invoking an agent method", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-auth-cancel-"));
  let client: AcpClient;
  client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_AUTH_REQUIRED: "1" },
    },
    {
      onEvent: (event) => {
        if (event.kind !== "permission_request" || event.purpose !== "authentication") return;
        const cancel = event.options.find((option) => option.kind === "reject_once");
        client.resolvePermission(event.requestId, cancel?.optionId ?? null);
      },
      onStderr: () => undefined,
      onExit: () => undefined,
    },
  );
  try {
    await client.initialize();
    await assert.rejects(client.newSession(cwd), /authentication was canceled/);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("capability-gated logout refreshes readiness and makes the next session authenticate", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-logout-"));
  const statuses: string[] = [];
  const authCapabilities: Array<Record<string, boolean>> = [];
  let authRequest = 0;
  let client: AcpClient;
  client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_AUTH_REQUIRED: "1" },
    },
    {
      onEvent: (event) => {
        if (event.kind !== "permission_request" || event.purpose !== "authentication") return;
        authRequest += 1;
        const option = authRequest === 1
          ? event.options.find((candidate) => candidate.name === "Device sign-in")
          : event.options.find((candidate) => candidate.kind === "reject_once");
        client.resolvePermission(event.requestId, option?.optionId ?? null);
      },
      onAuthStatus: (status) => statuses.push(status),
      onAcpCapabilities: (capabilities) => authCapabilities.push(capabilities),
      onStderr: () => undefined,
      onExit: () => undefined,
    },
  );
  try {
    await client.initialize();
    assert.equal(client.negotiatedCapabilities()?.stable.logout, true);
    assert.deepEqual(authCapabilities, [{
      logout: true,
      loadSession: false,
      sessionList: false,
      sessionDelete: false,
      sessionResume: false,
      sessionClose: false,
    }]);
    assert.match(await client.newSession(cwd), /^mock_/);
    await client.logout();
    assert.deepEqual(statuses, ["authenticated", "unauthenticated"]);
    await assert.rejects(client.newSession(cwd), /authentication was canceled/);
    assert.equal(authRequest, 2);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("logout is rejected locally when the agent did not advertise the capability", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-logout-unsupported-"));
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: {},
    },
    { onEvent: () => undefined, onStderr: () => undefined, onExit: () => undefined },
  );
  try {
    await client.initialize();
    await assert.rejects(client.logout(), /does not advertise logout support/);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("logout failures preserve authenticated readiness and never expose provider details", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-logout-failure-"));
  const statuses: string[] = [];
  const stderr: string[] = [];
  let client: AcpClient;
  client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_AUTH_REQUIRED: "1", WOLLIPOG_MOCK_LOGOUT_FAIL: "1" },
    },
    {
      onEvent: (event) => {
        if (event.kind !== "permission_request" || event.purpose !== "authentication") return;
        const method = event.options.find((candidate) => candidate.name === "Device sign-in");
        client.resolvePermission(event.requestId, method?.optionId ?? null);
      },
      onAuthStatus: (status) => statuses.push(status),
      onStderr: (text) => stderr.push(text),
      onExit: () => undefined,
    },
  );
  try {
    await client.initialize();
    await client.newSession(cwd);
    await assert.rejects(client.logout(), /^Error: ACP agent logout failed$/);
    assert.deepEqual(statuses, ["authenticated"]);
    assert.doesNotMatch(stderr.join("\n"), /fake-logout-secret-sentinel/);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    // Windows taskkill can release the mock's cwd slowly under the full suite's process load.
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("session resume is preferred over load and stable close releases the active session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-resume-"));
  const events: SessionEventPayload[] = [];
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_SESSION_LIFECYCLE: "resume" },
    },
    { onEvent: (event) => events.push(event), onStderr: () => undefined, onExit: () => undefined },
  );
  try {
    await client.initialize();
    assert.equal(client.negotiatedCapabilities()?.stable.sessionResume, true);
    assert.equal(client.negotiatedCapabilities()?.stable.loadSession, true);
    assert.equal(await client.resumeSession("existing-resume", cwd), "existing-resume");
    assert.equal(events.some((event) => event.kind === "agent_message"), false, "resume never replays history");
    await client.closeSession();
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("session load is a replay-suppressed fallback when stable resume is unavailable", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-load-"));
  const events: SessionEventPayload[] = [];
  const states: Array<{ capabilities: AgentCapabilities; config: SessionConfig }> = [];
  const usages: Array<{ contextTokensUsed: number; contextWindow: number; costUsd?: number }> = [];
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_SESSION_LIFECYCLE: "load", WOLLIPOG_MOCK_LOAD_STATE_UPDATES: "1" },
      initialCommands: [{ name: "persisted", source: "builtin" }],
    },
    {
      onEvent: (event) => events.push(event),
      onStderr: () => undefined,
      onExit: () => undefined,
      onAcpSessionState: (state) => states.push(state),
      onAcpUsage: (usage) => usages.push(usage),
    },
  );
  try {
    await client.initialize();
    assert.equal(client.negotiatedCapabilities()?.stable.sessionResume, false);
    assert.equal(client.negotiatedCapabilities()?.stable.loadSession, true);
    assert.equal(await client.resumeSession("existing-load", cwd), "existing-load");
    assert.doesNotMatch(JSON.stringify(events), /historical-load-replay/);
    assert.deepEqual(states.at(-1)?.capabilities.slashCommands.map((command) => command.name), ["loaded"]);
    assert.deepEqual(usages, [{ contextTokensUsed: 77, contextWindow: 1_000 }]);
    await client.closeSession();
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("stable session list follows bounded pagination and drops provider metadata", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-list-"));
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_SESSION_LIST: "1", WOLLIPOG_MOCK_SESSION_LIST_IDS: "listed-a,listed-b" },
    },
    { onEvent: () => undefined, onStderr: () => undefined, onExit: () => undefined },
  );
  try {
    await client.initialize();
    const sessions = await client.listSessions();
    assert.deepEqual(sessions.map((session) => session.sessionId), ["listed-a", "listed-b"]);
    assert.equal(sessions[0]!.cwd, cwd);
    assert.doesNotMatch(JSON.stringify(sessions), /fake-list-(meta|response)-secret-sentinel/);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("session list fails locally when unsupported and genericizes provider failures", async () => {
  for (const env of [{}, { WOLLIPOG_MOCK_SESSION_LIST: "1", WOLLIPOG_MOCK_SESSION_LIST_FAIL: "1" }]) {
    const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-list-fail-"));
    const stderr: string[] = [];
    const client = new AcpClient(
      {
        command: process.execPath,
        args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
        cwd,
        env,
      },
      { onEvent: () => undefined, onStderr: (text) => stderr.push(text), onExit: () => undefined },
    );
    try {
      await client.initialize();
      await assert.rejects(
        client.listSessions(),
        env.WOLLIPOG_MOCK_SESSION_LIST ? /^Error: ACP session list failed$/ : /does not advertise session list support/,
      );
      assert.doesNotMatch(stderr.join("\n"), /fake-list-secret-sentinel/);
    } finally {
      client.dispose();
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  }
});

test("stable ACP controls map live modes/config/commands and dispatch atomically", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-controls-"));
  const events: SessionEventPayload[] = [];
  const states: Array<{ capabilities: AgentCapabilities; config: SessionConfig }> = [];
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: {
        WOLLIPOG_MOCK_SESSION_CONTROLS: "1",
        WOLLIPOG_MOCK_STALE_MODE_UPDATE: "1",
        WOLLIPOG_MOCK_FOREIGN_SESSION_UPDATE: "1",
        WOLLIPOG_MOCK_EARLY_SESSION_UPDATE: "1",
      },
    },
    {
      onEvent: (event) => events.push(event),
      onStderr: () => undefined,
      onExit: () => undefined,
      onAcpSessionState: (state) => states.push(state),
    },
  );
  try {
    await client.initialize();
    await client.newSession(cwd);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(states.at(-1)!.config, {
      model: "mock-fast",
      effort: "medium",
      permissionMode: "default",
    });
    assert.deepEqual(states.at(-1)!.capabilities.slashCommands.map((command) => command.name), ["review"]);

    await client.setConfig({ model: "mock-smart", effort: "high", permissionMode: "plan" });
    assert.deepEqual(states.at(-1)!.config, {
      model: "mock-smart",
      effort: "high",
      permissionMode: "plan",
    });
    await client.prompt("focus", [], "review");
    assert.match(
      events.filter((event) => event.kind === "agent_thought").map((event) => event.kind === "agent_thought" ? event.text : "").join("\n"),
      /\/review focus/,
    );
    await assert.rejects(client.prompt("", [], "not-offered"), /command is not available/);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("ACP session/cancel settles an active mock-agent turn as cancelled", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-turn-interrupt-"));
  const events: SessionEventPayload[] = [];
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: {},
    },
    { onEvent: (event) => events.push(event), onStderr: () => undefined, onExit: () => undefined },
  );
  try {
    await client.initialize();
    await client.newSession(cwd);
    const turn = client.prompt("cancel this ACP turn");
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    client.cancel();
    assert.equal(await turn, "cancelled");
    assert.equal(events.some((event) => event.kind === "error"), false);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("ACP control failures are generic and never run a turn under the wrong config", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-controls-fail-"));
  const stderr: string[] = [];
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_SESSION_CONTROLS: "1", WOLLIPOG_MOCK_CONFIG_FAIL: "1" },
    },
    { onEvent: () => undefined, onStderr: (text) => stderr.push(text), onExit: () => undefined },
  );
  try {
    await client.initialize();
    await client.newSession(cwd);
    await assert.rejects(client.setConfig({ model: "mock-smart" }), /^Error: ACP session configuration update failed$/);
    assert.doesNotMatch(stderr.join("\n"), /fake-config-secret-sentinel/);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("ACP driver resume tolerates persisted controls omitted by the resumed session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-controls-resume-"));
  const stderr: string[] = [];
  const states: Array<{ capabilities: AgentCapabilities; config: SessionConfig }> = [];
  const driver = new AcpDriver(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_SESSION_CONTROLS: "1", WOLLIPOG_MOCK_SESSION_LIFECYCLE: "resume" },
      context: { kind: "native" },
      resumeId: "persisted-acp-session",
      config: { model: "mock-smart", effort: "high", permissionMode: "plan" },
      capabilities: {
        models: [],
        effortLevels: [],
        slashCommands: [{ name: "review", source: "builtin" }],
        supportsImages: true,
        supportsApprovals: true,
      },
    },
    {
      onEvent: () => undefined,
      onStderr: (text) => stderr.push(text),
      onExit: () => undefined,
      onAcpSessionState: (state) => states.push(state),
    },
  );
  try {
    await driver.initialize();
    assert.equal(await driver.newSession(cwd), "persisted-acp-session");
    assert.equal(driver.agentSessionId(), "persisted-acp-session");
    assert.deepEqual(states.at(-1)?.capabilities.slashCommands.map((command) => command.name), ["review"]);
    assert.equal(await driver.prompt("resumed turn"), "end_turn");
    assert.doesNotMatch(stderr.join("\n"), /session controls changed|secret/i);
  } finally {
    driver.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("ACP structured commands are driver-bound, single-use, and attachment-free", async () => {
  const firstCwd = await mkdtemp(join(tmpdir(), "wollipog-acp-command-first-"));
  const secondCwd = await mkdtemp(join(tmpdir(), "wollipog-acp-command-second-"));
  const events: SessionEventPayload[] = [];
  const opts = (cwd: string): DriverOptions => ({
    command: process.execPath,
    args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
    cwd,
    env: { WOLLIPOG_MOCK_SESSION_CONTROLS: "1" },
    context: { kind: "native" },
    config: {},
  });
  const first = new AcpDriver(opts(firstCwd), {
    onEvent: (event) => events.push(event),
    onStderr: () => undefined,
    onExit: () => undefined,
  });
  const second = new AcpDriver(opts(secondCwd), {
    onEvent: () => undefined,
    onStderr: () => undefined,
    onExit: () => undefined,
  });
  try {
    await first.initialize();
    await first.newSession(firstCwd);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    const prepared = first.prepareCommand({
      commandName: "review",
      argumentText: "focus on storage",
      executionMode: "structured",
    });
    assert.equal(await first.invokeCommand(prepared), "end_turn");
    assert.match(
      events.filter((event) => event.kind === "agent_thought")
        .map((event) => event.kind === "agent_thought" ? event.text : "")
        .join("\n"),
      /\/review focus on storage/,
    );
    assert.throws(() => first.invokeCommand(prepared), /not prepared/);
    assert.throws(() => second.invokeCommand(prepared), /not prepared/);
    assert.throws(() => first.prepareCommand({
      commandName: "review",
      argumentText: "",
      executionMode: "passthrough",
    }), /does not support passthrough/);
    assert.throws(() => first.prepareCommand({
      commandName: "bad command",
      argumentText: "",
      executionMode: "structured",
    }), /invalid.*command name/i);
  } finally {
    first.dispose();
    second.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(firstCwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    await rm(secondCwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("stable ACP usage and session title updates expose only normalized fields", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-runtime-metadata-"));
  const usages: Array<{ contextTokensUsed: number; contextWindow: number; costUsd?: number }> = [];
  const titles: Array<string | null> = [];
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_RUNTIME_METADATA: "1" },
    },
    {
      onEvent: () => undefined,
      onStderr: () => undefined,
      onExit: () => undefined,
      onAcpUsage: (usage) => usages.push(usage),
      onAcpSessionInfo: (info) => {
        if ("title" in info) titles.push(info.title ?? null);
        assert.equal(info.providerUpdatedAt, "2026-07-11T00:00:00.000Z");
      },
    },
  );
  try {
    await client.initialize();
    await client.newSession(cwd);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(usages, [{ contextTokensUsed: 12_345, contextWindow: 200_000, costUsd: 1.25 }]);
    assert.deepEqual(titles, ["Provider title"]);
    assert.doesNotMatch(JSON.stringify({ usages, titles }), /secret|_meta|updatedAt/);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("ACP driver launch keeps live controls when restoration is rejected", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-controls-restore-fail-"));
  const stderr: string[] = [];
  const driver = new AcpDriver(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_SESSION_CONTROLS: "1", WOLLIPOG_MOCK_CONFIG_FAIL: "1" },
      context: { kind: "native" },
      config: { model: "mock-smart", effort: "high", permissionMode: "plan" },
    },
    { onEvent: () => undefined, onStderr: (text) => stderr.push(text), onExit: () => undefined },
  );
  try {
    await driver.initialize();
    assert.match(await driver.newSession(cwd), /^mock_/);
    assert.match(stderr.join("\n"), /ACP session controls changed; using the agent-reported values/);
    assert.doesNotMatch(stderr.join("\n"), /fake-config-secret-sentinel/);
    assert.equal(await driver.prompt("live controls turn"), "end_turn");
  } finally {
    driver.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("ACP accepts autonomous config updates after a successful response without an echo", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-controls-autonomous-"));
  const states: Array<{ capabilities: AgentCapabilities; config: SessionConfig }> = [];
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: {
        WOLLIPOG_MOCK_SESSION_CONTROLS: "1",
        WOLLIPOG_MOCK_OMIT_CONFIG_CONFIRMATION: "1",
        WOLLIPOG_MOCK_AUTONOMOUS_CONFIG_UPDATE: "1",
      },
    },
    {
      onEvent: () => undefined,
      onStderr: () => undefined,
      onExit: () => undefined,
      onAcpSessionState: (state) => states.push(state),
    },
  );
  try {
    await client.initialize();
    await client.newSession(cwd);
    await client.setConfig({ model: "mock-smart" });
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    assert.equal(states.at(-1)?.config.model, "mock-fast");
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("session resume and close fail locally when the agent omitted their capabilities", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-lifecycle-unsupported-"));
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: {},
    },
    { onEvent: () => undefined, onStderr: () => undefined, onExit: () => undefined },
  );
  try {
    await client.initialize();
    await assert.rejects(client.resumeSession("existing", cwd), /does not advertise session resume or load/);
    await client.newSession(cwd);
    assert.equal(await client.closeSession(), false);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("resume and load failures are generic and never expose provider details", async () => {
  for (const [mode, expected] of [["resume-fail", /ACP session resume failed/], ["load-fail", /ACP session load failed/]] as const) {
    const cwd = await mkdtemp(join(tmpdir(), `wollipog-acp-${mode}-`));
    const events: SessionEventPayload[] = [];
    const stderr: string[] = [];
    const client = new AcpClient(
      {
        command: process.execPath,
        args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
        cwd,
        env: { WOLLIPOG_MOCK_SESSION_LIFECYCLE: mode },
      },
      { onEvent: (event) => events.push(event), onStderr: (text) => stderr.push(text), onExit: () => undefined },
    );
    try {
      await client.initialize();
      await assert.rejects(client.resumeSession("existing", cwd), expected);
      assert.doesNotMatch(JSON.stringify(events) + stderr.join("\n"), /fake-(resume|load)-secret-sentinel/);
    } finally {
      client.dispose();
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  }
});

test("a closed agent transport is not misreported as authentication required", async () => {
  const events: SessionEventPayload[] = [];
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-auth-exit-"));
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_AUTH_REQUIRED: "1", WOLLIPOG_MOCK_EXIT_AFTER_INITIALIZE: "1" },
    },
    { onEvent: (event) => events.push(event), onStderr: () => undefined, onExit: () => undefined },
  );
  try {
    await client.initialize();
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    await assert.rejects(
      client.newSession(cwd),
      (error: unknown) => {
        if (typeof error !== "object" || error === null || isAgentAuthRequiredError(error)) return false;
        const transport = error as { message?: unknown; transportFailure?: unknown };
        return transport.transportFailure === true ||
          /agent process exited|connection closed/.test(String(transport.message));
      },
    );
    assert.equal(events.some((event) => event.kind === "permission_request"), false);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("locally synthesized transport errors never classify as ACP auth_required", () => {
  assert.equal(isAgentAuthRequiredError({ code: -32000, message: "authentication required" }), true);
  assert.equal(
    isAgentAuthRequiredError({ code: -32000, message: "transport failed: EPIPE", transportFailure: true }),
    false,
  );
  assert.equal(isAgentAuthRequiredError({ code: -32603, message: "server error" }), false);
});

test("auth_required without advertised stable methods fails instead of parking an empty card", async () => {
  const events: SessionEventPayload[] = [];
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-auth-empty-"));
  const client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: { WOLLIPOG_MOCK_AUTH_REQUIRED: "1", WOLLIPOG_MOCK_OMIT_AUTH_METHODS: "1" },
    },
    { onEvent: (event) => events.push(event), onStderr: () => undefined, onExit: () => undefined },
  );
  try {
    await client.initialize();
    await assert.rejects(
      client.newSession(cwd),
      (error: unknown) =>
        typeof error === "object" && error !== null && (error as { code?: unknown }).code === -32000,
    );
    assert.equal(events.some((event) => event.kind === "permission_request"), false);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("mock ACP agent completes initialize/new/prompt/permission/update transcript", async () => {
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  const cwd = await mkdtemp(join(tmpdir(), "wollipog-acp-conformance-"));
  let client: AcpClient;
  client = new AcpClient(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
      cwd,
      env: {},
    },
    {
      onEvent: (event) => {
        events.push(event);
        if (event.kind === "permission_request") {
          const allow = event.options.find((option) => option.kind?.startsWith("allow"));
          setImmediate(() => client.resolvePermission(event.requestId, allow?.optionId ?? null));
        }
      },
      onStderr: (text) => stderr.push(text),
      onExit: () => undefined,
    },
  );

  try {
    await client.initialize();
    assert.equal(client.negotiatedCapabilities()?.agentInfo?.name, "mock-acp-agent");
    assert.equal(client.negotiatedCapabilities()?.stable.promptImage, true);
    assert.equal(client.negotiatedCapabilities()?.stable.sessionList, false);
    assert.deepEqual(client.negotiatedCapabilities()?.experimentalAdvertised, []);
    assert.match(await client.newSession(cwd), /^mock_/);
    assert.equal(await client.prompt("approve the stable transcript"), "end_turn");
    const kinds = events.map((event) => event.kind);
    for (const expected of [
      "agent_thought",
      "plan",
      "agent_message",
      "permission_request",
      "tool_call",
      "tool_call_update",
      "file_edit",
      "agent_response_completed",
    ]) {
      assert.ok(kinds.includes(expected as SessionEventPayload["kind"]), `missing ${expected}`);
    }
    assert.deepEqual(stderr, ["[mock-acp-agent] ready"]);
  } finally {
    client.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("mock ACP agent maps a referenced terminal once and suppresses agent-embedded duplicates", async () => {
  for (const embedded of [false, true]) {
    const events: SessionEventPayload[] = [];
    const cwd = await mkdtemp(join(tmpdir(), `wollipog-acp-terminal-${embedded ? "embedded" : "referenced"}-`));
    const client = new AcpClient(
      {
        command: process.execPath,
        args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))],
        cwd,
        env: embedded ? { WOLLIPOG_MOCK_TERMINAL_EMBED: "1" } : { WOLLIPOG_MOCK_TERMINAL: "1" },
      },
      { onEvent: (event) => events.push(event), onStderr: () => undefined, onExit: () => undefined },
    );
    try {
      await client.initialize();
      await client.newSession(cwd);
      assert.equal(await client.prompt("exercise terminal services"), "end_turn");
      const commandOutput = events
        .filter((event): event is Extract<SessionEventPayload, { kind: "command_output" }> => event.kind === "command_output")
        .map((event) => event.text)
        .join("");
      assert.equal(commandOutput, embedded ? "" : "mock-terminal-ok");
      const toolText = events
        .filter((event) => event.kind === "tool_call_update")
        .map((event) => event.text ?? "")
        .join("\n");
      assert.equal(toolText.includes("mock-terminal-ok"), embedded);
      const snapshots = (client as unknown as { terminalEventOutput: Map<string, unknown> }).terminalEventOutput;
      assert.equal(snapshots.size, 0, "terminal release prunes normalized-output cursors");
    } finally {
      client.dispose();
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

/** A client with one terminal that prints what each step says, and everything recorded about it. */
function terminalClient(t: TestContext) {
  const recorded: SessionEventPayload[] = [];
  const client = new AcpClient(
    { command: process.execPath, args: [fileURLToPath(new URL("../../mock-agent/index.mjs", import.meta.url))], cwd: process.cwd(), env: {} },
    { onEvent: (event) => recorded.push(withoutSignedQueries(event)), onStderr: () => undefined, onExit: () => undefined },
  );
  t.after(() => client.dispose());
  const inner = client as any;
  const service = inner.terminals;
  let pipes: PassThrough[] = [];
  let child = new EventEmitter();
  inner.sessionId = "s";
  service.fs = { directory: async () => process.cwd() };
  service.endTree = () => undefined;
  service.spawn = () => Object.assign(child, { stdin: new PassThrough(), stdout: pipes[0], stderr: pipes[1] });
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  let terminalId = "";
  return {
    /** Start over with a new terminal that keeps the last `limit` bytes, without starting another provider. */
    async start(limit = 100_000) {
      recorded.length = 0;
      inner.partlyReadLinks = [];
      await this.restart(limit);
    },
    /** The same, in a session that goes on. */
    async restart(limit = 100_000) {
      service.terminals.clear();
      inner.terminalEventOutput.clear();
      pipes = [new PassThrough(), new PassThrough()];
      child = new EventEmitter();
      ({ terminalId } = await service.create({ sessionId: "s", command: process.execPath, cwd: process.cwd(), outputByteLimit: limit }));
    },
    inner,
    /** Where the output holds queries that may be signed. */
    parts: (): unknown[] => service.terminals.get(terminalId).signedParts,
    async print(text: string, stream = 0) { pipes[stream]!.write(text); await settled(); },
    /** The command and everything it started have ended. */
    async end() { for (const pipe of pipes) pipe.end(); await settled(); child.emit("exit", 0, null); child.emit("close", 0, null); await settled(); },
    /** The command ended, but something it started still holds its pipes. */
    async exit() { child.emit("exit", 0, null); await service.wait("s", terminalId); },
    update(text?: string, options: { status?: string; reference?: boolean } = {}) {
      inner.handleUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "tc", status: options.status ?? "completed", content: [
        ...(text === undefined ? [] : [{ type: "content", content: { type: "text", text } }]),
        ...(options.reference === false ? [] : [{ type: "terminal", terminalId }])] } });
    },
    /** A tool call's first event or an update of it, which names no terminal. */
    call(sessionUpdate: "tool_call" | "tool_call_update", said: { title?: string; content?: unknown[]; status?: string }) {
      inner.handleUpdate({ sessionId: "s", update: { sessionUpdate, toolCallId: "tc", status: "completed", ...said } });
      const event = recorded.filter(({ kind }) => kind === sessionUpdate).at(-1) as { title?: string; text?: string };
      return { title: event.title, text: event.text };
    },
    read: async (): Promise<string> => (await inner.handleTerminalOutput({ sessionId: "s", terminalId })).output,
    release: async () => { await inner.handleTerminalRelease({ sessionId: "s", terminalId }); },
    events: () => recorded,
    output: () => recorded.flatMap((event) => event.kind === "command_output" ? [event.text] : []).join(""),
    toolTexts: () => recorded.flatMap((event) => event.kind === "tool_call_update"
      ? [(event.text ?? "").replace(/\n?\[terminal\]$/u, "")] : []),
  };
}

// A signed link is a credential. This one is made up and nothing fetches it.
const AT = "https://made-up-bucket.example/shot.png?";
const SIGNED_LINK = `${AT}versionId=made-up%2F1&X-Amz-Credential=made-up%2F20260102&X-Amz-Signature=made0up0secret`;
const TRUNCATED = "[terminal output truncated]\n";

test("terminal output is stored without a signed link's query, wherever it is read or cut (#1329)", async (t) => {
  const terminal = terminalClient(t);
  const output = `got ${SIGNED_LINK} and\nmore`;
  for (let cut = 1; cut < output.length; cut += 3) {
    await terminal.start();
    for (const piece of [output.slice(0, cut), output.slice(cut, cut + 9), output.slice(cut + 9)]) {
      await terminal.print(piece);
      terminal.update();
    }
    assert.equal(terminal.output(), `got ${AT}[redacted] and\nmore`, `read at ${cut}`);
    await terminal.start(output.length - cut);
    await terminal.print(output);
    terminal.update();
    assert.doesNotMatch(terminal.output(), /secret|made-up%2F/u, `start lost at ${cut}`);
    assert.ok(terminal.output().endsWith(" and\nmore".slice(cut - output.length)));
  }
  // The other stream prints in the middle of the link.
  await terminal.start();
  await terminal.print(SIGNED_LINK.slice(0, -6));
  await terminal.print("warning\n", 1);
  await terminal.print(`${SIGNED_LINK.slice(-6)} end`);
  terminal.update();
  assert.equal(terminal.output(), `${AT}[redacted]warning\n end`);
});

test("what one stream prints after the other's unfinished link is not read as its query (#1329)", async (t) => {
  const terminal = terminalClient(t);
  for (const rest of ["", "tab=1 end\n"]) {
    await terminal.start();
    await terminal.print("https://docs.example/search?");
    await terminal.print("sig=parser-flag\n", 1);
    if (rest) await terminal.print(rest);
    await terminal.end();
    terminal.update();
    assert.equal(terminal.output(), `https://docs.example/search?sig=parser-flag\n${rest}`);
  }
});

test("a buffer that holds exactly the unread output lost none of it (#1329)", async (t) => {
  const terminal = terminalClient(t);
  await terminal.start(5);
  await terminal.print("prev\n");
  terminal.update();
  await terminal.print("done\n");
  terminal.update();
  assert.equal(terminal.output(), `prev\n${TRUNCATED}done\n`);
});

const says = (text: string) => ({ type: "content", content: { type: "text", text } });

test("once terminal output gave the agent a part of a signed link, tool calls are stored without long strings (#1329)", async (t) => {
  const terminal = terminalClient(t);
  for (const left of [6, 60, SIGNED_LINK.length - 20, SIGNED_LINK.length - 1]) {
    await terminal.start(left + 4);
    await terminal.print(`${SIGNED_LINK} end`);
    const read = await terminal.read();
    assert.equal(read, `${SIGNED_LINK.slice(-left)} end`, "the agent gets the exact output");
    const rest = left < 16 ? read.slice(0, left) : "…";
    terminal.update(read, { status: "in_progress" });
    // Told again after the release, by calls that name no terminal, in text and in titles.
    await terminal.release();
    for (const text of [`Ran:\n\`\`\`\n${read}\n\`\`\``, `$ ${read}\r\nend`]) terminal.update(text, { reference: false });
    assert.deepEqual(terminal.toolTexts(), [`${rest} end`, `Ran:\n\`\`\`\n${rest} end\n\`\`\``, `$ ${rest} end\r\nend`], `${left} left`);
    for (const kind of ["tool_call", "tool_call_update"] as const) {
      assert.deepEqual(terminal.call(kind, { title: `Ran ${read}`, content: [says(read)] }), { title: `Ran ${rest} end`, text: `${rest} end` });
    }
    assert.doesNotMatch(terminal.output(), /secret|made-up%2F/u);
  }
});

test("no number of reads makes the part of a signed link that one of them held safe to store (#1329)", async (t) => {
  const terminal = terminalClient(t);
  await terminal.start(30);
  const reads: string[] = [];
  for (let index = 0; index < 1100; index++) {
    await terminal.print(`${AT}sig=made0up0secret${index}made0up0secret\n`);
    reads.push(await terminal.read());
  }
  assert.ok(terminal.parts().length < 5, "only what is still in the output is kept track of");
  for (const read of [reads[0]!, reads.at(-1)!]) terminal.update(read, { reference: false });
  assert.deepEqual(terminal.toolTexts(), ["…\n", "…\n"]);
});

test("output in which every signed link is recognized, or that holds none, changes nothing in tool calls (#1329)", async (t) => {
  const terminal = terminalClient(t);
  const long = "/a/long/path/to/some/file.ts 0123456789abcdef0123456789abcdef https://docs.example/a/long/page?tab=1";
  for (const [output, limit] of [[`${SIGNED_LINK} end`, 1000], [`got ${SIGNED_LINK}.\n`, 1000], [`${SIGNED_LINK} ${"later ".repeat(5)}`, 30],
    ["https://example.test/docs/page?tab=1 permission denied", 23], ["a".repeat(9000), 5000]] as const) {
    await terminal.start(limit);
    // In one piece and letter by letter, up to a full stop that ends the sentence.
    for (const pieces of [[output], [output.slice(0, -1), output.slice(-1)]]) {
      await terminal.restart(limit);
      for (const piece of pieces) { await terminal.print(piece); }
      assert.equal(await terminal.read(), output.slice(-limit));
    }
    assert.deepEqual(terminal.call("tool_call_update", { title: long, content: [says(long)] }), { title: long, text: long }, output.slice(0, 60));
  }
});

test("a link still being printed counts as signed only until it is decided (#1329)", async (t) => {
  const terminal = terminalClient(t);
  const link = "https://example.test/docs?tab=ordinary-details";
  for (const limit of [100_000, 16]) {
    for (const [ending, kept] of [["end", true], [" more", true], ["&sig=made0up0secret end", false], ["release", false], ["exit", false]] as const) {
      await terminal.start(limit);
      await terminal.print(link);
      const read = await terminal.read();
      terminal.update(read, { reference: false });
      if (ending === "end" || ending === "exit") await terminal[ending](); else if (ending !== "release") await terminal.print(ending);
      await terminal.release();
      terminal.update(read, { reference: false });
      assert.deepEqual(terminal.toolTexts(), ["…", kept ? read : "…"], `${limit} ${ending}`);
    }
  }
  // Also when the other stream interrupted its query.
  await terminal.start();
  await terminal.print(link);
  await terminal.print("warning\n", 1);
  await terminal.print("&page=2");
  const read = await terminal.read();
  await terminal.print(" end");
  terminal.update(read, { reference: false });
  assert.deepEqual(terminal.toolTexts(), [`${link}warning\n&page=2`]);
});

test("only the text and titles of tool calls lose long strings, and only in that ACP session (#1329)", async (t) => {
  const terminal = terminalClient(t);
  await terminal.start(18);
  await terminal.print(`${SIGNED_LINK} end`);
  const read = await terminal.read();
  const path = "/a/long/path/to/some/file.ts";
  assert.deepEqual(terminal.call("tool_call_update", { status: "in_progress", content: [says(path), { type: "diff", path, oldText: "a", newText: path }] }),
    { title: undefined, text: `…\nedit ${path}` });
  // A person decides on the exact request.
  void terminal.inner.handlePermission({ sessionId: "s", toolCall: { toolCallId: "p", title: `rm ${path} ${read}` },
    options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] });
  const events: SessionEventPayload[] = terminal.events();
  const request = events.find((event) => event.kind === "permission_request");
  assert.ok(request?.kind === "permission_request" && request.title.includes(`rm ${path} ${read}`), JSON.stringify(request));
  const diff = events.find((event) => event.kind === "file_edit");
  assert.ok(diff && JSON.stringify(diff).includes(path));
  // Recorded output stays whole, also when the tool call repeats it: the copy is what loses its long strings.
  await terminal.restart();
  await terminal.print(`${path}\n`);
  assert.equal(await terminal.read(), `${path}\n`, "what the agent gets is unchanged");
  terminal.update(path);
  assert.equal(terminal.output(), `${path}\n`);
  // The next ACP session has read nothing yet.
  terminal.inner.negotiation = { stable: {}, authMethods: [] };
  terminal.inner.peer.request = async () => ({ sessionId: "s" });
  await terminal.inner.newSession(process.cwd());
  assert.deepEqual(terminal.call("tool_call", { title: path, content: [says(path)] }), { title: path, text: path });
});

test("releasing a terminal finishes the link its recorded output stopped in, and nothing more (#1329)", async (t) => {
  const terminal = terminalClient(t);
  const released = async (before: string, after: string, ending: "end" | "exit" | "none" = "end", limit?: number) => {
    await terminal.start(limit);
    await terminal.print(before);
    terminal.update();
    if (after) await terminal.print(after);
    if (ending !== "none") await terminal[ending]();
    await terminal.release();
    return terminal.output();
  };
  assert.equal(await released(`${AT}versionId=made-up`, "&sig=made0up0secret\nlater"), `${AT}[redacted]`, "the signature came later");
  assert.equal(await released(`${AT}versionId=1`, ""), `${AT}versionId=1`, "an ordinary link ended the output");
  assert.equal(await released(`${AT}versionId=1`, "&b=2\nlater", "none"), `${AT}versionId=1&b=2`, "the link ended before the release");
  assert.equal(await released(`${AT}versionId=1`, '"><span>unseen\n'), `${AT}versionId=1`, "markup follows the link");
  assert.equal(await released(`${AT}versionId=made-up`, "&b=made-up", "none"), `${AT}…`, "the command was still printing the link");
  assert.equal(await released(`${AT}versionId=made-up`, "", "exit"), `${AT}…`, "a process it started may still print the rest");
  assert.equal(await released(`${AT}versionId=made-up`, `&sig=made0up0secret ${"later ".repeat(30)}`, "end", 80), `${AT}[redacted]`, "the part between was lost");
  assert.equal(await released("done\n", "later\n"), "done\n", "nothing else is added at release");
});

test("a signed link that the other stream interrupts is left out of a tool call's text (#1329)", async (t) => {
  const terminal = terminalClient(t);
  for (const limit of [100_000, 30]) {
    for (const cut of [5, AT.length, AT.length + 20, SIGNED_LINK.length - 17]) {
      await terminal.start(limit);
      await terminal.print(SIGNED_LINK.slice(0, cut));
      await terminal.print("warning\n", 1);
      await terminal.print(`${SIGNED_LINK.slice(cut)} end`);
      const read = await terminal.read();
      assert.equal(read, `${SIGNED_LINK.slice(0, cut)}warning\n${SIGNED_LINK.slice(cut)} end`.slice(-limit));
      terminal.update(read, { reference: false });
      assert.doesNotMatch(terminal.toolTexts()[0]!, /secret|made-up%2F/u, `${limit} ${cut}`);
      assert.ok(terminal.toolTexts()[0]!.endsWith("… end"));
    }
  }
  // A whole link that what the other stream printed before it hides.
  await terminal.start();
  await terminal.print("https://diagnostics.example/report/", 1);
  await terminal.print("https://storage.googleapis.com/archive?access_token=made0up0secret end\n");
  const joined = await terminal.read();
  assert.equal(joined, "https://diagnostics.example/report/https://storage.googleapis.com/archive?access_token=made0up0secret end\n");
  terminal.update(joined, { reference: false });
  assert.deepEqual(terminal.toolTexts(), ["… end\n"]);
  // Read while the other stream's line is the last thing printed, then told once the signature is there.
  await terminal.start();
  await terminal.print(`${AT}versionId=made-up`);
  await terminal.print("warning\n", 1);
  const early = await terminal.read();
  await terminal.print("&sig=made0up0secret end");
  terminal.update(early, { reference: false });
  assert.deepEqual(terminal.toolTexts(), ["…\n"]);
});

test("the query of a link that ends a tool call's text so far is kept unless it is being signed (#1329)", () => {
  const stored = (text: string) => {
    const event = withoutSignedQueries({ kind: "tool_call_update", toolCallId: "tc", status: "in_progress", text });
    return event.kind === "tool_call_update" ? event.text : undefined;
  };
  const ordinary = "Docs https://docs.example/guide?tab=examples";
  assert.equal(stored(ordinary), ordinary);
  for (const query of ["Signature=ma", "sig=ma", "sig=", "v=1&X-Amz-Date=20260102T110000Z", "sp=r&sv=2024-11-04", "X-Amz-Signature=ma&v=1"]) {
    assert.equal(stored(`Get ${AT}${query}`), `Get ${AT}[redacted]`, query);
  }
  assert.equal(stored(`Get ${AT}versionId=1&Signat`), `Get ${AT}versionId=1&Signat`, "the signature itself is not there yet");
});

test("releasing a terminal adds only the held query when the other stream printed meanwhile (#1329)", async (t) => {
  const terminal = terminalClient(t);
  for (const [rest, added] of [["&sig=made0up0secret end\n", "[redacted]"], ["&b=2 end\n", "versionId=1&b=2"], ["&b=2", "…"]] as const) {
    await terminal.start();
    await terminal.print(`${AT}versionId=1`);
    terminal.update();
    await terminal.print("warning\n", 1);
    await terminal.print(rest);
    await terminal.release();
    assert.equal(terminal.output(), `${AT}${added}`);
  }
});

test("what a tool call repeats is recorded with it alone, except around a link unfinished at a read (#1329)", async (t) => {
  const terminal = terminalClient(t);
  const at = "https://docs.example/?";
  // What is printed before each tool call, and whether that call repeats it.
  const recorded = async (...steps: Array<[string, boolean]>) => {
    await terminal.start();
    for (const [text, told] of steps) {
      await terminal.print(text);
      terminal.update(told ? text : undefined);
    }
    return terminal.output();
  };
  assert.equal(await recorded([`${at}tab=examples done\n`, true], ["more", false], [" and more", true]), "more");
  assert.equal(await recorded([`${at}tab=exa`, false], ["mples done", true], [" more", true]), `${at}tab=examples done`, "the call before last repeats it too");
  assert.equal(await recorded([`${at}tab=exa`, true], ["mples done", false]), "tab=examples done", "with the part that the first call repeated");
  assert.equal(await recorded([`${at}tab=exa`, false], ["&sig=made0up0secret done", true]), `${at}[redacted] done`);
});

test("text printed before a read stays recorded when later output fills the buffer (#1329)", async (t) => {
  const terminal = terminalClient(t);
  await terminal.start(40);
  await terminal.print("https://docs.example/?a=1");
  terminal.update();
  await terminal.print("&b=2");
  await terminal.print(`${"e".repeat(39)}\n`, 1);
  terminal.update(`${"e".repeat(39)}\n`);
  await terminal.print(" done");
  terminal.update();
  assert.match(terminal.output(), /^https:\/\/docs\.example\/\?.*a=1&b=2.* done$/su);
  await terminal.start(40);
  await terminal.print("https://docs.example/?a=1");
  terminal.update();
  await terminal.print(`&b=2 ${"later ".repeat(20)}`);
  terminal.update();
  assert.match(terminal.output(), /^https:\/\/docs\.example\/\?a=1&b=2\[terminal output truncated\]\n.*(?:later ){6}$/su);
});

/**
 * Output made at random, always the same: ordinary text and links in which every word is one character that is there once, and links
 * signed with a made-up value, on both output streams, cut anywhere, with output limits, and tool calls that
 * repeat any part of what was read. What would be recorded if no link were ever held back says what must be
 * there. Without a signed link, text may be recorded twice only around a link that was unfinished at a read.
 */
test("no text is lost and no signature is recorded, however output is cut, read and repeated (seed 1329)", async (t) => {
  let state = 1329;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (below: number) => Math.floor(random() * below);
  const pick = <T>(values: readonly T[]): T => values[int(values.length)]!;
  const terminal = terminalClient(t);
  const service = terminal.inner.terminals;
  const secret = "ZQ7".repeat(9);
  let words = 0;
  const word = () => String.fromCodePoint(0x4e00 + words++);
  const wordsIn = (texts: string[]) => new Set(texts.flatMap((text) => text.match(/[\u4e00-\u9fff]/gu) ?? []));
  const ordinary = () => pick([word, () => `${word()}.`, () => `https://docs.example/${word()}?a=${word()}&b=${word()}`, () => `(https:docs.example?a=${word()}).`,
    () => `https://docs.example/?to=https://docs.example/?q=${word()}?sig=${word()}`, () => `'https://docs.example/?a=${word()}'`,
    () => JSON.stringify({ uri: `https://docs.example/?a=${word()}&b=2` }).replaceAll("&", "\\u0026")])();
  const signed = () => pick([() => `https://b.example/p.png?v=1&sig=${secret}`, () => `https://b.example/p.png?X-Amz-Signature=${secret}&v=1.`,
    () => `https:storage.googleapis.com/b/a?alt=media&access_token=${secret}`, () => `https:\\u002f\\u002fb.example\\u002fp?v=1\\u0026s%69g=${secret}`,
    () => `https://proxy.example/?u=${encodeURIComponent(`https://b.example/p?v=1&sig=${secret}`)}`])();
  const line = (share: number) => Array.from({ length: 1 + int(3) }, () => (random() < share ? signed() : ordinary()) + pick([" ", " ", "\n"])).join("").slice(0, random() < 0.5 ? -1 : undefined);
  const cut = (text: string) => {
    const places = [...new Set(Array.from({ length: int(4) }, () => 1 + int(text.length - 1)))].sort((a, b) => a - b);
    return [...places, text.length].map((end, index) => text.slice(places[index - 1] ?? 0, end));
  };
  let once = 0;
  for (let index = 0; index < 4_000; index++) {
    words = 0;
    const from = state;
    const share = pick([0, 0.4]);
    await terminal.start(pick([100_000, 5 + int(45), 50 + int(150)]));
    const queues = [cut(line(share)), random() < 0.6 ? cut(line(share)) : []];
    const steps: string[] = [];
    const expected: string[] = [];
    const wholeReads: number[] = [];
    let cursor: number | undefined, unfinished = false;
    const call = async (repeats: string) => {
      const read = await terminal.read();
      const snapshot = service.snapshot("s", service.terminals.keys().next().value);
      const delta = terminalOutputDelta(cursor, snapshot);
      if (delta !== null) cursor = snapshot.cursor;
      const start = int(read.length), part = read.slice(start, start + 1 + int(read.length - start));
      const said = ({ nothing: undefined, all: read, new: delta ?? read, part } as Record<string, string | undefined>)[repeats];
      if (delta) expected.push(delta);
      if (repeats === "all") wholeReads.push(terminal.toolTexts().length);
      terminal.update(said);
      unfinished ||= service.recorded("s", service.terminals.keys().next().value).held.length > 0;
      steps.push(`call repeats ${JSON.stringify(said)}`);
    };
    while (queues.some((queue) => queue.length > 0)) {
      const stream = queues[1]!.length === 0 || (queues[0]!.length > 0 && random() < 0.6) ? 0 : 1;
      const piece = queues[stream]!.shift()!;
      await terminal.print(piece, stream);
      steps.push(`${stream}: ${JSON.stringify(piece)}`);
      if (random() < 0.5) await call(pick(["nothing", "nothing", "all", "new", "part"]));
    }
    const ends = random() < 0.8;
    if (ends) await terminal.end();
    await call("nothing");
    await terminal.release();
    const output = terminal.output(), told = terminal.toolTexts();
    const what = `from ${from}: ${steps.join("; ")} => ${JSON.stringify(output)} and ${JSON.stringify(told)}`;
    assert.doesNotMatch(output, /ZQ7Z|Q7ZQ|7ZQ7/u, what);
    // A part of a link that the agent picked out itself is a documented limit, and so is one under 16 characters.
    for (const text of wholeReads.map((at) => told[at]!)) assert.doesNotMatch(text.split(/\s+/u).filter((run) => run.length > 15).join(" "), /ZQ7ZQ7/u, what);
    if (!ends) continue;
    const kept = wordsIn([output, ...told]);
    for (const one of wordsIn([expected.join("")])) assert.ok(kept.has(one), `${one} was lost, ${what}`);
    if (share > 0 || unfinished) continue;
    once++;
    const all = output.match(/[\u4e00-\u9fff]/gu) ?? [];
    assert.equal(all.length, new Set(all).size, `recorded twice, ${what}`);
  }
  assert.ok(once > 300, `${once} without an unfinished link`);
});

test("a held query is settled once when the command ends, and when the session stops (#1329)", async (t) => {
  const stops = {
    dispose: (inner: any) => { inner.dispose(); inner.dispose(); },
    newSession: async (inner: any) => {
      inner.negotiation = { stable: {}, authMethods: [] };
      inner.peer.request = async () => ({ sessionId: "s" });
      await inner.newSession(process.cwd());
    },
    close: async (inner: any) => {
      inner.negotiation = { stable: { sessionClose: true }, authMethods: [] };
      inner.peer.request = async () => ({});
      assert.equal(await inner.closeSession(), true);
    },
  };
  for (const [printed, after, ended, settled] of [
    ["tab=examples", "", true, "tab=examples"],
    ["tab=examples", " done", false, "tab=examples"],
    ["tab=examples", "", false, "…"],
    ["tab=examples", "&sig=made0up0secret", false, "[redacted]"],
    ["X-Amz-Date=20260102T110000Z", "", true, "[redacted]"],
  ] as const) {
    for (const [name, stop] of Object.entries(stops)) {
      const terminal = terminalClient(t);
      await terminal.start();
      await terminal.print(`${AT}${printed}`);
      terminal.update();
      assert.equal(terminal.output(), AT, "nothing is said about it while it may go on");
      if (after) await terminal.print(after);
      if (ended) await terminal.end();
      await stop(terminal.inner);
      assert.equal(terminal.output(), `${AT}${settled}`, `${printed}${after} ${name}`);
    }
    // The tool call ends after the command, and the session after both.
    if (!ended) continue;
    const terminal = terminalClient(t);
    await terminal.start();
    await terminal.print(`${AT}${printed}`);
    terminal.update(undefined, { status: "in_progress" });
    await terminal.end();
    terminal.update();
    await terminal.release();
    terminal.inner.dispose();
    assert.equal(terminal.output(), `${AT}${settled}`);
  }
});

async function fixture(name: string): Promise<{ result: unknown }> {
  return JSON.parse(await readFile(new URL(name, fixtures), "utf8")) as { result: unknown };
}
