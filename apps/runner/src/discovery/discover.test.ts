import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_EXEC_RETIRED_CONFIG_REASON, type AgentDefinition } from "@wollipog/protocol";
import { capabilitiesFor } from "../catalog.js";
import {
  applyAgentModelDiscovery,
  commandDirectoriesForDriver,
  applyCodexAgentEnvironment,
  codexAgentDefinitions,
  nativeDiscoveredDefinitions,
  mergeAgents,
  localAuthFileStatus,
  probedAuthFileStatus,
  supportedWslAgentControlNodeRuntime,
  parseVersion,
  probeConfiguredAcpAgent as realProbeConfiguredAcpAgent,
  probeConfiguredAcpAgents,
  probeConfiguredPiAgents as realProbeConfiguredPiAgents,
  discoverAgents,
  enrichModelsForProjectedAvailability,
  unavailableCodexAgentDefinition,
  unavailableClaudeAgentDefinition,
  verifiedCodexAppServerCapabilities,
} from "./discover.js";
import { resolvedLaunchIdentity } from "./resolve.js";
import { applyCodexCommandSandboxProbe, interpretCodexAppServerProbe } from "./codex-app-server.js";
import { LEASE_WORKER_ERRORS, ProviderHomeLeaseError } from "../provider-home-lease-worker-protocol.js";

const testAdmission = { authorize: async () => ({ settle: async (proofs: Promise<boolean>[]) => { await Promise.all(proofs); } }) };
const probeConfiguredAcpAgent: typeof realProbeConfiguredAcpAgent = (agent, env, options) =>
  realProbeConfiguredAcpAgent(agent, env, { ...testAdmission, ...options });
const probeConfiguredPiAgents: typeof realProbeConfiguredPiAgents = (agents, env, options) =>
  realProbeConfiguredPiAgents(agents, env, { ...testAdmission, ...options });

test("configured Pi executes in the environment admitted by discovery ownership", async () => {
  const agent = cfg({ id: "pi-isolated", driver: "pi", command: "fixture-pi", source: "config" });
  let observed = false;
  await probeConfiguredPiAgents([agent], () => ({}), {
    authorize: async () => ({ env: { HOME: "/isolated-probe" }, settle: async () => {} }),
    probe: async (_launch, _context, options) => {
      observed = true;
      assert.deepEqual(options?.env, { HOME: "/isolated-probe" });
      return { available: true, authStatus: "unknown", capabilities: capabilitiesFor("pi")! };
    },
  });
  assert.equal(observed, true);
});

const ACP_INITIALIZE_FIXTURE = [
  'let input="";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data",(chunk)=>{input+=chunk;const end=input.indexOf("\\n");if(end<0)return;',
  'const request=JSON.parse(input.slice(0,end));',
  'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,result:{protocolVersion:1,agentCapabilities:{}}})+"\\n");});',
].join("");

test("native Codex discovery observes every provider execution including updater help before releasing HOME", { skip: process.platform === "win32", timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-discovery-help-tree-"));
  const executable = join(root, "codex"), calls = join(root, "calls"), pidfile = join(root, "helper.pid");
  const previous = { PATH: process.env.PATH, checks: process.env.WOLLIPOG_HARNESS_UPDATE_CHECKS, pins: process.env.WOLLIPOG_HARNESS_UPDATE_PINNED };
  t.after(() => {
    process.env.PATH = previous.PATH;
    for (const [key, value] of [["WOLLIPOG_HARNESS_UPDATE_CHECKS", previous.checks], ["WOLLIPOG_HARNESS_UPDATE_PINNED", previous.pins]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
    try { process.kill(Number(readFileSync(pidfile, "utf8")), "SIGKILL"); } catch { /* gone */ }
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2))+'\\n');
if (process.argv[2] === '--version') console.log('0.155.1');
else if (process.argv[2] === '--help') {
  const child = require('node:child_process').spawn(process.execPath, ['-e','setInterval(()=>{},1000)'], {detached:true,stdio:'ignore'});
  fs.writeFileSync(${JSON.stringify(pidfile)}, String(child.pid)); child.unref();
  console.log('  update  Update Codex to the latest version');
} else console.log('Usage: codex app-server');
`, { mode: 0o700 });
  process.env.PATH = `${root}:${previous.PATH ?? "/usr/bin:/bin"}`;
  delete process.env.WOLLIPOG_HARNESS_UPDATE_CHECKS;
  delete process.env.WOLLIPOG_HARNESS_UPDATE_PINNED;
  let settled = false;
  const agents = await discoverAgents({ authorize: async (agent) => {
    if (agent.command !== executable && !agent.args?.includes(executable)) throw new Error("test installation only");
    return { settle: async (proofs) => {
      const executions = readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(executions, [["--version"], ["app-server", "--help"], ["--help"]]);
      assert.equal(proofs.length, executions.length, "each provider launch must contribute a tree proof before HOME settlement");
      assert.deepEqual(await Promise.all(proofs), [true, true, true]);
      if (process.platform === "linux") {
        let state: string | undefined;
        try { state = readFileSync(`/proc/${Number(readFileSync(pidfile, "utf8"))}/stat`, "utf8").split(") ")[1]?.split(" ")[0]; } catch { /* gone */ }
        assert.ok(!state || state === "Z" || state === "X", "help's detached helper must be gone before HOME release");
      }
      settled = true;
    } };
  } });
  assert.equal(settled, true);
  assert.ok(agents.some((agent) => agent.installation?.path === executable));
});

test("refused native discovery preserves installation metadata and never executes the provider", { skip: process.platform === "win32" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-discovery-refused-"));
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; rmSync(root, { recursive: true, force: true }); });
  const executable = join(root, "codex"), marker = join(root, "started");
  writeFileSync(executable, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  process.env.PATH = `${root}:${originalPath ?? "/usr/bin:/bin"}`;
  const discovered = await discoverAgents({ authorize: async () => { throw new Error("PRIVATE_LEASE_DIAGNOSTIC"); } });
  const codex = discovered.find((agent) => agent.installation?.path === executable);
  assert.ok(codex, "refused installation remains identifiable");
  assert.equal(codex.available, false);
  assert.equal(codex.bin, "codex");
  assert.equal(codex.source, "discovered");
  assert.ok(codex.capabilities);
  assert.match(codex.unavailableReason!, /HOME ownership/u);
  assert.doesNotMatch(codex.unavailableReason!, /PRIVATE_LEASE_DIAGNOSTIC/u);
  assert.throws(() => readFileSync(marker), { code: "ENOENT" });
});

test("installed native harnesses retain an ownership probe failure instead of reporting missing executables", { skip: process.platform === "win32" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-discovery-ownership-"));
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; rmSync(root, { recursive: true, force: true }); });
  const marker = join(root, "unexpected-provider-start");
  for (const name of ["claude", "codex"]) writeFileSync(join(root, name), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  process.env.PATH = `${root}:${originalPath ?? "/usr/bin:/bin"}`;
  const discovered = await discoverAgents({ authorize: async () => { throw new ProviderHomeLeaseError("process_uninspectable"); } });
  for (const name of ["claude", "codex"]) {
    const agent = discovered.find(agent => agent.installation?.path === join(root, name));
    assert.ok(agent);
    const probe = agent.claudeCode ?? agent.codexAppServer;
    assert.equal(agent.available, false, "ownership refusal must not admit execution");
    assert.equal(probe?.status, "unsupported", "the executable exists but its probe could not run");
    assert.equal(probe?.failure?.code, "probe_failed");
    assert.match(probe.failure.message, /can't check whether another program/);
    assert.doesNotMatch(probe.failure.message, /not installed|not found/);
  }
  assert.throws(() => readFileSync(marker), { code: "ENOENT" });
});

test("configured ACP discovery verifies a valid custom command and arguments", async () => {
  const configured = cfg({
    id: "custom-acp",
    driver: "acp",
    command: process.execPath,
    args: ["-e", ACP_INITIALIZE_FIXTURE],
    source: "config",
    available: undefined,
  });
  const probed = await probeConfiguredAcpAgent(configured, { FIXTURE_SECRET: "not-published" });
  assert.equal(probed.available, true, probed.unavailableReason);
  assert.deepEqual(probed.env, {});
  assert.ok(probed.acp);
  assert.equal(probed.unavailableReason, undefined);
  assert.equal(mergeAgents([configured], [], [probed])[0]?.available, true,
    "a verified configured launch becomes selectable after the discovery merge");
});

test("configured ACP discovery refuses missing or denied HOME admission before starting the executable", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-acp-discovery-admission-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const marker = join(root, "started");
  const agent = cfg({ driver: "acp", command: process.execPath,
    args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'started')`] });
  const missing = await realProbeConfiguredAcpAgent(agent, {});
  const denied = await realProbeConfiguredAcpAgent(agent, {}, { authorize: async () => { throw new Error("PRIVATE_PATH_OR_SECRET"); } });
  for (const result of [missing, denied]) {
    assert.equal(result.available, false);
    assert.match(result.unavailableReason!, /HOME ownership/u);
    assert.doesNotMatch(result.unavailableReason!, /PRIVATE_PATH_OR_SECRET/u);
  }
  assert.throws(() => readFileSync(marker), { code: "ENOENT" });
});

test("configured ACP and Pi rows say why their HOME was refused", async () => {
  const text = LEASE_WORKER_ERRORS.boundary_survivor;
  const refuse = async () => { throw new ProviderHomeLeaseError("boundary_survivor"); };
  assert.equal((await realProbeConfiguredAcpAgent(cfg({ driver: "acp" }), {}, { authorize: refuse })).unavailableReason,
    `Provider HOME ownership blocked discovery. ${text}`);
  const pi = async (options: Parameters<typeof probeConfiguredPiAgents>[2]) => (await probeConfiguredPiAgents(
    [cfg({ id: "pi", driver: "pi" })], () => ({}), { ...options, probe: async () => ({ available: true, authStatus: "authenticated", capabilities: {} as never }) }))[0]!;
  const blocked = await pi({ authorize: refuse });
  assert.deepEqual([blocked.available, blocked.unavailableReason], [false, `Provider HOME ownership blocked discovery. ${text}`]);
  const uninspected = await pi({ authorize: async () => ({ settle: async () => {} }), authorizeLaunchHome: refuse });
  assert.deepEqual([uninspected.available, uninspected.unavailableReason], [false, `The launch account could not be inspected. ${text}`]);
});

test("configured ACP discovery awaits whole-tree proof before settling HOME ownership on success and timeout", async () => {
  for (const timeout of [false, true]) {
    const proofs: boolean[][] = [];
    const result = await realProbeConfiguredAcpAgent(cfg({ driver: "acp", command: process.execPath,
      args: ["-e", timeout ? "setInterval(()=>{},1000)" : ACP_INITIALIZE_FIXTURE] }), {}, {
      timeoutMs: timeout ? 40 : 5_000,
      authorize: async () => ({ settle: async (trees) => { proofs.push(await Promise.all(trees)); } }),
    });
    assert.equal(result.available, !timeout, result.unavailableReason);
    assert.deepEqual(proofs, [[process.platform !== "win32"]], "boundary-less platforms retain, POSIX trees finish cleanup before settlement");
  }
});

test("configured ACP probe results stay attached to their exact config ids", () => {
  const valid = cfg({ id: "valid", driver: "acp", command: "shared-adapter", args: ["--valid"] });
  const broken = cfg({ id: "broken", driver: "acp", command: "shared-adapter", args: ["--broken"] });
  const validProbe = { ...valid, available: true, unavailableReason: undefined };
  const brokenProbe = { ...broken, available: false, unavailableReason: "The configured launch exited before completing an ACP initialize probe." };

  const merged = mergeAgents([valid, broken], [], [validProbe, brokenProbe]);
  assert.equal(merged.find((agent) => agent.id === "valid")?.available, true);
  assert.equal(merged.find((agent) => agent.id === "broken")?.available, false);
  assert.match(merged.find((agent) => agent.id === "broken")?.unavailableReason ?? "", /exited/u);

  const reversed = mergeAgents([broken, valid], [], [brokenProbe, validProbe]);
  assert.equal(reversed.find((agent) => agent.id === "valid")?.available, true);
  assert.equal(reversed.find((agent) => agent.id === "broken")?.available, false);

  const registryMatch = { ...valid, id: "registry-shape", source: "discovered" as const, available: true };
  assert.equal(
    mergeAgents([broken], [registryMatch], [brokenProbe])[0]?.available,
    false,
    "a Registry shape match cannot override the exact configured probe",
  );
});

test("configured ACP discovery fails closed for a missing command", async () => {
  const missing = await probeConfiguredAcpAgent(cfg({
    id: "missing-acp", driver: "acp", command: `/definitely-missing-wollipog-${process.pid}`, args: [],
  }), {});
  assert.equal(missing.available, false);
  assert.match(missing.unavailableReason!, /not found or could not be started|exited before completing/u);
  assert.doesNotMatch(missing.unavailableReason!, /definitely-missing-wollipog/u);
});

test("configured ACP discovery fails closed for invalid arguments", async () => {
  const invalid = await probeConfiguredAcpAgent(cfg({
    id: "invalid-acp",
    driver: "acp",
    command: process.execPath,
    args: ["-e", 'process.stderr.write("credential=TOP_SECRET");process.exit(2)'],
  }), { API_TOKEN: "TOP_SECRET" });
  assert.equal(invalid.available, false);
  assert.match(invalid.unavailableReason!, /command and arguments/u);
  assert.doesNotMatch(invalid.unavailableReason!, /TOP_SECRET|API_TOKEN|credential/u);
});

test("configured ACP discovery reports timeouts and incompatible WSL without launching them", async () => {
  const timedOut = await probeConfiguredAcpAgent(cfg({
    id: "slow-acp", driver: "acp", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"],
  }), {}, { timeoutMs: 25 });
  assert.equal(timedOut.available, false);
  assert.match(timedOut.unavailableReason!, /timeout/u);

  const wsl = await probeConfiguredAcpAgent(cfg({
    id: "wsl-acp", driver: "acp", command: "/usr/bin/agent", context: { kind: "wsl", distro: "Ubuntu" },
  }), {}, { platform: "linux" });
  assert.equal(wsl.available, false);
  assert.match(wsl.unavailableReason!, /incompatible with a non-Windows runner/u);
});

test("configured ACP discovery sanitizes environment-resolution failures", async () => {
  const [probed] = await probeConfiguredAcpAgents([
    cfg({ id: "secret-acp", driver: "acp", command: "agent", available: undefined }),
  ], () => { throw new Error("missing SECRET_ENV_NAME with value TOP_SECRET"); });
  assert.equal(probed!.available, false);
  assert.match(probed!.unavailableReason!, /environment could not be resolved/u);
  assert.doesNotMatch(probed!.unavailableReason!, /SECRET_ENV_NAME|TOP_SECRET/u);
});

test("configured Pi discovery uses runner-local environment without publishing it", async () => {
  let receivedEnv: Record<string, string> | undefined;
  const configured = cfg({ id: "configured-pi", driver: "pi", command: "pi", capabilities: capabilitiesFor("pi") });
  const [probed] = await probeConfiguredPiAgents([configured], () => ({ ANTHROPIC_API_KEY: "TOP_SECRET" }), {
    probe: async (_launch, _context, options) => {
      receivedEnv = options.env;
      return {
        available: true,
        authStatus: "authenticated",
        capabilities: {
          models: [{ id: "anthropic/sonnet" }],
          effortLevels: ["high"],
          slashCommands: [],
          supportsImages: true,
          supportsApprovals: false,
          supportsSteering: true,
          supportsConversationFork: false,
          permissionModes: [],
        },
        piAgentControl: { protocolVersion: 1 },
      };
    },
  });
  assert.deepEqual(receivedEnv, { ANTHROPIC_API_KEY: "TOP_SECRET" });
  assert.deepEqual(probed!.env, {});
  assert.equal(probed!.available, true);
  assert.equal(probed!.capabilities?.models[0]?.id, "anthropic/sonnet");
  assert.deepEqual(probed!.piAgentControl, { protocolVersion: 1 });
});

test("configured Pi discovery adopts the verified resolved launch for a bare command", async () => {
  let receivedCommand: string | undefined;
  const configured = cfg({ id: "configured-pi", driver: "pi", command: "pi", capabilities: capabilitiesFor("pi") });
  const discovered = cfg({
    id: "pi",
    driver: "pi",
    command: "/opt/pi/bin/node",
    args: ["/opt/pi/lib/cli.js"],
    bin: "pi",
    source: "discovered",
    available: true,
  });
  const [probed] = await probeConfiguredPiAgents([configured], () => ({ API_KEY: "secret" }), {
    discovered: [discovered],
    probe: async (launch) => {
      receivedCommand = launch.command;
      return {
        available: true,
        authStatus: "authenticated",
        capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: false,
          supportsApprovals: false, supportsSteering: true, permissionModes: [] },
      };
    },
  });
  assert.equal(receivedCommand, "/opt/pi/bin/node");
  assert.equal(probed!.command, "/opt/pi/bin/node");
  assert.deepEqual(probed!.args, ["/opt/pi/lib/cli.js"]);
});

test("configured Pi discovery probes custom arguments instead of reusing a bare launch", async () => {
  let receivedCommand: string | undefined;
  let receivedArgs: string[] | undefined;
  const configured = cfg({
    id: "configured-pi",
    driver: "pi",
    command: "pi",
    args: ["--config", "/opt/pi/alternate.json"],
    capabilities: capabilitiesFor("pi"),
  });
  const discovered = cfg({
    id: "pi",
    driver: "pi",
    command: "/opt/pi/bin/pi",
    bin: "pi",
    source: "discovered",
    available: true,
  });
  const [probed] = await probeConfiguredPiAgents([configured], () => ({}), {
    discovered: [discovered],
    probe: async (launch) => {
      receivedCommand = launch.command;
      receivedArgs = launch.args;
      return {
        available: false,
        authStatus: "unknown",
        capabilities: capabilitiesFor("pi"),
        unavailableReason: "custom arguments were probed",
      };
    },
  });
  assert.equal(receivedCommand, "/opt/pi/bin/pi");
  assert.deepEqual(receivedArgs, ["--config", "/opt/pi/alternate.json"]);
  assert.equal(probed!.available, false);
  assert.equal(probed!.unavailableReason, "custom arguments were probed");
  const [merged] = mergeAgents([configured], [discovered], [probed!]);
  assert.equal(merged!.command, "/opt/pi/bin/pi");
  assert.deepEqual(merged!.args, ["--config", "/opt/pi/alternate.json"]);
  assert.equal(merged!.available, false);
});

test("Codex prompts and skills are not advertised as slash commands", () => {
  assert.deepEqual(commandDirectoriesForDriver("codex"), []);
  assert.deepEqual(commandDirectoriesForDriver("codex-app-server"), []);
  assert.deepEqual(commandDirectoriesForDriver("claude-code"), [{ dir: ".claude/commands", source: "user" }]);
});

test("Direct WSL Agent Control requires an exact absolute Node 22+ runtime", () => {
  const launch = { command: "/usr/bin/node", args: [] };
  assert.equal(supportedWslAgentControlNodeRuntime(launch, "v22.13.1\n"), "/usr/bin/node");
  assert.equal(supportedWslAgentControlNodeRuntime(launch, "v24.1.0"), "/usr/bin/node");
  assert.equal(supportedWslAgentControlNodeRuntime(launch, "v20.19.0"), undefined);
  assert.equal(supportedWslAgentControlNodeRuntime({ command: "node", args: [] }, "v24.1.0"), undefined);
  assert.equal(supportedWslAgentControlNodeRuntime({ command: "/usr/bin/node", args: ["wrapper.js"] }, "v24.1.0"), undefined);
});

test("config-only agents cannot self-attest a Direct WSL Agent Control runtime", () => {
  const configured = cfg({ context: { kind: "wsl", distro: "Ubuntu" },
    wslAgentControl: { protocolVersion: 1, nodeRuntime: "/unverified/node",
      safeLauncherProtocolVersion: 1, bwrapRuntime: "/usr/bin/bwrap" } });
  assert.equal(mergeAgents([configured], [])[0]!.wslAgentControl, undefined);
  assert.equal(mergeAgents([configured], [])[0]!.available, false);
  assert.match(mergeAgents([configured], [])[0]!.unavailableReason!, /incompatible|No completed discovery probe/u);
});

test("parseVersion extracts a semver token from --version noise", () => {
  assert.equal(parseVersion("1.2.3"), "1.2.3");
  assert.equal(parseVersion("claude 1.2.3 (Claude Code)"), "1.2.3");
  assert.equal(parseVersion("codex-cli 0.142.3\n"), "0.142.3");
  assert.equal(parseVersion("v2.39.3-beta1 extra"), "2.39.3-beta1");
});

test("parseVersion falls back to the first line, or undefined when empty", () => {
  assert.equal(parseVersion("some-build-id"), "some-build-id");
  assert.equal(parseVersion("   \n  "), undefined);
  assert.equal(parseVersion(""), undefined);
});

const SUPPORTED_APP_SERVER = {
  status: "supported" as const,
  installedVersion: "0.147.0",
  appServerAvailable: true,
  transport: "stdio" as const,
  contractFingerprint: "contract",
};

test("supported Codex discovery emits only its App Server row (#3259)", () => {
  const native = codexAgentDefinitions(
    cfg({ id: "codex", name: "Codex", driver: "codex", bin: "codex", version: "0.147.0", source: "discovered" }),
    SUPPORTED_APP_SERVER,
    [{ name: "review", source: "user" }],
  );
  assert.deepEqual(native.map((agent) => [agent.id, agent.driver, agent.available]), [
    ["codex", "codex-app-server", true],
  ]);
  assert.deepEqual(native[0]!.capabilities?.slashCommands, [{ name: "review", source: "user" }]);
  assert.equal(native[0]!.capabilities?.supportsSteering, true);

  const wsl = codexAgentDefinitions(
    cfg({ id: "codex-wsl-Ubuntu", name: "Codex (WSL: Ubuntu)", driver: "codex", context: { kind: "wsl", distro: "Ubuntu" } }),
    SUPPORTED_APP_SERVER,
    [],
  );
  assert.deepEqual(wsl.map((agent) => [agent.id, agent.driver]), [["codex-wsl-Ubuntu", "codex-app-server"]]);
});

test("a Codex whose command sandbox cannot start on its host is unavailable with the host fix (#3843)", () => {
  const blocked = applyCodexCommandSandboxProbe(SUPPORTED_APP_SERVER, {
    code: 1, stdout: "", stderr: "bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.\n",
  });
  const [agent] = codexAgentDefinitions(
    cfg({ id: "codex", name: "Codex", driver: "codex", bin: "codex", version: "0.165.0", source: "discovered", authStatus: "authenticated" }),
    blocked,
    [],
  );
  assert.equal(agent!.available, false);
  assert.equal(agent!.codexAppServer?.failure?.code, "codex_sandbox_unavailable");
  assert.match(agent!.unavailableReason ?? "", /unprivileged processes create user namespaces/);
  // An explicit API-key setup recomputes availability from the App Server row, which stays blocked.
  assert.equal(applyCodexAgentEnvironment(agent!).available, false);
});

test("a Codex replacement during discovery keeps the primary driver and rediscovery guidance", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-codex-discovery-replacement-"));
  const command = join(root, "codex");
  try {
    writeFileSync(command, "old executable");
    const identity = resolvedLaunchIdentity({ path: command, via: "path", launch: { command, args: [] } });
    const base = cfg({ id: "codex", name: "Codex", driver: "codex", command, args: [],
      source: "discovered", available: true, version: "0.155.1",
      installation: { id: "selected", path: command, via: "path", targetIdentity: identity } });
    writeFileSync(command, "new executable with different content");
    const stale = nativeDiscoveredDefinitions(base, SUPPORTED_APP_SERVER, []);
    assert.deepEqual(stale.map((agent) => [agent.id, agent.driver, agent.available]),
      [["codex", "codex-app-server", false]]);
    assert.match(stale[0]!.unavailableReason ?? "", /Rediscover this Machine/);
    const merged = mergeAgents([cfg({ id: "codex", driver: "codex-app-server", command, args: [] })], stale);
    assert.match(merged[0]!.unavailableReason ?? "", /Rediscover this Machine/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a signed-out Codex is discovered but not ready, and signing in restores it", () => {
  const base = cfg({ id: "codex", name: "Codex", driver: "codex", source: "discovered" });
  const signedOut = codexAgentDefinitions({ ...base, authStatus: "unauthenticated" }, SUPPORTED_APP_SERVER, []);
  assert.deepEqual(signedOut.map((agent) => [agent.id, agent.available, agent.authStatus]), [
    ["codex", false, "unauthenticated"],
  ]);
  // Only a confirmed missing login gates; unknown auth must not disable a working install.
  const unknown = codexAgentDefinitions({ ...base, authStatus: "unknown" }, SUPPORTED_APP_SERVER, []);
  assert.deepEqual(unknown.map((agent) => agent.available), [true]);
  const signedIn = codexAgentDefinitions({ ...base, authStatus: "authenticated" }, SUPPORTED_APP_SERVER, []);
  assert.deepEqual(signedIn.map((agent) => agent.available), [true]);
  assert.deepEqual(signedIn.map((agent) => agent.codexBillingSource), ["provider_account"]);
});

test("a config-declared OPENAI_API_KEY keeps Codex available despite a missing auth file", () => {
  const discovered = codexAgentDefinitions(
    cfg({ id: "codex", name: "Codex", driver: "codex", command: "/usr/bin/codex", source: "discovered", authStatus: "unauthenticated" }),
    SUPPORTED_APP_SERVER,
    [],
  );
  // Production shape: the runner redacts config env to {} and carries the declared key only as
  // a non-secret auth assertion, so the merge must honor the assertion, not the key value.
  const apiKeyed = mergeAgents(
    [cfg({ id: "codex", command: "/usr/bin/codex", driver: "codex-app-server", env: {},
      authStatus: "authenticated", codexBillingSource: "api" })],
    discovered,
  )[0]!;
  assert.equal(apiKeyed.available, true, "deliberate API-billing config stays selectable");
  assert.equal(apiKeyed.authStatus, "authenticated");
  assert.equal(apiKeyed.codexBillingSource, "api");
  const disabled = mergeAgents(
    [cfg({ id: "codex", command: "/usr/bin/codex", driver: "codex-app-server", env: {}, authStatus: "authenticated", available: false })],
    discovered,
  )[0]!;
  assert.equal(disabled.available, false, "explicit config availability wins over the assertion");
  // A key-less config row must not resurrect a gated discovery result.
  const plain = mergeAgents([cfg({ id: "codex", command: "/usr/bin/codex", driver: "codex-app-server" })], discovered)[0]!;
  assert.equal(plain.available, false);
  assert.equal(plain.authStatus, "unauthenticated");
});

test("a failed or timed-out auth-file probe reports unknown, not signed-out", () => {
  assert.equal(probedAuthFileStatus({ code: 0 }), "authenticated");
  assert.equal(probedAuthFileStatus({ code: 1 }), "unauthenticated");
  assert.equal(probedAuthFileStatus({ code: null, timedOut: true }), "unknown");
  assert.equal(probedAuthFileStatus({ code: 1, errorCode: "ENOENT" }), "unknown");
  // Only `test -f` itself exits 1; 127/126 mean the probe could not run at all.
  assert.equal(probedAuthFileStatus({ code: 127 }), "unknown");
  assert.equal(probedAuthFileStatus({ code: 126 }), "unknown");
});

test("a native stat error that is not confirmed absence reports unknown", () => {
  const err = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
  assert.equal(localAuthFileStatus("/p", (() => ({})) as never), "authenticated");
  assert.equal(localAuthFileStatus("/p", err("ENOENT") as never), "unauthenticated");
  assert.equal(localAuthFileStatus("/p", err("ENOTDIR") as never), "unauthenticated");
  assert.equal(localAuthFileStatus("/p", err("EACCES") as never), "unknown");
  assert.equal(localAuthFileStatus("/p", err("EIO") as never), "unknown");
});

test("unsupported Codex keeps a disabled App Server row with its reason and no exec fallback (#3259)", () => {
  const compatibility = {
    status: "unsupported" as const,
    installedVersion: "0.143.0",
    appServerAvailable: true,
    failure: { code: "version_unverified" as const, message: "Upgrade Codex for app-server." },
  };
  const agents = codexAgentDefinitions(cfg({ id: "codex", name: "Codex", driver: "codex" }), compatibility, []);
  assert.equal(agents[0]!.driver, "codex-app-server");
  assert.equal(agents[0]!.available, false);
  assert.equal(agents[0]!.capabilities?.supportsSteering, undefined);
  assert.equal(agents[0]!.codexAppServer?.failure?.message, "Upgrade Codex for app-server.");
  assert.equal(agents.length, 1);
});

test("missing Codex produces one explicit unavailable primary and no fake exec fallback", () => {
  const unavailable = unavailableCodexAgentDefinition("codex", "Codex", { kind: "native" });
  assert.equal(unavailable.driver, "codex-app-server");
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.capabilities?.supportsSteering, undefined);
  assert.equal(unavailable.codexAppServer?.status, "unavailable");
  assert.equal(unavailable.codexAppServer?.failure?.code, "codex_unavailable");
  assert.equal(unavailable.nativeTuiAccounting?.status, "unavailable");
  assert.equal(unavailable.nativeTuiAccounting?.nearestStructuredSurface, "none");
});

test("missing Claude produces an explicit unavailable row with safe remediation", () => {
  const unavailable = unavailableClaudeAgentDefinition("claude-code", "Claude Code", { kind: "native" });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.claudeCode?.status, "unavailable");
  assert.equal(unavailable.claudeCode?.failure?.code, "claude_unavailable");
  assert.equal(unavailable.nativeTuiAccounting?.status, "unavailable");
  assert.equal(unavailable.nativeTuiAccounting?.nearestStructuredSurface, "none");
});

test("configured agents cannot self-attest Native TUI accounting", () => {
  const claimed = cfg({
    id: "claimed",
    driver: "claude-code",
    command: "/opt/custom/claude",
    nativeTuiAccounting: {
      status: "unavailable",
      provider: "claude-code",
      installedVersion: "forged",
      verification: "live-cli-contract",
      nearestStructuredSurface: "print-mode-only",
      missingRequirements: [],
    },
  });
  assert.equal(mergeAgents([claimed], [])[0]!.nativeTuiAccounting, undefined);
});

test("configured agents cannot self-attest Codex Orchestrator automatic review", () => {
  const claimed = cfg({
    id: "claimed-codex",
    driver: "codex-app-server",
    command: "/opt/custom/codex",
    codexAppServer: {
      status: "supported",
      appServerAvailable: true,
      orchestratorApproval: { status: "supported" },
    },
  });
  assert.equal(mergeAgents([claimed], [])[0]!.codexAppServer?.orchestratorApproval, undefined);
});

test("configured agents cannot self-attest the Pi Agent Control extension bridge", () => {
  const claimed = cfg({
    id: "claimed-pi",
    driver: "pi",
    command: "/opt/custom/pi",
    piAgentControl: { protocolVersion: 1 },
  });
  assert.equal(mergeAgents([claimed], [])[0]!.piAgentControl, undefined);
});

test("fresh discovery replaces a configured Native TUI accounting diagnostic", () => {
  const configured = cfg({
    id: "configured-codex",
    driver: "codex",
    command: "codex",
    nativeTuiAccounting: {
      status: "unavailable",
      provider: "codex",
      installedVersion: "forged",
      verification: "live-cli-contract",
      nearestStructuredSurface: "none",
      missingRequirements: [],
    },
  });
  const live = cfg({
    id: "codex",
    driver: "codex",
    command: "/usr/bin/codex",
    bin: "codex",
    source: "discovered",
    nativeTuiAccounting: {
      status: "unavailable",
      provider: "codex",
      installedVersion: "0.153.4",
      verification: "live-cli-contract",
      nearestStructuredSurface: "separate-app-server",
      missingRequirements: ["replay_watermark", "gap_detection"],
    },
  });
  const result = mergeAgents([configured], [live])[0]!.nativeTuiAccounting;
  assert.equal(result?.installedVersion, "0.153.4");
  assert.deepEqual(result?.missingRequirements, ["replay_watermark", "gap_detection"]);
});

test("merge applies explicit API billing and preserves an explicit config disable", () => {
  const diagnostic = {
    status: "unauthenticated" as const,
    installedVersion: "2.1.205",
    effortLevels: ["low"], permissionModes: ["acceptEdits"], streamJsonInput: true,
    streamJsonImages: true, controlProtocol: true, forkSession: true, replayUserMessages: true,
    auth: { status: "unauthenticated" as const, billingSource: "unknown" as const },
    failure: { code: "unauthenticated" as const, message: "not signed in" },
  };
  const discovered = [cfg({ id: "claude-code", command: "/usr/bin/claude", source: "discovered", available: false, claudeCode: diagnostic })];
  const api = mergeAgents([cfg({ id: "api", command: "/usr/bin/claude", env: { ANTHROPIC_API_KEY: "secret" } })], discovered)[0]!;
  assert.equal(api.available, true);
  assert.equal(api.claudeCode?.auth.billingSource, "api");
  assert.equal(JSON.stringify(api.claudeCode).includes("secret"), false);
  const disabled = mergeAgents([cfg({ id: "off", command: "/usr/bin/claude", env: { ANTHROPIC_API_KEY: "secret" }, available: false })], discovered)[0]!;
  assert.equal(disabled.available, false, "explicit config availability wins");
});

test("merge strips configured Claude steering claims and restores only live discovered support", () => {
  const claimed = cfg({
    id: "configured",
    driver: "claude-code",
    command: "/usr/bin/claude",
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: false,
      supportsApprovals: false, supportsSteering: true,
    },
  });
  const unmatched = mergeAgents([claimed], [])[0]!;
  assert.equal(unmatched.capabilities?.supportsSteering, undefined);

  const discovered = cfg({
    id: "discovered",
    driver: "claude-code",
    command: "/usr/bin/claude",
    source: "discovered",
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: true,
      supportsApprovals: true, supportsSteering: true,
    },
  });
  const restored = mergeAgents([claimed], [discovered])[0]!;
  assert.equal(restored.capabilities?.supportsSteering, true);
});

test("model enrichment excludes hidden capabilities from aggregate knobs while retaining their metadata", () => {
  const base = cfg({
    id: "codex",
    driver: "codex-app-server",
    capabilities: { models: [], effortLevels: ["catalog"], slashCommands: [], supportsImages: true, supportsApprovals: true },
  });
  const enriched = applyAgentModelDiscovery(base, {
    source: "live",
    models: [
      { id: "text", default: true, efforts: ["low"], inputModalities: ["text"] },
      { id: "hidden-image", hidden: true, efforts: ["ultra"], inputModalities: ["text", "image"] },
    ],
  });
  assert.equal(enriched.capabilities?.models.length, 2, "hidden model remains addressable for persisted sessions");
  assert.deepEqual(enriched.capabilities?.effortLevels, ["low"]);
  assert.equal(enriched.capabilities?.supportsImages, false, "hidden image model does not advertise picker capability");
  assert.equal(enriched.capabilities?.modelSource, "live");
});

test("an agent made available by its provider account after enrichment still gets live models", async () => {
  // Another runner holds the native launch HOME, so the merged Codex row is unavailable when the
  // first enrichment runs; the provider-account projection then makes it launchable.
  const catalog = capabilitiesFor("codex-app-server")!;
  const heldCodex = cfg({ id: "codex-app", command: "codex", driver: "codex-app-server", available: false,
    capabilities: catalog, unavailableReason: "The launch account could not be inspected." });
  const claude = cfg({ id: "claude-native", available: true });
  const projected = [{ ...heldCodex, available: true, unavailableReason: undefined }, claude];
  const enrichedBatches: string[][] = [];
  const result = await enrichModelsForProjectedAvailability([heldCodex, claude], projected, async (agents) => {
    enrichedBatches.push(agents.map((agent) => agent.id));
    return agents.map((agent) => applyAgentModelDiscovery(agent, { source: "live", models: [{ id: "gpt-live", default: true }] }));
  });
  assert.deepEqual(enrichedBatches, [["codex-app"]], "only the newly available agent is probed again");
  assert.equal(result[0]!.capabilities?.modelSource, "live");
  assert.deepEqual(result[0]!.capabilities?.models.map((model) => model.id), ["gpt-live"]);
  assert.equal(result[1], claude, "an agent already enriched before projection is untouched");
});

test("projection-gated model enrichment skips agents that stay unavailable or were already probed", async () => {
  const signedOut = cfg({ id: "codex-app", command: "codex", driver: "codex-app-server", available: false });
  const ready = cfg({ id: "claude-native", available: true });
  let calls = 0;
  const projected = [signedOut, { ...ready, available: true }];
  const result = await enrichModelsForProjectedAvailability([signedOut, ready], projected, async (agents) => {
    calls += 1;
    return agents;
  });
  assert.equal(calls, 0);
  assert.equal(result, projected);
});

test("Claude model metadata cannot re-enable unverified effort or image transport", () => {
  const base = cfg({
    capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false },
    claudeCode: {
      status: "ready", installedVersion: "2.1.100", effortLevels: [], permissionModes: ["acceptEdits"],
      streamJsonInput: true, streamJsonImages: false, controlProtocol: false, forkSession: false,
      replayUserMessages: false, auth: { status: "unknown", billingSource: "unknown" },
    },
  });
  const enriched = applyAgentModelDiscovery(base, {
    source: "live",
    models: [{ id: "future", efforts: ["max"], inputModalities: ["text", "image"] }],
  });
  assert.deepEqual(enriched.capabilities?.effortLevels, []);
  assert.equal(enriched.capabilities?.models[0]?.efforts, undefined);
  assert.equal(enriched.capabilities?.supportsImages, false);
});

test("Claude model-specific efforts are limited to help-verified installation levels", () => {
  const base = cfg({
    capabilities: { models: [], effortLevels: ["low"], slashCommands: [], supportsImages: false, supportsApprovals: false },
    claudeCode: {
      status: "ready", installedVersion: "2.1.220", effortLevels: ["low"], permissionModes: ["dontAsk"],
      streamJsonInput: true, streamJsonImages: false, controlProtocol: true, forkSession: false,
      replayUserMessages: false, auth: { status: "unknown", billingSource: "unknown" },
    },
  });
  const enriched = applyAgentModelDiscovery(base, {
    source: "live",
    models: [{ id: "opus", efforts: ["low", "high"] }],
  });
  assert.deepEqual(enriched.capabilities?.effortLevels, ["low"]);
  assert.deepEqual(enriched.capabilities?.models[0]?.efforts, ["low"]);
});

const cfg = (over: Partial<AgentDefinition>): AgentDefinition => ({
  id: "x",
  name: "X",
  command: "claude",
  args: [],
  env: {},
  driver: "claude-code",
  context: { kind: "native" },
  source: "config",
  ...over,
});

test("configured Pi keeps the complete live RPC capability catalog", () => {
  const configured = cfg({
    id: "pi",
    name: "Pi",
    command: "pi",
    driver: "pi",
    capabilities: capabilitiesFor("pi"),
  });
  const discovered = cfg({
    id: "pi",
    name: "Pi",
    command: "/usr/bin/pi",
    bin: "pi",
    driver: "pi",
    source: "discovered",
    available: true,
    capabilities: {
      models: [{ id: "anthropic/sonnet", efforts: ["high"], inputModalities: ["text", "image"] }],
      effortLevels: ["high"],
      slashCommands: [{ name: "ship", source: "user" }],
      supportsImages: true,
      supportsApprovals: false,
      supportsSteering: true,
      supportsConversationFork: false,
      permissionModes: [],
    },
  });
  const [merged] = mergeAgents([configured], [discovered]);
  assert.deepEqual(merged!.capabilities, discovered.capabilities);
  assert.equal(merged!.available, true);
});

test("only discovery attests Claude prompt suggestions on a configured agent", () => {
  const capabilities = { models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true };
  const merged = (configured: boolean, found: boolean) => mergeAgents(
    [cfg({ id: "my-claude", command: "/usr/bin/claude", capabilities: { ...capabilities, ...(configured ? { supportsPromptSuggestions: true } : {}) } })],
    [cfg({ id: "claude-code", command: "/usr/bin/claude", source: "discovered",
      capabilities: { ...capabilities, ...(found ? { supportsPromptSuggestions: true } : {}) } })],
  )[0]!.capabilities?.supportsPromptSuggestions;
  assert.equal(merged(false, true), true, "discovery's answer reaches a configured agent");
  assert.equal(merged(true, false), undefined, "a stale configured claim would launch an old CLI with an unknown flag");
});

test("a configured wrapper does not inherit Claude prompt suggestions from a same-name CLI", () => {
  const capabilities = { models: [], effortLevels: ["high"], slashCommands: [], supportsImages: true, supportsApprovals: true };
  const discovered = cfg({ id: "claude-code", command: "/usr/bin/claude", source: "discovered", available: true,
    capabilities: { ...capabilities, supportsPromptSuggestions: true } });
  for (const [name, wrapper] of [
    ["another path", { command: "/opt/wrap/claude" }],
    ["another path, with capabilities", { command: "/opt/wrap/claude", capabilities }],
    ["other arguments", { command: "/usr/bin/claude", args: ["--strict"] }],
  ] as Array<[string, Partial<AgentDefinition>]>) {
    const [merged] = mergeAgents([cfg({ id: "wrapped", ...wrapper })], [discovered]);
    assert.equal(merged!.capabilities?.supportsPromptSuggestions, undefined, name);
    assert.deepEqual(merged!.capabilities?.effortLevels, ["high"], name);
    assert.equal(merged!.available, true, `${name}: still selectable`);
  }
});

test("mergeAgents appends discovered agents not present in config", () => {
  const config = [cfg({ id: "mock", driver: "acp", command: "node" })];
  const discovered = [cfg({ id: "claude-code", command: "/usr/bin/claude", source: "discovered" })];
  const merged = mergeAgents(config, discovered);
  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged.map((a) => a.id),
    ["mock", "claude-code"],
  );
});

test("configured environment and disable policies hide alternate same-name binaries", () => {
  const config = cfg({ id: "claude-code", command: "claude", env: {}, source: "config" });
  const discovered = [
    cfg({ id: "claude-code", command: "/usr/bin/claude", bin: "claude", source: "discovered" }),
    cfg({ id: "claude-code-installation-local", command: "/home/u/.local/bin/claude",
      bin: "claude", source: "discovered" }),
  ];
  assert.equal(mergeAgents([config], discovered).length, 2,
    "an ordinary config still exposes distinct installations");
  assert.equal(mergeAgents([config], discovered, [], new Set([config.id])).length, 1,
    "a private configured environment policy survives redaction and hides the bypass");
  assert.equal(mergeAgents([{ ...config, available: false }], discovered).length, 1,
    "an explicit disable hides every same-name installation");
});

test("mergeAgents keeps a configured same-name wrapper ahead of the discovered binary", () => {
  const config = [cfg({ id: "claude-code", command: "/custom/claude" })];
  const discovered = [cfg({ id: "claude-code", command: "/usr/bin/claude", source: "discovered" })];
  const merged = mergeAgents(config, discovered);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.command, "/custom/claude", "config command wins");
});

test("mergeAgents drops a discovered agent with the same launch target (driver/context/command)", () => {
  const config = [cfg({ id: "my-claude", command: "/usr/bin/claude" })];
  const discovered = [cfg({ id: "claude-code", command: "/usr/bin/claude", source: "discovered" })];
  assert.equal(mergeAgents(config, discovered).length, 1, "same command+driver+context dedupes");
});

test("mergeAgents enriches a matching config agent with discovered version/auth/commands", () => {
  const config = [cfg({ id: "my-claude", command: "/usr/bin/claude", capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false } })];
  const discovered = [
    cfg({
      id: "claude-code",
      command: "/usr/bin/claude",
      source: "discovered",
      version: "2.1.0",
      authStatus: "authenticated",
      capabilities: { models: [], effortLevels: [], slashCommands: [{ name: "deploy", source: "user" }], supportsImages: false, supportsApprovals: false },
    }),
  ];
  const merged = mergeAgents(config, discovered);
  assert.equal(merged.length, 1, "enriched in place, not appended");
  assert.equal(merged[0]!.id, "my-claude", "config identity kept");
  assert.equal(merged[0]!.command, "/usr/bin/claude");
  assert.equal(merged[0]!.version, "2.1.0", "version enriched from discovery");
  assert.equal(merged[0]!.authStatus, "authenticated", "auth enriched from discovery");
  assert.deepEqual(merged[0]!.capabilities?.slashCommands, [{ name: "deploy", source: "user" }]);
});

test("Claude discovery replaces stale configured optional capabilities", () => {
  const stale = {
    models: [],
    effortLevels: ["max"],
    slashCommands: [],
    supportsImages: true,
    supportsApprovals: true,
    supportsConversationFork: false,
    permissionModes: ["auto"],
    elicitation: { auto: ["stdio-control" as const] },
  };
  const verified = {
    models: [],
    effortLevels: ["low"],
    slashCommands: [],
    supportsImages: false,
    supportsApprovals: false,
    supportsConversationFork: true,
    permissionModes: ["acceptEdits"],
    elicitation: { acceptEdits: ["none" as const] },
  };
  const merged = mergeAgents(
    [cfg({ id: "configured", command: "/usr/bin/claude", capabilities: stale })],
    [cfg({ id: "discovered", command: "/usr/bin/claude", source: "discovered", capabilities: verified })],
  )[0]!;
  assert.deepEqual(merged.capabilities?.effortLevels, ["low"]);
  assert.deepEqual(merged.capabilities?.permissionModes, ["acceptEdits"]);
  assert.deepEqual(merged.capabilities?.elicitation, { acceptEdits: ["none"] });
  assert.equal(merged.capabilities?.supportsImages, false);
  assert.equal(merged.capabilities?.supportsApprovals, false);
  assert.equal(merged.capabilities?.supportsConversationFork, true);
});

test("Claude discovery clears stale elicitation when a re-probe no longer verifies the transport", () => {
  const stale = {
    models: [],
    effortLevels: [],
    slashCommands: [],
    supportsImages: false,
    supportsApprovals: true,
    permissionModes: ["default"],
    elicitation: { default: ["stdio-control" as const] },
  };
  const downgraded = {
    models: [],
    effortLevels: [],
    slashCommands: [],
    supportsImages: false,
    supportsApprovals: false,
    permissionModes: ["acceptEdits"],
  };
  const merged = mergeAgents(
    [cfg({ id: "configured", command: "/usr/bin/claude", capabilities: stale })],
    [cfg({ id: "discovered", command: "/usr/bin/claude", source: "discovered", capabilities: downgraded })],
  )[0]!;
  assert.equal(merged.capabilities?.elicitation, undefined);
});

test("mergeAgents keeps a discovered native agent even when its id matches a config ACP agent (P1)", () => {
  const config = [cfg({ id: "codex", driver: "acp", command: "npx", context: { kind: "native" } })];
  const discovered = [
    cfg({ id: "codex", driver: "codex", command: "/usr/bin/codex", context: { kind: "native" }, source: "discovered", version: "0.1" }),
  ];
  const merged = mergeAgents(config, discovered);
  assert.equal(merged.length, 2, "ACP config agent and native discovered agent both survive");
  const ids = merged.map((a) => a.id);
  assert.ok(ids.includes("codex"), "config ACP id kept");
  assert.ok(ids.includes("codex-native"), "discovered native renamed to avoid the id collision");
  assert.equal(merged.find((a) => a.id === "codex")!.driver, "acp");
  assert.equal(merged.find((a) => a.id === "codex-native")!.version, "0.1");
});

test("mergeAgents retains a second installation when a configured bare name matches the default", () => {
  const config = [cfg({ id: "chosen-codex", driver: "codex-app-server", command: "codex" })];
  const discovered = [
    cfg({ id: "codex", driver: "codex-app-server", command: "/usr/bin/codex", bin: "codex",
      installation: { id: "system", path: "/usr/bin/codex", via: "path" } }),
    cfg({ id: "codex-installation-local", driver: "codex-app-server", command: "/home/u/.local/bin/codex", bin: "codex",
      installation: { id: "local", path: "/home/u/.local/bin/codex", via: "common-dir" } }),
  ];
  for (const results of [discovered, [...discovered].reverse()]) {
    const merged = mergeAgents(config, results);
    assert.deepEqual(merged.map((agent) => agent.id), ["chosen-codex", "codex-installation-local"]);
    assert.equal(merged[0]!.installation?.id, "system",
      "the PATH-first installation stays attached to the configured ID even when its probe finishes last");
    assert.equal(merged[1]!.installation?.id, "local");
  }
});

test("a configured wrapper cannot inherit a different discovered installation identity", () => {
  const discovered = [cfg({ id: "codex", driver: "codex-app-server", command: "/usr/bin/codex", bin: "codex",
    installation: { id: "system", path: "/usr/bin/codex", via: "path" } })];
  for (const configured of [
    cfg({ id: "wrapper", driver: "codex-app-server", command: "/opt/wrap/codex" }),
    cfg({ id: "custom-args", driver: "codex-app-server", command: "codex", args: ["--custom"] }),
  ]) {
    const merged = mergeAgents([configured], discovered);
    assert.equal(merged.find((agent) => agent.id === configured.id)?.installation, undefined);
    assert.equal(merged.find((agent) => agent.installation?.id === "system"), undefined,
      "the unwrapped binary cannot bypass the configured launch policy");
  }
});

test("mergeAgents enriches a config agent that uses a bare command name (P2 basename match)", () => {
  const config = [
    cfg({
      id: "claude",
      driver: "claude-code",
      command: "claude",
      context: { kind: "native" },
      capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false },
    }),
  ];
  const discovered = [
    cfg({
      id: "claude-code",
      driver: "claude-code",
      command: "/home/u/.local/bin/claude",
      context: { kind: "native" },
      source: "discovered",
      version: "2.0",
      authStatus: "authenticated",
    }),
  ];
  const merged = mergeAgents(config, discovered);
  assert.equal(merged.length, 1, "bare-name config matched the resolved path, no duplicate");
  assert.equal(merged[0]!.id, "claude");
  assert.equal(merged[0]!.version, "2.0");
  assert.equal(merged[0]!.authStatus, "authenticated");
});

test("mergeAgents matches a node-wrapped npm shim to a bare config name (nvm codex)", () => {
  // A version-manager install launches as `node .../codex.js`; launchKey must key on the
  // SCRIPT basename so a config entry naming "codex" still enriches instead of duplicating.
  const config = [
    cfg({
      id: "my-codex",
      driver: "codex",
      command: "codex",
      capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false },
    }),
  ];
  const discovered = [
    cfg({
      id: "codex",
      driver: "codex",
      command: "/home/u/.nvm/versions/node/v25.2.1/bin/node",
      args: ["/home/u/.nvm/versions/node/v25.2.1/lib/node_modules/@openai/codex/bin/codex.js"],
      source: "discovered",
      version: "0.142.5",
      authStatus: "authenticated",
    }),
  ];
  const merged = mergeAgents(config, discovered);
  assert.equal(merged.length, 1, "node-wrapped shim matched the bare config name");
  assert.equal(merged[0]!.id, "my-codex");
  assert.equal(merged[0]!.version, "0.142.5");
  // The bare name is a POINTER, not a launch override — and it can't spawn from the daemon's
  // non-login PATH (the whole reason discovery had to node-wrap). Adopt the resolved launch.
  assert.equal(merged[0]!.command, "/home/u/.nvm/versions/node/v25.2.1/bin/node", "resolved launch adopted");
  assert.equal(merged[0]!.args?.length, 1);
});

test("mergeAgents keeps a path-ful config command as a genuine launch override", () => {
  const config = [cfg({ id: "mine", driver: "codex", command: "/opt/custom/codex" })];
  const discovered = [
    cfg({ id: "codex", driver: "codex", command: "/u/.nvm/v/bin/node", args: ["/u/lib/codex.js"], source: "discovered", version: "1.0" }),
  ];
  const merged = mergeAgents(config, discovered);
  assert.equal(merged.find((a) => a.id === "mine")!.command, "/opt/custom/codex", "path-ful config launch kept");
});

test("mergeAgents keeps node-wrapped shims of DIFFERENT scripts distinct", () => {
  const discovered = [
    cfg({ id: "codex", driver: "codex", command: "/u/.nvm/v/bin/node", args: ["/u/lib/codex.js"], source: "discovered" }),
    cfg({ id: "other", driver: "codex", command: "/u/.nvm/v/bin/node", args: ["/u/lib/other.js"], source: "discovered" }),
  ];
  assert.equal(mergeAgents([], discovered).length, 2, "same node, different scripts — different targets");
});

test("mergeAgents: generic entry names (index.js/cli.js) key on the full script path", () => {
  // Two DIFFERENT agents whose npm entry files are both dist/index.js must not unify.
  const discovered = [
    cfg({ id: "a", driver: "acp", command: "/u/.nvm/v/bin/node", args: ["/u/lib/codex-acp/dist/index.js"], source: "discovered" }),
    cfg({ id: "b", driver: "acp", command: "/u/.nvm/v/bin/node", args: ["/u/lib/claude-acp/dist/index.js"], source: "discovered" }),
  ];
  assert.equal(mergeAgents([], discovered).length, 2, "index.js entries of different packages stay distinct");

  // WITHOUT a `bin` stamp (pre-v18 data), a bare config name can't match a generic entry file —
  // it duplicates (safe fallback) rather than risking a mis-merge.
  const config = [cfg({ id: "my-claude", driver: "claude-code", command: "claude" })];
  const nvmClaude = [
    cfg({ id: "claude-code", driver: "claude-code", command: "/u/.nvm/v/bin/node", args: ["/u/lib/claude/cli.js"], source: "discovered" }),
  ];
  assert.equal(mergeAgents(config, nvmClaude).length, 2, "no bin + cli.js entry — appended, not merged");
});

test("mergeAgents: discovery's `bin` stamp matches a bare config name even for generic entry files", () => {
  // The R32 review case: nvm claude launches as `node .../cli.js`; the generic-entry rule alone
  // can't match config "claude", but discovery KNOWS it resolved the binary named "claude".
  const config = [
    cfg({
      id: "my-claude",
      driver: "claude-code",
      command: "claude",
      capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false },
    }),
  ];
  const discovered = [
    cfg({
      id: "claude-code",
      driver: "claude-code",
      command: "/u/.nvm/versions/node/v25.2.1/bin/node",
      args: ["/u/.nvm/versions/node/v25.2.1/lib/node_modules/@anthropic-ai/claude-code/cli.js"],
      bin: "claude",
      source: "discovered",
      version: "2.1.198",
      authStatus: "authenticated",
    }),
  ];
  const merged = mergeAgents(config, discovered);
  assert.equal(merged.length, 1, "bin identity merged instead of duplicating");
  assert.equal(merged[0]!.id, "my-claude");
  assert.equal(merged[0]!.version, "2.1.198");
  assert.equal(merged[0]!.command, "/u/.nvm/versions/node/v25.2.1/bin/node", "resolved launch adopted for the bare name");
  assert.equal(merged[0]!.args?.length, 1);
});

test("mergeAgents: a config entry pinning the EXACT node-wrapped launch still merges (no bin needed)", () => {
  // The copied-config regression case: the user copied discovery's resolved launch into config. That entry
  // has no `bin` and a generic cli.js entry file — the bin key alone would miss it, so the
  // launch-SHAPE key must match as a fallback: one enriched row, not a duplicate pair.
  const node = "/home/u/.nvm/versions/node/v25.2.1/bin/node";
  const cli = "/home/u/.nvm/versions/node/v25.2.1/lib/node_modules/@anthropic-ai/claude-code/cli.js";
  const config = [cfg({ id: "my-claude", driver: "claude-code", command: node, args: [cli] })];
  const discovered = [
    cfg({
      id: "claude-code",
      driver: "claude-code",
      command: node,
      args: [cli],
      bin: "claude",
      source: "discovered",
      version: "2.1.198",
      authStatus: "authenticated",
    }),
  ];
  const merged = mergeAgents(config, discovered);
  assert.equal(merged.length, 1, "exact-launch config matched via the shape key");
  assert.equal(merged[0]!.id, "my-claude", "config identity kept");
  assert.equal(merged[0]!.version, "2.1.198", "enriched from discovery");
  assert.equal(merged[0]!.command, node, "path-ful config launch kept (genuine override)");
});

test("mergeAgents keeps WSL and native of the same agent as distinct targets", () => {
  const config: AgentDefinition[] = [];
  const discovered = [
    cfg({ id: "claude-code", command: "/usr/bin/claude", context: { kind: "native" }, source: "discovered" }),
    cfg({ id: "claude-code-wsl-Ubuntu", command: "/usr/bin/claude", context: { kind: "wsl", distro: "Ubuntu" }, source: "discovered" }),
  ];
  assert.equal(mergeAgents(config, discovered).length, 2, "native and WSL are different launch targets");
});

test("mergeAgents carries the fresh discovered app-server contract onto a bare explicit Codex config", () => {
  const config = [cfg({
    id: "my-codex",
    driver: "codex",
    command: "codex",
    codexAppServer: { status: "supported", appServerAvailable: true, transport: "stdio", contractFingerprint: "stale" },
  })];
  const discovered = [
    cfg({
      id: "codex",
      driver: "codex",
      command: "/usr/bin/codex",
      bin: "codex",
      source: "discovered",
      codexAppServer: {
        status: "unsupported",
        installedVersion: "0.142.3",
        appServerAvailable: true,
        transport: "stdio",
        failure: { code: "version_unverified", message: "Use codex exec fallback." },
      },
    }),
  ];
  const merged = mergeAgents(config, discovered);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.codexAppServer?.failure?.code, "version_unverified");
});

test("unmatched custom app-server config cannot self-advertise steering", () => {
  const custom = cfg({
    id: "custom-app-server",
    driver: "codex-app-server",
    command: "/opt/custom/codex",
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true,
      supportsSteering: true,
    },
  });
  const [merged] = mergeAgents([custom], []);
  assert.equal(merged!.capabilities?.supportsSteering, undefined);
});

test("old app-server discovery clears stale steering from a matching config", () => {
  const configured = cfg({
    id: "configured-app-server",
    driver: "codex-app-server",
    command: "codex",
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true,
      supportsSteering: true,
    },
  });
  const discovered = codexAgentDefinitions(
    cfg({ id: "codex", name: "Codex", driver: "codex", command: "/usr/bin/codex", bin: "codex", source: "discovered" }),
    {
      status: "unsupported", installedVersion: "0.143.0", appServerAvailable: true,
      failure: { code: "version_unverified", message: "Old Codex." },
    },
    [],
  );
  const [merged] = mergeAgents([configured], discovered);
  assert.equal(merged!.codexAppServer?.status, "unsupported");
  assert.equal(merged!.capabilities?.supportsSteering, undefined);
});

test("verified app-server discovery enables steering on a matching config", () => {
  const configured = cfg({ id: "configured-app-server", driver: "codex-app-server", command: "codex" });
  const discovered = codexAgentDefinitions(
    cfg({ id: "codex", name: "Codex", driver: "codex", command: "/usr/bin/codex", bin: "codex", source: "discovered" }),
    SUPPORTED_APP_SERVER,
    [],
  );
  const [merged] = mergeAgents([configured], discovered);
  assert.equal(merged!.codexAppServer?.status, "supported");
  assert.equal(merged!.capabilities?.supportsSteering, true);
});

test("image tool results are live discovery evidence, never configuration (#1492)", () => {
  const capabilities = (imageToolResults?: boolean) => ({
    models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true,
    ...(imageToolResults === undefined ? {} : { imageToolResults }),
  });
  const claimed = (driver: NonNullable<AgentDefinition["driver"]>, command: string) =>
    cfg({ id: `configured-${driver}`, driver, command, capabilities: capabilities(true) });
  for (const driver of ["claude-code", "codex-app-server", "codex", "acp", "pi"] as const) {
    const [unmatched] = mergeAgents([claimed(driver, `/opt/custom/${driver}`)], []);
    assert.equal(unmatched!.capabilities?.imageToolResults, undefined, `${driver} config cannot self-attest`);
  }

  // Codex App Server attests it with a supported app-server contract; non-interactive exec never does.
  const codexBase = cfg({ id: "codex", name: "Codex", driver: "codex", command: "/usr/bin/codex", bin: "codex", source: "discovered" });
  const supported = codexAgentDefinitions(codexBase, SUPPORTED_APP_SERVER, []);
  assert.equal(supported[0]!.driver, "codex-app-server");
  assert.equal(supported[0]!.capabilities?.imageToolResults, true);
  const unsupported = codexAgentDefinitions(codexBase, {
    status: "unsupported", installedVersion: "0.143.0", appServerAvailable: true,
    failure: { code: "version_unverified", message: "Old Codex." },
  }, []);
  assert.equal(unsupported[0]!.capabilities?.imageToolResults, undefined);
  assert.equal(mergeAgents([claimed("codex-app-server", "codex")], unsupported)[0]!.capabilities?.imageToolResults,
    undefined, "old app-server discovery does not revive a configured claim");
  assert.equal(mergeAgents([claimed("codex-app-server", "codex")], supported)[0]!.capabilities?.imageToolResults, true);

  // Claude: the discovered installation's attestation replaces whatever the config said.
  const discoveredClaude = (imageToolResults: boolean) => cfg({
    id: "discovered", driver: "claude-code", command: "/usr/bin/claude", source: "discovered",
    capabilities: capabilities(imageToolResults),
  });
  assert.equal(mergeAgents([claimed("claude-code", "/usr/bin/claude")], [discoveredClaude(false)])[0]!
    .capabilities?.imageToolResults, false);
  assert.equal(mergeAgents([cfg({ id: "configured", command: "/usr/bin/claude", capabilities: capabilities() })],
    [discoveredClaude(true)])[0]!.capabilities?.imageToolResults, true);
});

test("a configured wrapper matched only by name never inherits the image tool-result attestation (#1492)", () => {
  const capabilities = { models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true };
  const discoveredClaude = cfg({
    id: "discovered", driver: "claude-code", command: "/usr/bin/claude", source: "discovered",
    capabilities: { ...capabilities, imageToolResults: true },
  });
  // Another executable, or the same one under custom argv, is not the launch discovery verified.
  for (const launch of [{ command: "/opt/wrap/claude" }, { command: "claude", args: ["--wrapped"] }]) {
    const [wrapper] = mergeAgents([cfg({ id: "wrapper", ...launch, capabilities })], [discoveredClaude]);
    assert.equal(wrapper!.command, launch.command);
    assert.equal(wrapper!.capabilities?.supportsImages, true, "other discovered diagnostics still enrich the wrapper");
    assert.equal(wrapper!.capabilities?.imageToolResults, undefined, JSON.stringify(launch));
  }
  // A bare pointer adopts the discovered launch, so it is that installation and keeps the attestation.
  assert.equal(mergeAgents([cfg({ id: "pointer", command: "claude", capabilities })], [discoveredClaude])[0]!
    .capabilities?.imageToolResults, true);

  const supported = codexAgentDefinitions(
    cfg({ id: "codex", name: "Codex", driver: "codex", command: "/usr/bin/codex", bin: "codex", source: "discovered" }),
    SUPPORTED_APP_SERVER,
    [],
  );
  const [codexWrapper] = mergeAgents([cfg({
    id: "codex-wrapper", driver: "codex-app-server", command: "/opt/wrap/codex", capabilities,
  })], supported);
  assert.equal(codexWrapper!.command, "/opt/wrap/codex");
  assert.equal(codexWrapper!.capabilities?.imageToolResults, undefined);
});

test("a configured Codex exec agent stays listed but unavailable, naming the config fix (#3259)", () => {
  const discovered = codexAgentDefinitions(
    cfg({ id: "codex", name: "Codex", driver: "codex", command: "/usr/bin/codex", bin: "codex", source: "discovered", version: "0.147.0" }),
    SUPPORTED_APP_SERVER,
    [],
  );
  const merged = mergeAgents([cfg({ id: "my-exec", driver: "codex", command: "codex", args: ["exec"] })], discovered);
  assert.deepEqual(merged.map((agent) => [agent.id, agent.driver, agent.available]), [
    ["my-exec", "codex", false],
    ["codex", "codex-app-server", true],
  ], "the configured exec entry never swallows discovery's App Server row");
  assert.equal(merged[0]!.unavailableReason, CODEX_EXEC_RETIRED_CONFIG_REASON);
});

test("explicit app-server config enriches from the primary without duplicating its launch", () => {
  const config = [cfg({ id: "my-interactive-codex", driver: "codex-app-server", command: "codex" })];
  const discovered = codexAgentDefinitions(
    cfg({ id: "codex", name: "Codex", driver: "codex", command: "/usr/bin/codex", bin: "codex", source: "discovered", version: "0.147.0" }),
    SUPPORTED_APP_SERVER,
    [],
  );
  const merged = mergeAgents(config, discovered);
  assert.deepEqual(merged.map((agent) => [agent.id, agent.driver]), [
    ["my-interactive-codex", "codex-app-server"],
  ]);
  assert.equal(merged[0]!.version, "0.147.0");
  assert.equal(merged[0]!.codexAppServer?.status, "supported");
});

test("explicit legacy exec config survives while the colliding primary gets an app-server id", () => {
  const config = [cfg({ id: "codex", name: "My Codex Exec", driver: "codex", command: "codex" })];
  const discovered = codexAgentDefinitions(
    cfg({ id: "codex", name: "Codex", driver: "codex", command: "/usr/bin/codex", bin: "codex", source: "discovered", version: "0.147.0" }),
    SUPPORTED_APP_SERVER,
    [],
  );
  const merged = mergeAgents(config, discovered);
  assert.deepEqual(merged.map((agent) => [agent.id, agent.driver]), [
    ["codex", "codex"],
    ["codex-app-server", "codex-app-server"],
  ]);
  assert.equal(merged[0]!.name, "My Codex Exec", "explicit config identity and label are preserved");
});

test("mergeAgents preserves an explicit diagnostic when an old discovered row omits it", () => {
  const configured = cfg({
    id: "my-codex",
    driver: "codex",
    command: "codex",
    codexAppServer: {
      status: "unsupported",
      appServerAvailable: false,
      failure: { code: "app_server_unavailable", message: "Configured fallback." },
    },
  });
  const oldDiscovered = cfg({
    id: "codex",
    driver: "codex",
    command: "/usr/bin/codex",
    bin: "codex",
    source: "discovered",
    codexAppServer: undefined,
  });
  assert.equal(mergeAgents([configured], [oldDiscovered])[0]!.codexAppServer?.failure?.message, "Configured fallback.");
});

test("Codex says it can suggest a follow-up from 0.179.0, where thread/sample was verified (#5539)", () => {
  const stdout = "Usage: codex app-server [OPTIONS] [COMMAND]\n  generate-json-schema\n  --listen <URL> (default: stdio://)";
  for (const [version, expected] of [["0.178.9", undefined], ["0.179.0", true], ["0.180.0", true], ["0.146.0", undefined]] as const) {
    const compatibility = interpretCodexAppServerProbe(version, { code: 0, stdout, stderr: "" });
    assert.equal(verifiedCodexAppServerCapabilities([], compatibility)?.supportsPromptSuggestions, expected, version);
    const claimed = { models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true, supportsPromptSuggestions: true };
    const configured = cfg({ id: "configured", driver: "codex-app-server", command: "codex", capabilities: claimed });
    const discovered = codexAgentDefinitions(
      cfg({ id: "codex", name: "Codex", driver: "codex", command: "/usr/bin/codex", bin: "codex", source: "discovered" }), compatibility, []);
    assert.equal(mergeAgents([configured], discovered)[0]!.capabilities?.supportsPromptSuggestions, expected, `configured, ${version}`);
  }
});
