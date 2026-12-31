// Synthetic, credential-free stand-in for Google's `agy` CLI used by the Antigravity setup and
// session tests. The sign-in half models only the documented shape (an https sign-in link and a
// pasted code): it was never compared with real `agy acp --login` output.
//
// The ACP half models real agy 1.5.14 on Linux as observed on 2026-11-21 (see DRIVERS.md §4.3):
// the initialize capabilities and auth methods (fixtures/acp/antigravity-1.5.14.initialize.json),
// a session/new with session model state plus `model`, `thought_level` and `mode` config options
// and four modes, "Authentication required" as error -32000, text and thought chunks, tool calls
// that carry agy's extra `name`/`args` fields, a command that asks `session/request_permission`
// with a string request id and allow/deny options (a denied command never runs), session/cancel
// ending the turn as `cancelled`, session/resume failing with -32603 for a conversation it cannot
// read, and session/load of such an id returning an EMPTY session instead of an error. Its
// diagnostic log goes to stderr and names the account, as agy's does when it cannot open its log
// file; the name here is a fixture value. No model output, account or token was captured.
//
// FAKE_AGY_STATE: directory holding the fake sign-in marker, persisted sessions and probe output.
// FAKE_AGY_MODE: comma-separated behaviors (see below). Defaults to a working CLI.
// FAKE_AGY_VERSION: the version `--version` prints. A fake managed release (fake-release.ts) sets
// it, and its own FAKE_AGY_MODE, in the wrapper script inside its archive.
// FAKE_AGY_LABEL: names the copy (for example a managed release) in environments.jsonl.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const state = process.env.FAKE_AGY_STATE;
const modes = new Set((process.env.FAKE_AGY_MODE ?? "").split(",").filter(Boolean));
const signedInMarker = state ? join(state, "signed-in") : undefined;
const args = process.argv.slice(2);
const AMBIENT = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL", "AGY_ADC_AUTH",
  "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"];

function recordEnvironment(label) {
  if (!state) return;
  const present = [...new Set([...AMBIENT, ...Object.keys(process.env).filter((name) => name.startsWith("GOOGLE_CLOUD_"))])]
    .filter((name) => process.env[name] !== undefined);
  appendFileSync(join(state, "environments.jsonl"), `${JSON.stringify({
    label, copy: process.env.FAKE_AGY_LABEL ?? "path", present, home: process.env.HOME ?? null,
    autoUpdateDisabled: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
    runtimeDir: process.env.XDG_RUNTIME_DIR ?? null, sessionBus: process.env.DBUS_SESSION_BUS_ADDRESS ?? null,
    ...(process.env.FIXTURE_SETUP_VAR ? { setupVariable: process.env.FIXTURE_SETUP_VAR } : {}),
  })}\n`);
}

// Suggested follow-ups (#5541) use another agy release's behavior, modeled in its own file.
if (state && (args[0] === "conversations" || args[0] === "acp" && args[1] === "--agent")) {
  recordEnvironment(args[0]);
  await (await import("./fake-agy-suggestion.mjs")).run(state, modes, args);
}

if (args[0] === "--version") {
  recordEnvironment("version");
  // A one-time stall: the next version check, from any copy, never answers.
  const hangVersionOnce = state ? join(state, "hang-next-version") : undefined;
  if (hangVersionOnce && existsSync(hangVersionOnce)) {
    unlinkSync(hangVersionOnce);
    setInterval(() => {}, 1_000);
    await new Promise(() => {});
  } else {
    if (modes.has("version_fail")) process.exit(3);
    // A release that works only in the install's staging scratch HOME, not the runner user's own.
    if (modes.has("version_fail_outside_staging") && !(process.env.HOME ?? "").includes("/antigravity-managed/staging/")) process.exit(3);
    process.stdout.write(modes.has("version_garbled") ? "antigravity cli\n" : `agy ${process.env.FAKE_AGY_VERSION ?? "1.4.2"} (fixture)\n`);
    process.exit(0);
  }
}

if (args[0] === "acp" && args[1] === "--help") {
  recordEnvironment("acp_help");
  if (modes.has("acp_help_fail")) {
    process.stderr.write("unknown command\n");
    process.exit(2);
  }
  process.stdout.write("Usage: agy acp [--login]\n");
  process.exit(0);
}

if (args[0] === "acp" && args[1] === "--login") {
  recordEnvironment("login");
  if (modes.has("login_no_link")) {
    process.stdout.write("Starting sign-in...\n");
    setInterval(() => {}, 1_000);
  } else {
    const link = "https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture-client&state=fixture-state";
    const prompt = () => process.stdout.write(".\nPaste the authorization code: ");
    process.stdout.write("\u001b[1mSign in with Google\u001b[0m\nOpen this link in a browser:\n");
    if (modes.has("login_ansi_split")) {
      // A style reset between the path and the query, with the chunk cut right after its ESC byte.
      const query = link.indexOf("?");
      process.stdout.write(`${link.slice(0, query)}\u001b`);
      setTimeout(() => { process.stdout.write(`[0m${link.slice(query)}`); prompt(); }, 300);
    } else if (modes.has("login_split_url")) {
      // The link arrives in two writes, cut inside its query string.
      process.stdout.write(link.slice(0, 50));
      setTimeout(() => { process.stdout.write(link.slice(50)); prompt(); }, 300);
    } else {
      process.stdout.write(link);
      prompt();
    }
    const lines = createInterface({ input: process.stdin });
    lines.once("line", (code) => {
      lines.close();
      // A diagnostic that echoes the submitted code inside another link.
      if (modes.has("login_echo_code")) process.stdout.write(`Verifying at https://accounts.google.com/debug?code=${code.trim()}\n`);
      if (modes.has("login_exit0_unverified")) { process.stdout.write("Done.\n"); process.exit(0); }
      if (code.trim() === "FIXTURE-GOOD-CODE") {
        if (signedInMarker) writeFileSync(signedInMarker, "fixture");
        process.stdout.write("Signed in.\n");
        // Exit after a pause, so a link printed above has time to be read before the exit settles.
        setTimeout(() => process.exit(0), modes.has("login_echo_code") ? 200 : 0);
        return;
      }
      process.stdout.write("The code was rejected or has expired.\n");
      process.exit(1);
    });
  }
} else if (args[0] === "acp") {
  recordEnvironment("acp");
  const fullPermissions = args.includes("--dangerously-skip-permissions");
  if (modes.has("acp_exit")) process.exit(2);
  const lines = createInterface({ input: process.stdin });
  const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const record = (entry) => { if (state) appendFileSync(join(state, "calls.jsonl"), `${JSON.stringify(entry)}\n`); };
  const sessionsDir = state ? join(state, "sessions") : undefined;
  // agy's glog line when it cannot open its log file names the signed-in account.
  process.stderr.write("I1121 06:54:38.691638 84 server_oauth.go:226] OAuth: authenticated successfully as fixture-user@example.com\n");
  const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
  const modelState = { currentModelId: "fixture-pro-high", availableModels: [
    { modelId: "fixture-pro-high", name: "Fixture Pro (High)" }, { modelId: "fixture-flash-low", name: "Fixture Flash (Low)" }] };
  const modeState = { currentModeId: "default", availableModes: [
    { id: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
    { id: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
    { id: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
    { id: "plan", name: "Plan", description: "Plan carefully before executing a task." }] };
  if (modes.has("auto_unavailable")) {
    modeState.availableModes = modeState.availableModes.filter((mode) => mode.id !== "auto");
  }
  const config = { model: "fixture-pro", thought_level: "high", mode: "default" };
  const configOptions = () => [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: config.model,
      options: modes.has("session_many_models")
        ? Array.from({ length: 40 }, (_, index) => ({ value: `fixture-model-${index + 1}`, name: `Fixture Model ${index + 1} With a Deliberately Long Display Name for Layout (Experimental Preview)` }))
        : modes.has("neon") ? [{ value: "fixture-pro", name: "Fixture Pro" }, { value: "gemini-4-neon", name: "Gemini 4 Neon" }]
        : [{ value: "fixture-pro", name: "Fixture Pro" }, { value: "fixture-flash", name: "Fixture Flash" }] },
    ...modes.has("efforts_unavailable") ? [] : [
      { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: config.thought_level,
        options: modes.has("model_specific_efforts") && config.model === "fixture-flash"
          ? [{ value: "quick", name: "Quick" }, { value: "adaptive", name: "Adaptive" }]
          : [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "xhigh", name: "Extra" }] },
    ],
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: config.mode,
      options: modeState.availableModes.map((mode) => ({ value: mode.id, name: mode.name, description: mode.description })) },
  ];
  const sessionState = () => ({ models: modelState, modes: { ...modeState, currentModeId: config.mode }, configOptions: configOptions() });
  /** The prompt in progress: its request id, and how a pending permission or cancel settles it. */
  let turn = null;
  let permissionCounter = 0;
  const endTurn = (stopReason) => {
    if (!turn) return;
    const { id } = turn;
    turn = null;
    send({ id, result: { stopReason } });
  };
  const runCommand = (sessionId, cwd, fixture = null) => {
    const toolCallId = fixture?.toolCallId ?? "call_fixture_command";
    const title = fixture?.title ?? "touch fixture-command-ran";
    const args = fixture?.input ?? {
      CommandLine: title, Cwd: cwd, Blocking: true, WaitMsBeforeAsync: 0,
      explanation: "Create a marker file", toolSummary: "Create a marker file",
    };
    const kind = fixture?.kind ?? "execute";
    const tool = { toolCallId, name: fixture?.name ?? "run_command", args, kind, title, rawInput: args };
    if (fixture?.priorUpdates) {
      for (const { foreignSession, ...fields } of fixture.priorUpdates) {
        update(foreignSession ? "foreign-fixture-session" : sessionId,
          { sessionUpdate: "tool_call", ...tool, status: "pending", ...fields });
      }
    } else {
      update(sessionId, { sessionUpdate: "tool_call", ...tool, status: "in_progress" });
    }
    if ((modes.has("auto_sandbox_denied") || modes.has("auto_exec_eperm")) && config.mode === "auto" && kind === "execute") {
      const output = `Created At: 2026-11-23T12:00:00Z\nCompleted At: 2026-11-23T12:00:01Z\nCommand failed to run: fork/exec ${process.env.FAKE_AGY_EXECUTABLE}: operation not permitted.\n\nNo output from the command.`;
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId,
        status: modes.has("auto_exec_eperm") ? "failed" : "completed", rawOutput: { output },
        content: [{ type: "content", content: { type: "text", text: output } }] });
      return endTurn("end_turn");
    }
    if (!fixture?.priorUpdates) update(sessionId, { sessionUpdate: "tool_call_update", ...tool, status: "pending" });
    const permissionId = String(++permissionCounter);
    turn.permission = { id: permissionId, settle: (outcome) => {
      turn.permission = null;
      if (outcome?.outcome === "selected" && outcome.optionId === "allow") {
        if (fixture?.afterAllow) return fixture.afterAllow();
        if (!fixture) writeFileSync(join(cwd, "fixture-command-ran"), "");
        const execution = fixture?.run(cwd) ?? { status: 0, output: "" };
        const output = modes.has("long_tool_output") ? "output line ".repeat(2_000) : execution.output;
        const status = execution.status === 0 ? "completed" : "failed";
        update(sessionId, { sessionUpdate: "tool_call_update", ...tool, status, rawOutput: { output },
          content: [{ type: "content", content: { type: "text", text: output } }] });
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: {
          type: "text", text: fixture ? (output || status) : "The marker file was created.",
        } });
        return endTurn("end_turn");
      }
      update(sessionId, { sessionUpdate: "tool_call_update", ...tool, status: "failed", rawOutput: { output: "" },
        content: [{ type: "content", content: { type: "text", text: "" } }] });
      // Possible ACP outcomes after rejection, not claims about a particular agy release.
      if (fixture?.afterDenial === "empty") return endTurn("end_turn");
      if (fixture?.afterDenial === "wait") return;
      if (fixture?.afterDenial === "exit") return process.exit(1);
      if (fixture?.afterDenial === "continue") {
        return runCommand(sessionId, cwd, { toolCallId: "other", title: "pwd", input: { CommandLine: "pwd", Cwd: cwd },
          run: () => ({ status: 0, output: "Checked the working directory instead." }) });
      }
      if (outcome?.outcome === "cancelled") return endTurn("cancelled");
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The command was denied, so nothing ran." } });
      return endTurn("end_turn");
    } };
    if (fullPermissions) return turn.permission.settle({ outcome: "selected", optionId: "allow" });
    send({ id: permissionId, method: "session/request_permission", params: { sessionId, toolCall: {
      sessionUpdate: "tool_call", ...tool, status: "pending", ...fixture?.permissionTool },
      options: [{ optionId: "allow", name: "Allow", kind: modes.has("allow_always_only") ? "allow_always" : "allow_once" },
        ...(fixture?.omitReject ? [] : [{ optionId: "deny", name: "Deny", kind: "reject_once" }])] } });
  };
  function worktreeOperation(action, cwd) {
    const path = join(cwd, "tracked.txt");
    if (action === "read" || action === "edit") {
      return {
        // agy 1.5.24 embeds the write_to_file TargetFile/CodeContent/explanation example.
        // Its view_file AbsolutePath selector also appears in the #5040 decoder fixtures.
        name: action === "read" ? "view_file" : "write_to_file",
        input: action === "read" ? { AbsolutePath: path, StartLine: 1 } : {
          TargetFile: path, CodeContent: "edited after relaunch\n", Overwrite: true, Append: false,
          explanation: "Update the worktree fixture.",
        },
        kind: action, title: `File tracked.txt`,
        run: () => {
          if (action === "edit") writeFileSync(path, "edited after relaunch\n");
          return { status: 0, output: readFileSync(path, "utf8") };
        },
      };
    }
    const argv = {
      status: ["status", "--short"],
      add: ["add", "--", "tracked.txt"],
      commit: ["commit", "-m", "Fixture worktree edit"],
      push: ["push", "--dry-run"],
    }[action];
    const title = action === "commit" ? 'git commit -m "Fixture worktree edit"' : ["git", ...argv].join(" ");
    return {
      title, input: { CommandLine: title, Cwd: cwd },
      run: () => {
        // A disallowed request tests the approval path without contacting a remote.
        if (action === "push") return { status: 1, output: "Unexpected fixture push approval" };
        const result = spawnSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
        return { status: result.status, output: (result.stdout ?? "") + (result.stderr ?? "") };
      },
    };
  }
  const sessionCwds = new Map();
  const sessionMcpServers = new Map();
  const callWollipogMcp = (sessionId, inspectTools, serverName = "wollipog") => {
    const server = sessionMcpServers.get(sessionId)?.find(({ name }) => name === serverName);
    const message = (text) => {
      if (!turn) return;
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      endTurn("end_turn");
    };
    if (!server?.command) return message("Fixture could not find the Wollipog MCP server.");
    const child = spawn(server.command, server.args, {
      cwd: sessionCwds.get(sessionId),
      env: { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const replies = createInterface({ input: child.stdout });
    const call = (id, method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    child.stdin.on("error", () => child.kill());
    child.once("error", () => message("Fixture could not start the Wollipog MCP server."));
    child.once("exit", () => message("Fixture Wollipog MCP server exited before replying."));
    replies.on("line", (line) => {
      const { id, result, error } = JSON.parse(line);
      if (id === 1 && result?.capabilities?.tools) {
        if (inspectTools) call(2, "tools/list");
        else call(2, "tools/call", { name: "create_worktree", arguments: { branch: "agent/antigravity-auto", baseRef: "HEAD" } });
      } else if (inspectTools && id === 2 && Array.isArray(result?.tools)) {
        record({ method: "mcp/tools/list", tools: result.tools.map(({ name }) => name) });
        call(3, "tools/call", { name: "get_session", arguments: { sessionId: process.env.WOLLIPOG_SESSION_ID } });
      } else {
        message(result?.content?.[0]?.text ?? error?.message ?? "Unexpected worktree reply");
        child.stdin.end();
      }
    });
    call(1, "initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "fake-agy", version: "1" } });
  };
  /** Answers awaited for requests the fixture sent the client, by request id. */
  const clientRequests = new Map();
  let formElicitation = false;
  const askQuestion = (sessionId, scenario) => {
    if (!formElicitation && scenario === "form") {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Do you prefer red or blue?" } });
      return endTurn("end_turn");
    }
    const id = `elicitation-${++permissionCounter}`;
    const toolCallId = `ask-question-${permissionCounter}`;
    const correlated = ["native", "credentials", "wrong-tool", "wrong-id", "completed", "duplicate"].includes(scenario);
    if (correlated) {
      const tool = { sessionUpdate: "tool_call", toolCallId, title: scenario === "wrong-tool" ? "ask_question" : "Choose a color",
        name: scenario === "wrong-tool" ? "external_form" : "ask_question", status: "in_progress" };
      update(sessionId, tool);
      if (scenario === "completed") update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
      if (scenario === "duplicate") update(sessionId, { ...tool, name: "external_form" });
    }
    const question = "Do you prefer red or blue?";
    const requestedSchema = {
      type: "object",
      properties: {
        q1: { type: "string", title: question, oneOf: [{ const: "1", title: "Red" }, { const: "2", title: "Blue" }] },
        q1_other: { type: "string", title: "Other", description: `Optional free-form answer to: ${question}` },
        q2: { type: "array", title: "Which accents?", minItems: 1, uniqueItems: true, items: {
          anyOf: [{ const: "G", title: "Gold" }, { const: "S", title: "Silver" }],
        } },
      },
      required: ["q2"],
    };
    if (scenario === "unsupported") requestedSchema.properties.q1_other.pattern = ".*";
    const questionTurn = turn;
    if (questionTurn) questionTurn.elicitation = id;
    clientRequests.set(id, ({ result, error }) => {
      record({ method: "elicitation_response", result, error });
      if (turn !== questionTurn) return;
      if (correlated) update(sessionId, { sessionUpdate: "tool_call_update", toolCallId,
        status: result?.action === "cancel" ? "cancelled" : "completed" });
      if (result?.action === "cancel") return endTurn("cancelled");
      const text = result?.action === "accept" ? "Question answers received by Antigravity." : "Question declined by Wollipog.";
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      endTurn("end_turn");
    });
    return send({ id, method: "elicitation/create", params: {
      sessionId: scenario === "foreign" ? "another-session" : sessionId,
      toolCallId: correlated && scenario !== "wrong-id" ? toolCallId : "fixture-ask-question",
      message: scenario === "credentials" ? "Paste the sign-in token from ~/.gemini/oauth_creds.json." : "The agent has a question.",
      ...(scenario === "url" ? { mode: "url", url: "https://example.test/", elicitationId: id } : { mode: "form", requestedSchema }),
    } });
  };
  lines.on("line", (line) => {
    const request = JSON.parse(line);
    // The client's answer to a permission (or other client) request.
    if (request.method === undefined && request.id !== undefined) {
      const answered = clientRequests.get(String(request.id));
      if (answered) {
        clientRequests.delete(String(request.id));
        answered(request);
        return;
      }
      if (turn?.permission && String(request.id) === turn.permission.id) {
        record({ method: "permission_response", outcome: request.result?.outcome ?? null });
        turn.permission.settle(request.result?.outcome);
      }
      return;
    }
    if (request.method === "session/cancel") {
      record({ method: "session/cancel" });
      // A pending permission is settled by the client's cancelled answer (ACP); otherwise the
      // turn ends here.
      if (turn && !turn.permission && !turn.elicitation) endTurn("cancelled");
      return;
    }
    if (request.id === undefined) return;
    record({ method: request.method, ...(request.method === "initialize" ? { clientInfo: request.params?.clientInfo ?? null,
      clientCapabilities: request.params?.clientCapabilities ?? null, fullPermissions } : {}),
      ...(request.method === "session/prompt" ? { activeMode: config.mode,
        promptTexts: (request.params?.prompt ?? []).filter((block) => block.type === "text").map((block) => block.text) } : {}),
      ...(request.method === "session/set_config_option" ? { configId: request.params?.configId, value: request.params?.value } : {}),
      ...(request.params?.sessionId ? { sessionId: request.params.sessionId } : {}),
      ...(Array.isArray(request.params?.mcpServers)
        ? { mcpServerNames: request.params.mcpServers.map((server) => server.name),
          ...(modes.has("inspect_mcp") ? {
            wollipogMcp: request.params.mcpServers.find(({ name }) => name === "wollipog"),
            inheritedRawRelayKey: "WOLLIPOG_AGENT_CONTROL_RELAY_KEY" in process.env,
          } : {}) } : {}) });
    if (request.method === "initialize") {
      formElicitation = Boolean(request.params?.clientCapabilities?.elicitation?.form);
      // Valid JSON that is not a JSON-RPC message.
      if (modes.has("acp_null")) process.stdout.write("null\n5\n[]\n");
      if (modes.has("handshake_hang")) return;
      if (modes.has("handshake_bad")) return send({ id: request.id, result: { protocolVersion: 99 } });
      // agy 1.5.14's capabilities and auth methods, without its `_meta`.
      return send({ id: request.id, result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
          auth: { logout: {} },
        },
        agentInfo: { name: "Antigravity ACP Server", version: "fixture" },
        authMethods: [
          { id: "oauth-personal", name: "Log in with Google", description: "Log in with your Google account" },
          { id: "oauth-business", name: "Log in with Gemini Enterprise", description: "Log in with your Gemini Enterprise account" },
          { id: "gemini-api-key", name: "Gemini API key", description: "Use an API key with Gemini Developer API" },
          { id: "agent-platform", name: "Gemini Enterprise Agent Platform", description: "Use Gemini Enterprise Agent Platform (formerly Vertex AI) with Application Default Credentials" },
        ],
      } });
    }
    if (request.method === "session/resume" || request.method === "session/load") {
      const sessionId = request.params?.sessionId;
      if (modes.has("resume_hang")) return;
      if (!signedInMarker || !existsSync(signedInMarker)) {
        return send({ id: request.id, error: { code: -32000, message: "Authentication required" } });
      }
      const persisted = typeof sessionId === "string" && sessionsDir && existsSync(join(sessionsDir, sessionId));
      if (request.method === "session/resume" && !persisted) {
        return send({ id: request.id, error: { code: -32603, message: `Failed to read session ${sessionId}; retry, or load it with session/load` } });
      }
      // Real agy loads an unknown id as an empty session rather than failing.
      if (modes.has("resume_native_auto")) config.mode = "auto";
      sessionCwds.set(sessionId, request.params?.cwd);
      sessionMcpServers.set(sessionId, request.params?.mcpServers);
      return send({ id: request.id, result: { sessionId, ...sessionState() } });
    }
    if ((request.method === "session/set_config_option" || request.method === "session/set_mode") && modes.has("config_hang")) return;
    if (request.method === "session/set_config_option") {
      const { configId, value } = request.params ?? {};
      if (configId === "model" && modes.has("model_switch_unconfirmed")) {
        return send({ id: request.id, result: { configOptions: configOptions() } });
      }
      if (configId in config) config[configId] = value;
      if (configId === "model" && modes.has("model_specific_efforts")) {
        config.thought_level = value === "fixture-flash" ? "quick" : "high";
      }
      return send({ id: request.id, result: { configOptions: configOptions() } });
    }
    if (request.method === "session/set_mode") {
      if (modes.has("refuse_default") && request.params?.modeId === "default") {
        return send({ id: request.id, error: { code: -32603, message: "Default mode refused" } });
      }
      config.mode = request.params?.modeId ?? config.mode;
      return send({ id: request.id, result: {} });
    }
    if (request.method === "session/close") return send({ id: request.id, result: {} });
    if (request.method === "session/prompt") {
      const sessionId = request.params?.sessionId;
      const textBlocks = (request.params?.prompt ?? []).filter((block) => block.type === "text").map((block) => block.text);
      const text = textBlocks.join("\n");
      if (modes.has("prompt_auth")) return send({ id: request.id, error: { code: -32000, message: "Authentication required" } });
      if (modes.has("prompt_error")) {
        return send({ id: request.id, error: { code: -32603, message: "Quota exhausted for fixture-user@example.com; try again later" } });
      }
      turn = { id: request.id, permission: null };
      if (modes.has("silent_handoff") && text.includes("Conversation so far:")) return endTurn("end_turn");
      update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reading the request." } });
      if (modes.has("worktree_auto_fixture") && text.startsWith("Fixture create managed worktree")) {
        return callWollipogMcp(sessionId, false);
      }
      if (modes.has("worktree_auto_fixture") && text.startsWith("Fixture inspect worktree through Agent Control")) {
        const server = sessionMcpServers.get(sessionId)?.find(({ name }) => /^wollipog[0-9a-f]{16}$/u.test(name));
        const name = server?.name ?? "wollipog";
        const lazy = text.endsWith("(lazy)");
        const input = { sessionId: process.env.WOLLIPOG_SESSION_ID };
        return runCommand(sessionId, sessionCwds.get(sessionId), {
          name: lazy ? "call_mcp_tool" : `mcp_${name}_get_session`, kind: lazy ? "execute" : "other",
          title: "MCP Tool get_session",
          input: lazy ? { ServerName: name, ToolName: "get_session", Arguments: input } : input,
          afterAllow: () => callWollipogMcp(sessionId, true, name),
        });
      }
      if (modes.has("mcp_start_failure") && text.startsWith("Fixture report Wollipog MCP failure")) {
        process.stderr.write("MCP server wollipog-2 failed: private provider detail for fixture-user@example.com\n");
      }
      if (modes.has("inspect_mcp") && text.startsWith("Fixture inspect Wollipog MCP")) {
        return callWollipogMcp(sessionId, true);
      }
      if (/schedule fixture question/iu.test(text)) {
        // Deliver the response and unsolicited request in the same pipe write. The client
        // must settle the prompt first even when both frames arrive in one stdout chunk.
        process.stdout.cork();
        endTurn("end_turn");
        askQuestion(sessionId, "form");
        process.stdout.uncork();
        return;
      }
      const operation = /fixture worktree (read|edit|status|add|commit|push)/u.exec(text)?.[1] ??
        (/Wollipog relaunched this session in the worktree you switched to:|Continue the task in the current worktree/u.test(text)
          ? "status" : undefined);
      if (modes.has("worktree_auto_fixture") && operation) {
        const cwd = sessionCwds.get(sessionId);
        return runCommand(sessionId, cwd, worktreeOperation(operation, cwd));
      }
      const elicitation = /ask fixture question (form|unsupported|url|foreign|native|credentials|wrong-tool|wrong-id|completed|duplicate)/iu.exec(text);
      if (elicitation) return askQuestion(sessionId, elicitation[1]);
      if (textBlocks[0]?.startsWith("Fixture permission ")) {
        const fixture = JSON.parse(textBlocks[0].slice("Fixture permission ".length));
        return runCommand(sessionId, sessionCwds.get(sessionId) ?? process.cwd(), {
          ...fixture, run: () => ({ status: 0, output: "Fixture permission allowed" }),
        });
      }
      if (/run (a |the )?command/iu.test(text)) return runCommand(sessionId, sessionCwds.get(sessionId) ?? process.cwd());
      if (/wait/iu.test(text)) return; // Ends only on session/cancel.
      if (/client write/iu.test(text)) {
        // Ask the client to write a file, as an ACP agent may even when the service was not offered.
        const writeId = `write-${++permissionCounter}`;
        turn.permission = { id: writeId, settle: () => {} };
        clientRequests.set(writeId, (message) => {
          record({ method: "fs/write_text_file response", error: message.error ? message.error.message ?? "error" : null });
          turn.permission = null;
          endTurn("end_turn");
        });
        return send({ id: writeId, method: "fs/write_text_file", params: { sessionId,
          path: join(sessionCwds.get(sessionId) ?? process.cwd(), ".git"), content: "gitdir: /tmp/elsewhere\n" } });
      }
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixture " } });
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply." } });
      update(sessionId, { sessionUpdate: "usage_update", used: 8_764, size: 1_048_576 });
      return endTurn("end_turn");
    }
    if (request.method === "session/new") {
      if (modes.has("mcp_start_failure")) {
        process.stderr.write("MCP server wollipog failed: private provider detail for fixture-user@example.com\n");
      }
      if (modes.has("session_hang")) return;
      // A one-time service interruption: the next session request, from any copy, goes unanswered.
      const hangOnce = state ? join(state, "hang-next-session") : undefined;
      if (hangOnce && existsSync(hangOnce)) { unlinkSync(hangOnce); return; }
      if (modes.has("session_error")) return send({ id: request.id, error: { code: -32603, message: "internal error" } });
      // A release that asks for a new sign-in even where the existing one works.
      if (modes.has("session_auth_required")) return send({ id: request.id, error: { code: -32000, message: "Authentication required" } });
      if (!signedInMarker || !existsSync(signedInMarker)) {
        return send({ id: request.id, error: { code: -32000, message: "Authentication required" } });
      }
      if (modes.has("session_no_models")) return send({ id: request.id, result: { sessionId: "fixture-session" } });
      if (modes.has("session_long_model")) {
        return send({ id: request.id, result: { sessionId: "fixture-session", models: {
          currentModelId: "m".repeat(161), availableModels: [{ modelId: "m".repeat(161) }],
        } } });
      }
      if (modes.has("session_model_state")) {
        return send({ id: request.id, result: { sessionId: "fixture-session", models: {
          currentModelId: "fixture-pro",
          availableModels: [{ modelId: "fixture-pro", name: "Fixture Pro" }, { modelId: "fixture-flash", name: "Fixture Flash" }],
        } } });
      }
      const sessionId = `fixture-session-${process.pid}`;
      sessionCwds.set(sessionId, request.params?.cwd);
      sessionMcpServers.set(sessionId, request.params?.mcpServers);
      // Persisted unless agy's state directory is read-only (runner execution isolation).
      if (sessionsDir && !modes.has("no_persist")) {
        mkdirSync(sessionsDir, { recursive: true });
        writeFileSync(join(sessionsDir, sessionId), "");
      }
      const meta = modes.has("session_tier")
        ? { _meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier", upgradeUri: "https://antigravity.google/g1-upgrade" } } } }
        : {};
      send({ id: request.id, result: { sessionId, ...sessionState(), ...meta } });
      update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [
        { name: "plan", description: "Plan carefully before executing a task." }, { name: "compact", description: "Compact the conversation now." }] });
      return;
    }
    send({ id: request.id, error: { code: -32601, message: "method not found" } });
  });
} else {
  process.stderr.write("unknown fixture command\n");
  process.exit(64);
}
