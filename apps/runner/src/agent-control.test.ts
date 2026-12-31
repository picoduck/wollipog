import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, type AgentDefinition, type SessionLaunchSpec } from "@wollipog/protocol";
import {
  agentControlMcpConfigPath,
  agentControlCliPath,
  agentControlRegistrationsToResend,
  applyAgentControlRegistrationAnswer,
  revalidateLiveAgentControl,
  agentControlTokenPath,
  agentControlReadyPath,
  INTEGRATION_ISOLATION_NEEDS_NEWER_WOLLIPOG,
  ORCHESTRATOR_PERMISSIONS_NEED_NEWER_WOLLIPOG,
  forgetAgentControlRegistrationAnswers,
  isCurrentAgentControlCredential,
  noteAgentControlRegistrationSent,
  markAgentControlCredentialReady,
  markAgentControlCredentialRejected,
  piAgentControlExtensionPath,
  provisionAgentControl,
  relayAgentControlRequest,
  removeAgentControlFiles,
  sweepAgentControlFiles,
  wslAgentControlLaunch,
  type AgentControlHost,
} from "./agent-control.js";
import {
  AGENT_CONTROL_RELAY_ENDPOINT_ENV,
  AGENT_CONTROL_RELAY_KEY_ENV,
} from "./agent-control-relay.js";
import { AGENT_CONTROL_RELAY_FIFO_ENV, agentControlFifoRelayBase } from "./agent-control-fifo-relay.js";
import { CLAUDE_WOLLIPOG_MCP_TIMEOUT_MS } from "./claude-wollipog-mcp.js";
import { PULL_REQUEST_WAIT_MAX_TIMEOUT_MS, PULL_REQUEST_WAIT_READ_GRACE_MS } from "./pull-request-wait.js";
import {
  CLAUDE_AGENT_ACP_ORCHESTRATOR_VERSION,
  CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING,
  CODEX_WOLLIPOG_MCP_TOOL_TIMEOUT_SEC,
  SESSION_CODEX_MCP_MARKER,
} from "./orchestrator-preset.js";
import { claudeHookSettingsPath, provisionClaudeHooks, resetClaudeGuardState } from "./hook-settings.js";
import { PI_ORCHESTRATOR_PRESET_TOOLS_ENV, PI_SECURITY_REQUEST_NONCE_ENV } from "./pi-agent-control-extension.js";
import { COMMAND_APPROVAL_PATH, RUNNER_NETWORK_NAMESPACE_ENV, SESSION_NETWORK_ENV, type CommandApproval } from "./browser-preflight.js";
import { WSL_AGENT_CONTROL_PRIVATE_DIR } from "./wsl-agent-control.js";

function spec(driver: SessionLaunchSpec["driver"] = "codex"): SessionLaunchSpec {
  return {
    sessionId: "s_agent",
    workspaceId: "ws",
    workspacePath: "/repo",
    agentId: "codex",
    command: "codex",
    args: [],
    env: { PROVIDER_SETTING: "kept" },
    useWorktree: false,
    executionTarget: {
      id: "native",
      runnerId: "r1",
      kind: "local",
      workspaceStrategy: "in_place",
      adapter: "host",
      boundaries: { filesystem: "host", network: "inherit", credentials: "host", lifecycle: "runner" },
    },
    driver,
    context: { kind: "native" },
  };
}

test("injected POSIX CLI launcher carries Node and single-executable re-entry arguments", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-cli-launcher-"));
  try {
    const nodeEntry = join(root, "entry with ' quotes.mjs");
    writeFileSync(nodeEntry, "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    const singleEntry = join(root, "runner with ' quotes");
    writeFileSync(singleEntry, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)))\n`, { mode: 0o700 });
    for (const [name, host] of [
      ["node", { isSea: false, execPath: process.execPath, execArgv: [], scriptPath: nodeEntry }],
      ["single", { isSea: true, execPath: singleEntry, execArgv: [] }],
    ] as const) {
      const launch = spec();
      launch.sessionId = `s_${name}`;
      provisionAgentControl(launch, {
        controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
        executionIsolationMode: "bwrap",
      }, () => {}, { ...host, configDir: root, platform: "linux" });
      assert.equal(launch.env.WOLLIPOG_CLI, agentControlCliPath(root, launch.sessionId));
      assert.equal(launch.env.WOLLIPOG_CLI_ARGS, "");
      assert.equal(statSync(launch.env.WOLLIPOG_CLI!).mode & 0o777, 0o700);
      const result = spawnSync(launch.env.WOLLIPOG_CLI!, ["session", "list", "with spaces", "quote'"],
        { encoding: "utf8", cwd: tmpdir() });
      assert.equal(result.status, 0, result.stderr);
      assert.notEqual(result.stdout, "", `${name}: ${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout), ["--wollipog-cli", "session", "list", "with spaces", "quote'"]);
      // Appending the variable unquoted, as a shell user would, must add no argument (#3527).
      const appended = spawnSync("/bin/sh", ["-c", '"$WOLLIPOG_CLI" $WOLLIPOG_CLI_ARGS session list --json'], {
        encoding: "utf8", cwd: tmpdir(),
        env: { ...process.env, WOLLIPOG_CLI: launch.env.WOLLIPOG_CLI!, WOLLIPOG_CLI_ARGS: launch.env.WOLLIPOG_CLI_ARGS! },
      });
      assert.equal(appended.status, 0, appended.stderr);
      assert.deepEqual(JSON.parse(appended.stdout), ["--wollipog-cli", "session", "list", "--json"]);
      removeAgentControlFiles(launch.sessionId, root);
      assert.equal(existsSync(launch.env.WOLLIPOG_CLI!), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native Windows retains a safe argument-array CLI fallback", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-cli-windows-"));
  try {
    const launch = spec();
    provisionAgentControl(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
    }, () => {}, { isSea: true, execPath: "C:\\wollipog-runner.exe", execArgv: [],
      configDir: root, platform: "win32" });
    assert.equal(launch.env.WOLLIPOG_CLI, "C:\\wollipog-runner.exe");
    assert.deepEqual(JSON.parse(launch.env.WOLLIPOG_CLI_ARGS!), ["--wollipog-cli"]);
    assert.equal(existsSync(agentControlCliPath(root, launch.sessionId)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a delegated image reviewer launches with only its two review tools, or not at all (#4074)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-image-reviewer-control-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root, platform: "linux",
    };
    const control = { controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap" as const };
    const launch = spec("claude-code");
    launch.agentId = "claude";
    launch.command = "claude";
    // User flags that would widen the reviewer are replaced, never kept beside the preset.
    launch.args = ["--allowedTools", "Bash", "--dangerously-skip-permissions", "--mcp-config", "/home/user/extra.json"];
    launch.uiEvidenceReviewer = { reviewId: "uiimgreview_1" };
    provisionAgentControl(launch, control, () => {}, host);
    const args = [...launch.args];
    assert.equal(launch.env.WOLLIPOG_PERMISSION_PRESET, "ui_evidence_reviewer");
    const value = (flag: string) => launch.args[launch.args.indexOf(flag) + 1];
    assert.equal(value("--tools"), "", "no built-in tools");
    assert.equal(value("--allowedTools"), "mcp__wollipog__review_evidence_image,mcp__wollipog__submit_evidence_verdict");
    assert.equal(value("--permission-mode"), "dontAsk");
    assert.equal(value("--setting-sources"), "");
    assert.ok(launch.args.includes("--strict-mcp-config"));
    assert.ok(launch.args.includes("--disable-slash-commands"));
    assert.equal(launch.args.includes("--dangerously-skip-permissions"), false);
    assert.equal(launch.args.includes("Bash"), false);
    assert.deepEqual(launch.args.flatMap((arg, index) => arg === "--mcp-config" ? [launch.args[index + 1]] : []),
      [agentControlMcpConfigPath(root, launch.sessionId)], "only the runner's own management server");
    const mcp = JSON.parse(readFileSync(agentControlMcpConfigPath(root, launch.sessionId), "utf8"));
    assert.equal(mcp.mcpServers.wollipog.env.WOLLIPOG_PERMISSION_PRESET, "ui_evidence_reviewer",
      "the management server serves the reviewer role");
    provisionAgentControl(launch, control, () => {}, host);
    assert.deepEqual(launch.args, args, "resume is idempotent");

    for (const [label, refused, options] of [
      ["Codex", Object.assign(spec("codex"), { uiEvidenceReviewer: { reviewId: "r" } }), control],
      ["an Orchestrator", Object.assign(spec("claude-code"), { uiEvidenceReviewer: { reviewId: "r" }, role: "orchestrator",
        config: { permissionMode: "orchestrator" } }), control],
      ["an older control plane", Object.assign(spec("claude-code"), { uiEvidenceReviewer: { reviewId: "r" } }),
        { ...control, controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.delegatedImageEvidenceReview - 1 }],
      ["a WSL context", Object.assign(spec("claude-code"), { uiEvidenceReviewer: { reviewId: "r" },
        context: { kind: "wsl", distro: "Ubuntu" } }), control],
    ] as const) {
      const refusedSpec = refused as SessionLaunchSpec;
      refusedSpec.sessionId = `s_refused_${label.replace(/\W+/gu, "_")}`;
      assert.throws(() => provisionAgentControl(refusedSpec, options, () => {}, host),
        /delegated image reviewer launches only/u, label);
      assert.equal(existsSync(agentControlTokenPath(root, refusedSpec.sessionId)), false, `${label}: no credential before refusal`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("orchestrator provisioning restricts native tools and refuses unsupported launch boundaries", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-orchestrator-control-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root, platform: "linux",
    };
    const control = { controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap" as const,
      orchestratorProjectPaths: ["/other-project", "C:\\other-project"] };
    for (const driver of ["codex", "claude-code"] as const) {
      const launch = spec(driver);
      launch.config = { permissionMode: "orchestrator" };
      provisionAgentControl(launch, control, () => {}, host);
      const args = [...launch.args];
      assert.equal(launch.env.WOLLIPOG_PERMISSION_PRESET, "orchestrator");
      provisionAgentControl(launch, control, () => {}, host);
      assert.deepEqual(launch.args, args, "resume is idempotent");
      assert.ok(launch.args.includes(driver === "codex" ? "--strict-config" : "--strict-mcp-config"));
      if (driver === "claude-code") {
        assert.deepEqual(launch.args.flatMap((arg, index) => arg === "--add-dir" ? [launch.args[index + 1]] : []),
          ["/other-project", "/repo"]);
      }
    }
    const acp = spec("acp");
    acp.command = "npx";
    acp.args = ["-y", `@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_ORCHESTRATOR_VERSION}`];
    acp.config = { permissionMode: "orchestrator" };
    acp.acpSessionContext = {
      additionalDirectories: ["/ambient"],
      mcpServers: [{ type: "stdio", name: "ambient", command: "ambient", args: [] }],
    };
    const acpAgent: AgentDefinition = {
      id: acp.agentId,
      name: "Claude Agent",
      command: acp.command,
      args: [...acp.args],
      env: {},
      driver: "acp",
      context: { kind: "native" },
      source: "config",
    };
    provisionAgentControl(acp, { ...control, orchestratorAgent: acpAgent }, () => {}, host);
    assert.deepEqual(acp.args, acpAgent.args);
    assert.deepEqual(acp.acpSessionContext?.additionalDirectories, ["/other-project", "/repo"]);
    assert.deepEqual(acp.acpSessionContext?.mcpServers?.map((server) => server.name), ["wollipog"]);
    const acpMcp = acp.acpSessionContext?.mcpServers?.[0];
    assert.equal(acpMcp?.type, "stdio");
    if (acpMcp?.type === "stdio") {
      assert.equal(acpMcp.command, "/opt/runner");
      assert.deepEqual(acpMcp.args, ["--agent-control-mcp"]);
      assert.deepEqual(acpMcp.env?.WOLLIPOG_SESSION_TOKEN_FILE, { fromEnv: "WOLLIPOG_SESSION_TOKEN_FILE" });
    }

    const windows = spec("claude-code");
    windows.sessionId = "s_windows_refused";
    windows.workspacePath = "C:\\repo";
    windows.config = { permissionMode: "orchestrator" };
    assert.throws(() => provisionAgentControl(windows, control, () => {}, { ...host, platform: "win32" }),
      /attested native filesystem boundary/);
    assert.equal(existsSync(agentControlTokenPath(root, windows.sessionId)), false);

    const generic = spec("acp");
    generic.sessionId = "s_generic_acp";
    generic.config = { permissionMode: "orchestrator" };
    assert.throws(() => provisionAgentControl(generic, {
      ...control,
      registerCredential: () => assert.fail("unsupported ACP must fail before credential minting"),
    }, () => {}, host), /exact audited/);
    assert.equal(existsSync(agentControlTokenPath(root, generic.sessionId)), false);

    const old = spec("codex");
    old.config = { permissionMode: "orchestrator" };
    assert.throws(() => provisionAgentControl(old, { ...control,
      controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionOrchestration - 1,
    }, () => {}, host), /supported native/);

    const wsl = spec("acp");
    wsl.sessionId = "s_wsl";
    wsl.config = { permissionMode: "orchestrator" };
    wsl.context = { kind: "wsl", distro: "Ubuntu" };
    const container = spec("acp");
    container.sessionId = "s_container";
    container.config = { permissionMode: "orchestrator" };
    container.executionTarget = { ...container.executionTarget!, adapter: "container", kind: "container" };
    const cloud = spec("acp");
    cloud.sessionId = "s_cloud";
    cloud.config = { permissionMode: "orchestrator" };
    cloud.executionTarget = { ...cloud.executionTarget!, adapter: "cloud", kind: "cloud" };
    for (const launch of [wsl, container, cloud]) {
      assert.throws(() => provisionAgentControl(launch, control, () => {}, host), /supported native/);
      assert.equal(existsSync(agentControlTokenPath(root, launch.sessionId)), false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("discovery-verified Pi receives a private Agent Control extension and strict Orchestrator flags", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-pi-agent-control-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root, platform: "linux",
    };
    const control = {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap" as const,
    };
    const ordinary = spec("pi");
    ordinary.agentId = "pi";
    ordinary.command = "pi";
    const piAgent: AgentDefinition = {
      id: "pi", name: "Pi", command: "pi", args: [], env: {}, driver: "pi",
      context: { kind: "native" }, piAgentControl: { protocolVersion: 1 },
    };
    provisionAgentControl(ordinary, { ...control, orchestratorAgent: piAgent }, () => {}, host);
    const extension = piAgentControlExtensionPath(root, ordinary.sessionId);
    if (process.platform !== "win32") assert.equal(statSync(extension).mode & 0o777, 0o600);
    assert.match(readFileSync(extension, "utf8"), /registerTool/);
    assert.equal(ordinary.args[ordinary.args.indexOf("--extension") + 1], extension);
    assert.equal(ordinary.env.WOLLIPOG_PI_AGENT_CONTROL_COMMAND, "/opt/runner");
    assert.deepEqual(JSON.parse(ordinary.env.WOLLIPOG_PI_AGENT_CONTROL_ARGS!), ["--agent-control-mcp"]);
    assert.match(ordinary.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE ?? "", /^[A-Za-z0-9_-]{32}$/u);
    assert.match(ordinary.env[PI_SECURITY_REQUEST_NONCE_ENV] ?? "", /^[A-Za-z0-9_-]{32}$/u);
    provisionAgentControl(ordinary, { ...control,
      orchestratorAgent: { ...piAgent, piAgentControl: undefined },
    }, () => {}, host);
    assert.equal(ordinary.env.WOLLIPOG_CLI, agentControlCliPath(root, ordinary.sessionId));
    assert.equal(ordinary.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE, undefined);
    assert.equal(ordinary.env[PI_SECURITY_REQUEST_NONCE_ENV], undefined);
    assert.equal(ordinary.args.includes("--extension"), false);
    assert.equal(existsSync(extension), false, "lost attestation removes the stale runner-owned extension");

    const ordinaryUnverified = spec("pi");
    ordinaryUnverified.sessionId = "s_unverified_ordinary_pi";
    ordinaryUnverified.agentId = "pi";
    ordinaryUnverified.command = "pi";
    provisionAgentControl(ordinaryUnverified, { ...control,
      orchestratorAgent: { ...piAgent, piAgentControl: undefined },
    }, () => {}, host);
    assert.equal(ordinaryUnverified.env.WOLLIPOG_CLI, agentControlCliPath(root, ordinaryUnverified.sessionId));
    assert.equal(existsSync(agentControlTokenPath(root, ordinaryUnverified.sessionId)), true);
    assert.equal(ordinaryUnverified.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE, undefined);
    assert.equal(ordinaryUnverified.args.includes("--extension"), false);

    const orchestrator = spec("pi");
    orchestrator.sessionId = "s_pi_orchestrator";
    orchestrator.agentId = "pi";
    orchestrator.command = "pi";
    orchestrator.config = { permissionMode: "orchestrator" };
    provisionAgentControl(orchestrator, { ...control, orchestratorAgent: piAgent }, () => {}, host);
    const args = [...orchestrator.args];
    provisionAgentControl(orchestrator, { ...control, orchestratorAgent: piAgent }, () => {}, host);
    assert.deepEqual(orchestrator.args, args, "Pi resume replaces rather than stacks controlled flags");
    assert.ok(orchestrator.args.includes("--no-extensions"));
    assert.equal(orchestrator.args[orchestrator.args.indexOf("--exclude-tools") + 1], "bash,edit,write");
    assert.equal(orchestrator.args.filter((arg) => arg === "--extension").length, 1);

    const unverified = spec("pi");
    unverified.sessionId = "s_unverified_pi";
    unverified.agentId = "pi";
    unverified.command = "pi";
    unverified.config = { permissionMode: "orchestrator" };
    assert.throws(() => provisionAgentControl(unverified, { ...control,
      orchestratorAgent: { ...piAgent, piAgentControl: undefined },
    }, () => {}, host), /discovery-verified Pi extension bridge/);
    assert.equal(existsSync(agentControlTokenPath(root, unverified.sessionId)), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a non-strict Pi Orchestrator launches as a normal session plus only the Orchestrator instructions", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-pi-additive-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root, platform: "linux",
    };
    const control = {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap" as const,
    };
    // Deliberately narrowing user flags: the additive contract must preserve every one of them.
    const userArgs = ["--no-skills", "--exclude-tools", "write", "--append-system-prompt", "Be terse."];
    const piAgent: AgentDefinition = {
      id: "pi", name: "Pi", command: "pi", args: [...userArgs], env: {}, driver: "pi",
      context: { kind: "native" }, piAgentControl: { protocolVersion: 1 },
    };
    const build = (sessionId: string, extra: Partial<SessionLaunchSpec>): SessionLaunchSpec => {
      const s = spec("pi");
      s.sessionId = sessionId;
      s.agentId = "pi";
      s.command = "pi";
      s.args = [...userArgs];
      return Object.assign(s, extra);
    };
    const normalized = (s: SessionLaunchSpec) => s.args.map((arg) =>
      arg === piAgentControlExtensionPath(root, s.sessionId) ? "<extension>" : arg);

    const ordinary = build("s_pi_normal", { config: { permissionMode: "default" } });
    provisionAgentControl(ordinary, { ...control, orchestratorAgent: piAgent }, () => {}, host);

    const additive = build("s_pi_additive", {
      config: { permissionMode: "default" },
      orchestrator: { strictProjectIsolation: false },
    });
    provisionAgentControl(additive, { ...control, orchestratorAgent: piAgent }, () => {}, host);

    // Pi's `-c` is its boolean Continue flag, not a Codex config override, so a following token
    // that happens to read like `mcp_servers.wollipog=...` is a prompt, never a reserved-name
    // collision. The Codex guard must not reach a Pi launch.
    const continued = ["-c", 'mcp_servers.wollipog={ command = "mine" }'];
    const continuedAgent: AgentDefinition = { ...piAgent, args: [...continued] };
    const continuedLaunch = build("s_pi_continue", {
      config: { permissionMode: "default" },
      orchestrator: { strictProjectIsolation: false },
    });
    continuedLaunch.args = [...continued];
    assert.doesNotThrow(() => provisionAgentControl(
      continuedLaunch, { ...control, orchestratorAgent: continuedAgent }, () => {}, host,
    ));
    assert.deepEqual(continuedLaunch.args.slice(0, 2), continued, "the user's Pi arguments are untouched");

    // The two launches differ by exactly the Orchestrator instructions.
    assert.deepEqual(normalized(additive).slice(0, normalized(ordinary).length), normalized(ordinary),
      "the additive Pi launch extends the ordinary one without rewriting it");
    const extra = normalized(additive).slice(normalized(ordinary).length);
    assert.equal(extra.length, 2);
    assert.equal(extra[0], "--append-system-prompt");
    assert.match(extra[1]!, /^You are running with the Wollipog Orchestrator role/);
    assert.match(extra[1]!, /Strict Project Isolation is disabled/);

    // Every user flag survives, and none of the coupled preset's restrictions appear.
    assert.equal(additive.args[additive.args.indexOf("--exclude-tools") + 1], "write",
      "the user's own tool denylist is untouched");
    assert.ok(additive.args.includes("--no-skills"));
    for (const forbidden of ["--no-extensions", "--no-prompt-templates", "--no-context-files", "--tools"]) {
      assert.equal(additive.args.includes(forbidden), false, `${forbidden} would narrow the ordinary launch`);
    }
    assert.equal(additive.args.filter((arg) => arg === "--append-system-prompt").length, 2,
      "Pi accumulates appends, so the user's own is kept alongside the runner's");

    // The orchestration tool catalog is selected by the role marker; the preset's tool
    // re-activation marker must NOT be set, or it would re-enable tools the user excluded.
    assert.equal(additive.env.WOLLIPOG_PERMISSION_PRESET, "orchestrator");
    assert.equal(additive.env[PI_ORCHESTRATOR_PRESET_TOOLS_ENV], undefined,
      "the additive role never force-activates tools the user's launch removed");
    assert.equal(ordinary.env.WOLLIPOG_PERMISSION_PRESET, undefined);
    assert.equal(additive.args[additive.args.indexOf("--extension") + 1],
      piAgentControlExtensionPath(root, additive.sessionId), "the Wollipog tool bridge is still loaded");

    // The coupled preset still restricts the launch and sets the tool re-activation marker. It
    // replaces Pi's whole controlled surface, so its identity check compares against the
    // preset-stripped baseline and a catalog carrying those flags cannot use it at all.
    const plainAgent: AgentDefinition = { ...piAgent, args: [] };
    const preset = build("s_pi_preset", {
      args: [],
      config: { permissionMode: "orchestrator" },
      orchestrator: { strictProjectIsolation: true },
    });
    provisionAgentControl(preset, { ...control, orchestratorAgent: plainAgent }, () => {}, host);
    assert.equal(preset.env[PI_ORCHESTRATOR_PRESET_TOOLS_ENV], "1");
    assert.ok(preset.args.includes("--no-extensions"));
    assert.equal(preset.args[preset.args.indexOf("--exclude-tools") + 1], "bash,edit,write");

    // Re-provisioning is idempotent: resume must not stack the instructions.
    const before = [...additive.args];
    provisionAgentControl(additive, { ...control, orchestratorAgent: piAgent }, () => {}, host);
    assert.deepEqual(additive.args, before, "Pi resume replaces rather than stacks the additive flags");

    // A stale preset marker left in the launch environment never survives into an additive or
    // ordinary launch: provisioning clears it before re-establishing the markers this shape needs.
    const stale = build("s_pi_stale_marker", {
      config: { permissionMode: "default" },
      orchestrator: { strictProjectIsolation: false },
    });
    stale.env[PI_ORCHESTRATOR_PRESET_TOOLS_ENV] = "1";
    provisionAgentControl(stale, { ...control, orchestratorAgent: piAgent }, () => {}, host);
    assert.equal(stale.env[PI_ORCHESTRATOR_PRESET_TOOLS_ENV], undefined);
    const staleOrdinary = build("s_pi_stale_ordinary", { config: { permissionMode: "default" } });
    staleOrdinary.env[PI_ORCHESTRATOR_PRESET_TOOLS_ENV] = "1";
    provisionAgentControl(staleOrdinary, { ...control, orchestratorAgent: piAgent }, () => {}, host);
    assert.equal(staleOrdinary.env[PI_ORCHESTRATOR_PRESET_TOOLS_ENV], undefined);

    // Strict Project Isolation still requires the coupled preset.
    assert.throws(() => provisionAgentControl(build("s_pi_strict", {
      config: { permissionMode: "default" }, orchestrator: { strictProjectIsolation: true },
    }), { ...control, orchestratorAgent: piAgent }, () => {}, host),
      /Strict Project Isolation requires the Orchestrator preset/);

    // An older control plane cannot request the additive Pi shape. The sentence names what to update;
    // the versions go only to the runner log.
    const piRefusalLog: string[] = [];
    assert.throws(() => provisionAgentControl(build("s_pi_old", {
      config: { permissionMode: "default" }, orchestrator: { strictProjectIsolation: false },
    }), {
      ...control,
      controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorAdditivePi - 1,
      orchestratorAgent: piAgent,
    }, (line) => piRefusalLog.push(line), host), (error: Error) => error.message === ORCHESTRATOR_PERMISSIONS_NEED_NEWER_WOLLIPOG);
    assert.equal(ORCHESTRATOR_PERMISSIONS_NEED_NEWER_WOLLIPOG,
      "An Orchestrator with independent provider permissions on this harness needs a newer version of Wollipog. Update Wollipog and try again.");
    assert.deepEqual(piRefusalLog, [`agent control s_pi_old: refused orchestratorAdditivePi; control plane protocol ${
      RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorAdditivePi - 1}, requires ${RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorAdditivePi}`]);

    // The verified bridge is still required for the additive shape.
    assert.throws(() => provisionAgentControl(build("s_pi_nobridge", {
      config: { permissionMode: "default" }, orchestrator: { strictProjectIsolation: false },
    }), { ...control, orchestratorAgent: { ...piAgent, piAgentControl: undefined } }, () => {}, host),
      /discovery-verified Pi extension bridge/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an additive ACP Orchestrator is refused rather than launched under an ungoverned permission mode", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-acp-additive-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root, platform: "linux",
    };
    const acp = spec("acp");
    acp.sessionId = "s_acp_additive";
    acp.command = "npx";
    acp.args = [`@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_ORCHESTRATOR_VERSION}`];
    acp.config = { permissionMode: "default" };
    acp.orchestrator = { strictProjectIsolation: false };
    // ACP has no entry in ORCHESTRATOR_ADDITIVE_CAPABILITY, so the additive branch refuses first.
    assert.throws(() => provisionAgentControl(acp, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap",
    }, () => {}, host), /native Claude Code, Codex, and Pi Orchestrators/);
    assert.equal(existsSync(agentControlTokenPath(root, acp.sessionId)), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("verified Direct WSL rotates credentials and provisions only the target-local helper and launcher", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wsl-agent-control-"));
  try {
    const installs: string[] = [];
    let helperFinished = false;
    const host: AgentControlHost = { isSea: true, execPath: "C:\\runner.exe", execArgv: [], configDir: root,
      installWslHelper: async (distro) => {
        helperFinished = false;
        installs.push(`helper:${distro}`);
        await Promise.resolve();
        helperFinished = true;
      },
      installWslLauncher: async (distro) => {
        assert.equal(helperFinished, true, "shared root-owned install directory is initialized serially");
        installs.push(`launcher:${distro}`);
      } };
    const launch = spec("codex-app-server");
    launch.context = { kind: "wsl", distro: "Ubuntu-24.04" };
    launch.config = { permissionMode: "orchestrator" };
    const agent: AgentDefinition = { id: launch.agentId, name: "Codex WSL", command: launch.command,
      args: [], env: {}, driver: "codex-app-server", context: launch.context,
      wslAgentControl: { protocolVersion: 1, nodeRuntime: "/usr/bin/node",
        safeLauncherProtocolVersion: 1, bwrapRuntime: "/usr/bin/bwrap" } };
    const hashes: string[] = [];
    const control = { controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap" as const,
      orchestratorAgent: agent, registerCredentialAndWait: async (_id: string, hash: string) => {
        hashes.push(hash);
        markAgentControlCredentialReady(root, launch.sessionId, hash);
      } };
    await provisionAgentControl(launch, control, () => {}, host);
    const first = wslAgentControlLaunch(launch.sessionId)!;
    assert.equal(first.distro, "Ubuntu-24.04");
    assert.equal(first.nodeRuntime, "/usr/bin/node");
    assert.equal(first.tokenFile, agentControlTokenPath(root, launch.sessionId));
    assert.equal(JSON.stringify(launch).includes(first.token), false, "credential stays out of launch metadata");
    assert.equal(launch.env.WOLLIPOG_CLI, `${WSL_AGENT_CONTROL_PRIVATE_DIR}/cli`);
    assert.equal(launch.env.WOLLIPOG_CLI_ARGS, "");
    assert.ok(launch.args.some((arg) => arg.includes('"WOLLIPOG_AGENT_CONTROL_SOCKET" = "/tmp/wollipog-agent-control/control.sock"')),
      "Codex MCP receives the private socket explicitly instead of relying on ambient inheritance");
    assert.ok(launch.args.includes("--strict-config"));

    const unsupported = { ...spec("codex-app-server"), sessionId: "s_provider_mode", context: launch.context,
      config: { permissionMode: "orchestrator" as const } };
    await assert.rejects(async () => provisionAgentControl(unsupported, {
      ...control, executionIsolationMode: "provider", orchestratorAgent: { ...agent, id: unsupported.agentId },
    }, () => {}, host), /verified Direct WSL bridge/u);
    assert.equal(wslAgentControlLaunch(unsupported.sessionId), undefined);
    assert.equal(existsSync(agentControlTokenPath(root, unsupported.sessionId)), false,
      "unsupported isolation fails before credential or target-local provisioning");

    await provisionAgentControl(launch, control, () => {}, host);
    const second = wslAgentControlLaunch(launch.sessionId)!;
    assert.notEqual(second.token, first.token, "every WSL provider restart rotates the credential");
    assert.notEqual(hashes[1], hashes[0]);
    assert.deepEqual(installs, ["helper:Ubuntu-24.04", "launcher:Ubuntu-24.04",
      "helper:Ubuntu-24.04", "launcher:Ubuntu-24.04"]);
    removeAgentControlFiles(launch.sessionId, root);
    assert.equal(wslAgentControlLaunch(launch.sessionId), undefined);

    const missing = { ...spec("codex-app-server"), sessionId: "s_missing_distro", context: launch.context,
      config: { permissionMode: "orchestrator" as const } };
    await assert.rejects(async () => provisionAgentControl(missing, {
      ...control,
      orchestratorAgent: { ...agent, id: missing.agentId },
      registerCredentialAndWait: async (sessionId, hash) => markAgentControlCredentialReady(root, sessionId, hash),
    }, () => {}, { ...host, installWslHelper: async () => { throw new Error("distro disappeared"); } }),
    /distro disappeared/);
    assert.equal(wslAgentControlLaunch(missing.sessionId), undefined);
    assert.equal(existsSync(agentControlTokenPath(root, missing.sessionId)), false,
      "failed creation after distro removal revokes the rotated credential");

    const generic = { ...spec("acp"), context: launch.context, config: { permissionMode: "orchestrator" as const } };
    await assert.rejects(async () => provisionAgentControl(generic, { ...control, orchestratorAgent: { ...agent, driver: "acp" } }, () => {}, host), /supported native harness or verified Direct WSL/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("native sessions receive a purpose-bound token file and CLI environment without plaintext persistence", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-"));
  try {
    const host: AgentControlHost = {
      isSea: true,
      execPath: "/opt/wollipog-runner",
      execArgv: [],
      configDir: root,
    };
    const launch = spec();
    const registrations: Array<[string, string]> = [];
    provisionAgentControl(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      registerCredential: (id, hash) => registrations.push([id, hash]),
    }, () => {}, host);

    const tokenFile = agentControlTokenPath(root, launch.sessionId);
    const token = readFileSync(tokenFile, "utf8");
    assert.match(token, /^wollipoga_[A-Za-z0-9_-]{43}$/u);
    if (process.platform !== "win32") assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(launch.env.PROVIDER_SETTING, "kept");
    assert.equal(launch.env.WOLLIPOG_SESSION_TOKEN_FILE, tokenFile);
    assert.equal(launch.env.WOLLIPOG_SESSION_CREDENTIAL_READY_FILE, agentControlReadyPath(root, launch.sessionId));
    assert.equal(launch.env.WOLLIPOG_SESSION_ID, launch.sessionId);
    assert.equal(launch.env.WOLLIPOG_CLI, process.platform === "win32"
      ? "/opt/wollipog-runner" : agentControlCliPath(root, launch.sessionId));
    assert.equal(launch.env.WOLLIPOG_CLI_ARGS, process.platform === "win32" ? '["--wollipog-cli"]' : "");
    assert.equal(JSON.stringify(launch).includes(token), false, "plaintext token never enters launch metadata");
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0]![0], launch.sessionId);
    assert.match(registrations[0]![1], /^[0-9a-f]{64}$/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider-mode Agent Control keeps the registered credential in runner memory across launch and resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-provider-agent-control-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/wollipog-runner", execArgv: [], configDir: root, platform: "linux",
    };
    const launch = spec("claude-code");
    const hashes: string[] = [];
    const control = {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "provider" as const,
      providerRelayEndpoint: "tcp://127.0.0.1:4318",
      registerCredential: (_id: string, hash: string) => hashes.push(hash),
    };
    provisionAgentControl(launch, control, () => {}, host);

    assert.equal(existsSync(agentControlTokenPath(root, launch.sessionId)), false);
    assert.equal(existsSync(agentControlReadyPath(root, launch.sessionId)), false);
    assert.equal(launch.env.WOLLIPOG_SESSION_TOKEN_FILE, undefined);
    assert.equal(launch.env.WOLLIPOG_SESSION_CREDENTIAL_READY_FILE, undefined);
    assert.equal(launch.env[AGENT_CONTROL_RELAY_ENDPOINT_ENV], control.providerRelayEndpoint);
    const relayKey = launch.env[AGENT_CONTROL_RELAY_KEY_ENV];
    assert.ok(relayKey);
    assert.doesNotMatch(relayKey, /^wollipoga_/u, "the provider receives no control-plane bearer");
    const mcpConfig = readFileSync(agentControlMcpConfigPath(root, launch.sessionId), "utf8");
    assert.equal(mcpConfig.includes("WOLLIPOG_SESSION_TOKEN_FILE"), false);

    markAgentControlCredentialReady(root, launch.sessionId, hashes[0]!);
    const planted = "wollipoga_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    writeFileSync(agentControlTokenPath(root, launch.sessionId), planted, { mode: 0o600 });
    writeFileSync(agentControlReadyPath(root, launch.sessionId), createHash("sha256").update(planted).digest("hex"));
    let observedAuthorization = "";
    const response = await relayAgentControlRequest(launch.sessionId, {
      key: relayKey,
      method: "GET",
      path: "/api/sessions?limit=1",
    }, new AbortController().signal, async (input, init) => {
      observedAuthorization = new Headers(init?.headers).get("authorization") ?? "";
      assert.equal(new Headers(init?.headers).get("x-wollipog-agent-session"), launch.sessionId);
      assert.equal(String(input), "http://127.0.0.1:4317/api/sessions?limit=1");
      return new Response('{"sessions":[]}', { status: 200 });
    });
    assert.equal(response.status, 200);
    assert.match(observedAuthorization, /^Bearer wollipoga_[A-Za-z0-9_-]{43}$/u);
    assert.notEqual(observedAuthorization, `Bearer ${planted}`, "a planted file never selects the accepted credential");
    await assert.rejects(() => relayAgentControlRequest(launch.sessionId, {
      key: relayKey,
      method: "GET",
      path: "/\\example.com/api/sessions",
    }, new AbortController().signal), /destination changed origin/,
    "the origin comparison rejects WHATWG backslash authority escapes");

    provisionAgentControl(launch, control, () => {}, host);
    assert.equal(hashes[1], hashes[0], "resume re-registers the same runner-memory credential");
    assert.equal(existsSync(agentControlTokenPath(root, launch.sessionId)), false, "resume removes planted files");
    assert.equal(existsSync(agentControlReadyPath(root, launch.sessionId)), false);
    await assert.rejects(() => relayAgentControlRequest(launch.sessionId, {
      key: `${relayKey}x`, method: "GET", path: "/api/sessions",
    }, new AbortController().signal), /authentication failed/);

    removeAgentControlFiles(launch.sessionId, root);
    provisionAgentControl(launch, control, () => {}, host);
    assert.notEqual(hashes[2], hashes[0], "runner-lifecycle loss mints a fresh credential");
  } finally {
    removeAgentControlFiles("s_agent", root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unacknowledged registration is re-sent until answered, and only for the current credential (#1841)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-resend-"));
  const launch = { ...spec("claude-code"), sessionId: "s_resend" };
  try {
    const host: AgentControlHost = { isSea: true, execPath: "/runner", execArgv: [], configDir: root, platform: "linux" };
    const hashes: string[] = [];
    const control = {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "provider" as const,
      providerRelayEndpoint: "tcp://127.0.0.1:4318",
      registerCredential: (_id: string, hash: string) => hashes.push(hash),
    };
    const due = (minAgeMs: number, now: number) => agentControlRegistrationsToResend(minAgeMs, now)
      .filter((registration) => registration.sessionId === launch.sessionId);

    const sent = Date.now();
    provisionAgentControl(launch, control, () => {}, host);
    const first = hashes[0]!;
    assert.deepEqual(due(2_000, sent + 1_000), [], "a registration just sent is not retried yet");
    assert.deepEqual(due(2_000, sent + 5_000), [{ sessionId: launch.sessionId, tokenHash: first }]);
    assert.deepEqual(due(2_000, sent + 6_000), [], "a retry restarts the retry interval");
    assert.deepEqual(due(0, sent + 6_000), [{ sessionId: launch.sessionId, tokenHash: first }],
      "a fresh control-plane registration replays it at once");

    markAgentControlCredentialReady(root, launch.sessionId, first);
    assert.deepEqual(due(0, Date.now()), [], "an acknowledged registration is never re-sent");

    provisionAgentControl(launch, control, () => {}, host);
    assert.deepEqual(due(0, Date.now()), [{ sessionId: launch.sessionId, tokenHash: first }],
      "a relaunch re-arms the acknowledgement fence and its retry");
    markAgentControlCredentialRejected(root, launch.sessionId);
    assert.deepEqual(due(0, Date.now()), [], "a rejected registration is never retried");
    assert.equal(isCurrentAgentControlCredential(root, launch.sessionId, first), false);

    provisionAgentControl(launch, control, () => {}, host);
    const second = hashes.at(-1)!;
    assert.notEqual(second, first);
    assert.deepEqual(due(0, Date.now()), [{ sessionId: launch.sessionId, tokenHash: second }],
      "only the current credential is re-sent");
    assert.equal(isCurrentAgentControlCredential(root, launch.sessionId, first), false,
      "an answer for the superseded credential cannot touch the current one");
    assert.equal(isCurrentAgentControlCredential(root, launch.sessionId, second), true);

    removeAgentControlFiles(launch.sessionId, root);
    assert.deepEqual(due(0, Date.now()), [], "teardown stops the retry");
  } finally {
    removeAgentControlFiles(launch.sessionId, root);
    rmSync(root, { recursive: true, force: true });
  }
});

function staleAnswerHarness(sessionId: string) {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-stale-answer-"));
  const launch = { ...spec("claude-code"), sessionId };
  const host: AgentControlHost = { isSea: true, execPath: "/runner", execArgv: [], configDir: root, platform: "linux" };
  const hashes: string[] = [];
  // Frames the runner would write on the socket once registered; `wire` models that socket write,
  // which is the only point index.ts counts a registration frame.
  const outbox: string[] = [];
  const control = {
    controlPlaneUrl: "ws://127.0.0.1:4317/runner",
    controlPlaneProtocolVersion: PROTOCOL_VERSION,
    executionIsolationMode: "provider" as const,
    providerRelayEndpoint: "tcp://127.0.0.1:4318",
    registerCredential: (_id: string, hash: string) => { hashes.push(hash); outbox.push(hash); },
  };
  const wire = () => {
    for (const hash of outbox.splice(0)) noteAgentControlRegistrationSent(launch.sessionId, hash);
  };
  const resend = () => {
    for (const entry of agentControlRegistrationsToResend(0)) {
      if (entry.sessionId === launch.sessionId) outbox.push(entry.tokenHash);
    }
  };
  const answer = (accepted = true, retryAfterRoleConversion?: true) =>
    applyAgentControlRegistrationAnswer(root, {
      type: "agent_control_credential_registered", sessionId, tokenHash: hashes[0]!, accepted, retryAfterRoleConversion,
    });
  const relay = (status = 200) => relayAgentControlRequest(launch.sessionId, {
    key: launch.env[AGENT_CONTROL_RELAY_KEY_ENV]!, method: "GET", path: "/api/compatibility",
  }, AbortSignal.timeout(400), async () => new Response("{}", { status }));
  const provision = () => provisionAgentControl(launch, control, () => {}, host);
  const cleanup = () => {
    removeAgentControlFiles(launch.sessionId, root);
    rmSync(root, { recursive: true, force: true });
  };
  return { hashes, wire, resend, answer, relay, provision, cleanup, launch };
}

test("a pending relay mutation cannot wait across a tunnel replacement", async () => {
  const harness = staleAnswerHarness("s_interrupted_relay");
  let connected = true;
  let sent = 0;
  try {
    harness.provision();
    harness.wire();
    const pending = relayAgentControlRequest(harness.launch.sessionId, {
      key: harness.launch.env[AGENT_CONTROL_RELAY_KEY_ENV]!, method: "POST", path: "/api/sessions/s_child/stop",
    }, AbortSignal.timeout(2_000), async () => { sent++; return new Response("{}"); }, () => {
      if (!connected) throw new Error("The control plane is unreachable through the SSH tunnel.");
    });
    connected = false;
    await assert.rejects(pending, /unreachable through the SSH tunnel/u);
    connected = true;
    harness.answer();
    assert.equal(sent, 0);
    assert.equal((await harness.relay()).status, 200);
  } finally { harness.cleanup(); }
});

test("a suspended recovery keeps the live relay and retries until the role change settles (#5188)", async () => {
  const id = "s_suspended_recovery";
  const harness = staleAnswerHarness(id);
  const due = () => agentControlRegistrationsToResend(0).find((entry) => entry.sessionId === id);
  try {
    harness.provision();
    harness.wire();
    assert.equal(harness.answer(), "ready");
    assert.equal((await harness.relay(401)).status, 401);
    harness.wire();
    assert.equal(harness.answer(false, true), "suspended");
    assert.equal(due()?.recovery, "refused");
    harness.resend();
    harness.wire();
    harness.resend();
    harness.wire();
    assert.equal(harness.answer(), "ready");
    assert.equal(harness.answer(false, true), "stale", "a duplicate retry cannot tear down a settled binding");
    assert.equal(due(), undefined);
    assert.equal((await harness.relay()).status, 200);

    // A definitive role revocation still tears down the same binding.
    revalidateLiveAgentControl([id]);
    harness.resend();
    harness.wire();
    assert.equal(harness.answer(false), "rejected");
    assert.equal(due(), undefined);
    await assert.rejects(harness.relay, /authentication failed/);
  } finally { harness.cleanup(); }
});

test("a route-specific 401 does not rebind or repeat a mutation (#5188)", async () => {
  const harness = staleAnswerHarness("s_route_refusal");
  try {
    harness.provision();
    harness.wire();
    harness.answer();
    const calls: string[] = [];
    const response = await relayAgentControlRequest(harness.launch.sessionId, {
      key: harness.launch.env[AGENT_CONTROL_RELAY_KEY_ENV]!, method: "POST", path: "/api/owner-only",
    }, AbortSignal.timeout(400), async (input, init) => {
      calls.push((init?.method ?? "GET") + " " + new URL(String(input)).pathname);
      return calls.length === 1 ? new Response("denied", { status: 401 }) : new Response("{}");
    });
    assert.deepEqual(calls, ["POST /api/owner-only", "GET /api/compatibility"]);
    assert.deepEqual(response, { status: 401, body: "denied" });
    assert.equal(harness.hashes.length, 1);
  } finally { harness.cleanup(); }
});

test("a live acknowledged registration is revalidated on reconnect, without adopting absent sessions (#5188)", () => {
  const id = "s_live_reconnect";
  const harness = staleAnswerHarness(id);
  const due = () => agentControlRegistrationsToResend(0).filter((entry) => entry.sessionId === id);
  try {
    harness.provision();
    harness.wire();
    harness.answer();
    forgetAgentControlRegistrationAnswers();
    revalidateLiveAgentControl([]);
    assert.deepEqual(due(), []);
    revalidateLiveAgentControl([id]);
    assert.deepEqual(due(), [{ sessionId: id, tokenHash: harness.hashes[0], recovery: "reconnect" }]);
    harness.resend();
    harness.wire();
    harness.answer();
    assert.deepEqual(due(), []);
  } finally {
    harness.cleanup();
  }
  revalidateLiveAgentControl([id]);
  assert.deepEqual(due(), []);
});

test("a refused live relay recovers registration without a provider restart (#5188)", async () => {
  const harness = staleAnswerHarness("s_live_refusal");
  try {
    harness.provision();
    harness.wire();
    harness.answer();
    assert.equal((await harness.relay(401)).status, 401);
    assert.equal(harness.hashes.length, 2, "a refused credential must re-register automatically");
    assert.equal(harness.hashes[0], harness.hashes[1]);
    assert.equal((await harness.relay(401)).status, 401);
    assert.equal(harness.hashes.length, 2, "coalesce outstanding repairs");
    harness.wire();
    harness.answer();
    assert.equal((await harness.relay()).status, 200);
  } finally {
    harness.cleanup();
  }
});

test("a late answer to a frame sent before a same-hash relaunch cannot open the relaunch's fence (#1841)", async () => {
  const harness = staleAnswerHarness("s_stale_answer");
  try {
    harness.provision();
    harness.wire();
    harness.resend();
    harness.wire();
    harness.answer();
    assert.equal((await harness.relay()).status, 200, "the first answer opened the fence");

    harness.provision();
    assert.equal(harness.hashes.at(-1), harness.hashes[0], "the relaunch re-registers the same credential");
    harness.wire();
    harness.answer();
    await assert.rejects(harness.relay, /cancelled/,
      "the answer to the re-sent frame from before the relaunch leaves the new fence closed");
    harness.answer();
    assert.equal((await harness.relay()).status, 200, "the relaunch's own answer opens it");

    forgetAgentControlRegistrationAnswers();
    harness.provision();
    harness.wire();
    harness.answer();
    assert.equal((await harness.relay()).status, 200,
      "a new socket carries no earlier frames, so its first answer is the relaunch's own");
  } finally {
    harness.cleanup();
  }
});

test("a registration buffered across a socket close is counted on the socket that carries it (#1841)", async () => {
  const harness = staleAnswerHarness("s_buffered_answer");
  try {
    // The frame is buffered while the old socket is closing, so that socket never carries it.
    harness.provision();
    forgetAgentControlRegistrationAnswers();
    // The next socket flushes the buffered frame, and the reconnect replays the registration.
    harness.wire();
    harness.resend();
    harness.wire();
    // Neither answer has arrived when a same-hash relaunch re-arms the fence.
    harness.provision();
    harness.wire();
    harness.answer();
    harness.answer();
    await assert.rejects(harness.relay, /cancelled/,
      "both answers to frames written before the relaunch are stale");
    harness.answer();
    assert.equal((await harness.relay()).status, 200, "the relaunch's own answer opens the fence");
  } finally {
    harness.cleanup();
  }
});

test("a relayed request already waiting succeeds once a re-sent registration is acknowledged (#1841)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-late-ack-"));
  const launch = { ...spec("claude-code"), sessionId: "s_late_ack" };
  try {
    const host: AgentControlHost = { isSea: true, execPath: "/runner", execArgv: [], configDir: root, platform: "linux" };
    const hashes: string[] = [];
    provisionAgentControl(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "provider",
      providerRelayEndpoint: "tcp://127.0.0.1:4318",
      registerCredential: (_id, hash) => hashes.push(hash),
    }, () => {}, host);
    const pending = relayAgentControlRequest(launch.sessionId, {
      key: launch.env[AGENT_CONTROL_RELAY_KEY_ENV]!, method: "GET", path: "/api/compatibility",
    }, new AbortController().signal, async () => new Response('{"protocolVersion":1}', { status: 200 }));
    setTimeout(() => markAgentControlCredentialReady(root, launch.sessionId, hashes[0]!), 300);
    assert.deepEqual(await pending, { status: 200, body: '{"protocolVersion":1}' });
  } finally {
    removeAgentControlFiles(launch.sessionId, root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file-mode credential is current only for the hash its token file holds (#1841)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-file-current-"));
  const launch = { ...spec("codex"), sessionId: "s_file_current" };
  try {
    const host: AgentControlHost = { isSea: true, execPath: "/runner", execArgv: [], configDir: root };
    const hashes: string[] = [];
    provisionAgentControl(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      registerCredential: (_id, hash) => hashes.push(hash),
    }, () => {}, host);
    assert.equal(isCurrentAgentControlCredential(root, launch.sessionId, hashes[0]!), true);
    assert.equal(isCurrentAgentControlCredential(root, launch.sessionId, "0".repeat(64)), false);
    markAgentControlCredentialReady(root, launch.sessionId, hashes[0]!);
    assert.deepEqual(agentControlRegistrationsToResend(0)
      .filter((registration) => registration.sessionId === launch.sessionId), []);
  } finally {
    removeAgentControlFiles(launch.sessionId, root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("credential acknowledgement creates an exact-hash readiness fence and rejection revokes files", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-"));
  try {
    const host: AgentControlHost = { isSea: true, execPath: "/runner", execArgv: [], configDir: root };
    const launch = spec();
    let hash = "";
    provisionAgentControl(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      registerCredential: (_id, value) => { hash = value; },
    }, () => {}, host);
    assert.throws(() => readFileSync(agentControlReadyPath(root, launch.sessionId)));
    assert.throws(() => markAgentControlCredentialReady(root, launch.sessionId, "f".repeat(64)), /does not match/);
    markAgentControlCredentialReady(root, launch.sessionId, hash);
    assert.equal(readFileSync(agentControlReadyPath(root, launch.sessionId), "utf8"), hash);
    assert.equal(hash, createHash("sha256").update(readFileSync(agentControlTokenPath(root, launch.sessionId))).digest("hex"));

    provisionAgentControl(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      registerCredential: () => {
        assert.throws(() => readFileSync(agentControlReadyPath(root, launch.sessionId)),
          "re-registration removes a stale positive acknowledgement before sending the binding");
      },
    }, () => {}, host);
    markAgentControlCredentialRejected(root, launch.sessionId);
    assert.throws(() => readFileSync(agentControlTokenPath(root, launch.sessionId)));
    assert.throws(() => readFileSync(agentControlReadyPath(root, launch.sessionId)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude receives the general MCP config without changing the agent identity", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-"));
  try {
    const host: AgentControlHost = {
      isSea: true,
      execPath: "/opt/wollipog-runner",
      execArgv: [],
      configDir: root,
    };
    const launch = spec("claude-code");
    provisionAgentControl(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
    }, () => {}, host);
    const configPath = agentControlMcpConfigPath(root, launch.sessionId);
    assert.deepEqual(launch.args, ["--mcp-config", configPath]);
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(config.mcpServers.wollipog.command, "/opt/wollipog-runner");
    assert.deepEqual(config.mcpServers.wollipog.args, ["--agent-control-mcp"]);
    // Claude Code's 30-minute idle abort must not cut a pending wait short (#4072); the limit lives
    // only in this entry, and this file names no other server.
    assert.deepEqual(Object.keys(config.mcpServers), ["wollipog"]);
    assert.equal(config.mcpServers.wollipog.timeout, CLAUDE_WOLLIPOG_MCP_TIMEOUT_MS);
    assert.equal(JSON.stringify(config).includes(readFileSync(agentControlTokenPath(root, launch.sessionId), "utf8")), false);
    assert.equal(launch.agentId, "codex", "provisioning never changes or advertises the agent identity");

    provisionAgentControl(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
    }, () => {}, host);
    assert.deepEqual(launch.args, ["--mcp-config", configPath], "resume provisioning is idempotent");
    removeAgentControlFiles(launch.sessionId, root);
    assert.throws(() => readFileSync(configPath));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Claude wollipog entry's limit outlasts the longest pull request wait, as Codex's does (#4072)", () => {
  // Claude Code takes the larger of this and its 30-minute idle limit, and this also replaces the
  // server's total per-call limit, so it must cover a three-hour wait plus one in-flight read and
  // still be a bound.
  assert.ok(CLAUDE_WOLLIPOG_MCP_TIMEOUT_MS >= PULL_REQUEST_WAIT_MAX_TIMEOUT_MS + PULL_REQUEST_WAIT_READ_GRACE_MS);
  assert.ok(CLAUDE_WOLLIPOG_MCP_TIMEOUT_MS < PULL_REQUEST_WAIT_MAX_TIMEOUT_MS + 30 * 60_000);
  assert.equal(CLAUDE_WOLLIPOG_MCP_TIMEOUT_MS, CODEX_WOLLIPOG_MCP_TOOL_TIMEOUT_SEC * 1000,
    "both harnesses state one per-call limit");
});

test("retained Claude sessions shed runner-owned control state on downgrade and re-provision deterministically", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-"));
  try {
    const host: AgentControlHost = { isSea: true, execPath: "/runner", execArgv: [], configDir: root };
    const retained = spec("claude-code");
    retained.args = ["--mcp-config", "/user/config.json", "--permission-mode", "plan"];
    const current = {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
    };
    provisionAgentControl(retained, current, () => {}, host);
    const runnerConfig = agentControlMcpConfigPath(root, retained.sessionId);
    assert.deepEqual(retained.args, [
      "--mcp-config", "/user/config.json", "--permission-mode", "plan", "--mcp-config", runnerConfig,
    ]);

    provisionAgentControl(retained, {
      ...current,
      controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionAgentControl - 1,
    }, () => {}, host);
    assert.deepEqual(retained.args, ["--mcp-config", "/user/config.json", "--permission-mode", "plan"]);
    assert.deepEqual(retained.env, { PROVIDER_SETTING: "kept" });
    assert.equal(existsSync(agentControlTokenPath(root, retained.sessionId)), false);
    assert.equal(existsSync(agentControlReadyPath(root, retained.sessionId)), false);
    assert.equal(existsSync(runnerConfig), false);

    provisionAgentControl(retained, current, () => {}, host);
    assert.deepEqual(retained.args, [
      "--mcp-config", "/user/config.json", "--permission-mode", "plan", "--mcp-config", runnerConfig,
    ]);
    assert.equal(existsSync(agentControlTokenPath(root, retained.sessionId)), true);
    assert.equal(existsSync(runnerConfig), true);

    const freshOld = spec("claude-code");
    freshOld.args = ["--mcp-config", "/user/fresh.json"];
    provisionAgentControl(freshOld, {
      ...current,
      controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionAgentControl - 1,
    }, () => {}, host);
    assert.deepEqual(freshOld.args, ["--mcp-config", "/user/fresh.json"]);
    assert.deepEqual(freshOld.env, { PROVIDER_SETTING: "kept" });

    const container = spec();
    container.executionTarget = { ...container.executionTarget!, adapter: "container", kind: "container" };
    provisionAgentControl(container, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
    }, () => {}, host);
    assert.deepEqual(container.env, { PROVIDER_SETTING: "kept" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-control paths reject traversal and Windows-reserved session ids", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-"));
  try {
    const host: AgentControlHost = { isSea: true, execPath: "/runner", execArgv: [], configDir: root };
    for (const sessionId of ["../escape", "CON", "nested/path", "trailing."]) {
      assert.throws(() => provisionAgentControl({ ...spec(), sessionId }, {
        controlPlaneUrl: "ws://127.0.0.1:4317/runner",
        controlPlaneProtocolVersion: PROTOCOL_VERSION,
      }, () => {}, host), /unsupported path characters/);
      assert.throws(() => removeAgentControlFiles(sessionId, root), /unsupported path characters/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup sweep removes final and interrupted staging files while retaining unsafe or unrelated entries", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-"));
  try {
    const host: AgentControlHost = { isSea: true, execPath: "/runner", execArgv: [], configDir: root };
    const launch = spec("claude-code");
    let hash = "";
    provisionAgentControl(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      registerCredential: (_id, value) => { hash = value; },
    }, () => {}, host);
    markAgentControlCredentialReady(root, launch.sessionId, hash);

    const interruptedLaunch = { ...spec(), sessionId: "s_interrupted" };
    const blockedDestination = agentControlTokenPath(root, interruptedLaunch.sessionId);
    mkdirSync(blockedDestination);
    assert.throws(() => provisionAgentControl(interruptedLaunch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
    }, () => {}, host), "a failed atomic rename leaves the producer's staging file behind");
    rmSync(blockedDestination, { recursive: true });
    const interruptedNames = readdirSync(root).filter((name) => name.startsWith(".pending-"));
    assert.equal(interruptedNames.length, 1);
    const interrupted = join(root, interruptedNames[0]!);
    const malformed = [
      ".pending-0-123e4567-e89b-42d3-a456-426614174000",
      ".pending-123-not-a-uuid",
      ".pending-123-123e4567-e89b-12d3-a456-426614174000",
      ".pending-123-123e4567-e89b-42d3-c456-426614174000",
      ".pending-123-123E4567-E89B-42D3-A456-426614174000",
    ];
    for (const name of malformed) writeFileSync(join(root, name), "retain");
    const unrelated = join(root, "operator-notes.txt");
    writeFileSync(unrelated, "retain");
    const stagedDirectory = join(root, ".pending-456-123e4567-e89b-42d3-a456-426614174000");
    mkdirSync(stagedDirectory);
    const symlinkTarget = join(root, "symlink-target.txt");
    const stagedSymlink = join(root, ".pending-789-123e4567-e89b-42d3-a456-426614174000");
    writeFileSync(symlinkTarget, "retain");
    if (process.platform !== "win32") symlinkSync(symlinkTarget, stagedSymlink);

    assert.equal(sweepAgentControlFiles(root), process.platform === "win32" ? 4 : 5);
    assert.throws(() => readFileSync(agentControlTokenPath(root, launch.sessionId)));
    assert.throws(() => readFileSync(agentControlReadyPath(root, launch.sessionId)));
    assert.throws(() => readFileSync(agentControlMcpConfigPath(root, launch.sessionId)));
    assert.equal(existsSync(interrupted), false);
    for (const name of malformed) assert.equal(readFileSync(join(root, name), "utf8"), "retain");
    assert.equal(readFileSync(unrelated, "utf8"), "retain");
    assert.equal(lstatSync(stagedDirectory).isDirectory(), true);
    if (process.platform !== "win32") assert.equal(lstatSync(stagedSymlink).isSymbolicLink(), true);
    assert.equal(readFileSync(symlinkTarget, "utf8"), "retain");
    assert.equal(sweepAgentControlFiles(root), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup sweep also removes FIFO relay channels an earlier runner left (#3270)", { skip: process.platform !== "linux" }, () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-agent-control-fifo-sweep-"));
  try {
    const channel = join(agentControlFifoRelayBase(root), `s_old.${"a".repeat(32)}`);
    mkdirSync(channel, { recursive: true });
    spawnSync("mkfifo", ["-m", "600", join(channel, "doorbell")]);
    chmodSync(channel, 0o300);
    chmodSync(agentControlFifoRelayBase(root), 0o300);
    assert.equal(sweepAgentControlFiles(root), 1);
    assert.equal(existsSync(channel), false);
    assert.equal(existsSync(agentControlFifoRelayBase(root)), false, "no unlistable base is left behind");
    assert.equal(sweepAgentControlFiles(root), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider mode hands the session's FIFO channel to the CLI only (#3270)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-provider-fifo-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/wollipog-runner", execArgv: [], configDir: root, platform: "linux",
    };
    const control = {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "provider" as const,
      providerRelayEndpoint: "tcp://127.0.0.1:4318",
      providerRelayFifo: join(agentControlFifoRelayBase(root), "s_agent"),
    };
    for (const driver of ["codex-app-server", "claude-code"] as const) {
      const launch = spec(driver);
      provisionAgentControl(launch, control, () => {}, host);
      assert.equal(launch.env[AGENT_CONTROL_RELAY_FIFO_ENV], control.providerRelayFifo);
      assert.equal(launch.env[AGENT_CONTROL_RELAY_ENDPOINT_ENV], control.providerRelayEndpoint,
        "the loopback relay stays for the MCP adapter, which runs outside any provider sandbox");
      if (driver === "claude-code") {
        const mcpConfig = readFileSync(agentControlMcpConfigPath(root, launch.sessionId), "utf8");
        assert.equal(mcpConfig.includes(AGENT_CONTROL_RELAY_FIFO_ENV), false);
      }
      // A relaunch whose runner established no channel carries no stale path.
      const { providerRelayFifo: _omitted, ...withoutFifo } = control;
      provisionAgentControl(launch, withoutFifo, () => {}, host);
      assert.equal(launch.env[AGENT_CONTROL_RELAY_FIFO_ENV], undefined);
      removeAgentControlFiles(launch.sessionId, root);
    }
    // File-mode credentials have no relay key, so a channel is never handed to them.
    const fileMode = spec("codex-app-server");
    provisionAgentControl(fileMode, { ...control, executionIsolationMode: "bwrap" }, () => {}, host);
    assert.equal(fileMode.env[AGENT_CONTROL_RELAY_FIFO_ENV], undefined);
    assert.equal(fileMode.env[AGENT_CONTROL_RELAY_KEY_ENV], undefined);
  } finally {
    removeAgentControlFiles("s_agent", root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a launch tells its commands about their network, and a relaunch keeps no stale fact (#3367)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-network-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/wollipog-runner", execArgv: [], configDir: root, platform: "linux",
    };
    const control = {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap" as const,
    };
    const launch = spec("codex-app-server");
    const facts = () => [launch.env[RUNNER_NETWORK_NAMESPACE_ENV], launch.env[SESSION_NETWORK_ENV]];
    provisionAgentControl(launch, { ...control, commandNetwork: { namespace: "net:[1]", sessionNetwork: "deny" } }, () => {}, host);
    assert.deepEqual(facts(), ["net:[1]", "deny"]);
    // A native Agent TUI records no session network: the session's permission mode does not govern it.
    provisionAgentControl(launch, { ...control, commandNetwork: { namespace: "net:[2]" } }, () => {}, host);
    assert.deepEqual(facts(), ["net:[2]", undefined]);
    provisionAgentControl(launch, { ...control, commandNetwork: { sessionNetwork: "inherit" } }, () => {}, host);
    assert.deepEqual(facts(), [undefined, "inherit"]);
    provisionAgentControl(launch, control, () => {}, host);
    assert.deepEqual(facts(), [undefined, undefined]);
  } finally {
    removeAgentControlFiles("s_agent", root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("the runner answers a command's approval question itself, from the launch in force (#3367)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-approval-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/wollipog-runner", execArgv: [], configDir: root, platform: "linux",
    };
    let approval: CommandApproval = "available";
    const control = {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "provider" as const,
      providerRelayEndpoint: "tcp://127.0.0.1:43123",
    };
    const launch = spec("codex-app-server");
    provisionAgentControl(launch, { ...control, commandNetwork: { sessionNetwork: "inherit", commandApproval: () => approval } }, () => {}, host);
    const ask = async (key = launch.env[AGENT_CONTROL_RELAY_KEY_ENV]!) => {
      // The credential is never acknowledged here, and nothing may reach the control plane.
      const response = await relayAgentControlRequest(launch.sessionId, { key, method: "GET", path: COMMAND_APPROVAL_PATH },
        new AbortController().signal, async () => assert.fail("not forwarded"));
      assert.equal(response.status, 200);
      return JSON.parse(response.body) as unknown;
    };
    assert.deepEqual(await ask(), { commandApproval: "available" });
    approval = "unknown"; // Asked each time: the next turn can differ.
    assert.deepEqual(await ask(), { commandApproval: "unknown" });
    await assert.rejects(() => ask("wrong"), /authentication failed/);
    // A native Agent TUI replaces the launch and says nothing, so an earlier answer must not remain.
    approval = "available";
    provisionAgentControl(launch, { ...control, commandNetwork: { namespace: "net:[1]" } }, () => {}, host);
    assert.deepEqual(await ask(), { commandApproval: "unknown" });
  } finally {
    removeAgentControlFiles("s_agent", root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a non-strict Codex Orchestrator launches as a normal session plus Wollipog's server and instructions", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-additive-codex-orchestrator-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root, platform: "linux",
    };
    const control = { controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "provider" as const, providerRelayEndpoint: "tcp://127.0.0.1:4318",
      orchestratorProjectPaths: ["/other-project"] };
    // Everything a user may have configured for an ordinary Codex session, including their own
    // MCP server, their own developer instructions, and an explicitly enabled feature.
    const userArgs = [
      "-c", "model_reasoning_effort=high", "--enable", "apps",
      "-c", 'mcp_servers.mine={ "command" = "/mine" }',
      "-c", 'developer_instructions="my own instructions"',
    ];
    for (const driver of ["codex", "codex-app-server"] as const) {
      for (const permissionMode of ["read-only", "on-request", "danger-full-access", "auto-review"]) {
        const normal = spec(driver);
        normal.sessionId = `s_normal_${driver.replace(/-/gu, "_")}`;
        normal.args = [...userArgs];
        normal.config = { permissionMode };
        provisionAgentControl(normal, control, () => {}, host);
        assert.deepEqual(normal.args, userArgs, "a normal Codex session receives no launch arguments");
        assert.equal(normal.env.WOLLIPOG_PERMISSION_PRESET, undefined);

        const orchestrator = spec(driver);
        orchestrator.sessionId = `s_orch_${driver.replace(/-/gu, "_")}`;
        orchestrator.args = [...userArgs];
        // Every mode the installation advertises for a normal session is accepted unchanged.
        orchestrator.config = { permissionMode };
        orchestrator.orchestrator = { strictProjectIsolation: false };
        provisionAgentControl(orchestrator, control, () => {}, host);
        const args = [...orchestrator.args];
        assert.deepEqual(args.slice(0, userArgs.length), userArgs,
          "apps, plugins, hooks, and configured MCP servers survive untouched");
        const added = args.slice(userArgs.length);
        assert.equal(added.length, 4, `${driver}/${permissionMode} adds only two settings`);
        assert.match(added[1]!, /^mcp_servers\.wollipog=/);
        assert.match(added[3]!, /^developer_instructions="You are running with the Wollipog Orchestrator role/);
        assert.equal(orchestrator.env.WOLLIPOG_PERMISSION_PRESET, "orchestrator",
          "the campaign tools are exposed on Wollipog's own server");
        const relayKey = orchestrator.env[AGENT_CONTROL_RELAY_KEY_ENV]!;
        assert.equal(args.some((arg) => arg.includes(relayKey)), false,
          "the relay key is forwarded from the Codex environment, never serialized in argv");
        assert.match(added[1]!, /"env_vars" = \[[^\]]*"WOLLIPOG_AGENT_CONTROL_RELAY_KEY"/u);
        assert.equal(existsSync(agentControlMcpConfigPath(root, orchestrator.sessionId)), false,
          "Codex needs no runner-written MCP config file beside the user's own");
        provisionAgentControl(orchestrator, control, () => {}, host);
        assert.deepEqual(orchestrator.args, args, "resume is idempotent");
      }
    }

    // Strict Project Isolation and a pre-existing preset session both keep the coupled launch.
    const strict = spec("codex");
    strict.sessionId = "s_codex_strict_independent";
    strict.config = { permissionMode: "on-request" };
    strict.orchestrator = { strictProjectIsolation: true };
    assert.throws(() => provisionAgentControl(strict, control, () => {}, host),
      /Strict Project Isolation requires the Orchestrator preset/);
    const legacy = spec("codex");
    legacy.sessionId = "s_codex_legacy_preset";
    legacy.args = [...userArgs];
    legacy.config = { permissionMode: "orchestrator" };
    legacy.orchestrator = { strictProjectIsolation: false };
    provisionAgentControl(legacy, control, () => {}, host);
    assert.equal(legacy.args.some((arg) => arg.includes(legacy.env[AGENT_CONTROL_RELAY_KEY_ENV]!)), false,
      "the coupled Codex preset never serializes the relay key in argv");
    assert.ok(legacy.args.some((arg) => /"env_vars" = \[[^\]]*"WOLLIPOG_AGENT_CONTROL_RELAY_KEY"/u.test(arg)));
    assert.ok(legacy.args.includes("--strict-config"), "an existing Codex Orchestrator keeps the preset");
    assert.ok(legacy.args.includes("--disable"));
    assert.ok(legacy.args.some((arg) => arg.startsWith("sandbox_mode=")));
    assert.ok(legacy.args.some((arg) => arg.startsWith("approval_policy=")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an Orchestrator with independent provider permissions keeps the ordinary Claude launch and gains only additive tools", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-additive-orchestrator-control-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root, platform: "linux",
    };
    const control = { controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "provider" as const, providerRelayEndpoint: "tcp://127.0.0.1:4318",
      orchestratorProjectPaths: ["/other-project"] };
    const launch = spec("claude-code");
    launch.args = ["--mcp-config", "/home/user/mcp.json", "--add-dir", "/home/user/notes", "--allowedTools", "Bash(npm test:*)"];
    launch.config = { permissionMode: "acceptEdits" };
    launch.orchestrator = { strictProjectIsolation: false };
    provisionAgentControl(launch, control, () => {}, host);
    const args = [...launch.args];
    assert.equal(launch.env.WOLLIPOG_PERMISSION_PRESET, "orchestrator", "the MCP surface still exposes campaign tools");
    for (const flag of ["--strict-mcp-config", "--tools", "--permission-mode", "--disallowedTools",
      "--setting-sources", "--settings", "--disable-slash-commands"]) {
      assert.equal(args.some((arg) => arg === flag || arg.startsWith(`${flag}=`)), false, `${flag} is never injected`);
    }
    for (const kept of ["/home/user/mcp.json", "/home/user/notes", "Bash(npm test:*)"]) {
      assert.ok(args.includes(kept), `user configuration ${kept} survives`);
    }
    const mcpConfig = agentControlMcpConfigPath(root, launch.sessionId);
    assert.ok(args.includes(mcpConfig), "the general Wollipog MCP config sits beside the user's servers");
    const config = JSON.parse(readFileSync(mcpConfig, "utf8"));
    assert.equal(config.mcpServers.wollipog.env.WOLLIPOG_PERMISSION_PRESET, "orchestrator");
    assert.deepEqual(args.flatMap((arg, index) => arg === "--allowedTools" ? [args[index + 1]] : []),
      ["Bash(npm test:*)", "mcp__wollipog__*"], "only Wollipog's own tools are pre-authorized");
    assert.deepEqual(args.flatMap((arg, index) => arg === "--add-dir" ? [args[index + 1]] : []),
      ["/home/user/notes", "/other-project", "/repo"]);
    const prompt = args[args.indexOf("--append-system-prompt") + 1]!;
    assert.match(prompt, /^You are running with the Wollipog Orchestrator role/);
    assert.match(prompt, /Strict Project Isolation is disabled/);
    provisionAgentControl(launch, control, () => {}, host);
    assert.deepEqual(launch.args, args, "resume is idempotent");

    const strict = spec("claude-code");
    strict.sessionId = "s_strict_independent";
    strict.config = { permissionMode: "acceptEdits" };
    strict.orchestrator = { strictProjectIsolation: true };
    assert.throws(() => provisionAgentControl(strict, control, () => {}, host),
      /Strict Project Isolation requires the Orchestrator preset/);
    // Pi gained the additive shape in v163 (#1294), so it is no longer refused for its harness —
    // but it still requires the discovery-verified bridge that enforces its permission mode.
    const pi = spec("pi");
    pi.sessionId = "s_pi_independent";
    pi.config = { permissionMode: "on-request" };
    pi.orchestrator = { strictProjectIsolation: false };
    assert.throws(() => provisionAgentControl(pi, control, () => {}, host),
      /discovery-verified Pi extension bridge/);
    // ACP has no additive shape at all: #1306 audited its provider permission contract and
    // found it not sound (ADR 0010).
    const acp = spec("acp");
    acp.sessionId = "s_acp_independent";
    acp.config = { permissionMode: "default" };
    acp.orchestrator = { strictProjectIsolation: false };
    assert.throws(() => provisionAgentControl(acp, control, () => {}, host),
      /native Claude Code, Codex, and Pi Orchestrators/);
    const outdatedLog: string[] = [];
    const outdatedCodexLog: string[] = [];
    const outdated = spec("claude-code");
    outdated.sessionId = "s_outdated_control_plane";
    outdated.config = { permissionMode: "acceptEdits" };
    outdated.orchestrator = { strictProjectIsolation: false };
    assert.throws(() => provisionAgentControl(outdated, {
      ...control, controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorAdditiveRole - 1,
    }, (line) => outdatedLog.push(line), host), (error: Error) => error.message === ORCHESTRATOR_PERMISSIONS_NEED_NEWER_WOLLIPOG);
    assert.match(outdatedLog.join("\n"), new RegExp(`refused orchestratorAdditiveRole; control plane protocol ${
      RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorAdditiveRole - 1}, requires ${RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorAdditiveRole}$`, "u"));
    const outdatedCodex = spec("codex");
    outdatedCodex.sessionId = "s_codex_outdated_control_plane";
    outdatedCodex.config = { permissionMode: "on-request" };
    outdatedCodex.orchestrator = { strictProjectIsolation: false };
    assert.throws(() => provisionAgentControl(outdatedCodex, {
      ...control, controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorAdditiveCodex - 1,
    }, (line) => outdatedCodexLog.push(line), host), (error: Error) => error.message === ORCHESTRATOR_PERMISSIONS_NEED_NEWER_WOLLIPOG);
    assert.match(outdatedCodexLog.join("\n"), new RegExp(`refused orchestratorAdditiveCodex; control plane protocol ${
      RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorAdditiveCodex - 1}, requires ${RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorAdditiveCodex}$`, "u"));
    for (const refused of [strict, pi, acp, outdated, outdatedCodex]) {
      assert.equal(existsSync(agentControlTokenPath(root, refused.sessionId)), false, "refusal precedes credential minting");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an additive Codex Orchestrator refuses a launch that already claims the reserved wollipog MCP name", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-additive-codex-collision-"));
  try {
    const host: AgentControlHost = { isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root, platform: "linux" };
    const launch = spec("codex-app-server");
    launch.sessionId = "s_codex_collision";
    launch.args = ["-c", 'mcp_servers.wollipog={ command = "my-server", args = [] }'];
    launch.config = { permissionMode: "on-request" };
    launch.orchestrator = { strictProjectIsolation: false };
    assert.throws(() => provisionAgentControl(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "provider" as const,
      providerRelayEndpoint: "tcp://127.0.0.1:4318",
    }, () => {}, host), /reserved for Wollipog/);
    assert.deepEqual(launch.args, ["-c", 'mcp_servers.wollipog={ command = "my-server", args = [] }'],
      "the user's server is reported, never silently removed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** A stand-in for `codex mcp list --json` that loads a runner `wollipog` entry from the launch
 * arguments the way codex-cli 0.162.1 does, unless told this installation refuses it. A Codex
 * without `features.code_mode.direct_only_tool_namespaces` refuses its whole configuration when the
 * setting is present (`refusesDirectTools`), as codex-cli 0.165.0 does for any unknown field there. */
function fakeCodexMcpInventory(configured: object[],
  options: { loadsEntry?: boolean; fails?: boolean; refusesDirectTools?: boolean } = {}) {
  const reads: Array<{ args: string[]; cwd: string; env: Record<string, string> }> = [];
  const read: NonNullable<AgentControlHost["readCodexMcpInventory"]> = async (launch, cwd) => {
    reads.push({ args: [...launch.args], cwd, env: { ...launch.env } });
    if (options.fails) throw new Error("codex mcp list failed");
    if (options.refusesDirectTools && launch.args.includes(CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING)) {
      throw new Error("Codex MCP probe exited with code 1");
    }
    const entry = launch.args.find((arg) => arg.startsWith("mcp_servers.wollipog=") ||
      (arg.startsWith("mcp_servers={") && arg.includes('"wollipog"')));
    const command = entry && /"command" = ("[^"]*")/u.exec(entry)?.[1];
    const timeout = entry && /"tool_timeout_sec" = (\d+)/u.exec(entry)?.[1];
    return JSON.stringify([
      ...configured,
      ...(command && options.loadsEntry !== false ? [{ name: "wollipog", enabled: true,
        transport: { type: "stdio", command: JSON.parse(command) }, tool_timeout_sec: Number(timeout) }] : []),
    ]);
  };
  return { read, reads };
}

test("a Codex session without the Orchestrator role gains the wollipog MCP server only when Codex shows it is safe (#3123)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-codex-mcp-"));
  try {
    const userArgs = ["-c", "model_reasoning_effort=high", "-c", 'mcp_servers.mine={ "command" = "/mine" }'];
    const mine = { name: "mine", enabled: true, transport: { type: "stdio", command: "/mine" }, tool_timeout_sec: null };
    const fileMode = { controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION };
    const relayMode = { ...fileMode, executionIsolationMode: "provider" as const, providerRelayEndpoint: "tcp://127.0.0.1:4318" };
    for (const driver of ["codex", "codex-app-server"] as const) {
      for (const [mode, control] of [["file", fileMode], ["relay", relayMode]] as const) {
        const inventory = fakeCodexMcpInventory([mine]);
        const host: AgentControlHost = { isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root,
          platform: "linux", readCodexMcpInventory: inventory.read };
        const launch = Object.assign(spec(driver), { worktreePath: "/repo/.worktrees/s" });
        launch.sessionId = `s_${mode}_${driver.replace(/-/gu, "_")}`;
        launch.args = [...userArgs];
        launch.env.CODEX_HOME = join(root, "codex-home");
        launch.config = { permissionMode: "on-request" };
        const logs: string[] = [];
        const proofs: Promise<boolean>[] = [];
        await provisionAgentControl(launch, { ...control, onProcess: proof => proofs.push(proof) }, (line) => logs.push(line), host);
        assert.deepEqual(await Promise.all(proofs), [false, false], "both injected inventory reads retain HOME ownership");

        const added = launch.args.slice(userArgs.length);
        assert.deepEqual(launch.args.slice(0, userArgs.length), userArgs, "the user's arguments are untouched");
        assert.equal(added.length, 4, `${driver}/${mode} adds the entry and the direct-tools setting`);
        assert.equal(added[0], "-c");
        assert.deepEqual(added.slice(2), ["-c", CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING],
          "the tools stay out of code mode, named directly after the entry (#4023)");
        assert.match(added[1]!, /^mcp_servers\.wollipog=\{ "command" = "\/opt\/runner", "args" = \["--agent-control-mcp"\]/u);
        assert.ok(added[1]!.includes('"tool_timeout_sec" = 10860'));
        assert.ok(added[1]!.includes(SESSION_CODEX_MCP_MARKER));
        assert.equal(added[1]!.includes("WOLLIPOG_PERMISSION_PRESET"), false, "no Orchestrator role");
        assert.equal(launch.env.WOLLIPOG_PERMISSION_PRESET, undefined);
        assert.equal(launch.env[SESSION_CODEX_MCP_MARKER], "1");
        if (mode === "relay") {
          assert.equal(launch.args.some((arg) => arg.includes(launch.env[AGENT_CONTROL_RELAY_KEY_ENV]!)), false,
            "the relay key is forwarded from the Codex environment, never serialized in argv");
          assert.match(added[1]!, /"env_vars" = \[[^\]]*"WOLLIPOG_AGENT_CONTROL_RELAY_KEY"/u);
        } else {
          assert.match(added[1]!, /"WOLLIPOG_SESSION_TOKEN_FILE" = /u, "a token path, never a token");
        }
        assert.deepEqual(logs.at(-1), `agent control ${launch.sessionId}: CLI and MCP provisioned`);
        assert.deepEqual(inventory.reads.map((read) => read.cwd), ["/repo/.worktrees/s", "/repo/.worktrees/s"]);
        assert.deepEqual(inventory.reads[0]!.args, userArgs, "the inventory is first read without the entry");
        assert.deepEqual(inventory.reads[1]!.args, launch.args, "then with exactly the entry that launches");

        const once = [...launch.args];
        await provisionAgentControl(launch, control, () => {}, host);
        assert.deepEqual(launch.args, once, "resume is idempotent");
        assert.deepEqual(inventory.reads[2]!.args, userArgs, "resume re-derives the entry from a clean inventory");
      }
    }

    const refusals: Array<[string, ReturnType<typeof fakeCodexMcpInventory>, string[], RegExp]> = [
      ["a user's configured server", fakeCodexMcpInventory([mine, { name: "wollipog", enabled: false }]), userArgs,
        /the user's own MCP server named wollipog is kept/u],
      ["a user's launch argument", fakeCodexMcpInventory([mine]),
        [...userArgs, "-c", 'mcp_servers.wollipog={ command = "my-server" }'],
        /the launch arguments already configure a server named wollipog/u],
      ["an unreadable inventory", fakeCodexMcpInventory([], { fails: true }), userArgs,
        /the Codex MCP inventory could not be read/u],
      ["an installation that does not load the entry", fakeCodexMcpInventory([mine], { loadsEntry: false }), userArgs,
        /did not load the entry as configured/u],
    ];
    for (const [name, inventory, args, reason] of refusals) {
      const host: AgentControlHost = { isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root,
        platform: "linux", readCodexMcpInventory: inventory.read };
      const launch = spec("codex-app-server");
      launch.sessionId = "s_refused";
      launch.args = [...args];
      launch.env.CODEX_HOME = join(root, "codex-home");
      const logs: string[] = [];
      await provisionAgentControl(launch, fileMode, (line) => logs.push(line), host);
      assert.deepEqual(launch.args, args, `${name}: the launch is unchanged`);
      assert.equal(launch.env[SESSION_CODEX_MCP_MARKER], undefined, name);
      assert.ok(launch.env.WOLLIPOG_CLI, `${name}: the CLI is still provisioned`);
      assert.match(logs.at(-1)!, reason, name);
    }

    // A Codex without the direct-tools setting refuses its configuration with it. The entry alone
    // is read again and launches exactly as it did before #4023.
    {
      const inventory = fakeCodexMcpInventory([mine], { refusesDirectTools: true });
      const host: AgentControlHost = { isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root,
        platform: "linux", readCodexMcpInventory: inventory.read };
      const launch = Object.assign(spec("codex-app-server"), { worktreePath: "/repo" });
      launch.sessionId = "s_older_codex";
      launch.args = [...userArgs];
      launch.env.CODEX_HOME = join(root, "codex-home");
      const logs: string[] = [];
      await provisionAgentControl(launch, fileMode, (line) => logs.push(line), host);
      assert.equal(launch.args.length, userArgs.length + 2, "the entry alone");
      assert.match(launch.args.at(-1)!, /^mcp_servers\.wollipog=/u);
      assert.equal(launch.args.includes(CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING), false);
      assert.equal(inventory.reads.length, 3);
      assert.ok(inventory.reads[1]!.args.includes(CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING), "the setting is tried first");
      assert.deepEqual(inventory.reads[2]!.args, launch.args, "then exactly the launch without it");
      assert.match(logs.at(-1)!, /CLI and MCP provisioned \(this Codex installation did not load the setting/u);
      const once = [...launch.args];
      await provisionAgentControl(launch, fileMode, () => {}, host);
      assert.deepEqual(launch.args, once, "resume is idempotent");
    }

    // The setting would replace a user's own `direct_only_tool_namespaces`, so a launch whose
    // configuration already names one keeps the user's list and gains the entry alone.
    const userListHome = join(root, "user-list-home");
    mkdirSync(userListHome, { recursive: true });
    writeFileSync(join(userListHome, "config.toml"), '[features.code_mode]\ndirect_only_tool_namespaces = ["mcp__mine"]\n');
    // A project Codex reads through `-C`/`--cd` counts too, though the launch directory has none.
    const otherProject = join(root, "other-project");
    mkdirSync(join(otherProject, ".codex"), { recursive: true });
    writeFileSync(join(otherProject, ".codex", "config.toml"), '[features.code_mode]\ndirect_only_tool_namespaces = ["mcp__mine"]\n');
    const userLists: Array<[string, string, string[]]> = [
      ["the Codex home's config.toml", userListHome, userArgs],
      ["a launch argument", join(root, "codex-home"),
        [...userArgs, "-c", 'features.code_mode.direct_only_tool_namespaces=["mcp__mine"]']],
      ["-C <dir>", join(root, "codex-home"), [...userArgs, "-C", otherProject]],
      ["-C<dir>", join(root, "codex-home"), [...userArgs, `-C${otherProject}`]],
      ["--cd <dir>", join(root, "codex-home"), [...userArgs, "--cd", otherProject]],
      ["--cd=<dir>", join(root, "codex-home"), [...userArgs, `--cd=${otherProject}`]],
    ];
    for (const [name, home, args] of userLists) {
      const inventory = fakeCodexMcpInventory([mine]);
      const host: AgentControlHost = { isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root,
        platform: "linux", readCodexMcpInventory: inventory.read };
      const launch = Object.assign(spec("codex-app-server"), { worktreePath: "/repo" });
      launch.sessionId = "s_user_list";
      launch.args = [...args];
      launch.env.CODEX_HOME = home;
      const logs: string[] = [];
      await provisionAgentControl(launch, fileMode, (line) => logs.push(line), host);
      assert.deepEqual(launch.args.slice(0, args.length), args, `${name}: the user's arguments are untouched`);
      assert.equal(launch.args.length, args.length + 2, `${name}: the entry alone`);
      assert.equal(launch.args.includes(CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING), false, name);
      assert.equal(inventory.reads.some((read) => read.args.includes(CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING)), false,
        `${name}: the setting is never tried`);
      assert.match(logs.at(-1)!, /already sets direct_only_tool_namespaces, which is kept; add "mcp__wollipog"/u, name);
    }

    // A stale session entry never survives into a launch that does not re-derive it: neither an
    // Orchestrator (after a role conversion) nor a launch whose control plane lacks Agent Control.
    const stale = Object.assign(spec("codex"), { worktreePath: "/repo" });
    stale.env.CODEX_HOME = join(root, "codex-home");
    stale.sessionId = "s_stale";
    const inventory = fakeCodexMcpInventory([]);
    const host: AgentControlHost = { isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root,
      platform: "linux", readCodexMcpInventory: inventory.read };
    await provisionAgentControl(stale, fileMode, () => {}, host);
    const staleArgs = [...stale.args];
    assert.equal(staleArgs.length, 4);
    stale.config = { permissionMode: "on-request" };
    stale.orchestrator = { strictProjectIsolation: false };
    await provisionAgentControl(stale, relayMode, () => {}, host);
    assert.equal(stale.args.some((arg) => arg.includes(SESSION_CODEX_MCP_MARKER)), false);
    assert.equal(stale.args.filter((arg) => arg.startsWith("mcp_servers.wollipog=")).length, 1,
      "only the Orchestrator's own entry remains");
    assert.equal(stale.args.filter((arg) => arg === CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING).length, 1,
      "the session's setting left with its entry; the Orchestrator's own follows its entry");
    assert.equal(stale.env[SESSION_CODEX_MCP_MARKER], undefined);
    const downgraded = Object.assign(spec("codex"), { args: [...staleArgs] });
    await provisionAgentControl(downgraded, { ...fileMode, controlPlaneProtocolVersion: null }, () => {}, host);
    assert.deepEqual(downgraded.args, [], "an entry pointing at a removed credential is dropped");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a Codex Orchestrator keeps its wollipog tools out of code mode only when Codex loads the setting (#4023)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-orchestrator-direct-tools-"));
  try {
    const control = { controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap" as const };
    const userArgs = ["-c", "model_reasoning_effort=high"];
    const shapes = [
      ["preset", { permissionMode: "orchestrator" }, 'mcp_servers={ "wollipog" = '],
      ["additive", { permissionMode: "on-request" }, "mcp_servers.wollipog="],
    ] as const;
    for (const [shape, config, entryPrefix] of shapes) {
      for (const refuses of [false, true]) {
        const inventory = fakeCodexMcpInventory([], { refusesDirectTools: refuses });
        const host: AgentControlHost = { isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root,
          platform: "linux", readCodexMcpInventory: inventory.read };
        const launch = Object.assign(spec("codex-app-server"), { worktreePath: "/repo/.worktrees/o" });
        launch.sessionId = `s_${shape}_${refuses ? "refused" : "loaded"}`;
        launch.args = [...userArgs];
        launch.env.CODEX_HOME = join(root, "codex-home");
        launch.config = config;
        // Without Strict Project Isolation the preset launches from the worktree, as checked here.
        launch.orchestrator = { strictProjectIsolation: false };
        const logs: string[] = [];
        await provisionAgentControl(launch, control, (line) => logs.push(line), host);
        const name = `${shape}${refuses ? " on a Codex that refuses the setting" : ""}`;
        const entry = launch.args.findIndex((arg) => arg.startsWith(entryPrefix));
        assert.ok(entry > 0, `${name}: the Orchestrator's entry is present`);
        assert.equal(inventory.reads.length, 1, `${name}: one read`);
        assert.equal(inventory.reads[0]!.cwd, "/repo/.worktrees/o");
        if (refuses) {
          assert.equal(launch.args.includes(CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING), false, `${name}: launch unchanged`);
          assert.match(logs.at(-1)!, /did not load the setting that keeps the wollipog tools out of code mode/u, name);
        } else {
          assert.deepEqual(launch.args.slice(entry + 1, entry + 3), ["-c", CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING],
            `${name}: the setting follows the entry`);
          assert.deepEqual(inventory.reads[0]!.args, launch.args, `${name}: Codex loaded exactly the launch`);
        }
        const once = [...launch.args];
        await provisionAgentControl(launch, control, () => {}, host);
        assert.deepEqual(launch.args, once, `${name}: resume is idempotent`);
      }
    }

    // A strict preset Orchestrator launches from a scratch directory chosen later, whose Codex
    // configuration cannot be checked here: it goes without the setting, and nothing is probed.
    {
      const inventory = fakeCodexMcpInventory([]);
      const host: AgentControlHost = { isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root,
        platform: "linux", readCodexMcpInventory: inventory.read };
      const launch = Object.assign(spec("codex-app-server"), { worktreePath: "/repo/.worktrees/o" });
      launch.sessionId = "s_strict_preset";
      launch.config = { permissionMode: "orchestrator" };
      launch.orchestrator = { strictProjectIsolation: true };
      launch.env.CODEX_HOME = join(root, "codex-home");
      const logs: string[] = [];
      await provisionAgentControl(launch, control, (line) => logs.push(line), host);
      assert.ok(launch.args.some((arg) => arg.startsWith('mcp_servers={ "wollipog" = ')));
      assert.equal(launch.args.includes(CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING), false);
      assert.equal(inventory.reads.length, 0);
      assert.match(logs.at(-1)!, /launch directory is not known yet/u);
    }

    // A project's own `.codex/config.toml` above the launch directory names a list: it is kept.
    const project = join(root, "project");
    mkdirSync(join(project, ".codex"), { recursive: true });
    mkdirSync(join(project, "sub"), { recursive: true });
    writeFileSync(join(project, ".codex", "config.toml"),
      '[profiles.fast.features.code_mode]\ndirect_only_tool_namespaces = ["mcp__mine"]\n');
    const inventory = fakeCodexMcpInventory([]);
    const host: AgentControlHost = { isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root,
      platform: "linux", readCodexMcpInventory: inventory.read };
    const launch = Object.assign(spec("codex-app-server"), { worktreePath: join(project, "sub") });
    launch.sessionId = "s_project_list";
    launch.config = { permissionMode: "on-request" };
    launch.orchestrator = { strictProjectIsolation: false };
    launch.env.CODEX_HOME = join(root, "codex-home");
    const logs: string[] = [];
    await provisionAgentControl(launch, control, (line) => logs.push(line), host);
    assert.equal(launch.args.includes(CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING), false);
    assert.equal(inventory.reads.length, 0, "nothing to probe");
    assert.match(logs.at(-1)!, /already sets direct_only_tool_namespaces, which is kept/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Integration Isolation removes only integrations from an additive launch, and refuses what it cannot enforce", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-integration-isolation-"));
  try {
    const host: AgentControlHost = {
      isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root, platform: "linux",
    };
    const control = {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap" as const,
    };
    const build = (
      sessionId: string, driver: SessionLaunchSpec["driver"], args: string[],
      orchestrator?: SessionLaunchSpec["orchestrator"],
    ): SessionLaunchSpec => Object.assign(spec(driver), {
      sessionId, agentId: driver, command: driver, args: [...args],
      config: { permissionMode: "default" },
      ...(orchestrator ? { orchestrator } : {}),
    });
    const anonymize = (s: SessionLaunchSpec) => s.args.map((arg) =>
      arg === piAgentControlExtensionPath(root, s.sessionId) ? "<extension>"
        : arg === agentControlMcpConfigPath(root, s.sessionId) ? "<mcp-config>"
        : arg.includes(s.sessionId) ? "<session-scoped>" : arg);

    for (const [driver, userArgs, agent] of [
      ["claude-code", ["--permission-mode", "acceptEdits", "--mcp-config", "/user.json",
        "--setting-sources", "user", "--settings", "/user-settings.json"], undefined],
      ["pi", ["--no-skills", "--exclude-tools", "write"], {
        id: "pi", name: "Pi", command: "pi", args: ["--no-skills", "--exclude-tools", "write"],
        env: {}, driver: "pi" as const, context: { kind: "native" as const },
        piAgentControl: { protocolVersion: 1 },
      } as AgentDefinition],
    ] as const) {
      const plain = build(`s_${driver}_plain`, driver, [...userArgs], { strictProjectIsolation: false });
      provisionAgentControl(plain, { ...control, orchestratorAgent: agent }, () => {}, host);
      const isolated = build(`s_${driver}_isolated`, driver, [...userArgs],
        { strictProjectIsolation: false, integrationIsolation: true });
      provisionAgentControl(isolated, { ...control, orchestratorAgent: agent }, () => {}, host);

      // Nothing about the permission mode, sandbox, tool inventory, or working directory changes.
      assert.deepEqual(isolated.config, plain.config, `${driver}: the provider configuration is identical`);
      // Session-scoped paths and freshly minted per-launch nonces differ by construction; every
      // other environment entry must be identical.
      const scrub = (s: SessionLaunchSpec) => Object.fromEntries(Object.entries(s.env).map(
        ([key, value]) => [key,
          /NONCE$/u.test(key) ? "<nonce>" : value.includes(s.sessionId) ? "<session-scoped>" : value]));
      assert.deepEqual(scrub(isolated), scrub(plain),
        `${driver}: the launch environment is identical apart from session-scoped paths`);
      const added = anonymize(isolated).filter((arg, index) =>
        anonymize(plain)[index] !== arg || anonymize(plain).length <= index);
      assert.ok(added.length > 0, `${driver}: Integration Isolation must actually change the launch`);
      for (const forbidden of ["--permission-mode", "--tools", "--exclude-tools", "--add-dir", "--restricted"]) {
        const plainCount = anonymize(plain).filter((arg) => arg === forbidden).length;
        assert.equal(anonymize(isolated).filter((arg) => arg === forbidden).length, plainCount,
          `${driver}: Integration Isolation must not add or remove ${forbidden}`);
      }
      // The user's own narrowing flags are preserved either way.
      for (const userArg of userArgs) {
        assert.ok(isolated.args.includes(userArg), `${driver}: the user argument ${userArg} survives`);
      }
      // Repeated provisioning (every resume re-provisions) is idempotent.
      const before = [...isolated.args];
      provisionAgentControl(isolated, { ...control, orchestratorAgent: agent }, () => {}, host);
      assert.deepEqual(isolated.args, before, `${driver}: resume replaces rather than stacks the isolation flags`);
    }

    // Claude's one lever, and the many it deliberately does not use. Claude cannot drop the user's
    // hooks without also dropping either their permission rules or Wollipog's governance hooks, so
    // it isolates MCP servers only and every disclosure surface says so.
    const claudePlain = build("s_claude_plain_levers", "claude-code", [], { strictProjectIsolation: false });
    provisionAgentControl(claudePlain, control, () => {}, host);
    const claude = build("s_claude_levers", "claude-code", [],
      { strictProjectIsolation: false, integrationIsolation: true });
    provisionAgentControl(claude, control, () => {}, host);
    const claudeAnon = (s: SessionLaunchSpec) => s.args.map((arg) =>
      arg === agentControlMcpConfigPath(root, s.sessionId) ? "<mcp-config>" : arg);
    assert.deepEqual(claudeAnon(claude), ["--strict-mcp-config", ...claudeAnon(claudePlain)],
      "the isolated Claude launch differs from the additive one by exactly --strict-mcp-config");
    for (const forbidden of [
      "--setting-sources", "--tools", "--permission-mode", "--disallowedTools",
      "--disable-slash-commands", "--restricted", "--bare",
    ]) {
      assert.equal(claude.args.includes(forbidden), false,
        `Integration Isolation must not inject ${forbidden} for Claude Code`);
    }
    assert.equal(claude.args.join(" ").includes("disableAllHooks"), false,
      "Wollipog's own managed policy hooks carry the approval elicitation transport and must survive");

    // Pi keeps the discovery-verified Wollipog extension: `--no-extensions` disables DISCOVERY, and
    // explicit `--extension` paths still load (pi 0.85.0 --help).
    const piAgent: AgentDefinition = {
      id: "pi", name: "Pi", command: "pi", args: [], env: {}, driver: "pi",
      context: { kind: "native" }, piAgentControl: { protocolVersion: 1 },
    };
    const pi = build("s_pi_levers", "pi", [], { strictProjectIsolation: false, integrationIsolation: true });
    provisionAgentControl(pi, { ...control, orchestratorAgent: piAgent }, () => {}, host);
    assert.ok(pi.args.includes("--no-extensions"));
    assert.equal(pi.args[pi.args.indexOf("--extension") + 1],
      piAgentControlExtensionPath(root, pi.sessionId), "the Wollipog tool bridge is still loaded");
    assert.equal(pi.env[PI_ORCHESTRATOR_PRESET_TOOLS_ENV], undefined,
      "the preset's tool re-activation marker stays out of the additive launch");

    // A catalog that already carries one of the isolation switches still matches the identity check.
    const carryingAgent: AgentDefinition = { ...piAgent, args: ["--no-skills"] };
    const carrying = build("s_pi_carrying", "pi", ["--no-skills"],
      { strictProjectIsolation: false, integrationIsolation: true });
    assert.doesNotThrow(() => provisionAgentControl(
      carrying, { ...control, orchestratorAgent: carryingAgent }, () => {}, host));
    assert.equal(carrying.args.filter((arg) => arg === "--no-skills").length, 1,
      "the switch is not duplicated when the catalog already supplied it");

    // An older control plane cannot request this policy, and no credential is minted for a refused
    // launch.
    const outdated = build("s_outdated", "claude-code", [],
      { strictProjectIsolation: false, integrationIsolation: true });
    assert.throws(() => provisionAgentControl(outdated, {
      ...control,
      controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorIntegrationIsolation - 1,
    }, () => {}, host), (error: Error) => error.message === INTEGRATION_ISOLATION_NEEDS_NEWER_WOLLIPOG);
    assert.equal(INTEGRATION_ISOLATION_NEEDS_NEWER_WOLLIPOG,
      "Integration Isolation needs a newer version of Wollipog. Update Wollipog and try again.");
    assert.equal(existsSync(agentControlTokenPath(root, outdated.sessionId)), false);

    // A harness with no additive shape cannot enforce it either, and says so before minting.
    const acp = build("s_acp", "acp", [], { strictProjectIsolation: false, integrationIsolation: true });
    assert.throws(() => provisionAgentControl(acp, control, () => {}, host),
      /Integration Isolation|independent provider permissions/);
    assert.equal(existsSync(agentControlTokenPath(root, acp.sessionId)), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the Orchestrator preset keeps the runner-owned hook settings document that guard provisioning injected before it (#1473)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-orchestrator-guard-"));
  try {
    // The structured launch provisions Claude hooks FIRST (index.ts), which injects the runner-owned
    // settings document carrying the managed-worktree guard, then Agent Control rebuilds the
    // preset's arguments. The rebuild used to strip every --settings, guard included.
    const hooksDir = join(root, "hooks");
    const launch = spec("claude-code");
    launch.config = { permissionMode: "orchestrator" };
    launch.orchestrator = { strictProjectIsolation: true };
    resetClaudeGuardState();
    provisionClaudeHooks(launch, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION, enabled: true,
      managedWorktreeProtections: [], verifyGuardLaunch: () => ({ ok: true }),
    }, () => {}, { isSea: false, execPath: "/usr/bin/node", execArgv: [], scriptPath: "/r/cli.ts", configDir: hooksDir });
    const settings = claudeHookSettingsPath(hooksDir, launch.sessionId);
    assert.deepEqual(launch.args, ["--settings", settings]);

    const host: AgentControlHost = { isSea: true, execPath: "/opt/runner", execArgv: [], configDir: root, platform: "linux" };
    const control = { controlPlaneUrl: "ws://127.0.0.1:4317/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap" as const, orchestratorProjectPaths: ["/repo"] };
    provisionAgentControl(launch, control, () => {}, host);
    assert.deepEqual(launch.args.flatMap((arg, index) => arg === "--settings" ? [launch.args[index + 1]] : []), [settings],
      "exactly the guard's document, once");
    assert.equal(launch.args[launch.args.indexOf("--setting-sources") + 1], "");
    assert.equal(launch.args.join(" ").includes("disableAllHooks"), false);
    const once = [...launch.args];
    provisionAgentControl(launch, control, () => {}, host);
    assert.deepEqual(launch.args, once, "resume is idempotent around the kept document");
  } finally {
    resetClaudeGuardState();
    rmSync(root, { recursive: true, force: true });
  }
});
