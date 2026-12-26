import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProbeReport } from "./probe-exec.js";
import {
  CODEX_APP_SERVER_CONTRACT_FINGERPRINT,
  MIN_VERIFIED_CODEX_DEVICE_LOGIN_VERSION,
  MIN_VERIFIED_CODEX_ORCHESTRATOR_APPROVAL_VERSION,
  MIN_VERIFIED_CODEX_SESSION_NAMING_VERSION,
  applyCodexCommandSandboxProbe,
  interpretCodexAppServerProbe,
  nativeCodexCommandSandboxProbeArgs,
  supportsStructuredCodexDeviceLogin,
  unavailableCodexAppServer,
  versionAtLeast,
  nativeCodexAppServerProbeArgs,
  wslCodexAppServerProbeArgs,
} from "./codex-app-server.js";

const compatibleHelp = `
Usage: codex app-server [OPTIONS] [COMMAND]
Commands:
  generate-json-schema
Options:
  --listen <URL> (default: stdio://)
`;

test("versionAtLeast compares semantic versions and rejects malformed values", () => {
  assert.equal(versionAtLeast("0.147.0"), true);
  assert.equal(versionAtLeast("0.146.9"), false);
  assert.equal(versionAtLeast("1.0.0"), true);
  assert.equal(versionAtLeast("0.144.0"), false);
  assert.equal(versionAtLeast("0.147.0-rc1"), false);
  assert.equal(versionAtLeast("dev-build"), false);
});

test("structured device login is enabled only for the schema-verified version window", () => {
  assert.equal(MIN_VERIFIED_CODEX_DEVICE_LOGIN_VERSION, "0.155.1");
  assert.equal(supportsStructuredCodexDeviceLogin("0.155.1"), true);
  assert.equal(supportsStructuredCodexDeviceLogin("0.156.0"), true);
  assert.equal(supportsStructuredCodexDeviceLogin("0.155.0"), false);
  assert.equal(supportsStructuredCodexDeviceLogin(undefined), false);
});

test("compatible verified Codex reports supported stdio and separately gated optional surfaces", () => {
  assert.deepEqual(interpretCodexAppServerProbe("0.154.0", { code: 0, stdout: compatibleHelp, stderr: "" }), {
    status: "supported",
    installedVersion: "0.154.0",
    appServerAvailable: true,
    transport: "stdio",
    verification: "help-and-version",
    contractFingerprint: CODEX_APP_SERVER_CONTRACT_FINGERPRINT,
    sessionNaming: true,
    decisionCalls: true,
    orchestratorApproval: { status: "supported" },
  });
  const prior = interpretCodexAppServerProbe("0.147.0", { code: 0, stdout: compatibleHelp, stderr: "" });
  assert.equal(prior.status, "supported");
  assert.equal(prior.sessionNaming, false);
  assert.equal(prior.decisionCalls, false);
  assert.equal(prior.orchestratorApproval?.status, "unsupported");
  assert.match(prior.orchestratorApproval?.failure ?? "", /upgrade to 0\.154\.0 or newer/i);
  assert.equal(MIN_VERIFIED_CODEX_SESSION_NAMING_VERSION, "0.149.1");
  assert.equal(MIN_VERIFIED_CODEX_ORCHESTRATOR_APPROVAL_VERSION, "0.154.0");
});

test("older and unknown versions remain explicit exec fallbacks", () => {
  const old = interpretCodexAppServerProbe("0.142.3", { code: 0, stdout: compatibleHelp, stderr: "" });
  assert.equal(old.status, "unsupported");
  assert.equal(old.failure?.code, "version_unverified");
  assert.match(old.failure?.message ?? "", /0\.147\.0/);

  const unknown = interpretCodexAppServerProbe(undefined, { code: 0, stdout: compatibleHelp, stderr: "" });
  assert.equal(unknown.failure?.code, "version_unverified");
});

test("timeout, missing command, and malformed help are distinct safe failures", () => {
  const timeout = interpretCodexAppServerProbe("0.149.1", { code: 1, stdout: "", stderr: "", timedOut: true });
  assert.equal(timeout.failure?.code, "probe_timeout");
  assert.equal(timeout.failure?.retryable, true);

  const spawnFailure = interpretCodexAppServerProbe("0.149.1", { code: 1, stdout: "", stderr: "secret path", errorCode: "ENOENT" });
  assert.equal(spawnFailure.failure?.code, "probe_failed");
  assert.equal(spawnFailure.failure?.retryable, true);
  assert.doesNotMatch(spawnFailure.failure?.message ?? "", /secret path|ENOENT/);

  const missing = interpretCodexAppServerProbe("0.149.1", { code: 1, stdout: "", stderr: "unknown command" });
  assert.equal(missing.failure?.code, "app_server_unavailable");

  const malformed = interpretCodexAppServerProbe("0.149.1", { code: 0, stdout: "usage: something else", stderr: "" });
  assert.equal(malformed.failure?.code, "contract_mismatch");
  assert.match(malformed.failure?.message ?? "", /app-server command.*stdio transport.*schema generator/);
});

test("newer compatible help remains supported but explicitly records non-schema verification", () => {
  const result = interpretCodexAppServerProbe("0.200.0", { code: 0, stdout: compatibleHelp, stderr: "" });
  assert.equal(result.status, "supported");
  assert.equal(result.verification, "help-and-version");
  assert.equal(result.schemaFingerprint, undefined);
  assert.equal(result.contractFingerprint, CODEX_APP_SERVER_CONTRACT_FINGERPRINT);
});

test("Codex absence has its own unavailable diagnostic", () => {
  const unavailable = unavailableCodexAppServer();
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.failure?.code, "codex_unavailable");
});

test("native and WSL probes preserve the resolved node-wrapped launch without shell interpolation", () => {
  const launch = { command: "/home/u/.nvm/node", args: ["/home/u/lib/codex.js"] };
  assert.deepEqual(nativeCodexAppServerProbeArgs(launch), {
    command: "/home/u/.nvm/node",
    args: ["/home/u/lib/codex.js", "app-server", "--help"],
  });
  assert.deepEqual(wslCodexAppServerProbeArgs("Ubuntu Dev", launch), {
    command: "wsl.exe",
    args: ["-d", "Ubuntu Dev", "--exec", "/home/u/.nvm/node", "/home/u/lib/codex.js", "app-server", "--help"],
  });
});

test("only a host user-namespace denial marks a supported Codex unsupported (#3843)", () => {
  const supported = interpretCodexAppServerProbe("0.165.0", { code: 0, stdout: compatibleHelp, stderr: "" });
  const probe = ["/usr/bin/printf", "WOLLIPOG_CODEX_SANDBOX_PROBE_STARTED"];
  assert.deepEqual(nativeCodexCommandSandboxProbeArgs({ command: "/bin/codex", args: ["--flag"] }, probe),
    { command: "/bin/codex", args: ["--flag", "sandbox", "--", ...probe] });
  // Without a trusted probe command discovery runs no sandbox probe at all.
  assert.equal(nativeCodexCommandSandboxProbeArgs({ command: "/bin/codex", args: [] }, null), null);
  for (const result of [
    { code: 0, stdout: "WOLLIPOG_CODEX_SANDBOX_PROBE_STARTED", stderr: "" },
    // The probe ran and then printed the refusal itself: not bubblewrap's.
    { code: 1, stdout: "WOLLIPOG_CODEX_SANDBOX_PROBE_STARTED", stderr: "bwrap: No permissions to create new namespace" },
    { code: 2, stdout: "", stderr: "error: unrecognized subcommand 'sandbox'" },
    { code: null, stdout: "", stderr: "", timedOut: true },
    { code: null, stdout: "", stderr: "", errorCode: "ENOENT" },
  ]) assert.deepEqual(applyCodexCommandSandboxProbe(supported, result), supported);
  const denied = { code: 1, stdout: "", stderr: "bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces." };
  const blocked = applyCodexCommandSandboxProbe(supported, denied);
  assert.equal(blocked.status, "unsupported");
  assert.equal(blocked.failure?.code, "codex_sandbox_unavailable");
  assert.equal(blocked.failure?.retryable, true);
  assert.doesNotMatch(blocked.failure?.message ?? "", /deb\.li|bwrap:/);
  // An installation that is already unsupported keeps its own reason.
  const old = interpretCodexAppServerProbe("0.100.0", { code: 0, stdout: compatibleHelp, stderr: "" });
  assert.deepEqual(applyCodexCommandSandboxProbe(old, denied), old);
});

test("a check without an answer never outweighs one that proves Codex incompatible", () => {
  const probe = (outcome: ProbeReport["outcome"], exitCode: number | null) => ({ outcome, exitCode, executionMs: 0, deliveryDelayMs: 0 });
  const answered = { code: 0, stdout: "", stderr: "", probe: probe("completed", 0) };
  const help = { ...answered, stdout: compatibleHelp };
  const hung = { code: 1, stdout: "", stderr: "", timedOut: true, probe: probe("timed_out", null) };
  const killed = { code: 1, stdout: "", stderr: "", probe: probe("completed", null) };
  const refused = { code: 2, stdout: "", stderr: "", probe: probe("completed", 2) };
  const code = (version: string | undefined, helpProbe: typeof help, versionProbe: typeof help) =>
    interpretCodexAppServerProbe(version, helpProbe, versionProbe).failure?.code;
  assert.equal(code(undefined, help, hung), "probe_timeout");
  assert.equal(code(undefined, help, killed), "probe_failed", "a signal is no answer");
  assert.equal(code("0.178.0", killed, answered), "probe_failed");
  assert.equal(code(undefined, killed, hung), "probe_failed");
  assert.equal(code("0.100.0", hung, answered), "version_unverified");
  assert.equal(code(undefined, refused, hung), "app_server_unavailable");
  assert.equal(code(undefined, { ...answered, stdout: "usage: other" }, hung), "contract_mismatch");
  // An exit code or a text without a version is an answer, which leaves the compatibility unknown.
  for (const [version, versionProbe] of [[undefined, refused], ["nightly", answered]] as const) {
    const unknown = interpretCodexAppServerProbe(version, help, versionProbe);
    assert.deepEqual([unknown.failure?.code, unknown.failure?.retryable, unknown.installedVersion], ["version_unverified", false, undefined]);
    assert.equal(code(undefined, killed, versionProbe), "version_unverified", "even when the other check got none");
  }
});
