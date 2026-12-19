import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import type { AgentDefinition } from "@wollipog/protocol";
import {
  agentDriverLabel,
  agentMeta,
  agentOptions,
  agentSetupProblem,
  agentSetupReason,
  RUNNER_REASON_PATTERNS,
  currentAgentSelectionIssue,
  firstEnabledAgentId,
  savedAgentSelection,
  sessionAgentLabel,
} from "./agent-options.js";

/** Minimal agent factory — only the fields the labeling logic reads. */
function agent(p: Partial<AgentDefinition> & { id: string; name: string }): AgentDefinition {
  return { command: "x", args: [], env: {}, available: true, ...p };
}

const labels = (agents: AgentDefinition[]) => agentOptions(agents).map((o) => o.label);

test("driver presentation never exposes protocol ids", () => {
  assert.equal(agentDriverLabel(agent({ id: "codex", name: "Codex", driver: "codex-app-server" })), "Codex App Server");
  assert.equal(agentDriverLabel(agent({ id: "exec", name: "Codex", driver: "codex" })), "Codex Non-Interactive");
  assert.equal(agentDriverLabel(agent({ id: "claude", name: "Claude", driver: "claude-code" })), "Claude Code Native");
  assert.equal(agentDriverLabel(agent({ id: "pi", name: "Pi", driver: "pi" })), "Pi RPC");
  assert.equal(agentDriverLabel(agent({ id: "qwen-code", name: "Qwen Code", driver: "acp" })), "ACP Adapter");
});

test("Pi RPC remains distinct in native and WSL choices", () => {
  assert.deepEqual(labels([
    agent({ id: "pi", name: "Pi", driver: "pi" }),
    agent({ id: "pi-wsl", name: "Pi", driver: "pi", context: { kind: "wsl", distro: "Ubuntu" } }),
  ]), ["Pi RPC", "Pi RPC · WSL: Ubuntu"]);
});

test("families group and order: Claude Code, then Codex", () => {
  const out = labels([
    agent({ id: "codex", name: "Codex", driver: "codex-app-server" }),
    agent({ id: "claude", name: "Claude Code", driver: "claude-code" }),
  ]);
  assert.deepEqual(out, ["Claude Code", "Codex App Server"]);
});

test("single-variant family drops the redundant 'Native' suffix", () => {
  // Only one Claude entry ⇒ just "Claude Code", not "Claude Code — Native".
  const out = labels([agent({ id: "claude", name: "Claude Code", driver: "claude-code" })]);
  assert.deepEqual(out, ["Claude Code"]);
});

test("competing installations remain separate choices and only the Machine selection is runnable", () => {
  const system = agent({ id: "codex", name: "Codex", driver: "codex-app-server",
    installation: { id: "system", path: "/usr/bin/codex", via: "path", selection: "other" } });
  const local = agent({ id: "codex-installation-local", name: "Codex", driver: "codex-app-server",
    installation: { id: "local", path: "/home/u/.local/bin/codex", via: "common-dir", selection: "selected" } });
  const wrapper = agent({ id: "configured-wrapper", name: "Codex", driver: "codex-app-server",
    harnessSelectionBlocked: true });
  const options = agentOptions([system, local, wrapper]);
  assert.equal(options.length, 3);
  assert.ok(options.some((option) => option.label.includes("/usr/bin/codex")));
  assert.ok(options.some((option) => option.label.includes("/home/u/.local/bin/codex")));
  assert.deepEqual(options.filter((option) => !option.disabled).map((option) => option.agent.id), [local.id]);
  // New Session shows the folder on its own line (#2953): `name` is the label without it.
  const localOption = options.find((option) => option.agent.id === local.id)!;
  assert.equal(localOption.name, "Codex App Server");
  assert.equal(localOption.installationPath, "/home/u/.local/bin/codex");
  assert.equal(localOption.label, "Codex App Server · /home/u/.local/bin/codex");
  const wrapperOption = options.find((option) => option.agent.id === wrapper.id)!;
  assert.equal(wrapperOption.name, wrapperOption.label);
  assert.equal(wrapperOption.installationPath, undefined);
});

test("saved installation follows rediscovered id and stays missing if only a reused id remains", () => {
  const selected = { agentId: "codex", driver: "codex-app-server" as const,
    context: { kind: "native" as const }, installationId: "system" };
  const system = agent({ id: "codex-installation-system", name: "Codex", driver: "codex-app-server",
    installation: { id: "system", path: "/usr/bin/codex", via: "path", selection: "selected" } });
  const local = agent({ id: "codex", name: "Codex", driver: "codex-app-server",
    installation: { id: "local", path: "/home/u/.local/bin/codex", via: "common-dir", selection: "other" } });
  assert.equal(savedAgentSelection(agentOptions([local, system]), selected).agentId, system.id);
  assert.deepEqual(savedAgentSelection(agentOptions([local]), selected), {
    agentId: "", issue: "missing", recommendedId: "",
  });
  assert.equal(savedAgentSelection(agentOptions([local, system]), "codex").issue, "unbound");
});

test("the retired Codex exec driver is never an option, configured or discovered (#3259)", () => {
  const agents = [
    agent({ id: "codex-wsl", name: "Codex (WSL)", driver: "codex", context: { kind: "wsl", distro: "Ubuntu" } }),
    agent({ id: "codex", name: "Codex", driver: "codex-app-server", source: "discovered" }),
    agent({ id: "codex-exec", name: "Codex (Non-Interactive)", driver: "codex", source: "discovered" }),
    agent({ id: "my-exec", name: "My Codex exec", driver: "codex", source: "config" }),
    agent({ id: "claude", name: "Claude", driver: "claude-code" }),
  ];
  assert.deepEqual(labels(agents), ["Claude Code", "Codex App Server"]);
  assert.deepEqual(agentOptions(agents, { includeProviderAdapters: true }).map((option) => option.agent.id), ["claude", "codex"]);
  assert.equal(firstEnabledAgentId(agentOptions(agents)), "claude");
});

test("a disabled agent is an unavailable saved default", () => {
  const opts = agentOptions([agent({ id: "claude", name: "Claude", driver: "claude-code", available: false })]);
  assert.equal(savedAgentSelection(opts, "claude").issue, "unavailable");
  assert.equal(currentAgentSelectionIssue(opts, "claude", undefined), "unavailable");
});

test("saved legacy, unavailable, and missing defaults require an explicit migration", () => {
  const agents = [
    agent({ id: "codex", name: "Codex", driver: "codex-app-server" }),
    agent({ id: "codex-exec", name: "Codex exec", driver: "codex" }),
    agent({ id: "missing", name: "Missing", driver: "claude-code", available: false }),
  ];
  const opts = agentOptions(agents);
  assert.deepEqual(savedAgentSelection(opts, undefined, agents), { agentId: "codex", recommendedId: "codex" });
  assert.deepEqual(savedAgentSelection(opts, "codex-exec", agents), {
    agentId: "",
    issue: "legacy",
    recommendedId: "codex",
  });
  assert.deepEqual(savedAgentSelection(opts, "missing", agents), {
    agentId: "missing",
    issue: "unavailable",
    recommendedId: "codex",
  });
  assert.deepEqual(savedAgentSelection(opts, "gone", agents), {
    agentId: "",
    issue: "missing",
    recommendedId: "codex",
  });
});

test("legacy exec migration targets App Server in the same context, never Claude", () => {
  const agents = [
    agent({ id: "claude", name: "Claude", driver: "claude-code" }),
    agent({ id: "codex", name: "Codex", driver: "codex-app-server" }),
    agent({ id: "codex-exec", name: "Codex exec", driver: "codex" }),
    agent({ id: "codex-wsl-Ubuntu", name: "Codex WSL", driver: "codex-app-server", context: { kind: "wsl", distro: "Ubuntu" } }),
    agent({ id: "codex-exec-wsl-Ubuntu", name: "Codex exec WSL", driver: "codex", context: { kind: "wsl", distro: "Ubuntu" } }),
  ];
  const opts = agentOptions(agents);
  assert.equal(savedAgentSelection(opts, "codex-exec", agents).recommendedId, "codex");
  assert.equal(savedAgentSelection(opts, "codex-exec-wsl-Ubuntu", agents).recommendedId, "codex-wsl-Ubuntu");
});

test("an exec-only runner's saved exec default selects nothing", () => {
  const agents = [agent({ id: "codex-exec", name: "Codex exec", driver: "codex" })];
  assert.deepEqual(savedAgentSelection(agentOptions(agents), "codex-exec", agents), {
    agentId: "", issue: "legacy", recommendedId: "",
  });
});

test("the retired exec row does not hide a working Codex ACP adapter", () => {
  const agents = [
    agent({ id: "codex", name: "Codex", driver: "codex-app-server", source: "discovered", available: false }),
    agent({ id: "codex-exec", name: "Codex (Non-Interactive)", driver: "codex", source: "discovered" }),
    agent({ id: "codex-acp", name: "Codex ACP", driver: "acp", source: "config" }),
  ];
  assert.deepEqual(agentOptions(agents).filter((option) => !option.disabled).map((option) => option.agent.id), ["codex-acp"]);
});

test("App Server failing its check leaves no selectable Codex instead of falling back to exec", () => {
  const appServer = agent({
    id: "codex", name: "Codex", driver: "codex-app-server", source: "discovered", available: false,
    codexAppServer: {
      status: "unsupported",
      appServerAvailable: false,
      failure: {
        code: "probe_timeout",
        message: "Wollipog couldn't check this Codex installation in time. Rediscover to try again.",
        retryable: true,
      },
    },
  });
  const opts = agentOptions([
    appServer,
    agent({ id: "codex-exec", name: "Codex (Non-Interactive)", driver: "codex", source: "discovered" }),
  ]);
  assert.deepEqual(opts.map((option) => [option.agent.id, option.disabled === true]), [["codex", true]]);
  assert.equal(firstEnabledAgentId(opts), "");
  // New Session names the fix, not the runner's rediscovery wording (#2953).
  assert.equal(agentSetupProblem(appServer, true), "unchecked");
  assert.equal(agentSetupReason(appServer, "Studio Mac", true),
    "Wollipog couldn't check it on Studio Mac. Check it again in Connections.");
  assert.equal(agentSetupReason({ ...appServer, authStatus: "unauthenticated" }, "Studio Mac", true),
    "Sign in before the session can start.", "a signed-out App Server asks for a sign-in");
});

test("a setup reason names another installation, an old Wollipog, a missing install or the agent's update (#2953)", () => {
  const base = agent({ id: "claude", name: "Claude", driver: "claude-code", available: false });
  assert.equal(agentSetupReason({ ...base, installation: { id: "i", path: "/a/claude", via: "path", selection: "other" } }, "M", true),
    "Another installation is selected in Machine Settings.");
  assert.equal(agentSetupReason(base, "M", false), "Update Wollipog on M to use it.");
  assert.equal(agentSetupReason(base, "M", true), "Not installed on M.");
  assert.equal(agentSetupReason({ ...base, claudeCode: {
    status: "unsupported", effortLevels: [], permissionModes: [], streamJsonInput: false, streamJsonImages: false,
    controlProtocol: false, forkSession: false, replayUserMessages: false, auth: { status: "authenticated", billingSource: "unknown" },
    failure: { code: "unsupported_mode", message: "x" },
  } }, "M", true), "Update Claude Code on M to use it.");
});

/** Each distinct runner diagnosis, shaped as discovery reports it (apps/runner/src/discovery). */
function claudeFailure(code: NonNullable<NonNullable<AgentDefinition["claudeCode"]>["failure"]>["code"], message: string) {
  return {
    status: "unsupported" as const, effortLevels: [], permissionModes: [], streamJsonInput: false, streamJsonImages: false,
    controlProtocol: false, forkSession: false, replayUserMessages: false,
    auth: { status: "authenticated" as const, billingSource: "unknown" as const },
    failure: { code, message },
  };
}
function codexFailure(
  code: NonNullable<NonNullable<AgentDefinition["codexAppServer"]>["failure"]>["code"],
  installedVersion?: string,
) {
  return {
    status: "unsupported" as const, appServerAvailable: true, ...(installedVersion ? { installedVersion } : {}),
    failure: { code, message: "Update Codex, then rediscover." },
  };
}

test("each runner diagnosis keeps its own fix in New Session's words (#2953)", () => {
  const claude = agent({ id: "claude", name: "Claude", driver: "claude-code", available: false });
  const codex = agent({ id: "codex", name: "Codex", driver: "codex-app-server", available: false });
  const pi = agent({ id: "pi", name: "Pi", driver: "pi", available: false, authStatus: "unknown" });
  const acp = agent({ id: "qwen-code", name: "Qwen Code", driver: "acp", available: false });
  const cases: Array<[AgentDefinition, string, string]> = [
    [{ ...claude, installation: { id: "i", path: "/a/claude", via: "path", selection: "other" } },
      "other_installation", "Another installation is selected in Machine Settings."],
    [{ ...claude, unavailableReason: "The discovered harness executable changed. Rediscover this Machine before using this installation." },
      "changed", "It changed on M since Wollipog last checked it. Check it again in Connections."],
    [{ ...claude, context: { kind: "wsl", distro: "Ubuntu" }, unavailableReason: "This WSL launch target is incompatible with a non-Windows runner." },
      "needs_windows", "Its WSL launch runs only on a Windows machine."],
    [{ ...claude, claudeCode: { ...claudeFailure("claude_unavailable", "Claude Code was not found in this runner context."), status: "unavailable" } },
      "not_installed", "Not installed on M."],
    [{ ...claude, claudeCode: claudeFailure("unsupported_mode",
      "Native Claude Code requires Git for Windows Bash. Install Git for Windows or set CLAUDE_CODE_GIT_BASH_PATH.") },
    "needs_git_bash", "Install Git for Windows on M to use it."],
    [{ ...claude, claudeCode: claudeFailure("unsupported_mode", "Claude Code lacks the required stream-json or acceptEdits mode.") },
      "update_agent", "Update Claude Code on M to use it."],
    [{ ...claude, claudeCode: claudeFailure("version_unverified", "Claude Code did not report a verifiable version.") },
      "unchecked", "Wollipog couldn't check it on M. Check it again in Connections."],
    [{ ...claude, claudeCode: claudeFailure("probe_timeout", "Claude Code capability discovery timed out.") },
      "unchecked", "Wollipog couldn't check it on M. Check it again in Connections."],
    [{ ...codex, codexAppServer: codexFailure("version_unverified", "0.142.3") },
      "update_agent", "Codex 0.142.3 is too old for Wollipog. Update it on M to use it."],
    [{ ...codex, codexAppServer: codexFailure("version_unverified") },
      "version_unreadable", "Wollipog couldn't read its version on M. Update Codex, then check it again in Connections."],
    [{ ...codex, codexAppServer: codexFailure("app_server_unavailable") }, "update_agent", "Update Codex on M to use it."],
    [{ ...codex, codexAppServer: codexFailure("contract_mismatch") }, "update_agent", "Update Codex on M to use it."],
    [{ ...codex, codexAppServer: codexFailure("probe_failed") }, "unchecked", "Wollipog couldn't check it on M. Check it again in Connections."],
    [{ ...codex, authStatus: "unauthenticated" }, "sign_in", "Sign in before the session can start."],
    [{ ...pi, unavailableReason: "Pi is not installed. Install `@earendil-works/pi-coding-agent`, authenticate a provider, then rediscover." },
      "not_installed", "Not installed on M."],
    [{ ...pi, authStatus: "unauthenticated", unavailableReason: "Pi is installed, but it reported no authenticated models. Run `pi` and configure a provider account." },
      "sign_in", "Sign in before the session can start."],
    [{ ...pi, unavailableReason: "The installed Pi CLI did not satisfy Wollipog's RPC compatibility probe. Upgrade `@earendil-works/pi-coding-agent` and rediscover." },
      "update_agent", "Update Pi on M to use it."],
    [{ ...acp, unavailableReason: "The configured command was not found or could not be started in this execution context." },
      "not_installed", "Not installed on M."],
    [{ ...acp, unavailableReason: "The configured launch did not complete an ACP initialize probe before the timeout." },
      "launch_failed", "Wollipog couldn't start it on M. Check its setup in Connections."],
    [{ ...acp, unavailableReason: "No completed discovery probe verified this configured launch target." },
      "launch_failed", "Wollipog couldn't start it on M. Check its setup in Connections."],
    [{ ...acp, registry: { installStatus: "approval-required" } as NonNullable<AgentDefinition["registry"]> },
      "approve_install", "Approve its install in Connections first."],
    [acp, "not_installed", "Not installed on M."],
    // Google Antigravity's row, from its setup (#4779).
    [{ ...acp, id: "google-antigravity", name: "Google Antigravity", authStatus: "unauthenticated" },
      "sign_in", "Sign in before the session can start."],
    [{ ...acp, id: "google-antigravity", name: "Google Antigravity", unavailableReason: "The Google Antigravity check failed on this runner." },
      "unchecked", "Wollipog couldn't check it on M. Check it again in Connections."],
    [{ ...acp, id: "google-antigravity", name: "Google Antigravity",
      unavailableReason: "Google Antigravity needs network access, which this runner's execution isolation denies." },
    "network_denied", "It needs network access, which execution isolation on M denies."],
  ];
  for (const [input, problem, reason] of cases) {
    assert.equal(agentSetupProblem(input, true), problem, reason);
    assert.equal(agentSetupReason(input, "M", true), reason);
  }
  assert.equal(agentSetupReason(claude, "M", false), "Update Wollipog on M to use it.");
});

test("every runner reason New Session reads by its wording still appears in runner discovery (#2953)", () => {
  const directory = new URL("../../../runner/src/discovery/", import.meta.url);
  // The runner's strings, as its source writes them: each pattern must still find one.
  const literals: string[] = [];
  const collect = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node)) literals.push(node.text);
    else if (ts.isTemplateExpression(node)) literals.push(node.head.text, ...node.templateSpans.map((span) => span.literal.text));
    ts.forEachChild(node, collect);
  };
  for (const name of readdirSync(directory).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))) {
    collect(ts.createSourceFile(name, readFileSync(new URL(name, directory), "utf8"), ts.ScriptTarget.Latest, true));
  }
  // Google Antigravity's row comes from its setup, not discovery (#4779).
  const antigravity = new URL("../../../runner/src/antigravity-session.ts", import.meta.url);
  collect(ts.createSourceFile("antigravity-session.ts", readFileSync(antigravity, "utf8"), ts.ScriptTarget.Latest, true));
  for (const [name, pattern] of Object.entries(RUNNER_REASON_PATTERNS)) {
    const alternatives = pattern.source.split("|").map((part) => new RegExp(part, pattern.flags));
    for (const alternative of alternatives) {
      assert.ok(literals.some((literal) => alternative.test(literal)),
        `${name}: no runner discovery string matches ${alternative}; the runner's wording changed`);
    }
  }
});

test("a saved retired exec default selects nothing and recommends its App Server sibling", () => {
  const installation = { id: "inst-1", path: "/usr/bin/codex", via: "path", selection: "selected" } as const;
  const agents = [
    agent({ id: "claude", name: "Claude", driver: "claude-code" }),
    agent({ id: "codex", name: "Codex", driver: "codex-app-server", source: "discovered", installation }),
    agent({ id: "codex-exec", name: "Codex (Non-Interactive)", driver: "codex", source: "discovered", installation }),
  ];
  const opts = agentOptions(agents);
  const legacy = { agentId: "", issue: "legacy", recommendedId: "codex" };
  assert.deepEqual(savedAgentSelection(opts, "codex-exec", agents), legacy);
  assert.deepEqual(savedAgentSelection(opts, {
    agentId: "codex-exec", installationId: "inst-1", driver: "codex", context: { kind: "native" },
  }, agents), legacy);
  assert.equal(currentAgentSelectionIssue(opts, "", "codex-exec", agents), "legacy");

  const appServerDown = agents.map((candidate) =>
    candidate.driver === "codex-app-server" ? { ...candidate, available: false } : candidate);
  assert.deepEqual(savedAgentSelection(agentOptions(appServerDown), "codex-exec", appServerDown), {
    agentId: "", issue: "legacy", recommendedId: "claude",
  });
});

test("config-authored and discovered names both normalize to the same variant label", () => {
  // "Claude Code (WSL)" (config prose) and a native discovered entry ⇒ consistent labels.
  const out = labels([
    agent({ id: "claude-native", name: "Claude Code", driver: "claude-code" }),
    agent({ id: "claude-wsl", name: "Claude Code (WSL)", driver: "claude-code", context: { kind: "wsl", distro: "Ubuntu-24.04" } }),
  ]);
  assert.deepEqual(out, ["Claude Code — Native", "Claude Code — WSL: Ubuntu-24.04"]);
});

test("same variant from two sources collapses to one, preferring the available agent", () => {
  const opts = agentOptions([
    agent({ id: "codex-cfg", name: "Codex (native)", driver: "codex-app-server", available: false }),
    agent({ id: "codex-disc", name: "Codex", driver: "codex-app-server", available: true }),
  ]);
  assert.deepEqual(opts.map((o) => o.label), ["Codex App Server"]);
  assert.equal(opts[0]!.agent.id, "codex-disc"); // the available one wins
});

test("an omitted legacy availability state is visible but never selectable", () => {
  const opts = agentOptions([
    agent({ id: "legacy-config", name: "Custom ACP", driver: "acp", available: undefined }),
  ]);
  assert.equal(opts.length, 1);
  assert.equal(opts[0]!.disabled, true);
  assert.equal(firstEnabledAgentId(opts), "");
});

test("ACP duplicate is hidden when a native harness exists for the same provider", () => {
  const out = labels([
    agent({ id: "claude-code", name: "Claude Code (ACP)" }), // acp, no driver
    agent({ id: "claude-native", name: "Claude Code", driver: "claude-code" }),
  ]);
  assert.deepEqual(out, ["Claude Code"]); // ACP entry suppressed
});

test("session discovery can retain an ACP adapter beside its native provider", () => {
  const opts = agentOptions([
    agent({ id: "claude-acp", name: "Claude Code (ACP)" }),
    agent({ id: "claude-native", name: "Claude Code", driver: "claude-code" }),
  ], { includeProviderAdapters: true });
  assert.deepEqual(opts.map((option) => option.agent.id), ["claude-native", "claude-acp"]);
});

test("ACP agent with no native counterpart (e.g. Qwen Code) stays visible", () => {
  const out = labels([
    agent({ id: "claude-native", name: "Claude Code", driver: "claude-code" }),
    agent({ id: "qwen-code", name: "Qwen Code" }), // acp — no native driver
  ]);
  assert.ok(out.includes("Qwen Code"));
});

test("agentMeta describes where it runs, version, and auth", () => {
  assert.equal(
    agentMeta(agent({ id: "a", name: "A", driver: "claude-code", context: { kind: "wsl", distro: "Ubuntu-24.04" }, version: "1.2.3" })),
    "Runs on WSL · Ubuntu-24.04 · v1.2.3",
  );
  assert.equal(
    agentMeta(agent({ id: "b", name: "B", driver: "codex-app-server", authStatus: "unauthenticated" })),
    "Not signed in · run `codex login` on the runner host, then rediscover · runs on native host",
  );
});

test("agentMeta names the login fix for signed-out Codex instead of a generic unavailable label", () => {
  const meta = agentMeta(agent({
    id: "codex",
    name: "Codex",
    driver: "codex-app-server",
    available: false,
    authStatus: "unauthenticated",
    codexAppServer: { status: "supported", appServerAvailable: true, transport: "stdio" },
  }));
  assert.match(meta, /codex login/);
  assert.doesNotMatch(meta, /Interactive target unavailable/);
  assert.doesNotMatch(meta, /interactive target ready/);
  // A signed-out non-codex ACP agent keeps the generic note.
  assert.match(agentMeta(agent({ id: "g", name: "Qwen Code", driver: "acp", authStatus: "unauthenticated" })), /not signed in/);
  // A WSL row's auth lives inside the distro, so the fix must point there, not at the host.
  const wsl = agentMeta(agent({
    id: "codex-wsl-Ubuntu",
    name: "Codex",
    driver: "codex-app-server",
    available: false,
    authStatus: "unauthenticated",
    context: { kind: "wsl", distro: "Ubuntu" },
  }));
  assert.match(wsl, /codex login` inside Ubuntu/);
  assert.doesNotMatch(wsl, /on the runner host/);
});

test("agentMeta exposes Registry transport, adapter version, and approval state", () => {
  const meta = agentMeta(agent({
    id: "qwen-code",
    name: "Qwen Code",
    driver: "acp",
    available: false,
    registry: {
      id: "qwen-code",
      schemaVersion: "1.0.0",
      adapterVersion: "0.50.0",
      description: "Alibaba's open-source coding agent",
      transport: "stdio",
      distribution: "npx",
      installPreview: "npx --yes @qwen-code/qwen-code@0.50.0 --acp",
      installStatus: "approval-required",
      authentication: "required-live-verification",
    },
  }));
  assert.match(meta, /ACP stdio/);
  assert.match(meta, /adapter v0\.50\.0/);
  assert.match(meta, /install approval required/);
});

test("agentMeta exposes configured ACP as runner-local stdio", () => {
  assert.match(agentMeta(agent({ id: "acp", name: "ACP", driver: "acp", acpTransport: "stdio" })), /ACP stdio/);
});

test("agentMeta surfaces interactive readiness and the App Server failure", () => {
  assert.match(
    agentMeta(agent({
      id: "ready",
      name: "Codex",
      driver: "codex-app-server",
      codexAppServer: { status: "supported", appServerAvailable: true, transport: "stdio" },
    })),
    /interactive target ready/,
  );
  assert.match(
    agentMeta(agent({
      id: "unsupported",
      name: "Codex",
      driver: "codex-app-server",
      codexAppServer: {
        status: "unsupported",
        appServerAvailable: false,
        failure: { code: "app_server_unavailable", message: "This Codex installation doesn't include App Server." },
      },
    })),
    /interactive target unavailable: This Codex installation doesn't include App Server/,
  );
});

test("agentMeta does not promise image support when capabilities are unknown", () => {
  const meta = agentMeta(agent({ id: "unknown", name: "Codex", driver: "codex-app-server" }));
  assert.doesNotMatch(meta, /images/);
  assert.match(meta, /Interactive approvals.*resumable conversations/);
});

test("agentMeta surfaces an explicit not-installed reason", () => {
  const meta = agentMeta(agent({
      id: "missing-codex",
      name: "Codex",
      driver: "codex-app-server",
      available: false,
      codexAppServer: {
        status: "unavailable",
        appServerAvailable: false,
        failure: { code: "codex_unavailable", message: "Codex is not installed in this runner context." },
      },
    }));
  assert.match(meta, /Interactive target unavailable/);
  assert.match(meta, /unavailable: Codex is not installed in this runner context/);
  assert.doesNotMatch(meta, /Interactive approvals/);
});

test("an unavailable native harness does NOT hide a working ACP fallback", () => {
  const out = labels([
    agent({ id: "claude-native", name: "Claude Code", driver: "claude-code", available: false }),
    agent({ id: "claude-acp", name: "Claude Code (ACP)", available: true }), // acp fallback
  ]);
  assert.ok(out.some((l) => /ACP/.test(l)), `ACP fallback should stay visible, got ${JSON.stringify(out)}`);
});

test("persisted session labels audit the actual Codex driver", () => {
  assert.equal(sessionAgentLabel("Codex", "codex-app-server"), "Codex App Server");
  assert.equal(sessionAgentLabel("Codex", "codex"), "Codex — Non-Interactive (codex exec)");
  assert.equal(sessionAgentLabel("Claude Code", "claude-code"), "Claude Code");
  assert.equal(sessionAgentLabel(null, "acp", "qwen-code"), "qwen-code");
});
