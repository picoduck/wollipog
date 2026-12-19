import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { isAbsolute } from "node:path";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DEFAULT_MAX_CONCURRENT_SESSIONS,
  DEFAULT_WORKTREE_PORTS,
  consumeRunnerCredentialEnvironment,
  loadConfig,
  parseAndConsumeRunnerEnvironment,
  parseArgs,
  parseEnv,
  parseWorkspaceArg,
  projectAgentDiscoveryEnvironment,
  resolveAgentEnvironment,
  resolveAgentEnvironmentValue,
  resolveRunnerLocalAgentEnvironment,
  resolveConfig,
  resolveWorkspacePath,
  validateProviderAccounts,
  writeProviderAccountsConfig,
  captureProviderAccountsConfigPreimage,
  CONFIG_LESS_PROVIDER_ACCOUNTS_FILE,
  loadRunnerConfig,
  openConfigLessProviderAccounts,
} from "./config.js";

test("parseArgs defaults to runner.config.json (absolute)", () => {
  const { configPath } = parseArgs([]);
  assert.ok(isAbsolute(configPath));
  assert.ok(configPath.endsWith("runner.config.json"));
});

test("parseArgs handles --config <path>, --config=<path>, and -c <path>", () => {
  assert.ok(parseArgs(["--config", "a.json"]).configPath.endsWith("a.json"));
  assert.ok(parseArgs(["--config=b.json"]).configPath.endsWith("b.json"));
  assert.ok(parseArgs(["-c", "c.json"]).configPath.endsWith("c.json"));
});

test("parseArgs last flag wins", () => {
  assert.ok(parseArgs(["--config", "first.json", "-c", "second.json"]).configPath.endsWith("second.json"));
});

test("resolveWorkspacePath leaves POSIX/WSL absolute paths intact", () => {
  assert.equal(resolveWorkspacePath("/home/developer/repo"), "/home/developer/repo");
});

test("resolveWorkspacePath leaves Windows absolute paths intact (no /home mangling)", () => {
  assert.equal(resolveWorkspacePath("C:\\Users\\developer\\repo"), "C:\\Users\\developer\\repo");
  assert.equal(resolveWorkspacePath("D:/work/x"), "D:/work/x");
});

test("resolveWorkspacePath resolves genuinely-relative paths to absolute", () => {
  const out = resolveWorkspacePath("./sub/dir");
  assert.ok(isAbsolute(out), "relative path becomes absolute");
});

test("resolveConfig validates secret-free MCP definitions and resolves directory grants", () => {
  const config = resolveConfig({
    runnerId: "r",
    controlPlaneUrl: "ws://localhost",
    mcpServers: [{ type: "http", name: "docs", url: "https://mcp.example/rpc", headers: { Authorization: { fromEnv: "MCP_AUTH" } } }],
    workspaces: [{ id: "w", name: "W", path: ".", additionalDirectoryGrants: ["C:\\shared"] }],
    agents: [{ id: "a", name: "A", command: "agent", mcpServers: [{ type: "stdio", name: "local", command: "C:\\tools\\mcp.exe" }] }],
    features: { acpAdditionalDirectories: true },
  });
  assert.equal(config.features.acpAdditionalDirectories, true);
  assert.equal(config.workspaces[0]!.additionalDirectoryGrants![0], "C:\\shared");
  assert.equal(config.mcpServers?.[0]?.name, "docs");
});

test("resolveConfig fails closed on plaintext-shaped MCP credentials", () => {
  assert.throws(() => resolveConfig({
    runnerId: "r",
    controlPlaneUrl: "ws://localhost",
    mcpServers: [{ type: "http", name: "bad", url: "https://mcp.example/rpc", headers: { Authorization: "secret" as never } }],
  }), /environment reference/);
});

test("resolveConfig rejects relative additional-directory grants instead of rewriting them", () => {
  assert.throws(() => resolveConfig({
    runnerId: "r",
    controlPlaneUrl: "ws://localhost",
    workspaces: [{ id: "w", name: "W", path: ".", additionalDirectoryGrants: ["./shared"] }],
  }), /additional-directory grants must be absolute/);
});

test("resolveConfig validates provider accounts and agent defaults", () => {
  const config = resolveConfig({
    runnerId: "r",
    controlPlaneUrl: "ws://localhost",
    providerAccounts: [
      { id: "work", label: "Work Account", provider: "codex", directory: "/credentials/work" },
      { id: "personal", label: "Personal Account", provider: "claude", directory: "/credentials/personal" },
    ],
    agents: [{
      id: "codex",
      name: "Codex",
      command: "codex",
      driver: "codex-app-server",
      defaultProviderAccountId: "work",
    }],
  });
  assert.equal(config.providerAccounts[0]?.directory, "/credentials/work");
  assert.equal(config.agents[0]?.defaultProviderAccountId, "work");
  assert.throws(() => resolveConfig({
    runnerId: "r",
    controlPlaneUrl: "ws://localhost",
    providerAccounts: [{ id: "work", label: "Work", provider: "codex", directory: "relative" }],
  }), /directory must be absolute/);
  assert.throws(() => resolveConfig({
    runnerId: "r",
    controlPlaneUrl: "ws://localhost",
    providerAccounts: [{ id: "work", label: "Work", provider: "codex", directory: "/credentials/work" }],
    agents: [{ id: "claude", name: "Claude", command: "claude", driver: "claude-code", defaultProviderAccountId: "work" }],
  }), /incompatible/);
  assert.throws(() => resolveConfig({
    runnerId: "r",
    controlPlaneUrl: "ws://localhost",
    providerAccounts: [
      { id: "work", label: "Work", provider: "codex", directory: "/credentials/shared" },
      { id: "personal", label: "Personal", provider: "codex", directory: "/credentials/shared/" },
    ],
  }), /directories must be distinct/);
  assert.throws(() => resolveConfig({
    runnerId: "r",
    controlPlaneUrl: "ws://localhost",
    providerAccounts: [
      { id: "work", label: "Work", provider: "codex", directory: "/credentials/shared" },
      { id: "personal", label: "Personal", provider: "codex", directory: "/credentials/team/../shared" },
    ],
  }), /directories must be distinct/);
  assert.throws(() => resolveConfig({
    runnerId: "r",
    controlPlaneUrl: "ws://localhost",
    providerAccounts: [{ id: 123 as never, label: "Work", provider: "codex", directory: "/credentials/work" }],
  }), /provider account id/);
});

test("a provider account's optional profile id is validated and preserved through a config rewrite", (t) => {
  const profileId = "6f1c2d3e-4a5b-4c6d-8e7f-001122334455";
  const accounts = validateProviderAccounts([
    { id: "work", label: "Work", provider: "codex", directory: "/credentials/work", profileId },
    { id: "personal", label: "Personal", provider: "claude", directory: "/credentials/personal" },
  ]);
  assert.deepEqual(accounts, [
    { id: "work", label: "Work", provider: "codex", directory: "/credentials/work", profileId },
    { id: "personal", label: "Personal", provider: "claude", directory: "/credentials/personal" },
  ]);
  assert.equal(Object.hasOwn(accounts[1]!, "profileId"), false, "legacy accounts gain no profile field");
  for (const invalid of ["", "not-a-uuid", profileId.toUpperCase(), "6f1c2d3e-4a5b-1c6d-8e7f-001122334455", 7, null]) {
    assert.throws(() => validateProviderAccounts([
      { id: "work", label: "Work", provider: "codex", directory: "/credentials/work", profileId: invalid },
    ]), /profileId must be a lowercase UUID v4/u, String(invalid));
  }
  const directory = mkdtempSync(join(tmpdir(), "wollipog-config-profile-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configPath = join(directory, "runner.json");
  writeFileSync(configPath, `${JSON.stringify({ runnerId: "r", controlPlaneUrl: "ws://localhost", providerAccounts: [] })}\n`, { mode: 0o600 });
  writeProviderAccountsConfig(configPath, accounts, captureProviderAccountsConfigPreimage(configPath, []));
  const written = JSON.parse(readFileSync(configPath, "utf8")) as { providerAccounts: unknown[] };
  assert.deepEqual(written.providerAccounts, accounts);
  assert.deepEqual(loadConfig(configPath).providerAccounts, accounts);
  assert.throws(() => writeProviderAccountsConfig(configPath, [{ ...accounts[0]!, profileId: "../profile" }], captureProviderAccountsConfigPreimage(configPath, accounts)), /profileId/u);
  assert.deepEqual(loadConfig(configPath).providerAccounts, accounts, "a refused update leaves the committed config intact");
});

/* ---- config-less startup: flags / env / merge ---- */

test("parseArgs reads config-less connection flags into overrides", () => {
  const { overrides } = parseArgs([
    "--runner-id", "box-1",
    "--control-plane-url", "ws://127.0.0.1:9/runner",
    "--token", "sekret",
    "--workspace", "repo:/home/me/repo",
  ]);
  assert.equal(overrides.runnerId, "box-1");
  assert.equal(overrides.controlPlaneUrl, "ws://127.0.0.1:9/runner");
  assert.equal(overrides.token, "sekret");
  assert.deepEqual(overrides.workspaces, [{ id: "repo", name: "repo", path: "/home/me/repo" }]);
});

test("parseArgs and parseEnv accept runner data/admission settings", () => {
  const parsed = parseArgs(["--data-dir", "D:\\wollipog-data", "--max-concurrent-sessions=7"]);
  assert.equal(parsed.overrides.dataDir, "D:\\wollipog-data");
  assert.equal(parsed.overrides.maxConcurrentSessions, 7);
  const env = parseEnv({ RUNNER_DATA_DIR: "/srv/wollipog", RUNNER_MAX_CONCURRENT_SESSIONS: "9" } as NodeJS.ProcessEnv);
  assert.equal(env.dataDir, "/srv/wollipog");
  assert.equal(env.maxConcurrentSessions, 9);
});

test("parseArgs supports --flag=value and repeated --workspace", () => {
  const { overrides } = parseArgs([
    "--runner-id=b2",
    "--workspace=a:/p/a",
    "--workspace", "b:/p/b",
  ]);
  assert.equal(overrides.runnerId, "b2");
  assert.deepEqual(overrides.workspaces?.map((w) => w.id), ["a", "b"]);
});

test("parseArgs ignores a leading non-flag positional (SEA exec path / script path)", () => {
  // index.ts slices argv[0] only; in normal node that leaves the script path as a leading
  // positional, which must be ignored while the flags after it still parse.
  const { overrides } = parseArgs([
    "/opt/wollipog-runner",
    "--runner-id", "b",
    "--control-plane-url", "ws://h/runner",
  ]);
  assert.equal(overrides.runnerId, "b");
  assert.equal(overrides.controlPlaneUrl, "ws://h/runner");
});

test("parseArgs --version sets showVersion", () => {
  assert.equal(parseArgs(["--version"]).showVersion, true);
  assert.equal(parseArgs(["-v"]).showVersion, true);
  assert.equal(parseArgs([]).showVersion, false);
});

test("parseArgs requires an exact CLI flag for one-time legacy data adoption", () => {
  assert.equal(parseArgs([]).adoptLegacyDataDir, false);
  assert.equal(parseArgs(["--adopt-legacy-data-dir"]).adoptLegacyDataDir, true);
  assert.equal(parseArgs(["--adopt-legacy-data-dir=true"]).adoptLegacyDataDir, false);
});

test("parseArgs requires an exact CLI flag for insecure remote transport", () => {
  assert.equal(parseArgs([]).allowInsecureTransport, false);
  assert.equal(parseArgs(["--allow-insecure-transport"]).allowInsecureTransport, true);
  assert.equal(parseArgs(["--allow-insecure-transport=true"]).allowInsecureTransport, false);
});

test("parseWorkspaceArg splits id:path on the first colon, keeps Windows drive paths bare", () => {
  assert.deepEqual(parseWorkspaceArg("home:/home/me/x"), { id: "home", name: "home", path: "/home/me/x" });
  // A Windows drive path has no id → derive id from the basename.
  assert.deepEqual(parseWorkspaceArg("C:\\work\\proj"), { id: "proj", name: "proj", path: "C:\\work\\proj" });
  // Bare POSIX path → id from basename.
  assert.deepEqual(parseWorkspaceArg("/srv/app"), { id: "app", name: "app", path: "/srv/app" });
  assert.equal(parseWorkspaceArg(undefined), null);
});

test("parseEnv reads RUNNER_ID / CONTROL_PLANE_URL / RUNNER_TOKEN / RUNNER_WORKSPACES", () => {
  const o = parseEnv({
    RUNNER_ID: "envbox",
    CONTROL_PLANE_URL: "ws://h:1/runner",
    RUNNER_TOKEN: "t",
    RUNNER_WORKSPACES: JSON.stringify([{ id: "w", name: "w", path: "/p" }]),
  } as NodeJS.ProcessEnv);
  assert.equal(o.runnerId, "envbox");
  assert.equal(o.controlPlaneUrl, "ws://h:1/runner");
  assert.equal(o.token, "t");
  assert.deepEqual(o.workspaces, [{ id: "w", name: "w", path: "/p" }]);
});

test("runner credential environment is consumed after legacy authentication is loaded", () => {
  const env = {
    RUNNER_TOKEN: "legacy-runner-token",
    RUNNER_TOKEN_FILE: "/run/secrets/runner-token",
    KEEP: "yes",
  } as NodeJS.ProcessEnv;
  const consumed = parseAndConsumeRunnerEnvironment(env);

  assert.equal(consumed.overrides.token, "legacy-runner-token");
  assert.equal(consumed.tokenFile, "/run/secrets/runner-token");
  assert.deepEqual(env, { KEEP: "yes" });
});

test("credential file lookup preserves platform casing rules while scrubbing every variant", () => {
  const posixEnv = { runner_token_file: "/tmp/lowercase-token" } as NodeJS.ProcessEnv;
  const windowsEnv = { runner_token_file: "C:\\Temp\\runner-token" } as NodeJS.ProcessEnv;

  assert.deepEqual(consumeRunnerCredentialEnvironment(posixEnv, "linux"), {
    tokenFile: undefined,
  });
  assert.deepEqual(posixEnv, {});
  assert.deepEqual(consumeRunnerCredentialEnvironment(windowsEnv, "win32"), {
    tokenFile: "C:\\Temp\\runner-token",
  });
  assert.deepEqual(windowsEnv, {});
});

test("parseEnv ignores malformed RUNNER_WORKSPACES", () => {
  const o = parseEnv({ RUNNER_WORKSPACES: "not json" } as NodeJS.ProcessEnv);
  assert.equal(o.workspaces, undefined);
});

test("resolveConfig: overrides win over file, defaults fill the rest", () => {
  const cfg = resolveConfig(
    { runnerId: "fromfile", controlPlaneUrl: "ws://file/runner", token: "filetok", workspaces: [], agents: [] },
    { controlPlaneUrl: "ws://override/runner" },
  );
  assert.equal(cfg.runnerId, "fromfile");
  assert.equal(cfg.controlPlaneUrl, "ws://override/runner"); // override wins
  assert.equal(cfg.token, "filetok");
});

test("agent env supports runner-local literals and fromEnv references resolved only at launch", () => {
  const config = resolveConfig({
    runnerId: "runner",
    controlPlaneUrl: "ws://localhost/runner",
    agents: [{
      id: "agent",
      name: "Agent",
      command: "agent",
      env: { LITERAL: "local-value", API_TOKEN: { fromEnv: "HOST_API_TOKEN" } },
    }],
  });
  assert.deepEqual(config.agents[0]?.env, {
    LITERAL: "local-value",
    API_TOKEN: { fromEnv: "HOST_API_TOKEN" },
  });
  assert.deepEqual(resolveAgentEnvironment(config.agents[0]!, { HOST_API_TOKEN: "secret-at-launch" }), {
    LITERAL: "local-value",
    API_TOKEN: "secret-at-launch",
  });
  assert.throws(() => resolveAgentEnvironment(config.agents[0]!, {}), /runner-local environment variable/u);
  assert.throws(() => resolveConfig({
    runnerId: "runner",
    controlPlaneUrl: "ws://localhost/runner",
    agents: [{ id: "agent", name: "Agent", command: "agent", env: { TOKEN: { fromEnv: "bad-name" } } }],
  }), /must be a string/u);
});

test("configured launches retain discovered non-secret prerequisites with config precedence", () => {
  const agent = {
    id: "claude",
    env: { CONFIGURED: { fromEnv: "HOST_CONFIGURED" }, OVERRIDE: "configured" },
  };
  assert.deepEqual(resolveRunnerLocalAgentEnvironment(
    agent,
    { CLAUDE_CODE_GIT_BASH_PATH: "D:\\Portable Git\\bin\\bash.exe", OVERRIDE: "discovered" },
    { HOST_CONFIGURED: "resolved" },
  ), {
    CLAUDE_CODE_GIT_BASH_PATH: "D:\\Portable Git\\bin\\bash.exe",
    OVERRIDE: "configured",
    CONFIGURED: "resolved",
  });
});

test("one readiness prerequisite resolves without eagerly validating unrelated launch secrets", () => {
  const agent = {
    id: "claude",
    env: {
      CLAUDE_CODE_GIT_BASH_PATH: "C:\\Program Files\\Git\\bin\\bash.exe",
      ANTHROPIC_API_KEY: { fromEnv: "MISSING_KEY" },
    },
  };
  assert.equal(
    resolveAgentEnvironmentValue(agent, "CLAUDE_CODE_GIT_BASH_PATH", {}),
    "C:\\Program Files\\Git\\bin\\bash.exe",
  );
  assert.throws(() => resolveAgentEnvironment(agent, {}), /ANTHROPIC_API_KEY/u);
  assert.deepEqual(projectAgentDiscoveryEnvironment(agent, {}), {
    CLAUDE_CODE_GIT_BASH_PATH: "C:\\Program Files\\Git\\bin\\bash.exe",
  });
  assert.deepEqual(projectAgentDiscoveryEnvironment({
    id: "claude",
    env: { CLAUDE_CODE_GIT_BASH_PATH: { fromEnv: "MISSING_BASH" } },
  }, {}), { CLAUDE_CODE_GIT_BASH_PATH: "" });
});

test("resolveConfig: config-less from overrides only, agents default to []", () => {
  const cfg = resolveConfig({}, { runnerId: "b", controlPlaneUrl: "ws://h/runner" });
  assert.equal(cfg.runnerId, "b");
  assert.equal(cfg.token, "");
  assert.deepEqual(cfg.agents, []);
});

test("resolveConfig throws when runnerId or controlPlaneUrl is missing", () => {
  assert.throws(() => resolveConfig({}, {}), /runnerId/);
  assert.throws(() => resolveConfig({}, { runnerId: "x" }), /controlPlaneUrl/);
});

test("resolveConfig defaults and validates the box process ceiling", () => {
  const cfg = resolveConfig({}, { runnerId: "x", controlPlaneUrl: "ws://x" });
  assert.equal(cfg.maxConcurrentSessions, DEFAULT_MAX_CONCURRENT_SESSIONS);
  assert.equal(DEFAULT_MAX_CONCURRENT_SESSIONS, 16);
  assert.ok(isAbsolute(cfg.dataDir));
  assert.equal(cfg.features.acpRegistry, false);
  assert.deepEqual(cfg.acpRegistryAgents, []);
  assert.deepEqual(cfg.admission, { agentLimits: {}, agentWeights: {} });
  assert.deepEqual(cfg.executionIsolation, {
    mode: "provider", network: "inherit", providerStateRetentionDays: 7, providerStateMaxBytes: 5 * 1024 ** 3,
  });
  assert.deepEqual(cfg.containerTargets, []);
  assert.throws(
    () => resolveConfig({ runnerId: "x", controlPlaneUrl: "ws://x", maxConcurrentSessions: 0 }, {}),
    /maxConcurrentSessions/,
  );
});

test("resolveConfig defaults and validates the stable worktree port pool", () => {
  const defaults = resolveConfig({}, { runnerId: "x", controlPlaneUrl: "ws://127.0.0.1:4317/runner" });
  assert.deepEqual(defaults.worktreePorts, DEFAULT_WORKTREE_PORTS);
  assert.deepEqual(resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "wss://control.example/runner",
    worktreePorts: { start: 30_000, end: 30_999, blockSize: 25 },
  }).worktreePorts, { start: 30_000, end: 30_999, blockSize: 25 });
  for (const worktreePorts of [
    { start: 1023, end: 2000, blockSize: 10 },
    { start: 3000, end: 2000, blockSize: 10 },
    { start: 2000, end: 3000, blockSize: 0 },
    { start: 2000, end: 3000, blockSize: 1002 },
  ]) {
    assert.throws(() => resolveConfig({
      runnerId: "x", controlPlaneUrl: "ws://127.0.0.1:4317/runner", worktreePorts,
    }), /worktreePorts/u);
  }
});

test("resolveConfig defaults and validates skill-store retention", () => {
  const defaults = resolveConfig({}, { runnerId: "x", controlPlaneUrl: "ws://x" });
  assert.deepEqual(defaults.skillRetention, { removedSkillDays: 7, previousVersionMinutes: 60 });
  const configured = resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "ws://x",
    skillRetention: { removedSkillDays: 30, previousVersionMinutes: 15 },
  });
  assert.deepEqual(configured.skillRetention, { removedSkillDays: 30, previousVersionMinutes: 15 });
  assert.throws(() => resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "ws://x",
    skillRetention: { removedSkillDays: -1, previousVersionMinutes: 15 },
  }), /removedSkillDays/);
  assert.throws(() => resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "ws://x",
    skillRetention: { removedSkillDays: 1, previousVersionMinutes: 1.5 },
  }), /previousVersionMinutes/);
});

test("resolveConfig keeps an explicit capacity when the default changes", () => {
  const base = { runnerId: "x", controlPlaneUrl: "ws://x" };
  // An operator who pinned the old default must keep it after an upgrade.
  assert.equal(resolveConfig({ ...base, maxConcurrentSessions: 4 }, {}).maxConcurrentSessions, 4);
  assert.equal(resolveConfig({ ...base }, { maxConcurrentSessions: 1 }).maxConcurrentSessions, 1);
  // Overrides still win over an explicit file value.
  assert.equal(
    resolveConfig({ ...base, maxConcurrentSessions: 4 }, { maxConcurrentSessions: 32 }).maxConcurrentSessions,
    32,
  );
});

test("resolveConfig requires reproducible, bounded container environment templates", () => {
  const image = `example/agent@sha256:${"d".repeat(64)}`;
  const cfg = resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    containerTargets: [{
      id: "offline-tools", name: " Offline tools ", revision: 2, runtime: "docker", image,
      network: "deny", agentCommands: { codex: { command: "codex", args: ["app-server"] } },
      setupChecks: [{ name: "git", command: "git", args: ["--version"] }],
    }],
  });
  assert.deepEqual(cfg.containerTargets[0], {
    id: "offline-tools", name: "Offline tools", revision: 2, runtime: "docker", image,
    network: "deny", agentCommands: { codex: { command: "codex", args: ["app-server"] } },
    setupChecks: [{ name: "git", command: "git", args: ["--version"] }],
  });
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    containerTargets: [{ ...cfg.containerTargets[0]!, image: "example/agent:latest" }],
  }), /image must be pinned/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    containerTargets: [{ ...cfg.containerTargets[0]!, setupChecks: [] }],
  }), /1 to 16 setup checks/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    containerTargets: [{ ...cfg.containerTargets[0]!, agentCommands: {} }],
  }), /map 1 to 32 agent commands/);
});

test("resolveConfig validates fail-closed runner-owned execution isolation", () => {
  const cfg = resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    executionIsolation: { mode: "bwrap", network: "deny" },
  });
  assert.deepEqual(cfg.executionIsolation, {
    mode: "bwrap", network: "deny", providerStateRetentionDays: 7, providerStateMaxBytes: 5 * 1024 ** 3,
  });
  const bounded = resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    executionIsolation: { mode: "bwrap", network: "inherit", providerStateRetentionDays: 0, providerStateMaxBytes: 1024 ** 2 },
  });
  assert.equal(bounded.executionIsolation.providerStateRetentionDays, 0);
  assert.equal(bounded.executionIsolation.providerStateMaxBytes, 1024 ** 2);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    executionIsolation: { mode: "bwrap", network: "inherit", providerStateRetentionDays: -1 },
  }), /providerStateRetentionDays/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    executionIsolation: { mode: "bwrap", network: "inherit", providerStateMaxBytes: 1024 },
  }), /providerStateMaxBytes/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    executionIsolation: { mode: "provider", network: "deny" },
  }), /cannot promise runner-owned network denial/);
  assert.deepEqual(resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    executionIsolation: { mode: "seatbelt", network: "deny" },
  }).executionIsolation, {
    mode: "seatbelt", network: "deny", providerStateRetentionDays: 7, providerStateMaxBytes: 5 * 1024 ** 3,
  });
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    executionIsolation: { mode: "windows-job", network: "deny" },
  }), /cannot promise runner-owned network denial/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    executionIsolation: { mode: "unknown" as never, network: "inherit" },
  }), /mode must be/);
});

test("resolveConfig validates provider quotas and weighted admission", () => {
  const cfg = resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "ws://x",
    maxConcurrentSessions: 6,
    admission: {
      agentLimits: { claude: 2 },
      agentWeights: { claude: 3, codex: 2 },
      activeTurnLimit: 4,
      idleProcessPolicy: "park_when_needed",
    },
  });
  assert.deepEqual(cfg.admission, {
    agentLimits: { claude: 2 },
    agentWeights: { claude: 3, codex: 2 },
    activeTurnLimit: 4,
    idleProcessPolicy: "park_when_needed",
  });
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x", maxConcurrentSessions: 2,
    admission: { agentLimits: {}, agentWeights: { claude: 3 } },
  }), /agentWeights\.claude.*1 to 2/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    admission: { agentLimits: { "../bad": 1 }, agentWeights: {} },
  }), /invalid agent id/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    admission: { agentLimits: { claude: 0 }, agentWeights: {} },
  }), /agentLimits\.claude/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x", maxConcurrentSessions: 2,
    admission: { agentLimits: {}, agentWeights: {}, activeTurnLimit: 3 },
  }), /activeTurnLimit.*1 to maxConcurrentSessions/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    admission: { agentLimits: {}, agentWeights: {}, idleProcessPolicy: "eager" as never },
  }), /idleProcessPolicy.*retain.*park_when_needed/);
});

test("ACP Registry discovery is feature-gated and constrained by an explicit operator allowlist", () => {
  const cfg = resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "ws://x",
    acpRegistryAgents: ["qwen-code", "qwen-code", "opencode"],
    features: { acpAdditionalDirectories: false, acpRegistry: true },
  });
  assert.equal(cfg.features.acpRegistry, true);
  assert.deepEqual(cfg.acpRegistryAgents, ["qwen-code", "opencode"]);
  assert.throws(() => resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "ws://x",
    acpRegistryAgents: ["../../bad"],
  }), /acpRegistryAgents/);
});

test("ACP transport is explicitly stdio and remote-shaped config fails closed", () => {
  const cfg = resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "ws://x",
    agents: [{ id: "qwen-code", name: "Qwen Code", command: "qwen", transport: "stdio" }],
  });
  assert.equal(cfg.agents[0]!.transport, "stdio");
  assert.equal(cfg.features.acpRemoteTransports, false);
  assert.throws(() => resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "ws://x",
    agents: [{ id: "remote", name: "Remote", command: "ignored", transport: "websocket" as never }],
  }), /unsupported ACP transport.*use stdio/);
  assert.throws(() => resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "ws://x",
    features: { acpAdditionalDirectories: false, acpRemoteTransports: true },
  }), /remote transports are not implemented/);
  assert.throws(() => resolveConfig({
    runnerId: "x",
    controlPlaneUrl: "ws://x",
    agents: [{ id: "native", name: "Native", command: "claude", driver: "claude-code", transport: "stdio" }],
  }), /transport only with the ACP driver/);
});

test("parseArgs reads --token-file (keeps the secret out of argv)", () => {
  assert.equal(parseArgs(["--token-file", "/run/secrets/tok"]).tokenFile, "/run/secrets/tok");
  assert.equal(parseArgs(["--token-file=/x/tok"]).tokenFile, "/x/tok");
  assert.equal(parseArgs([]).tokenFile, undefined);
});

test("parseArgs marks --config as explicit, default path is not", () => {
  assert.equal(parseArgs([]).explicitConfig, false);
  assert.equal(parseArgs(["--config", "x.json"]).explicitConfig, true);
});

test("loadConfig tolerates a MISSING DEFAULT config during config-less launch", () => {
  const missing = join(tmpdir(), `wollipog-no-such-${process.pid}.json`);
  const cfg = loadConfig(missing, { runnerId: "b", controlPlaneUrl: "ws://h/runner" }, /* explicit */ false);
  assert.equal(cfg.runnerId, "b");
});

test("loadRunnerConfig reports a config-less launch only for a missing default config (#3276)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-config-source-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conn = { runnerId: "b", controlPlaneUrl: "ws://h/runner" };
  assert.equal(loadRunnerConfig(join(dir, "runner.config.json"), conn, false).configLess, true);
  const present = join(dir, "present.json");
  writeFileSync(present, "{}\n");
  assert.equal(loadRunnerConfig(present, conn, false).configLess, false, "an existing default config keeps owning accounts");
  assert.equal(loadRunnerConfig(present, conn, true).configLess, false);
});

test("a config-less runner keeps provider accounts in its own data directory (#3276)", { skip: process.platform === "win32" }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "wollipog-config-less-accounts-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const first = join(home, "runner-data", "box-11111111"), second = join(home, "runner-data", "box-22222222");
  mkdirSync(first, { recursive: true, mode: 0o700 }); mkdirSync(second, { recursive: true, mode: 0o700 });

  const opened = openConfigLessProviderAccounts(first);
  assert.equal(opened.path, join(first, CONFIG_LESS_PROVIDER_ACCOUNTS_FILE));
  assert.deepEqual(opened.providerAccounts, []);
  assert.equal(statSync(opened.path).mode & 0o777, 0o600);

  // Sign-in publishes through the same fenced writer as an operator config.
  const account = { id: "work", label: "Work", provider: "claude" as const, directory: join(home, "profiles", "work") };
  writeProviderAccountsConfig(opened.path, [account], captureProviderAccountsConfigPreimage(opened.path, []));
  assert.deepEqual(openConfigLessProviderAccounts(first).providerAccounts, [account], "a restart reads the published account");
  assert.deepEqual(openConfigLessProviderAccounts(second).providerAccounts, [], "another Machine never sees it");
  assert.equal(existsSync(join(home, "runner.config.json")), false, "nothing is written to the shared HOME");

  writeFileSync(opened.path, "not json");
  assert.throws(() => openConfigLessProviderAccounts(first), /provider accounts/, "a damaged list fails closed, never resets");
  assert.equal(readFileSync(opened.path, "utf8"), "not json");
});

test("loadConfig throws on a MISSING EXPLICIT config even with connection overrides", () => {
  const missing = join(tmpdir(), `wollipog-no-such-explicit-${process.pid}.json`);
  assert.throws(
    () => loadConfig(missing, { runnerId: "b", controlPlaneUrl: "ws://h/runner" }, /* explicit */ true),
    /could not read runner config/,
  );
});

test("resolveConfig validates cloud proxy targets, reference-only secrets, cost, and admission", () => {
  const cloudTarget = {
    id: "metered-tools",
    name: "Metered tools",
    revision: 1,
    adapterCommand: "cloud-proxy",
    adapterArgs: ["--profile", "team"],
    adapterEnv: { CLOUD_TOKEN: { fromEnv: "WOLLIPOG_FIXTURE_CLOUD_TOKEN" } },
    image: `registry.example/cloud/agent@sha256:${"a".repeat(64)}`,
    setupCheckDigest: "b".repeat(64),
    agentCommands: { codex: { command: "codex", args: ["app-server"] } },
    policy: { maxConcurrentSessions: 2, estimatedHourlyRateUsd: 1.5, minimumBudgetUsd: 0.5, maximumBudgetUsd: 25 },
  };
  const cfg = resolveConfig({ runnerId: "x", controlPlaneUrl: "ws://x", cloudTargets: [cloudTarget] });
  assert.deepEqual(cfg.cloudTargets[0], cloudTarget);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    cloudTargets: [{ ...cloudTarget, adapterEnv: { CLOUD_TOKEN: "plaintext" as never } }],
  }), /must be \{ fromEnv/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    cloudTargets: [{ ...cloudTarget, policy: { ...cloudTarget.policy, minimumBudgetUsd: 30 } }],
  }), /cannot exceed/);
  assert.throws(() => resolveConfig({
    runnerId: "x", controlPlaneUrl: "ws://x",
    cloudTargets: [{ ...cloudTarget, policy: { ...cloudTarget.policy, maxConcurrentSessions: 0 } }],
  }), /maxConcurrentSessions/);
});
