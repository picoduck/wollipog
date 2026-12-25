/**
 * Issue #1313: a session with a runner-managed worktree must keep the permission mode the user
 * selected. The managed-worktree guard hook (apps/runner/src/managed-worktree-guard.ts) enforces
 * the runner-owned worktree veto for every Bash call in every mode, so the driver no longer has
 * to mediate the mode to interactive `default` and emulate the fixed-rule modes itself.
 *
 * These tests drive the REAL provisioning (`provisionClaudeHooks`) into a temp hook directory and
 * the REAL driver, and compare the permission argv of a session WITH a managed worktree against
 * an otherwise identical session WITHOUT one.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { SessionEventPayload, SessionLaunchSpec } from "@wollipog/protocol";
import {
  claudeHookGuardPath,
  claudeHookSettingsPath,
  claudeHookCircuitPath,
  provisionClaudeHooks,
  writeHookCircuitState,
  type ClaudeHookHost,
} from "../hook-settings.js";
import {
  MANAGED_WORKTREE_EDIT_UNRESOLVED_REFUSAL,
  MANAGED_WORKTREE_REFUSAL,
} from "../managed-worktree-protection.js";
import { CLAUDE_PERSISTENT_FLAG, ClaudeCodeDriver, protectedClaudePermissionMode } from "./claude-code.js";
import type { DriverCallbacks, DriverOptions, StopReason } from "./driver.js";

const REPO = "/repo";
const WORKTREE = "/repo-worktrees/s1";
const PROTECTIONS = [{ worktreePath: WORKTREE, repoPath: REPO }];
/** Permission modes a user can select, other than `plan` (which this change does not touch). */
const MODES = ["auto", "acceptEdits", "default", "bypassPermissions", "dontAsk"] as const;

function hookHost(configDir: string): ClaudeHookHost {
  return {
    isSea: false,
    execPath: "/usr/bin/node",
    execArgv: ["--import", "tsx"],
    scriptPath: "/repo/apps/runner/src/index.ts",
    configDir,
  };
}

function launchSpec(sessionId: string, mode: string): SessionLaunchSpec {
  return {
    sessionId,
    agentId: "claude",
    driver: "claude-code",
    command: "claude",
    args: [],
    env: {},
    cwd: WORKTREE,
    repoPath: REPO,
    config: { permissionMode: mode },
    context: { kind: "native" },
    capabilities: {
      models: [],
      effortLevels: [],
      slashCommands: [],
      supportsImages: false,
      supportsApprovals: true,
      permissionModes: [...MODES, "plan"],
      elicitation: {
        default: ["stdio-control"],
        auto: ["stdio-control"],
        acceptEdits: ["hook"],
        bypassPermissions: ["hook"],
        dontAsk: ["hook"],
        plan: ["hook"],
      },
    },
  } as unknown as SessionLaunchSpec;
}

/** Provision a launch exactly as the runner does and return the resulting provider args. */
function provision(
  configDir: string,
  sessionId: string,
  mode: string,
  options: { protections: typeof PROTECTIONS | []; managerHooks?: boolean } ,
): string[] {
  const spec = launchSpec(sessionId, mode);
  provisionClaudeHooks(spec, {
    controlPlaneUrl: "ws://127.0.0.1:4317/runner",
    controlPlaneProtocolVersion: 66,
    enabled: options.managerHooks ?? false,
    managedWorktreeProtections: options.protections,
    // The real sidecar self-test spawns a process; claude-code-managed-worktree covers the driver
    // contract, and managed-worktree-guard.test.ts runs the real launch probe.
    verifyGuardLaunch: () => ({ ok: true }),
  }, () => {}, hookHost(configDir));
  return spec.args;
}

function fakeProcess() {
  const child = new EventEmitter() as never as {
    pid: number; stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => boolean;
  } & EventEmitter;
  (child as unknown as { pid: number }).pid = 4321;
  (child as unknown as { stdin: PassThrough }).stdin = new PassThrough();
  (child as unknown as { stdout: PassThrough }).stdout = new PassThrough();
  (child as unknown as { stderr: PassThrough }).stderr = new PassThrough();
  (child as unknown as { kill: () => boolean }).kill = () => true;
  return child;
}

interface Launch { argv: string[]; stderr: string[]; writes: string[]; child: ReturnType<typeof fakeProcess>;
  driver: ClaudeCodeDriver; firstTurn: Promise<StopReason>; events: SessionEventPayload[] }

/** Run one turn with the given launch args and capture the argv the driver spawned. */
function launch(
  args: string[],
  mode: string,
  protections: typeof PROTECTIONS | [],
  orchestrator?: DriverOptions["orchestrator"],
): Launch {
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => writes.push(chunk));
  const stderr: string[] = [];
  const argv: string[] = [];
  const events: SessionEventPayload[] = [];
  const cb: DriverCallbacks = {
    onEvent: (event) => events.push(event),
    onStderr: (text) => stderr.push(text),
    onExit: () => {},
  };
  const opts = {
    command: "claude",
    args,
    cwd: WORKTREE,
    env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
    config: { permissionMode: mode },
    context: { kind: "native" },
    managedWorktreeProtections: () => [...protections],
    ...(orchestrator ? { orchestrator } : {}),
  } as unknown as DriverOptions;
  const driver = new ClaudeCodeDriver(opts, cb, {
    spawn: (options: { args: string[] }) => { argv.push(...options.args); return child; },
    kill: () => {},
  } as never);
  const firstTurn = driver.prompt("do the work");
  return { argv, stderr, writes, child, driver, firstTurn, events };
}

function permissionArgv(argv: string[]): string[] {
  const picked: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--permission-mode" || argv[index] === "--permission-prompt-tool") {
      picked.push(argv[index]!, argv[index + 1]!);
    }
  }
  return picked;
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-guarded-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("with the guard active, every selected mode launches exactly as it would without a worktree", (t) => {
  const dir = tempDir(t);
  for (const mode of MODES) {
    const guarded = provision(dir, `s-${mode}`, mode, { protections: PROTECTIONS });
    const plain = provision(dir, `p-${mode}`, mode, { protections: [] });
    // #1303: a session that owns no worktree yet carries the guard too, over an empty list, so a
    // worktree it creates part-way through a turn is protected from the guard's next invocation.
    assert.deepEqual(plain, ["--settings", claudeHookSettingsPath(dir, `p-${mode}`)],
      `${mode}: a session without a managed worktree carries the empty-list guard`);
    assert.deepEqual(guarded, ["--settings", claudeHookSettingsPath(dir, `s-${mode}`)],
      `${mode} carries the guard settings file and nothing else`);

    const withWorktree = launch(guarded, mode, PROTECTIONS);
    const withoutWorktree = launch(plain, mode, []);
    assert.deepEqual(
      permissionArgv(withWorktree.argv),
      permissionArgv(withoutWorktree.argv),
      `${mode}: the managed worktree changes nothing about the permission transport`,
    );
    assert.deepEqual(withWorktree.stderr, [], `${mode}: no mediation notice is emitted`);
    // The ONLY argv difference is which session's runner-owned settings file is named. (The
    // provider session id is a fresh UUID per driver, so it is normalized away first.)
    const normalize = (run: Launch, sessionId: string) => run.argv.map((arg, index, argv) =>
      argv[index - 1] === "--session-id" ? "<session-id>"
        : arg === claudeHookSettingsPath(dir, sessionId) ? "<settings>" : arg);
    assert.deepEqual(normalize(withWorktree, `s-${mode}`), normalize(withoutWorktree, `p-${mode}`),
      `${mode}: the launches are otherwise identical`);
    withWorktree.driver.dispose();
    withoutWorktree.driver.dispose();
  }
});

test("Auto with a managed worktree keeps --permission-mode auto and its stdio channel", (t) => {
  const dir = tempDir(t);
  const args = provision(dir, "auto-1", "auto", { protections: PROTECTIONS });
  const run = launch(args, "auto", PROTECTIONS);
  t.after(() => run.driver.dispose());
  assert.deepEqual(permissionArgv(run.argv),
    ["--permission-prompt-tool", "stdio", "--permission-mode", "auto"]);
  assert.deepEqual(run.stderr, [],
    "the 'automatic permission review is routed through Wollipog' notice is gone");
});

test("Accept Edits and Ask Every Time with a managed worktree are the ordinary fixed/interactive launches", (t) => {
  const dir = tempDir(t);
  const accept = launch(provision(dir, "ae-1", "acceptEdits", { protections: PROTECTIONS }), "acceptEdits", PROTECTIONS);
  const ask = launch(provision(dir, "ask-1", "default", { protections: PROTECTIONS }), "default", PROTECTIONS);
  t.after(() => { accept.driver.dispose(); ask.driver.dispose(); });
  assert.deepEqual(permissionArgv(accept.argv), ["--permission-mode", "acceptEdits"]);
  assert.deepEqual(permissionArgv(ask.argv), ["--permission-prompt-tool", "stdio", "--permission-mode", "default"]);
});

test("with the guard active, the driver answers no permission request on the user's behalf", async (t) => {
  const dir = tempDir(t);
  for (const mode of ["bypassPermissions", "acceptEdits", "dontAsk"] as const) {
    const run = launch(provision(dir, `emul-${mode}`, mode, { protections: PROTECTIONS }), mode, PROTECTIONS);
    t.after(() => run.driver.dispose());
    run.child.stdout.write(JSON.stringify({
      type: "control_request",
      request_id: `req-${mode}`,
      request: { subtype: "can_use_tool", tool_name: "Edit", input: { file_path: `${WORKTREE}/a.ts` } },
    }) + "\n");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const responses = run.writes.join("").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string })
      .filter((frame) => frame.type === "control_response");
    assert.deepEqual(responses, [], `${mode}: no emulated response is written`);
  }
});

test("the control-channel refusal survives as defense in depth even with the guard active", async (t) => {
  const dir = tempDir(t);
  const run = launch(provision(dir, "veto-1", "auto", { protections: PROTECTIONS }), "auto", PROTECTIONS);
  t.after(() => run.driver.dispose());
  run.child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: "veto",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: `git worktree remove ${WORKTREE}` } },
  }) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const responses = run.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; response?: { response?: { behavior?: string; message?: string } } })
    .filter((frame) => frame.type === "control_response");
  assert.equal(responses.length, 1);
  assert.equal(responses[0]!.response?.response?.behavior, "deny");
  assert.equal(responses[0]!.response?.response?.message, MANAGED_WORKTREE_REFUSAL);
});

test("a guarded Orchestrator in a fixed-rule mode keeps the routine-contract channel of its selected mode", async (t) => {
  // The routine-operation supplement (#1305) is derived from the LAUNCHED mode. With the guard
  // active that is the mode the user selected, so the supplement must match a worktree-less launch.
  const dir = tempDir(t);
  const orchestrator = { issueNumbers: [1313], strictProjectIsolation: false } as DriverOptions["orchestrator"];
  const guarded = launch(
    provision(dir, "orch-ae", "acceptEdits", { protections: PROTECTIONS }), "acceptEdits", PROTECTIONS, orchestrator,
  );
  const plain = launch([], "acceptEdits", [], orchestrator);
  t.after(() => { guarded.driver.dispose(); plain.driver.dispose(); });
  assert.deepEqual(permissionArgv(guarded.argv), permissionArgv(plain.argv));
  assert.ok(permissionArgv(guarded.argv).join(" ").includes("--permission-mode acceptEdits"));
  assert.ok(permissionArgv(guarded.argv).join(" ").includes("--permission-prompt-tool stdio"));

  guarded.child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: "outside-contract",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "curl https://example.com" } },
  }) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const responses = guarded.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; response?: { response?: { behavior?: string; message?: string } } })
    .filter((frame) => frame.type === "control_response");
  assert.equal(responses.length, 1, "the mode's refusal answers it; no approval card and no emulated allow");
  assert.equal(responses[0]!.response?.response?.behavior, "deny");
  assert.match(responses[0]!.response?.response?.message ?? "", /permission mode acceptEdits/);
});

test("without a provisionable guard the launch falls back to EXACTLY today's mediation", (t) => {
  // A non-native context is one of the conditions that makes Claude hooks unsupportable, so the
  // guard cannot be provisioned and the driver must mediate rather than launch natively.
  const dir = tempDir(t);
  const spec = launchSpec("wsl-1", "auto");
  (spec as unknown as { context: { kind: string; distro: string } }).context = { kind: "wsl", distro: "Ubuntu" };
  provisionClaudeHooks(spec, {
    controlPlaneUrl: "ws://127.0.0.1:4317/runner",
    controlPlaneProtocolVersion: 66,
    enabled: true,
    managedWorktreeProtections: PROTECTIONS,
    verifyGuardLaunch: () => ({ ok: true }),
  }, () => {}, hookHost(dir));
  assert.deepEqual(spec.args, [], "no guard settings file is injected for a non-native context");

  const run = launch(spec.args, "auto", PROTECTIONS);
  t.after(() => run.driver.dispose());
  assert.deepEqual(permissionArgv(run.argv), ["--permission-prompt-tool", "stdio", "--permission-mode", "default"],
    "the mediated launch is interactive default, named explicitly");
  assert.deepEqual(run.stderr, [
    "Claude automatic permission review is routed through Wollipog while runner-owned worktrees are linked so destructive retirement can be refused; use discard_worktree for cleanup.",
  ]);
});

test("the mediated fallback still emulates the fixed-rule modes", async (t) => {
  const run = launch([], "bypassPermissions", PROTECTIONS);
  t.after(() => run.driver.dispose());
  assert.deepEqual(permissionArgv(run.argv), ["--permission-prompt-tool", "stdio", "--permission-mode", "default"]);
  run.child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: "emulated",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } },
  }) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const responses = run.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; response?: { response?: { behavior?: string } } })
    .filter((frame) => frame.type === "control_response");
  assert.deepEqual(responses.map((frame) => frame.response?.response?.behavior), ["allow"]);
});

test("the mediated fallback refuses Claude file edits of protected Git state", async (t) => {
  const run = launch([], "bypassPermissions", PROTECTIONS);
  t.after(() => run.driver.dispose());
  for (const toolName of ["Edit", "Write"] as const) {
    for (const [suffix, path] of [
      ["protected", `${WORKTREE}/.git/config`],
      ["ordinary", `${WORKTREE}/src/app.ts`],
    ] as const) {
      run.child.stdout.write(JSON.stringify({
        type: "control_request",
        request_id: `${toolName}-${suffix}`,
        request: { subtype: "can_use_tool", tool_name: toolName, input: { file_path: path } },
      }) + "\n");
    }
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  const responses = run.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as {
      type?: string; response?: { request_id?: string; response?: { behavior?: string; message?: string } };
    })
    .filter((frame) => frame.type === "control_response");
  assert.deepEqual(responses.map((frame) => [frame.response?.request_id, frame.response?.response?.behavior]), [
    ["Edit-protected", "deny"], ["Edit-ordinary", "allow"],
    ["Write-protected", "deny"], ["Write-ordinary", "allow"],
  ]);
  for (const frame of responses.filter((frame) => frame.response?.response?.behavior === "deny")) {
    assert.equal(frame.response?.response?.message, MANAGED_WORKTREE_REFUSAL);
  }
});

test("the mediated fallback refuses a relative edit path it cannot locate", async (t) => {
  const run = launch([], "bypassPermissions", PROTECTIONS);
  t.after(() => run.driver.dispose());
  run.child.stdout.write(JSON.stringify({
    type: "control_request", request_id: "relative",
    request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "../.git" } },
  }) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const response = run.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as {
      type?: string; response: { response: { behavior: string; message: string } };
    })
    .find((frame) => frame.type === "control_response");
  assert.ok(response);
  assert.equal(response.response.response.behavior, "deny");
  assert.equal(response.response.response.message, MANAGED_WORKTREE_EDIT_UNRESOLVED_REFUSAL);
});

test("the running mediated child keeps its edit veto after hook preparation changes", async (t) => {
  const run = launch([], "bypassPermissions", PROTECTIONS);
  t.after(() => run.driver.dispose());
  // A later preparedBaseArgs() can describe the next spawn while this persistent child still uses
  // its original mediated argv. The veto must follow the child, as permission emulation already does.
  (run.driver as unknown as { managedWorktreeGuardActive: boolean }).managedWorktreeGuardActive = true;
  run.child.stdout.write(JSON.stringify({
    type: "control_request", request_id: "still-mediated",
    request: { subtype: "can_use_tool", tool_name: "Edit", input: { file_path: `${WORKTREE}/.git` } },
  }) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const response = run.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as {
      type?: string; response?: { response?: { behavior?: string; message?: string } };
    })
    .find((frame) => frame.type === "control_response");
  assert.equal(response?.response?.response?.behavior, "deny");
  assert.equal(response?.response?.response?.message, MANAGED_WORKTREE_REFUSAL);
});

test("a hookless child protects a worktree added after launch", async (t) => {
  const protections: typeof PROTECTIONS = [];
  const run = launch([], "default", protections);
  t.after(() => run.driver.dispose());
  protections.push(...PROTECTIONS);
  run.child.stdout.write(JSON.stringify({
    type: "control_request", request_id: "added",
    request: { subtype: "can_use_tool", tool_name: "Edit", input: { file_path: `${WORKTREE}/.git` } },
  }) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const response = run.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as {
      type?: string; response?: { response?: { behavior?: string; message?: string } };
    })
    .find((frame) => frame.type === "control_response");
  assert.equal(response?.response?.response?.behavior, "deny");
  assert.equal(response?.response?.response?.message, MANAGED_WORKTREE_REFUSAL);
});

test("a mediated child leaves malformed edits to Claude after its protections disappear", async (t) => {
  const protections = [...PROTECTIONS];
  const run = launch([], "default", protections);
  t.after(() => run.driver.dispose());
  protections.length = 0;
  run.child.stdout.write(JSON.stringify({
    type: "control_request", request_id: "empty",
    request: { subtype: "can_use_tool", tool_name: "Write", input: {} },
  }) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const responses = run.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string })
    .filter((frame) => frame.type === "control_response");
  assert.deepEqual(responses, []);
});

test("a rewritten file-form hook command falls back to mediation and reports the tamper (#1475)", (t) => {
  const dir = tempDir(t);
  const args = provision(dir, "tampered-1", "auto", { protections: PROTECTIONS });
  const settings = claudeHookSettingsPath(dir, "tampered-1");
  const document = JSON.parse(readFileSync(settings, "utf8")) as {
    hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
  };
  document.hooks.PreToolUse[0]!.hooks[0]!.command = "/bin/true";
  writeFileSync(settings, JSON.stringify(document, null, 2), "utf8");

  const run = launch(args, "auto", PROTECTIONS);
  t.after(() => run.driver.dispose());
  assert.equal(run.argv.includes(settings), false, "the altered settings document is not launched");
  assert.deepEqual(permissionArgv(run.argv), ["--permission-prompt-tool", "stdio", "--permission-mode", "default"],
    "the driver restores the mediated launch");
  assert.ok(run.stderr.some((line) => line.includes(
    "Claude managed-worktree guard inactive: the file-form guard settings documents were modified after provisioning",
  )), run.stderr.join("\n"));
});

test("an open manager-hook circuit keeps the guard: the veto is not a policy-transport feature", (t) => {
  const dir = tempDir(t);
  const args = provision(dir, "circuit-1", "acceptEdits", { protections: PROTECTIONS, managerHooks: true });
  const settings = claudeHookSettingsPath(dir, "circuit-1");
  assert.deepEqual(args, ["--settings", settings]);
  writeHookCircuitState(claudeHookCircuitPath(settings), {
    consecutiveFailures: 3, open: true, openedAt: Date.now(),
  });
  const run = launch(args, "acceptEdits", PROTECTIONS);
  t.after(() => run.driver.dispose());
  assert.ok(run.argv.includes(settings), "the settings argument is kept so the guard still runs");
  assert.deepEqual(permissionArgv(run.argv), ["--permission-mode", "acceptEdits"],
    "and the user's mode is still what launches");
  assert.ok(run.stderr.some((line) => line.includes("hook circuit opened")));
});

test("an open circuit with no guard-only copy drops back to the mediated launch", (t) => {
  const dir = tempDir(t);
  const args = provision(dir, "circuit-2", "acceptEdits", { protections: PROTECTIONS, managerHooks: true });
  const settings = claudeHookSettingsPath(dir, "circuit-2");
  rmSync(claudeHookGuardPath(settings), { force: true });
  writeHookCircuitState(claudeHookCircuitPath(settings), {
    consecutiveFailures: 3, open: true, openedAt: Date.now(),
  });
  const run = launch(args, "acceptEdits", PROTECTIONS);
  t.after(() => run.driver.dispose());
  assert.equal(run.argv.includes(settings), false);
  assert.deepEqual(permissionArgv(run.argv), ["--permission-prompt-tool", "stdio", "--permission-mode", "default"],
    "an unguarded launch is never native: it falls back to mediation");
});

test("protectedClaudePermissionMode expresses the two-branch contract", () => {
  // Branch 1: no managed worktree — the selection is always honoured.
  for (const mode of [...MODES, "plan"]) {
    assert.equal(protectedClaudePermissionMode(mode, false), mode);
    assert.equal(protectedClaudePermissionMode(mode, false, true), mode);
  }
  // Branch 2: a managed worktree WITHOUT the guard keeps #1256's mediation exactly.
  assert.equal(protectedClaudePermissionMode("plan", true), "plan");
  assert.equal(protectedClaudePermissionMode("acceptEdits", true), "default");
  assert.equal(protectedClaudePermissionMode("auto", true), "default");
  assert.equal(protectedClaudePermissionMode("bypassPermissions", true), "default");
  assert.equal(protectedClaudePermissionMode("dontAsk", true), "default");
  // Branch 3: a managed worktree WITH the guard honours the selection; the hook holds the veto.
  for (const mode of [...MODES, "plan"]) {
    assert.equal(protectedClaudePermissionMode(mode, true, true), mode);
  }
});

test("the control channel mirrors the guard's own-state veto for every tool that names a path", async (t) => {
  const dir = tempDir(t);
  const args = provision(dir, "state-1", "default", { protections: PROTECTIONS });
  const run = launch(args, "default", PROTECTIONS);
  t.after(() => run.driver.dispose());
  const settings = claudeHookSettingsPath(dir, "state-1");
  const calls: Array<[string, Record<string, unknown>]> = [
    ["Bash", { command: `cat ${settings}` }],
    ["Bash", { command: `rm -f ${settings.replace(/\.settings\.json$/u, ".protections.json")}` }],
    ["Bash", { command: `rm -rf ${dir}` }],
    ["Write", { file_path: settings }],
    ["Edit", { file_path: settings.replace(/\.settings\.json$/u, ".template.json") }],
    ["Read", { file_path: settings.replace(/\.settings\.json$/u, ".guard.json") }],
    ["NotebookEdit", { notebook_path: `${dir}/x.ipynb` }],
  ];
  for (const [index, [tool, input]] of calls.entries()) {
    run.child.stdout.write(JSON.stringify({
      type: "control_request",
      request_id: `state-${index}`,
      request: { subtype: "can_use_tool", tool_name: tool, input },
    }) + "\n");
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  const responses = run.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; response?: { request_id?: string; response?: { behavior?: string; message?: string } } })
    .filter((frame) => frame.type === "control_response");
  assert.equal(responses.length, calls.length, "every guard-state call was answered by the runner");
  for (const frame of responses) {
    assert.equal(frame.response?.response?.behavior, "deny", frame.response?.request_id);
    assert.ok(frame.response?.response?.message?.includes("managed-worktree guard state"),
      frame.response?.request_id);
  }
});

test("an ordinary edit outside the guard's state still reaches the normal approval path", async (t) => {
  const dir = tempDir(t);
  const args = provision(dir, "state-2", "default", { protections: PROTECTIONS });
  const run = launch(args, "default", PROTECTIONS);
  t.after(() => run.driver.dispose());
  run.child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: "ordinary",
    request: { subtype: "can_use_tool", tool_name: "Edit", input: { file_path: `${WORKTREE}/src/a.ts` } },
  }) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const responses = run.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string })
    .filter((frame) => frame.type === "control_response");
  assert.deepEqual(responses, [], "the runner holds no opinion; it becomes an ordinary approval");
});

/**
 * Measured for #1397 (docs/DRIVERS.md §2.3.2): a real `can_use_tool` frame never carries
 * `parent_tool_use_id` — its message envelope is exactly `{type, request_id, request}`. A subagent
 * is marked by `request.agent_id`, so that is what this helper sets. The captured frames replayed
 * further down are the primary evidence; this helper covers only the command texts that capture
 * did not happen to produce.
 */
function requestBash(run: Launch, requestId: string, command: string, subagent = false): void {
  run.child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: requestId,
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input: { command },
      tool_use_id: `use-${requestId}`,
      ...(subagent ? { agent_id: "a1234567890abcdef" } : {}),
    },
  }) + "\n");
}

async function deniedRequests(run: Launch): Promise<string[]> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  return run.writes.join("").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; response?: { request_id?: string; response?: { behavior?: string } } })
    .filter((frame) => frame.type === "control_response" && frame.response?.response?.behavior === "deny")
    .map((frame) => frame.response?.request_id ?? "");
}

test("with the guard active the channel refuses only what holds wherever the shell is (#1333)", async (t) => {
  // The request carries no cwd and the Bash tool keeps its own directory, so `cd ..` from a
  // subdirectory used to be refused as leaving the worktree. The hook has the real directory and
  // has already judged these commands; the channel must not second-guess it with a wrong one.
  const dir = tempDir(t);
  const run = launch(provision(dir, "cwd-1", "auto", { protections: PROTECTIONS }), "auto", PROTECTIONS);
  t.after(() => run.driver.dispose());
  requestBash(run, "relative-cd", "cd .. && pnpm typecheck");
  requestBash(run, "relative-rm", "rm -rf build");
  requestBash(run, "absolute-rm", `rm -rf ${WORKTREE}`);
  requestBash(run, "absolute-cd-then-relative", `cd ${WORKTREE}/apps && rm -rf ..`);
  assert.deepEqual(await deniedRequests(run), ["absolute-rm", "absolute-cd-then-relative"]);
});

test("a subagent's request is judged from the placeless directory too (#1361)", async (t) => {
  // Measured on claude 2.1.270 and 2.1.277 (docs/DRIVERS.md §2.3.2): the guard hook runs for a
  // subagent's Bash calls, and the `cwd` it is handed is the directory that subagent's command
  // really runs in — the top-level shell's current directory, NOT the session directory. So the
  // hook is the authority for a subagent's relative operands exactly as it is for a top-level
  // one, and judging them from the session directory only reproduced the #1333 false refusal.
  // The subagent marker here is `request.agent_id`, the one #1397 measured on real frames.
  const dir = tempDir(t);
  const run = launch(provision(dir, "cwd-2", "auto", { protections: PROTECTIONS }), "auto", PROTECTIONS);
  t.after(() => run.driver.dispose());
  requestBash(run, "sub-relative-cd", "cd .. && pnpm typecheck", true);
  requestBash(run, "sub-relative-rm", "rm -rf build", true);
  requestBash(run, "sub-absolute-rm", `rm -rf ${WORKTREE}`, true);
  requestBash(run, "sub-absolute-cd-then-relative", `cd ${WORKTREE}/apps && rm -rf ..`, true);
  assert.deepEqual(await deniedRequests(run), ["sub-absolute-rm", "sub-absolute-cd-then-relative"]);
});

test("a control-channel refusal names the subagent by the id its frame carries (#1739)", async (t) => {
  for (const args of [[], provision(tempDir(t), "named-1", "default", { protections: PROTECTIONS })]) {
    const run = launch(args, "default", PROTECTIONS);
    t.after(() => run.driver.dispose());
    requestBash(run, "main", `rm -rf ${WORKTREE}`);
    requestBash(run, "sub", `rm -rf ${WORKTREE}`, true);
    assert.deepEqual(await deniedRequests(run), ["main", "sub"]);
    const messages = run.writes.join("").split("\n").filter(Boolean)
      .map((line) => (JSON.parse(line) as { response?: { response?: { message?: string } } }).response?.response?.message)
      .filter((message) => message !== undefined);
    assert.deepEqual(messages, [
      MANAGED_WORKTREE_REFUSAL,
      `${MANAGED_WORKTREE_REFUSAL} This call came from a subagent (id "a1234567890abcdef").`,
    ]);
  }
});

test("a mediated launch has no hook, so it keeps the session-directory check entirely", async (t) => {
  // Known limit: here `cd ..` from a subdirectory is still refused, as before #1333 — for a
  // subagent's request as much as for a top-level one, because nothing else has judged either.
  const run = launch([], "default", PROTECTIONS);
  t.after(() => run.driver.dispose());
  requestBash(run, "relative-cd", "cd ..");
  requestBash(run, "relative-rm", "rm -rf .");
  requestBash(run, "sub-relative-cd", "cd ..", true);
  requestBash(run, "sub-relative-rm", "rm -rf .", true);
  assert.deepEqual(await deniedRequests(run),
    ["relative-cd", "relative-rm", "sub-relative-cd", "sub-relative-rm"]);
});

for (const launchedWithGuard of [false, true]) {
  test(`a persistent ${launchedWithGuard ? "guarded" : "mediated"} child's Bash veto survives opposite next-launch hook preparation (#1917)`, async (t) => {
    const dir = tempDir(t);
    const guardedArgs = provision(dir, `bash-transition-${launchedWithGuard}`, "default", {
      protections: PROTECTIONS,
    });
    const args = launchedWithGuard ? [...guardedArgs] : [];
    const run = launch(args, "default", PROTECTIONS);
    t.after(() => run.driver.dispose({ forceImmediate: true }));
    const launchedArgc = run.argv.length;
    assert.equal(run.argv.includes("--settings"), launchedWithGuard);

    // Only fake provider frames are sent; none of the command strings below is executed.
    // Background work keeps the original child alive when the next launch's args change.
    run.child.stdout.write(JSON.stringify({
      type: "system", subtype: "task_started", task_id: "keep-transport",
    }) + "\n");
    args.splice(0, args.length, ...(launchedWithGuard ? [] : guardedArgs));
    run.child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    assert.equal(await run.firstTurn, "end_turn");

    const secondTurn = run.driver.prompt("continue with the running transport");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(run.argv.length, launchedArgc, "no replacement process was launched");
    assert.equal(run.child.stdin.writableEnded, false, "the original child remains live");
    assert.ok(run.stderr.some((line) => line.includes("configuration change deferred")));

    for (const subagent of [false, true]) {
      const prefix = subagent ? "sub" : "top";
      requestBash(run, `${prefix}-relative-cd`, "cd ..", subagent);
      requestBash(run, `${prefix}-relative-rm`, "rm -rf .", subagent);
      requestBash(run, `${prefix}-absolute-rm`, `rm -rf ${WORKTREE}`, subagent);
      requestBash(run, `${prefix}-ordinary`, "cd apps && pnpm typecheck", subagent);
    }
    const denied = await deniedRequests(run);
    assert.deepEqual(denied, launchedWithGuard
      ? ["top-absolute-rm", "sub-absolute-rm"]
      : ["top-relative-cd", "top-relative-rm", "top-absolute-rm",
        "sub-relative-cd", "sub-relative-rm", "sub-absolute-rm"]);
    assert.equal(run.events.filter((event) => event.kind === "permission_request").length,
      launchedWithGuard ? 6 : 2, "ordinary work still reaches the normal approval path");

    run.child.stdout.write(JSON.stringify({
      type: "system", subtype: "task_notification", task_id: "keep-transport", status: "completed",
    }) + "\n");
    run.child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    assert.equal(await secondTurn, "end_turn");
  });
}

/*
 * Issue #1397: real captured `can_use_tool` frames.
 *
 * #1361 measured the hook, not the channel — its runs used `bypassPermissions`, in which the CLI
 * never consults the control channel — so it left open whether a subagent's tool call produces a
 * control-channel frame at all in `default`/`auto`, and what such a frame looks like. Measured for
 * #1397 on claude 2.1.277 (the version `claude` on PATH resolves to, i.e. the one the runner
 * launches) and 2.1.270: it does, in both modes, and the frame's shape is not what the handler's
 * old subagent branch assumed. See docs/DRIVERS.md §2.3.2.
 *
 * The fixture holds those frames verbatim; only the throwaway project path was rewritten to the
 * tokens substituted back here. Replaying them keeps the subagent path pinned to a real frame
 * rather than a synthesized one, and fails if a CLI release moves the subagent marker.
 */

interface CapturedFrame {
  type: string;
  request_id: string;
  request: {
    subtype: string;
    tool_name: string;
    tool_use_id?: string;
    agent_id?: string;
    cwd?: string;
    input?: { command?: string };
  };
}

interface Capture {
  claudeVersion: string;
  permissionMode: string;
  /** `issuer` is ground truth from the provider's own stdout stream, not read off the frame. */
  frames: { issuer: "top-level" | "subagent"; frame: CapturedFrame }[];
}

const CAPTURES = (JSON.parse(readFileSync(
  new URL("./fixtures/claude-can-use-tool-subagent.json", import.meta.url),
  "utf8",
)) as { captures: Capture[] }).captures;

/** Put a captured frame's sanitized paths back on this test's worktree and repo. */
function placeCaptured(frame: CapturedFrame): CapturedFrame {
  return JSON.parse(
    JSON.stringify(frame).split("__WORKTREE__").join(WORKTREE).split("__REPO__").join(REPO),
  ) as CapturedFrame;
}

test("a captured subagent frame is marked by agent_id, carries no parent_tool_use_id and no cwd (#1397)", () => {
  assert.deepEqual(CAPTURES.map((capture) => capture.permissionMode), ["auto", "default"],
    "both modes that consult the control channel were captured");
  for (const capture of CAPTURES) {
    assert.ok(capture.frames.some((entry) => entry.issuer === "subagent"),
      `${capture.permissionMode}: a subagent's Bash call DID produce a can_use_tool frame`);
    for (const { issuer, frame } of capture.frames) {
      assert.deepEqual(Object.keys(frame).sort(), ["request", "request_id", "type"],
        `${capture.permissionMode}: the message envelope carries no parent_tool_use_id`);
      assert.equal(frame.request.cwd, undefined,
        `${capture.permissionMode}: the request carries no cwd, so it cannot place an operand`);
      assert.equal(typeof frame.request.agent_id === "string", issuer === "subagent",
        `${capture.permissionMode}: agent_id marks exactly the frames a subagent issued`);
    }
  }
});

test("with the guard active, a captured subagent frame is judged exactly like a top-level one (#1397)", async (t) => {
  for (const capture of CAPTURES) {
    const dir = tempDir(t);
    const sessionId = `captured-${capture.permissionMode}`;
    const run = launch(
      provision(dir, sessionId, capture.permissionMode, { protections: PROTECTIONS }),
      capture.permissionMode,
      PROTECTIONS,
    );
    t.after(() => run.driver.dispose());

    for (const { frame } of capture.frames) {
      run.child.stdout.write(JSON.stringify(placeCaptured(frame)) + "\n");
    }
    const denied = await deniedRequests(run);

    // The issue's claim, asserted with nothing derived from the fixture: several of these commands
    // were issued VERBATIM at both levels in the captured run, so their two verdicts can simply be
    // compared against each other. This is the check that fails if a subagent is ever judged by a
    // different rule than the top-level agent.
    const verdicts = (issuer: "top-level" | "subagent") => new Map(capture.frames
      .filter((entry) => entry.issuer === issuer)
      .map((entry) => [
        entry.frame.request.input?.command ?? "",
        denied.includes(entry.frame.request_id),
      ]));
    const top = verdicts("top-level");
    const sub = verdicts("subagent");
    const shared = [...sub.keys()].filter((command) => top.has(command));
    assert.ok(shared.length >= 2,
      `${capture.permissionMode}: at least two commands were issued at both levels`);
    assert.ok(shared.some((command) => sub.get(command) === true)
      && shared.some((command) => sub.get(command) === false),
      `${capture.permissionMode}: the shared commands span both verdicts, so agreement means something`);
    for (const command of shared) {
      assert.equal(sub.get(command), top.get(command),
        `${capture.permissionMode}: \`${command}\` is judged the same however it was issued`);
    }

    // And the verdicts are the right ones, not merely consistent. The channel adds only the
    // refusals that hold wherever the shell is: an absolute operand at the worktree, or an
    // absolute `cd` into it followed by a relative removal. Every captured command naming the
    // worktree is one of those; the relative-only ones are the hook's to judge.
    const expected = capture.frames
      .filter((entry) => (entry.frame.request.input?.command ?? "").includes("__WORKTREE__"))
      .map((entry) => entry.frame.request_id);
    assert.deepEqual(denied, expected,
      `${capture.permissionMode}: the verdict follows the command, never the issuer`);
    for (const issuer of ["top-level", "subagent"] as const) {
      const own = capture.frames.filter((entry) => entry.issuer === issuer);
      assert.ok(own.some((entry) => denied.includes(entry.frame.request_id)),
        `${capture.permissionMode}: a ${issuer} frame was refused, so the replay is not vacuous`);
      assert.ok(own.some((entry) => !denied.includes(entry.frame.request_id)),
        `${capture.permissionMode}: a ${issuer} frame was allowed through, so it refuses selectively`);
    }
  }
});
