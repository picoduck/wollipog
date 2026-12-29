import assert from "node:assert/strict";
import test from "node:test";
import {
  applyClaudeConfiguredAuth,
  applyClaudeAgentEnvironment,
  applyNativeClaudeGitBashReadiness,
  CLAUDE_IMAGE_TOOL_RESULT_MIN_VERSION,
  CLAUDE_STEERING_MIN_VERSION,
  claudeCapabilitiesFromProbe,
  nativeClaudeGitBashCandidates,
  parseClaudeAuthStatus,
  claudeCodeCapabilitiesForControlPlane,
  parseClaudeHelp,
  probeClaudeCode,
  resolveNativeClaudeGitBash,
  verifiedNativeClaudeGitBashPath,
} from "./claude-code.js";

const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

test("parseClaudeHelp gates flags and enumerated values from the resolved CLI", () => {
  const parsed = parseClaudeHelp(`
  --effort <level>  Effort (low, medium, high)
  --input-format <format>  text or stream-json
  --output-format <format> text, json, stream-json
  --permission-mode <mode> (choices: "acceptEdits", "auto", "dontAsk", "plan")
  --tools <tools>
  --safe-mode
  --strict-mcp-config
  --mcp-config <config>
  --setting-sources <sources>
  --no-session-persistence
  --disable-slash-commands
  --no-chrome
  --system-prompt <prompt>
  --fork-session fork it
  --replay-user-messages replay
`);
  assert.deepEqual(parsed.effortLevels, ["low", "medium", "high"]);
  assert.deepEqual(parsed.permissionModes, ["acceptEdits", "auto", "dontAsk", "plan"]);
  assert.equal(parsed.streamJsonInput, true);
  assert.equal(parsed.forkSession, true);
  assert.equal(parsed.replayUserMessages, true);
  assert.equal(parsed.sessionNaming, true);
  // Decision calls also need an enforced schema; naming alone does not qualify.
  assert.equal(parsed.decisionCalls, false);
  assert.equal(parseClaudeHelp("--permission-mode (choices: plan)\n--output-format text").sessionNaming, false);
});

test("parseClaudeHelp advertises Decision calls only with the naming lockdown and --json-schema", () => {
  const naming = [
    "  --output-format <format> text, json, stream-json",
    "  --permission-mode <mode> (choices: \"dontAsk\")",
    "  --tools <tools>", "  --safe-mode", "  --strict-mcp-config", "  --mcp-config <config>",
    "  --setting-sources <sources>", "  --no-session-persistence", "  --disable-slash-commands",
    "  --no-chrome", "  --system-prompt <prompt>",
  ];
  assert.equal(parseClaudeHelp([...naming, "  --json-schema <schema>  JSON Schema"].join("\n")).decisionCalls, true);
  assert.equal(parseClaudeHelp(naming.join("\n")).decisionCalls, false);
  // #4367: a one-shot call runs in dontAsk, so a release without it qualifies for neither, even with plan.
  const planOnly = [...naming.map((line) => line.replace("dontAsk", "plan")), "  --json-schema <schema>"].join("\n");
  assert.equal(parseClaudeHelp(planOnly).sessionNaming, false);
  assert.equal(parseClaudeHelp(planOnly).decisionCalls, false);
  assert.equal(parseClaudeHelp([...naming.filter((line) => !line.includes("--tools")), "  --json-schema <schema>"]
    .join("\n")).decisionCalls, false);
});

test("same-conversation instruction rebuilding requires an advertised off switch", () => {
  assert.equal(parseClaudeHelp("--append-system-prompt <text>").mutableSystemPromptFlag, undefined);
  assert.equal(parseClaudeHelp("  --system-prompt-recording <mode> choices: on, off").mutableSystemPromptFlag, "--system-prompt-recording");
  assert.equal(parseClaudeHelp("  --system-prompt-snapshot <mode> choices: on, off").mutableSystemPromptFlag, "--system-prompt-snapshot");
  assert.equal(parseClaudeHelp("  --system-prompt-recording <mode> choices: on").mutableSystemPromptFlag, undefined);
});

test("normalized Claude capabilities expose fork and per-mode elicitation only when verified", () => {
  const base = { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false };
  const probe = {
    status: "ready" as const,
    installedVersion: CLAUDE_STEERING_MIN_VERSION,
    effortLevels: [],
    permissionModes: ["acceptEdits", "auto", "plan", "bypassPermissions"],
    streamJsonInput: true,
    streamJsonImages: true, controlProtocol: true, forkSession: true, replayUserMessages: true,
    auth: { status: "authenticated" as const, billingSource: "subscription" as const },
  };
  const capabilities = claudeCapabilitiesFromProbe(base, probe);
  assert.equal(capabilities.supportsSteering, true);
  assert.equal(capabilities.supportsConversationFork, true);
  assert.deepEqual(capabilities.permissionModes, ["default", "auto", "acceptEdits", "plan", "bypassPermissions"]);
  assert.deepEqual(capabilities.elicitation, {
    default: ["stdio-control"],
    auto: ["stdio-control"],
    acceptEdits: ["none"],
    plan: ["none"],
    bypassPermissions: ["none"],
  });
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, status: "unsupported", forkSession: true }).supportsConversationFork, false);
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, status: "unsupported" }).supportsSteering, undefined);
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, replayUserMessages: false }).supportsSteering, undefined);
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, installedVersion: "2.1.240" }).supportsSteering, undefined);
});

test("prompt suggestions are attested only by a ready CLI whose help lists the flag", () => {
  const base = { models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true };
  const probe = {
    status: "ready" as const, installedVersion: "2.1.354", effortLevels: [], permissionModes: ["acceptEdits"], streamJsonInput: true,
    streamJsonImages: true, controlProtocol: true, forkSession: true, replayUserMessages: true,
    auth: { status: "authenticated" as const, billingSource: "subscription" as const },
  };
  const listed = parseClaudeHelp("  --prompt-suggestions [value]  Turn on prompt suggestions.");
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, ...listed, status: "ready" }).supportsPromptSuggestions, true);
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, ...listed, status: "unsupported" }).supportsPromptSuggestions, undefined);
  const without = claudeCapabilitiesFromProbe(base, { ...probe, ...parseClaudeHelp("  --replay-user-messages  replay") });
  assert.equal("supportsPromptSuggestions" in without, false);
});

test("Claude attests image tool results from the verified release, not from prompt-image transport (#1492)", () => {
  const base = { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false };
  const probe = {
    status: "ready" as const,
    installedVersion: CLAUDE_IMAGE_TOOL_RESULT_MIN_VERSION,
    effortLevels: [],
    permissionModes: ["acceptEdits"],
    streamJsonInput: true,
    streamJsonImages: true, controlProtocol: true, forkSession: true, replayUserMessages: true,
    auth: { status: "authenticated" as const, billingSource: "subscription" as const },
  };
  assert.equal(claudeCapabilitiesFromProbe(base, probe).imageToolResults, true);
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, installedVersion: "2.2.0" }).imageToolResults, true);
  const promptOnly = claudeCapabilitiesFromProbe(base, { ...probe, streamJsonImages: false });
  assert.equal(promptOnly.supportsImages, false);
  assert.equal(promptOnly.imageToolResults, true, "the stream-json prompt contract decides nothing about tool results");

  const older = claudeCapabilitiesFromProbe(base, { ...probe, installedVersion: "2.1.276" });
  assert.equal(older.supportsImages, true, "an older release still sends prompt images");
  assert.equal(older.imageToolResults, false, "but is not attested to show a tool's image to the model");
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, installedVersion: undefined }).imageToolResults, false);
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, installedVersion: `${CLAUDE_IMAGE_TOOL_RESULT_MIN_VERSION}-rc.1` })
    .imageToolResults, false, "a prerelease precedes the verified release it names");
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, installedVersion: "2.1.278-rc.1" }).imageToolResults, true,
    "a prerelease of a later release is past the floor");
  assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, status: "unauthenticated" }).imageToolResults, true,
    "signing out does not change what the installed CLI does with a tool's image");
  for (const status of ["unsupported", "unavailable"] as const) {
    assert.equal(claudeCapabilitiesFromProbe(base, { ...probe, status }).imageToolResults, false, status);
  }
});

test("Claude fixed modes remain explicitly unavailable without the control protocol", () => {
  const base = { models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false };
  const capabilities = claudeCapabilitiesFromProbe(base, {
    status: "ready" as const,
    effortLevels: [],
    permissionModes: ["acceptEdits"],
    streamJsonInput: false,
    streamJsonImages: false,
    controlProtocol: false,
    forkSession: false,
    replayUserMessages: false,
    auth: { status: "authenticated" as const, billingSource: "subscription" as const },
  });
  assert.deepEqual(capabilities.elicitation, {
    acceptEdits: ["none"],
  });
});

test("auth status parser keeps only a bounded account label and discards organization identity", () => {
  const auth = parseClaudeAuthStatus(ok(JSON.stringify({
    loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max",
    email: "secret@example.com", orgId: "secret-org", orgName: "Secret Org",
  })));
  assert.deepEqual(auth, {
    status: "authenticated", method: "claude.ai", provider: "firstParty",
    billingSource: "subscription", subscriptionType: "max", accountLabel: "secret@example.com",
  });
  assert.doesNotMatch(JSON.stringify(auth), /secret-org|Secret Org/);
});

test("auth status parser rejects unsafe or overlong account labels", () => {
  const unsafe = parseClaudeAuthStatus(ok(JSON.stringify({
    loggedIn: true, authMethod: "claude.ai", email: "line\nbreak@example.com",
  })));
  const overlong = parseClaudeAuthStatus(ok(JSON.stringify({
    loggedIn: true, authMethod: "claude.ai", email: `${"a".repeat(155)}@example.com`,
  })));
  assert.equal(unsafe.accountLabel, undefined);
  assert.equal(overlong.accountLabel, undefined);
});

test("ordinary agent metadata strips the runner-local subscription account label", () => {
  const capabilities = {
    status: "ready" as const,
    effortLevels: [], permissionModes: [], streamJsonInput: true, streamJsonImages: true,
    controlProtocol: true, forkSession: true, replayUserMessages: true,
    auth: {
      status: "authenticated" as const,
      billingSource: "subscription" as const,
      accountLabel: "active@example.com",
    },
  };
  const projected = claudeCodeCapabilitiesForControlPlane(capabilities);
  assert.doesNotMatch(JSON.stringify(projected), /active@example/);
  assert.deepEqual(projected.auth, { status: "authenticated", billingSource: "subscription" });
});

test("configured API billing overrides unauthenticated account readiness without retaining the key", () => {
  const base = {
    status: "unauthenticated" as const, installedVersion: "2.1.205", effortLevels: [], permissionModes: [],
    streamJsonInput: true, streamJsonImages: true, controlProtocol: true, forkSession: true,
    replayUserMessages: true, auth: { status: "unauthenticated" as const, billingSource: "unknown" as const },
    failure: { code: "unauthenticated" as const, message: "not signed in" },
  };
  const configured = applyClaudeConfiguredAuth(base, { ANTHROPIC_API_KEY: "never-persist-me" });
  assert.equal(configured.status, "ready");
  assert.equal(configured.auth.billingSource, "api");
  assert.equal(JSON.stringify(configured).includes("never-persist-me"), false);
});

test("configured cloud providers take precedence over a coincident direct API key", () => {
  const base = {
    status: "ready" as const, effortLevels: [], permissionModes: ["acceptEdits"], streamJsonInput: true,
    streamJsonImages: false, controlProtocol: false, forkSession: false, replayUserMessages: false,
    auth: { status: "authenticated" as const, billingSource: "subscription" as const },
  };
  const bedrock = applyClaudeConfiguredAuth(base, { CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_API_KEY: "key" });
  assert.equal(bedrock.auth.billingSource, "bedrock");
  const vertex = applyClaudeConfiguredAuth(base, { CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_API_KEY: "key" });
  assert.equal(vertex.auth.billingSource, "vertex");
  const disabled = applyClaudeConfiguredAuth(base, { CLAUDE_CODE_USE_BEDROCK: "0", ANTHROPIC_API_KEY: "key" });
  assert.equal(disabled.auth.billingSource, "api");
});

test("probe verifies current control/image contract and reports unauthenticated readiness", async () => {
  const exec = async (args: string[]) => args[0] === "--version"
    ? ok("2.1.205 (Claude Code)")
    : args[0] === "--help"
      ? ok("--input-format stream-json\n--output-format stream-json\n--permission-mode (choices: \"acceptEdits\", \"auto\")")
      : { code: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "" };
  const result = await probeClaudeCode(exec, "path");
  assert.equal(result.status, "unauthenticated");
  assert.equal(result.controlProtocol, true);
  assert.equal(result.streamJsonImages, true);
  assert.equal(result.auth.status, "unauthenticated");
});

test("probe does not advertise ready when help omits the driver's acceptEdits fallback", async () => {
  const exec = async (args: string[]) => args[0] === "--version"
    ? ok("2.1.205 (Claude Code)")
    : args[0] === "--help"
      ? ok("--input-format stream-json\n--output-format stream-json\n--permission-mode (choices: \"auto\")")
      : ok(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  const result = await probeClaudeCode(exec, "path");
  assert.equal(result.status, "unsupported");
  assert.equal(result.failure?.code, "unsupported_mode");
});

test("unsupported or timed-out auth status remains bounded and unknown", async () => {
  const exec = async (args: string[]) => args[0] === "--version"
    ? ok("2.1.205 (Claude Code)")
    : args[0] === "--help"
      ? ok("--input-format stream-json\n--output-format stream-json\n--permission-mode (choices: \"acceptEdits\")")
      : { code: 1, stdout: "not json", stderr: "unknown command", timedOut: true };
  const result = await probeClaudeCode(exec, "path");
  assert.equal(result.status, "ready");
  assert.deepEqual(result.auth, { status: "unknown", billingSource: "unknown" });
  assert.equal(JSON.stringify(result).includes("unknown command"), false);
});

test("native Claude Git Bash discovery accepts only existing absolute Git-for-Windows candidates", async () => {
  const env = {
    ProgramFiles: "C:\\Program Files",
    LOCALAPPDATA: "C:\\Users\\runner\\AppData\\Local",
  };
  assert.deepEqual(nativeClaudeGitBashCandidates(env, ["D:\\Portable Git\\cmd\\git.exe"]).slice(0, 4), [
    "D:\\Portable Git\\bin\\bash.exe",
    "D:\\Portable Git\\usr\\bin\\bash.exe",
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Users\\runner\\AppData\\Local\\Programs\\Git\\bin\\bash.exe",
  ]);
  const path = await resolveNativeClaudeGitBash({
    platform: "win32",
    env,
    exists: (candidate) => candidate === "D:\\Portable Git\\bin\\bash.exe",
    exec: async (_file, _args, options) => {
      assert.equal(options?.isolated, true, "a busy main loop must not end the lookup early");
      return { code: 0, stdout: "D:\\Portable Git\\cmd\\git.exe\r\n", stderr: "" };
    },
  });
  assert.equal(path, "D:\\Portable Git\\bin\\bash.exe");
  assert.equal(verifiedNativeClaudeGitBashPath(
    { CLAUDE_CODE_GIT_BASH_PATH: "relative\\bash.exe" },
    { env, exists: () => true },
  ), undefined, "an invalid explicit override cannot fall back to another installation");
  assert.equal(await resolveNativeClaudeGitBash({ platform: "linux" }), undefined);
});

test("native Windows Claude readiness fails closed without Git-for-Windows Bash", () => {
  const capability = {
    status: "ready" as const,
    effortLevels: [], permissionModes: ["acceptEdits"], streamJsonInput: true, streamJsonImages: true,
    controlProtocol: true, forkSession: true, replayUserMessages: true,
    auth: { status: "unknown" as const, billingSource: "unknown" as const },
  };
  assert.equal(applyNativeClaudeGitBashReadiness(capability, undefined, "linux").status, "ready");
  const gated = applyNativeClaudeGitBashReadiness(capability, undefined, "win32");
  assert.equal(gated.status, "unsupported");
  assert.equal(gated.failure?.code, "unsupported_mode");
  assert.equal(applyNativeClaudeGitBashReadiness(capability, "C:\\Git\\bin\\bash.exe", "win32").status, "ready");
  const agent = {
    id: "claude", name: "Claude", command: "claude.cmd", args: [], env: {}, driver: "claude-code" as const,
    context: { kind: "native" as const }, available: true, claudeCode: capability,
  };
  const gatedAgent = applyClaudeAgentEnvironment(agent, true, { platform: "win32", env: {}, exists: () => false });
  assert.equal(gatedAgent.available, false, "an explicit config availability override cannot bypass the prerequisite");
  assert.equal(gatedAgent.claudeCode?.status, "unsupported");
  const wslAgent = applyClaudeAgentEnvironment(
    { ...agent, context: { kind: "wsl" as const, distro: "Ubuntu" } },
    false,
    { platform: "win32", env: {}, exists: () => false },
  );
  assert.equal(wslAgent.available, true, "WSL Claude does not require the host Git Bash runtime");
  assert.equal(wslAgent.claudeCode?.status, "ready");
});
