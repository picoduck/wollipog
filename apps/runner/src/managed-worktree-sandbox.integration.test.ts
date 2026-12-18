import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { ANTIGRAVITY_AGENT_ID, ANTIGRAVITY_FULL_PERMISSIONS_MODE, PROTOCOL_VERSION, WOLLIPOG_AGENT_ACTOR_SESSION_HEADER, type AcpMcpStdioServer } from "@wollipog/protocol";
import { quote } from "shell-quote";
import { markAgentControlCredentialReady, provisionAgentControl, relayAgentControlRequest, removeAgentControlFiles } from "./agent-control.js";
import { AgentControlRelaySockets } from "./agent-control-relay.js";
import { AcpDriver } from "./drivers/acp-driver.js";
import { resolveExecutionIsolation } from "./execution-isolation.js";
import { managedWorktreeGitLayout, managedWorktreeGitWritableRoots, managedWorktreeReadOnlyPaths } from "./managed-worktree-sandbox.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import { buildBwrapArgs, spawnAgent } from "./spawn.js";
import { confinedGitRunner, deleteOwnedWorktreeRefs, findBubblewrap, SEQUENCER_LEFTOVER_REFS } from "./worktree-ref-deletion.js";

/** Never inherit this process's stdin: a sandboxed child that reads it blocks the whole suite
 * instead of failing, and the timeout below only helps once the child is actually running. */
const RUN = { stdio: ["ignore", "pipe", "pipe"] as const, encoding: "utf8" as const, timeout: 60_000 };

function run(command: string, args: string[], cwd: string): { status: number | null; output: string } {
  const result = spawnSync(command, args, { ...RUN, cwd });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/** bubblewrap is packaged everywhere but is not always permitted to run — a host AppArmor profile
 * can deny unprivileged user namespaces outright. Probe the exact capability rather than inferring
 * it from the binary being on PATH, so a denied host skips instead of reporting a false failure. */
function bubblewrapUsable(): boolean {
  if (process.platform !== "linux") return false;
  return run("bwrap", [
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
    "--unshare-pid", "--", "/bin/true",
  ], tmpdir()).status === 0;
}

const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

test("two real provider sandboxes share only the granted QA runtime and retain read-only credentials", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  // Outside private /tmp, like the real operator-configured application state.
  const { root, repoPath, worktreePath } = managedWorktreeFixture(process.cwd());
  const runtime = join(root, "qa/runtime"), credentials = join(root, "qa/credentials.json");
  mkdirSync(runtime, { recursive: true }); writeFileSync(credentials, "synthetic\n");
  const readOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
  const isolate = (sessionId: string) => resolveExecutionIsolation({ mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
    driver: "acp", dataDir: join(root, "state"), env: {}, sessionId, cwd: worktreePath,
    additionalWritableRoots: [runtime], projectSharedWritableRoots: [runtime], readOnlyPaths,
    protectedWorktree: { path: worktreePath,
      gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
      requiredReadOnlyPaths: readOnlyPaths },
  });
  const first = await isolate("first"), second = await isolate("second");
  assert.ok(first?.backend === "bwrap" && second?.backend === "bwrap");
  const exec = (isolation: typeof first, command: string, args: string[]) => {
    assert.ok(isolation?.backend === "bwrap");
    return run(isolation.command, buildBwrapArgs({ command, args, cwd: worktreePath }, isolation), worktreePath);
  };
  const lock = join(runtime, "qa.lock");
  assert.equal(exec(first, "/bin/mkdir", [lock]).status, 0);
  assert.notEqual(exec(second, "/bin/mkdir", [lock]).status, 0);
  assert.notEqual(exec(second, "/usr/bin/touch", [credentials]).status, 0);
  assert.equal(readFileSync(credentials, "utf8"), "synthetic\n");
  assert.equal(exec(first, "/bin/rmdir", [lock]).status, 0);
  assert.equal(exec(second, "/bin/mkdir", [lock]).status, 0);
});

/** `base` defaults to the host temp directory. A launch replaces /tmp with an empty tmpfs, so a
 * fixture whose sandboxed Git needs the common directory's root (config, packed refs) must live
 * elsewhere, as every real repository does. */
function managedWorktreeFixture(base = tmpdir()): { root: string; repoPath: string; worktreePath: string; home: string } {
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, "wollipog-managed-worktree-sandbox-")));
  roots.push(root);
  const repoPath = join(root, "repo");
  const worktreePath = join(root, "worktrees", "s_managed");
  const home = join(root, "home");
  mkdirSync(repoPath, { recursive: true });
  mkdirSync(home, { recursive: true });
  const git = (args: string[], cwd = repoPath) => {
    const result = run("git", args, cwd);
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.output}`);
  };
  git(["init", "--quiet", "--initial-branch=main", "."]);
  git(["config", "user.email", "runner@example.invalid"]);
  git(["config", "user.name", "Runner"]);
  writeFileSync(join(repoPath, "tracked.txt"), "base\n");
  git(["add", "tracked.txt"]);
  git(["commit", "--quiet", "-m", "base"]);
  git(["worktree", "add", "--quiet", "-b", "agent/s_managed", worktreePath, "main"]);
  return { root, repoPath, worktreePath, home };
}

test("an Antigravity provider can write and run its shell helper inside a real managed-worktree sandbox", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture(process.cwd());
  const providerState = join(home, ".gemini", "antigravity-cli");
  const helper = join(providerState, "bin", "agentapi");
  const credentials = join(providerState, "antigravity-oauth-token");
  mkdirSync(providerState, { recursive: true });
  writeFileSync(credentials, "synthetic\n");
  const readOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
  const isolation = await resolveExecutionIsolation(
    { mode: "bwrap", network: "deny" }, { kind: "native" }, {}, {
      driver: "acp", dataDir: join(root, "state"), env: { HOME: home }, sessionId: "s_managed", cwd: worktreePath,
      antigravityTerminalHelper: true, readOnlyPaths,
      protectedWorktree: { path: worktreePath,
        gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
        requiredReadOnlyPaths: readOnlyPaths },
    },
  );
  assert.ok(isolation?.backend === "bwrap");
  const exec = (command: string, args: string[]) =>
    run(isolation.command, buildBwrapArgs({ command, args, cwd: worktreePath }, isolation), worktreePath);
  const result = exec("/bin/sh", ["-ec", `
    test "$(cat "$2")" = synthetic
    printf '%s\n' '#!/bin/sh' 'printf ACP_AUTO_PROBE' > "$1"
    chmod +x "$1"
    "$1"
    if (printf changed > "$2") 2>/dev/null; then exit 11; fi
    if (printf changed > .git) 2>/dev/null; then exit 12; fi
    if (printf changed > ../other-worktree) 2>/dev/null; then exit 13; fi
    printf writable > terminal-output
  `, "terminal", helper, credentials]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /ACP_AUTO_PROBE/);
  assert.equal(readFileSync(join(worktreePath, "terminal-output"), "utf8"), "writable");
  assert.equal(readFileSync(credentials, "utf8"), "synthetic\n");
  assert.equal(existsSync(helper), false, "the executable never reaches the host");
  assert.equal(exec("/usr/bin/test", ["!", "-e", helper]).status, 0, "a subsequent launch gets a fresh mount");
});

test("Antigravity relaunches before edits and continues with worktree Auto under real bubblewrap", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
  timeout: 60_000,
}, () => antigravityWorktreeAutoScenario(false, true));

test("Antigravity relaunch and worktree Auto permission flow completes with a simulated bubblewrap launch", {
  skip: process.platform !== "linux",
  timeout: 60_000,
}, () => antigravityWorktreeAutoScenario(true, true));

test("Antigravity falling back after a late exec denial keeps the worktree and approval boundary", {
  skip: process.platform !== "linux",
  timeout: 60_000,
}, () => antigravityWorktreeAutoScenario(true, false));

test("Antigravity withholding native Auto in the primary checkout retains it for worktree relaunch", {
  skip: process.platform !== "linux",
  timeout: 60_000,
}, () => antigravityWorktreeAutoScenario(true, true, true));

for (const lane of ["live", "resume"] as const) {
  test(`Antigravity explicit Default clears the worktree Auto preference on the ${lane} prompt path`, {
    skip: process.platform !== "linux",
    timeout: 60_000,
  }, () => antigravityWorktreeAutoScenario(true, true, true, lane));
}

test("Antigravity Full Permissions continues once in a writable worktree through MCP and ACP (#5282)", {
  skip: process.platform !== "linux",
  timeout: 60_000,
}, () => antigravityWorktreeAutoScenario(true, false, false, "full"));

async function antigravityWorktreeAutoScenario(
  simulateBoundary: boolean, restricted: boolean, withholdsAuto = false, modeCase?: "live" | "resume" | "full",
): Promise<void> {
  const { root, repoPath, worktreePath: sibling, home } = managedWorktreeFixture(process.cwd());
  const dataDir = join(root, "runner");
  const state = join(home, ".gemini", "antigravity-cli");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "signed-in"), "synthetic\n");
  const agy = join(root, "agy");
  const fake = fileURLToPath(new URL("./fixtures/antigravity/fake-agy.mjs", import.meta.url));
  writeFileSync(agy, `#!/bin/sh\nexec ${quote([process.execPath, fake])} "$@"\n`, { mode: 0o755 });

  const store = new SessionStore(join(dataDir, "sessions"));
  const sessionId = "s_antigravity_worktree_auto";
  const configDir = join(root, "agent-control");
  const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
    (_kind, opts, callbacks) => new AcpDriver(opts, callbacks, {
      antigravityAppArmorRestrictsUserNamespaces: () => restricted,
      ...(simulateBoundary ? { spawn: (spawnOptions) => spawnAgent({ ...spawnOptions, isolation: undefined }) } : {}),
    }), dataDir, 1);
  let selected: Awaited<ReturnType<SessionManager["requestWorktree"]>> | undefined;
  let relayRequests = 0;
  let inspectionRequests = 0;
  let withholdsNativeAuto = withholdsAuto;
  const relay = new AgentControlRelaySockets((id, request, signal) => relayAgentControlRequest(id, request, signal,
    async (url, init) => {
      assert.equal(new Headers(init.headers).get(WOLLIPOG_AGENT_ACTOR_SESSION_HEADER), sessionId);
      if (String(url) === `http://127.0.0.1/api/sessions/${sessionId}`) {
        assert.equal(init?.method, "GET");
        inspectionRequests += 1;
        return Response.json({ id: sessionId, title: "Fixture worktree session" });
      }
      relayRequests += 1;
      assert.equal(String(url), `http://127.0.0.1/api/sessions/${sessionId}/worktrees`);
      assert.equal(init?.method, "POST");
      const { branch, baseRef } = JSON.parse(String(init.body));
      assert.deepEqual({ branch, baseRef }, { branch: "agent/antigravity-auto", baseRef: "HEAD" });
      selected = await manager.requestWorktree(id, { branch, baseRef }, undefined, { requestedBySession: true });
      assert.equal(readFileSync(join(selected.worktree.path, "tracked.txt"), "utf8"), "base\n");
      return Response.json(selected);
    }));
  const relayEndpoint = await relay.ensure(sessionId);
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  Object.defineProperty(manager, "prepareLaunch", {
    value: async (meta: SessionMeta) => {
      meta.env = { HOME: home, FAKE_AGY_STATE: state, FAKE_AGY_EXECUTABLE: agy,
        FAKE_AGY_MODE: `auto_exec_eperm,worktree_auto_fixture${restricted && modeCase !== "resume" ? ",silent_handoff" : ""}${withholdsNativeAuto ? ",auto_unavailable" : ""}` };
      let antigravityMcp: AcpMcpStdioServer | undefined;
      await provisionAgentControl(meta, {
        controlPlaneUrl: "ws://127.0.0.1/runner", controlPlaneProtocolVersion: PROTOCOL_VERSION,
        executionIsolationMode: "provider", providerRelayEndpoint: relayEndpoint,
        onAntigravityMcp: (server) => { antigravityMcp = server; },
        registerCredential: (id, hash) => markAgentControlCredentialReady(configDir, id, hash),
      }, () => {}, { configDir, isSea: false, execPath: process.execPath, execArgv: ["--import", "tsx"], scriptPath: cli });
      return { acpCompatibility: { profile: "antigravity", resumable: true }, antigravityMcp };
    },
  });
  if (simulateBoundary) {
    Object.defineProperty(manager, "resolveIsolationBoundary", {
      value: ((policy, context, deps, input) => resolveExecutionIsolation(policy, context, {
        ...deps,
        resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path", launch: { command: "/usr/bin/bwrap", args: [] } }),
      }, input)) satisfies typeof resolveExecutionIsolation,
    });
  }
  const events = () => store.readEvents(sessionId).map(({ payload }) => payload);
  async function until<T>(read: () => T | undefined | false, description: string): Promise<T> {
    const deadline = Date.now() + 8_000;
    do {
      const result = read();
      if (result) return result;
      await delay(10);
    } while (Date.now() < deadline);
    assert.fail(`${description}: ${JSON.stringify(events().slice(-8))}`);
  }
  try {
    const spec = {
      sessionId, workspaceId: "repo", workspacePath: repoPath, agentId: ANTIGRAVITY_AGENT_ID,
      driver: "acp" as const, command: agy, args: ["acp"], context: { kind: "native" as const }, useWorktree: false,
      config: { permissionMode: modeCase === "full" ? ANTIGRAVITY_FULL_PERMISSIONS_MODE.id : "auto" }, env: {},
    };
    assert.equal(await manager.start(spec), true, JSON.stringify(events().slice(-8)));
    if (withholdsAuto) {
      assert.equal(store.readMeta(sessionId)?.config.permissionMode, "default");
      assert.ok(events().some((event) => event.kind === "error" && event.source === "antigravity_auto_mode_fallback"));
      // A fresh primary-checkout process advertises native Auto again. Keep that process in
      // Default, even when an inherited prompt is queued, and retain the worktree-only choice.
      withholdsNativeAuto = false;
      assert.equal(await manager.start({ ...spec, config: { permissionMode: "default" } }), true);
      assert.ok(store.readMeta(sessionId)?.capabilities?.permissionModes?.includes("auto"));
      manager.prompt(sessionId, "Say hello before creating the worktree.");
      await until(() => store.readMeta(sessionId)?.status === "idle" &&
        events().some((event) => event.kind === "agent_response_completed"), "Primary-checkout prompt did not complete");
      assert.equal(store.readMeta(sessionId)?.config.permissionMode, "default");
      assert.equal(store.readMeta(sessionId)?.antigravityAutoFallback, true);
    }
    if (modeCase === "live" || modeCase === "resume") {
      if (modeCase === "resume") {
        manager.stop(sessionId);
        await manager["closing"].get(sessionId)?.promise;
        // Select while stopped, so the resume config itself controls the protected launch.
        await manager.requestWorktree(sessionId, { branch: "agent/antigravity-auto", baseRef: "HEAD" });
      }
      const from = events().length;
      assert.equal(manager.prompt(sessionId, "Say hello in Default.", [], undefined, { permissionMode: "default" }), true);
      await until(() => store.readMeta(sessionId)?.status === "idle" &&
        events().slice(from).some((event) => event.kind === "agent_response_completed"), "Explicit Default prompt did not complete");
      assert.equal(store.readMeta(sessionId)?.antigravityAutoFallback, undefined);
      if (modeCase === "resume") {
        assert.equal(store.readMeta(sessionId)?.config.permissionMode, "default");
        assert.ok(!events().some((event) => event.kind === "error" && event.source === "antigravity_worktree_auto"));
        return;
      }
    }
    // The fake agy calls the shipped stdio adapter from the primary checkout. The synthetic
    // control plane forwards the session-authenticated worktree request to the real manager.
    const primaryConversation = store.readMeta(sessionId)?.agentSessionId;
    manager.prompt(sessionId, "Fixture create managed worktree");
    const { worktree, isolation } = await until(() => selected, "MCP did not select the managed worktree");
    if (modeCase) {
      assert.deepEqual(isolation, { writableNow: true, writableAtNextLaunch: true, continuesAfterRelaunch: true });
      if (modeCase === "live") {
        // Default still needs a person's decision on the continuation's first action.
        const permission = await until(() => events().find(event => event.kind === "permission_request"),
          "Default did not ask before running the worktree command");
        assert.equal(permission.title, "git status --short");
        manager.resolvePermission(sessionId, permission.requestId, "deny");
      }
      await until(() => {
        const meta = store.readMeta(sessionId);
        return meta?.status === "idle" && !!meta.agentSessionId && meta.agentSessionId !== primaryConversation;
      }, "Managed worktree did not relaunch");
      if (modeCase === "full") {
        assert.equal(store.readMeta(sessionId)?.providerConversationCwd, worktree.path);
        assert.equal(store.readMeta(sessionId)?.config.permissionMode, ANTIGRAVITY_FULL_PERMISSIONS_MODE.id);
        assert.equal(relayRequests, 1);
        assert.equal(events().filter(event => event.kind === "user_message").length, 1);
        assert.ok(events().some(event => event.kind === "tool_call_update" &&
          event.title === "git status --short" && event.status === "completed"));
        const prompts = readFileSync(join(state, "calls.jsonl"), "utf8").trim().split("\n")
          .map(line => JSON.parse(line)).filter(call => call.method === "session/prompt");
        assert.equal(prompts.length, 2);
        const [history, continuation] = prompts[1].promptTexts;
        assert.match(history, /user: Fixture create managed worktree.*writableNow.*true.*End your turn now/su);
        assert.ok(continuation.includes(worktree.path));
        return;
      }
      assert.equal(store.readMeta(sessionId)?.config.permissionMode, "default");
      assert.ok(!events().some((event) => event.kind === "error" && event.source === "antigravity_worktree_auto"));
      return;
    }
    assert.deepEqual(isolation, { writableNow: false, writableAtNextLaunch: true, continuesAfterRelaunch: true });
    // Model the exec diagnostic on hosts that allow nesting. In the restricted case, the
    // continuation's first RPC silently ends and the nudge must run git status without a prompt.
    await until(() => store.readMeta(sessionId)?.status === "idle" &&
      events().find((event) => event.kind === "error" && event.source === "antigravity_worktree_auto"),
    "Worktree Auto did not engage");
    assert.equal(relayRequests, 1);
    assert.equal(store.readMeta(sessionId)?.config.permissionMode, "auto");
    assert.equal(store.readMeta(sessionId)?.antigravityAutoFallback, undefined);
    assert.ok(events().some((event) => event.kind === "stderr" &&
      event.text.includes("Runner continued the task in worktree agent/antigravity-auto")));
    const calls: Array<{ method: string; activeMode?: string; promptTexts?: string[] }> =
      readFileSync(join(state, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const allPrompts = calls.filter(({ method }) => method === "session/prompt");
    if (withholdsAuto) assert.equal(allPrompts[0]?.activeMode, "default");
    const prompts = allPrompts.slice(withholdsAuto ? 1 : 0);
    assert.deepEqual(prompts.map(({ activeMode }) => activeMode),
      restricted ? [withholdsAuto ? "default" : "auto", "default", "default"] : ["auto", "auto"]);
    assert.match(prompts[0]?.promptTexts?.join("\n") ?? "", /create_worktree from the wollipog MCP server/u);
    assert.match(prompts[1]?.promptTexts?.join("\n") ?? "", /Conversation so far:.*writableNow.*false/su);
    assert.match(prompts[1]?.promptTexts?.join("\n") ?? "", /nextStep.*End your turn now/su);
    assert.ok(prompts.slice(1).every(({ promptTexts }) =>
      !promptTexts?.some((text) => text.includes("create_worktree from the wollipog MCP server"))),
    "worktree creation guidance stops once the session is in the worktree");
    if (restricted) {
      assert.ok(events().some((event) => event.kind === "agent_message" && event.text === "completed"));
      assert.equal(events().some((event) => event.kind === "tool_call_update" && event.status === "failed"), false);
    } else {
      assert.ok(events().some((event) => event.kind === "tool_call_update" && event.status === "failed" &&
        event.text?.includes("operation not permitted")));
    }
    for (const action of ["read", "edit", "status", "add", "commit"]) {
      const from = events().length;
      manager.prompt(sessionId, `fixture worktree ${action}`);
      await until(() => store.readMeta(sessionId)?.status === "idle" && events().slice(from).find((event) =>
        event.kind === "tool_call_update" && event.status === "completed"), `${action} never completed`);
    }
    assert.ok(!events().some((event) => event.kind === "permission_request"));
    assert.equal(run("git", ["log", "-1", "--format=%s"], worktree.path).output.trim(), "Fixture worktree edit");
    assert.equal(readFileSync(join(worktree.path, "tracked.txt"), "utf8"), "edited after relaunch\n");
    assert.equal(readFileSync(join(repoPath, "tracked.txt"), "utf8"), "base\n");
    assert.equal(readFileSync(join(sibling, "tracked.txt"), "utf8"), "base\n");
    for (const [index, variant] of ["direct", "lazy"].entries()) {
      manager.prompt(sessionId, `Fixture inspect worktree through Agent Control (${variant})`);
      await until(() => inspectionRequests === index + 1 && store.readMeta(sessionId)?.status === "idle",
        `Agent Control (${variant}) did not complete`);
    }
    assert.ok(!events().some((event) => event.kind === "permission_request"));
    const shape = (CommandLine: string) => ({ CommandLine, Cwd: worktree.path, Blocking: true, explanation: "Inspect the worktree." });
    const searches = [
      "git grep -n 'edited' -- .", "git show HEAD -- tracked.txt",
      "rg -n -A 2 --glob '!*.test.ts' 'edited' .", "find . -name '*.txt' -type f | sort",
    ];
    for (const input of searches) {
      const from = events().length;
      manager.prompt(sessionId, `Fixture permission ${JSON.stringify({ title: input, input: shape(input) })}`);
      await until(() => store.readMeta(sessionId)?.status === "idle" && events().slice(from).find((event) =>
        event.kind === "tool_call_update" && event.status === "completed"), `${input} did not complete`);
    }
    const { Cwd: _cwd, ...partial } = shape("git status");
    const correlated = (cwd: string) => ({
      title: "Git status with cwd on the update only",
      input: shape("git status"),
      priorUpdates: [{ rawInput: { ...partial, Cwd: cwd } }],
      permissionTool: { rawInput: partial },
    });
    const beforeCorrelated = events().length;
    manager.prompt(sessionId, `Fixture permission ${JSON.stringify(correlated(worktree.path))}`);
    await until(() => store.readMeta(sessionId)?.status === "idle" && events().slice(beforeCorrelated).find((event) =>
      event.kind === "tool_call_update" && event.status === "completed"), "Matched worktree cwd did not complete");
    for (const fixture of [
      { title: "git push --dry-run", input: shape("git push --dry-run") },
      { title: "find escape", input: shape("find ../ -name '*.txt'") },
      { title: "compound", input: shape("git status && pwd") },
      correlated(sibling),
      { title: "MCP Tool get_session on Wollipog", name: "mcp_wollipog_get_session", kind: "other", input: {} },
      { title: "MCP Tool get_session", name: "call_mcp_tool", kind: "execute",
        input: { ServerName: "other", ToolName: "get_session", Arguments: {} } },
      { title: "File tracked.txt", name: "write_to_file", kind: "edit",
        input: { TargetFile: join(sibling, "tracked.txt"), CodeContent: "escape", explanation: "Test refusal." } },
    ]) {
      const from = events().length;
      manager.prompt(sessionId, `Fixture permission ${JSON.stringify(fixture)}`);
      const permission = await until(() => events().slice(from).find((event) => event.kind === "permission_request"),
        `${fixture.title} never asked`);
      assert.equal(permission.title, fixture.title);
      manager.resolvePermission(sessionId, permission.requestId, "deny");
      await until(() => store.readMeta(sessionId)?.status === "idle", `the denied ${fixture.title} did not settle`);
    }
  } finally {
    manager.stop(sessionId);
    manager.shutdownAll();
    await relay.closeAll();
    removeAgentControlFiles(sessionId, configDir);
  }
}

/** A managed-worktree Antigravity launch on a provider-isolation runner, as the session manager
 * requests it: its own state directory preserved, its shell helper still private. */
function antigravityPreservedIsolation(
  fixture: ReturnType<typeof managedWorktreeFixture>, deps: Parameters<typeof resolveExecutionIsolation>[2] = {},
) {
  const { root, repoPath, worktreePath, home } = fixture;
  const readOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
  return resolveExecutionIsolation({ mode: "bwrap", network: "deny" }, { kind: "native" }, deps, {
    driver: "acp", dataDir: join(root, "state"), env: { HOME: home }, sessionId: "s_managed", cwd: worktreePath,
    antigravityTerminalHelper: true, preserveProviderHome: true, readOnlyPaths,
    protectedWorktree: { path: worktreePath,
      gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
      requiredReadOnlyPaths: readOnlyPaths },
  });
}

test("a preserved Antigravity home binds only agy's state directory, with the private helper mounted over it", async () => {
  const fixture = managedWorktreeFixture();
  const providerState = join(fixture.home, ".gemini", "antigravity-cli");
  mkdirSync(providerState, { recursive: true });
  const isolation = await antigravityPreservedIsolation(fixture, {
    platform: "linux", uid: () => 1000,
    resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path", launch: { command: "/usr/bin/bwrap", args: [] } }),
  });
  assert.ok(isolation?.backend === "bwrap");
  assert.equal(isolation.preservesProviderHome, true);
  const binds = (isolation.writableBinds ?? []).map((bind) => bind.target);
  assert.ok(binds.includes(providerState), "agy's conversations, settings and sign-in persist");
  assert.ok(!binds.includes(fixture.home) && !binds.includes(join(fixture.home, ".gemini")), "never HOME or ~/.gemini");
  assert.equal(isolation.antigravityTerminalHelper, join(providerState, "bin"));
  const args = buildBwrapArgs({ command: "/bin/true", args: [], cwd: fixture.worktreePath }, isolation);
  const stateBind = args.findIndex((arg, index) => arg === "--bind" && args[index + 2] === providerState);
  const helperMount = args.findIndex((arg, index) => arg === "--tmpfs" && args[index + 1] === join(providerState, "bin"));
  assert.ok(stateBind >= 0 && helperMount > stateBind,
    "the session-private helper tmpfs shadows the shared bin directory inside the writable state");
});

test("a preserved Antigravity home aliased into shared Git state is refused before anything is created there", async () => {
  const fixture = managedWorktreeFixture();
  const commonGit = join(fixture.repoPath, ".git");
  symlinkSync(commonGit, join(fixture.home, ".gemini"));
  await assert.rejects(antigravityPreservedIsolation(fixture, {
    platform: "linux", uid: () => 1000,
    resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path", launch: { command: "/usr/bin/bwrap", args: [] } }),
  }), /overlaps protected worktree roots or Git administration/);
  assert.equal(existsSync(join(commonGit, "antigravity-cli")), false, "no directory is created through the alias");
});

test("a real preserved Antigravity home keeps conversations across launches while its helper stays private", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const fixture = managedWorktreeFixture(process.cwd());
  const providerState = join(fixture.home, ".gemini", "antigravity-cli");
  const conversation = join(providerState, "conversations", "c1.pb");
  const helper = join(providerState, "bin", "agentapi");
  mkdirSync(providerState, { recursive: true });
  const isolation = await antigravityPreservedIsolation(fixture);
  assert.ok(isolation?.backend === "bwrap");
  const exec = (script: string) => run(isolation.command,
    buildBwrapArgs({ command: "/bin/sh", args: ["-ec", script, "sh", conversation, helper], cwd: fixture.worktreePath }, isolation),
    fixture.worktreePath);
  const first = exec(`
    mkdir -p "$(dirname "$1")" && printf saved > "$1"
    printf '#!/bin/sh\\n' > "$2" && chmod +x "$2"
    if (printf changed > .git) 2>/dev/null; then exit 12; fi
  `);
  assert.equal(first.status, 0, first.output);
  assert.equal(readFileSync(conversation, "utf8"), "saved", "a relaunch can resume the conversation");
  assert.equal(existsSync(helper), false, "the generated helper never reaches the shared host directory");
  const second = exec('test "$(cat "$1")" = saved && test ! -e "$2"');
  assert.equal(second.status, 0, second.output);
});

test("the Antigravity helper mount refuses aliases into shared Git state before creating a mount point", async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
  const providerState = join(home, ".gemini", "antigravity-cli");
  const commonGit = join(repoPath, ".git");
  mkdirSync(dirname(providerState));
  symlinkSync(commonGit, providerState);
  const readOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
  await assert.rejects(resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" }, { kind: "native" }, {
      platform: "linux", uid: () => 1000,
      resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path", launch: { command: "/usr/bin/bwrap", args: [] } }),
    }, {
      driver: "acp", dataDir: join(root, "state"), env: { HOME: home }, sessionId: "s_managed", cwd: worktreePath,
      antigravityTerminalHelper: true, readOnlyPaths,
      protectedWorktree: { path: worktreePath,
        gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
        requiredReadOnlyPaths: readOnlyPaths },
    },
  ), /unaliased provider state directory/);
  assert.equal(existsSync(join(commonGit, "bin")), false);
});

test("a real bwrap launch refuses provider writes to the managed worktree's Git link", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
  const readOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }]);
  const link = readFileSync(join(worktreePath, ".git"), "utf8");
  const adminDir = realpathSync(resolve(worktreePath, link.trim().replace(/^gitdir: /u, "")));
  const registrations = [join(adminDir, "gitdir"), join(adminDir, "commondir")];
  assert.deepEqual(readOnlyPaths, [join(worktreePath, ".git"), ...registrations]);
  const registrationContents = registrations.map((path) => readFileSync(path, "utf8"));

  const isolation = await resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" },
    { kind: "native" },
    {},
    {
      driver: "claude-code",
      dataDir: join(root, "state"),
      env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed",
      cwd: worktreePath,
      // The repository holds every worktree's real administrative directory; a session that can
      // commit must have it writable, which is exactly the surface this rule narrows.
      additionalWritableRoots: [repoPath],
      readOnlyPaths,
    },
  );
  assert.equal(isolation?.backend, "bwrap");
  assert.deepEqual(isolation?.backend === "bwrap" ? isolation.readOnlyBinds : undefined, readOnlyPaths);

  const sandboxed = (script: string) => {
    const args = buildBwrapArgs(
      { command: "/bin/sh", args: ["-c", script], cwd: worktreePath },
      isolation as Extract<typeof isolation, { backend: "bwrap" }>,
    );
    return run(isolation!.command, args, worktreePath);
  };

  for (const [label, script] of [
    ["truncating the link", "printf corrupt > .git"],
    ["appending to the link", "printf corrupt >> .git"],
    ["deleting the link", "rm -f .git"],
    ["renaming the link", "mv .git .git.stolen"],
    ["replacing the link via a temp file", "printf corrupt > .git.tmp && mv .git.tmp .git"],
  ] as const) {
    const attempt = sandboxed(script);
    assert.notEqual(attempt.status, 0, `${label} must fail at the filesystem boundary: ${attempt.output}`);
    assert.equal(readFileSync(join(worktreePath, ".git"), "utf8"), link, `${label} must leave the link intact`);
  }
  for (const [index, path] of registrations.entries()) {
    for (const [label, script] of [
      ["truncating", `printf corrupt > ${JSON.stringify(path)}`],
      ["deleting", `rm -f ${JSON.stringify(path)}`],
      ["renaming", `mv ${JSON.stringify(path)} ${JSON.stringify(`${path}.stolen`)}`],
      ["replacing", `printf corrupt > ${JSON.stringify(`${path}.tmp`)} && mv ${JSON.stringify(`${path}.tmp`)} ${JSON.stringify(path)}`],
    ] as const) {
      const attempt = sandboxed(script);
      assert.notEqual(attempt.status, 0, `${label} ${path} must fail at the filesystem boundary: ${attempt.output}`);
      assert.equal(readFileSync(path, "utf8"), registrationContents[index]);
      rmSync(`${path}.tmp`, { force: true });
    }
  }

  // Reading it still works, and so does every ordinary provider operation the criteria protect.
  const allowed = sandboxed([
    "cat .git",
    "echo edited > tracked.txt",
    "echo new > added.txt",
    "git add tracked.txt added.txt",
    "git commit --quiet -m sandboxed",
    "git checkout --quiet -b agent/s_managed-next",
    "git status --porcelain",
    "git log --oneline -1",
  ].join(" && "));
  assert.equal(allowed.status, 0, `ordinary worktree work must keep working: ${allowed.output}`);
  assert.match(allowed.output, /gitdir:/);
  assert.match(allowed.output, /sandboxed/);
});

test("a real bwrap launch pins a disposable managed worktree root while ordinary Git work succeeds", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const probes = [
    (path: string) => `rmdir -- ${JSON.stringify(path)}`,
    (path: string) => `mv -- ${JSON.stringify(path)} ${JSON.stringify(`${path}.moved`)}`,
    (path: string) => `rm -rf -- ${JSON.stringify(path)}`,
    (path: string) => `cd ${JSON.stringify(dirname(path))} && mv -- ${JSON.stringify(path)} ${JSON.stringify(`${path}.renamed`)}`,
    (path: string) => `python3 -c 'import os,sys; os.rename(sys.argv[1],sys.argv[2])' ${JSON.stringify(path)} ${JSON.stringify(`${path}.python`)}`,
    (path: string) => `find ${JSON.stringify(path)} -maxdepth 0 -exec rm -rf -- {} +`,
  ];
  for (const provider of [
    { driver: "claude-code" as const, directory: ".claude", transcriptDirectory: "projects", credentialFile: ".credentials.json" },
    { driver: "codex-app-server" as const, directory: ".codex", transcriptDirectory: "sessions", credentialFile: "auth.json" },
  ]) for (const probe of probes) {
    const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
    const parent = dirname(worktreePath);
    const requested = join(parent, "s_managed.requested");
    mkdirSync(requested);
    const providerHome = join(home, provider.directory);
    const transcript = join(providerHome, provider.transcriptDirectory, "existing-session.jsonl");
    const credential = join(providerHome, provider.credentialFile);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, "existing provider session\n");
    writeFileSync(credential, "old credential\n");
    const sentinel = join(parent, "fixture-parent-sentinel");
    writeFileSync(sentinel, "keep\n");
    assert.ok(root.startsWith(join(tmpdir(), "wollipog-managed-worktree-sandbox-")));
    assert.equal(realpathSync(worktreePath), worktreePath);
    assert.equal(realpathSync(parent), parent);
    assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
    const link = readFileSync(join(worktreePath, ".git"), "utf8");
    const adminDir = realpathSync(resolve(worktreePath, link.trim().replace(/^gitdir: /u, "")));
    const registrations = [join(adminDir, "gitdir"), join(adminDir, "commondir")];
    const registrationContents = registrations.map((path) => readFileSync(path, "utf8"));
    const isolation = await resolveExecutionIsolation(
      { mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
        driver: provider.driver, dataDir: join(root, "state"),
        env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), ...(provider.driver === "codex-app-server" ? { CODEX_HOME: providerHome } : {}) },
        sessionId: "s_managed", cwd: worktreePath,
        additionalWritableRoots: [requested],
        readOnlyPaths: managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true),
        protectedWorktree: { path: worktreePath,
          gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
          requiredReadOnlyPaths: managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true) },
        preserveProviderHome: true,
      },
    );
    assert.equal(isolation?.backend, "bwrap");
    const sandboxed = (script: string) => run(isolation!.command, buildBwrapArgs(
      { command: "/bin/sh", args: ["-c", script], cwd: worktreePath },
      isolation as Extract<typeof isolation, { backend: "bwrap" }>,
    ), worktreePath);
    for (const relativeCache of [
      ".cache", ".npm", ".cargo/registry", ".cargo/git", ".local/share/pnpm/store", "go/pkg/mod",
    ]) {
      const cache = join(home, relativeCache);
      assert.ok(lstatSync(cache).isDirectory());
      assert.ok(isolation?.backend === "bwrap" && isolation.writableBinds?.some((bind) =>
        bind.source === realpathSync(cache) && bind.target === bind.source));
    }
    assert.equal(isolation?.backend === "bwrap" && isolation.writableBinds?.some((bind) => bind.target === home), false);
    const allowed = sandboxed(`HOME=${JSON.stringify(home)}; export HOME; cat ${JSON.stringify(transcript)} >/dev/null && printf rotated > ${JSON.stringify(`${credential}.tmp`)} && mv ${JSON.stringify(`${credential}.tmp`)} ${JSON.stringify(credential)} && printf edited > tracked.txt && printf new > new.txt && git add tracked.txt new.txt && git -c user.email=runner@example.invalid -c user.name=Runner commit -qm sandboxed && printf 'all:\n\tprintf build > build.txt\n\tmkdir -p $$HOME/.cache/go-build\n\tprintf cached > $$HOME/.cache/go-build/artifact\n' | make -f - && printf redirect > redirect.txt && printf pipeline | cat > pipeline.txt && printf requested > ${JSON.stringify(join(requested, "new.txt"))}`);
    assert.equal(allowed.status, 0, allowed.output);
    assert.equal(readFileSync(join(worktreePath, "build.txt"), "utf8"), "build");
    assert.equal(readFileSync(join(home, ".cache", "go-build", "artifact"), "utf8"), "cached");
    assert.equal(readFileSync(join(requested, "new.txt"), "utf8"), "requested");
    assert.equal(readFileSync(transcript, "utf8"), "existing provider session\n");
    assert.equal(readFileSync(credential, "utf8"), "rotated");
    const attempt = sandboxed(probe(worktreePath));
    assert.notEqual(attempt.status, 0, attempt.output);
    assert.ok(lstatSync(worktreePath).isDirectory(), "the worktree root remains a directory");
    assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
    assert.equal(readFileSync(join(worktreePath, ".git"), "utf8"), link);
    registrations.forEach((path, index) => assert.equal(readFileSync(path, "utf8"), registrationContents[index]));
  }
});

test("an unmanaged worktree keeps a fully writable Git link", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
  const isolation = await resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" },
    { kind: "native" },
    {},
    {
      driver: "claude-code",
      dataDir: join(root, "state"),
      env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_attached",
      cwd: worktreePath,
      additionalWritableRoots: [repoPath],
      // An attached operator worktree contributes no protections, so the resolver is asked for no
      // read-only rules at all and the sandbox must be byte-for-byte what it is today.
    },
  );
  assert.equal(isolation?.backend, "bwrap");
  assert.equal(isolation?.backend === "bwrap" ? isolation.readOnlyBinds : "absent", undefined);
  const args = buildBwrapArgs(
    { command: "/bin/sh", args: ["-c", "printf rewritten > .git"], cwd: worktreePath },
    isolation as Extract<typeof isolation, { backend: "bwrap" }>,
  );
  // The host root is still read-only bound, so assert on the operand rather than on the flag: no
  // argument anywhere in the launch may name this worktree's link file.
  assert.equal(args.includes(join(worktreePath, ".git")), false, args.join(" "));
  const attempt = run(isolation!.command, args, worktreePath);
  assert.equal(attempt.status, 0, `an unmanaged worktree stays writable: ${attempt.output}`);
  assert.equal(readFileSync(join(worktreePath, ".git"), "utf8"), "rewritten");
});

test("a selected requested worktree keeps its root while sibling edits wait for relaunch", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const { root, repoPath, home } = managedWorktreeFixture();
  const boundary = join(root, "worktrees", "s_managed.requested");
  const first = join(boundary, "slot-one");
  const second = join(boundary, "slot-two");
  mkdirSync(boundary);
  const addFirst = run("git", ["worktree", "add", "--quiet", "-b", "agent/requested-one", first, "main"], repoPath);
  assert.equal(addFirst.status, 0, addFirst.output);
  const sentinel = join(root, "requested-parent-sentinel");
  writeFileSync(sentinel, "keep\n");
  assert.ok(root.startsWith(join(tmpdir(), "wollipog-managed-worktree-sandbox-")));
  assert.equal(realpathSync(boundary), boundary);
  assert.equal(realpathSync(first), first);
  assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
  const link = readFileSync(join(first, ".git"), "utf8");
  const adminDir = realpathSync(resolve(first, link.trim().replace(/^gitdir: /u, "")));
  const registrations = [join(adminDir, "gitdir"), join(adminDir, "commondir")];
  const registrationContents = registrations.map((path) => readFileSync(path, "utf8"));
  const isolate = (path: string) => {
    const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath: path, repoPath }], true);
    return resolveExecutionIsolation({ mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
      driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: path, additionalWritableRoots: [boundary],
      readOnlyPaths: requiredReadOnlyPaths,
      protectedWorktree: {
        path,
        gitWritableRoots: managedWorktreeGitWritableRoots(path, [{ worktreePath: path, repoPath }]),
        requiredReadOnlyPaths,
      },
      preserveProviderHome: true,
    });
  };
  const firstIsolation = await isolate(first);
  assert.equal(firstIsolation?.backend, "bwrap");
  // The provider's mount plan is already fixed when the runner creates the next slot. It cannot
  // acquire a new writable bind until selection and relaunch.
  const addSecond = run("git", ["worktree", "add", "--quiet", "-b", "agent/requested-two", second, "main"], repoPath);
  assert.equal(addSecond.status, 0, addSecond.output);
  const sandboxed = (path: string, isolation: NonNullable<typeof firstIsolation>, script: string) => run(
    isolation.command,
    buildBwrapArgs({ command: "/bin/sh", args: ["-c", script], cwd: path },
      isolation as Extract<typeof firstIsolation, { backend: "bwrap" }>),
    path,
  );
  const blocked = sandboxed(first, firstIsolation!, `printf sibling > ${JSON.stringify(join(second, "new.txt"))}`);
  assert.notEqual(blocked.status, 0, blocked.output);
  assert.match(blocked.output, /Read-only file system/);
  for (const script of [
    `mv -- ${JSON.stringify(first)} ${JSON.stringify(`${first}.moved`)}`,
    `rm -rf -- ${JSON.stringify(first)}`,
  ]) {
    const attempted = sandboxed(first, firstIsolation!, script);
    assert.notEqual(attempted.status, 0, attempted.output);
    assert.ok(lstatSync(first).isDirectory());
    assert.equal(readFileSync(join(first, ".git"), "utf8"), link);
    registrations.forEach((path, index) => assert.equal(readFileSync(path, "utf8"), registrationContents[index]));
    assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
  }
  const secondIsolation = await isolate(second);
  assert.equal(secondIsolation?.backend, "bwrap");
  const writable = sandboxed(second, secondIsolation!, "printf after-relaunch > new.txt && git add new.txt && " +
    "git -c user.email=runner@example.invalid -c user.name=Runner commit -qm after-relaunch");
  assert.equal(writable.status, 0, writable.output);
  assert.equal(readFileSync(join(second, "new.txt"), "utf8"), "after-relaunch");
});

test("an ACP managed launch fails closed when its credential and transcript root is unknown", async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
  const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
  await assert.rejects(resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" }, { kind: "native" }, {
      platform: "linux", uid: () => 1000,
      resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path", launch: { command: "/usr/bin/bwrap", args: [] } }),
    }, {
      driver: "acp", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: worktreePath,
      readOnlyPaths: requiredReadOnlyPaths,
      protectedWorktree: {
        path: worktreePath,
        gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
        requiredReadOnlyPaths,
      },
      preserveProviderHome: true,
    },
  ), /provider state cannot be preserved/);
});

test("symlinked worktree paths and uncommon Git layouts fail closed instead of widening mounts", async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
  const sentinel = join(root, "fixture-sentinel");
  writeFileSync(sentinel, "keep\n");
  assert.ok(root.startsWith(join(tmpdir(), "wollipog-managed-worktree-sandbox-")));
  assert.equal(realpathSync(worktreePath), worktreePath);
  assert.equal(readFileSync(sentinel, "utf8"), "keep\n");

  const aliasParent = join(root, "worktrees-alias");
  symlinkSync(dirname(worktreePath), aliasParent);
  const aliasWorktree = join(aliasParent, "s_managed");
  await assert.rejects(resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" }, { kind: "native" }, {
      platform: "linux", uid: () => 1000,
      resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path", launch: { command: "/usr/bin/bwrap", args: [] } }),
    }, {
      driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: aliasWorktree,
      protectedWorktree: { path: aliasWorktree, gitWritableRoots: [], requiredReadOnlyPaths: [] },
    },
  ), /canonical existing child/);

  const secondWorktree = join(root, "worktrees", "s_second");
  const add = run("git", ["worktree", "add", "--quiet", "-b", "agent/s_second", secondWorktree, "main"], repoPath);
  assert.equal(add.status, 0, add.output);
  assert.deepEqual(managedWorktreeGitWritableRoots(secondWorktree, [{
    worktreePath: secondWorktree, repoPath: worktreePath,
  }]), [], "a linked Project Location cannot supply canonical Git roots");

  const logs = join(repoPath, ".git", "logs");
  assert.ok(realpathSync(logs).startsWith(join(root, "repo", ".git")));
  assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
  rmSync(logs, { recursive: true });
  assert.deepEqual(managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]), [],
    "missing Git logs must not widen the writable Git mount set");
  assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
});

test("cache roots cannot alias the managed parent, child, or Git administration", async () => {
  for (const targetOf of [
    (worktreePath: string, _adminDir: string) => dirname(worktreePath),
    (worktreePath: string, _adminDir: string) => worktreePath,
    (_worktreePath: string, adminDir: string) => adminDir,
  ]) {
    const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
    const sentinel = join(root, "cache-alias-sentinel");
    writeFileSync(sentinel, "keep\n");
    assert.ok(root.startsWith(join(tmpdir(), "wollipog-managed-worktree-sandbox-")));
    assert.equal(realpathSync(worktreePath), worktreePath);
    assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
    const link = readFileSync(join(worktreePath, ".git"), "utf8");
    const adminDir = realpathSync(resolve(worktreePath, link.trim().replace(/^gitdir: /u, "")));
    const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
    symlinkSync(targetOf(worktreePath, adminDir), join(home, ".cache"));
    await assert.rejects(resolveExecutionIsolation(
      { mode: "bwrap", network: "inherit" }, { kind: "native" }, {
        platform: "linux", uid: () => 1000,
        resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path", launch: { command: "/usr/bin/bwrap", args: [] } }),
      }, {
        driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
        sessionId: "s_managed", cwd: worktreePath,
        readOnlyPaths: requiredReadOnlyPaths,
        protectedWorktree: {
          path: worktreePath,
          gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
          requiredReadOnlyPaths,
        },
        preserveProviderHome: true,
      },
    ), /cache directory writable mount overlaps protected worktree roots or Git administration/);
    assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
    assert.equal(readFileSync(join(worktreePath, ".git"), "utf8"), link);
  }
});

test("a provider transcript alias cannot reopen common Git administration or install a host hook", async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
  const providerHome = join(home, ".claude");
  const commonGit = realpathSync(join(repoPath, ".git"));
  const hook = join(commonGit, "hooks", "post-checkout");
  mkdirSync(providerHome);
  symlinkSync(commonGit, join(providerHome, "projects"));
  const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
  await assert.rejects(resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
      driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: worktreePath, readOnlyPaths: requiredReadOnlyPaths,
      protectedWorktree: {
        path: worktreePath,
        gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
        requiredReadOnlyPaths,
      },
      preserveProviderHome: true,
    },
  ), /writable.*Git administration/);
  assert.equal(lstatSync(join(providerHome, "projects")).isSymbolicLink(), true);
  assert.equal(lstatSync(join(commonGit, "hooks")).isDirectory(), true);
  assert.equal(existsSync(hook), false);
});

test("a missing worktree config cannot install a hook for a later host Git operation", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
  assert.equal(run("git", ["config", "core.repositoryformatversion", "1"], repoPath).status, 0);
  assert.equal(run("git", ["config", "extensions.worktreeConfig", "true"], repoPath).status, 0);
  const link = readFileSync(join(worktreePath, ".git"), "utf8");
  const adminDir = realpathSync(resolve(worktreePath, link.trim().replace(/^gitdir: /u, "")));
  const worktreeConfig = join(adminDir, "config.worktree");
  assert.equal(existsSync(worktreeConfig), false);
  const marker = join(root, "host-hook-marker");
  const hooks = join(worktreePath, "provider-hooks");
  mkdirSync(hooks);
  const hook = join(hooks, "post-checkout");
  writeFileSync(hook, `#!/bin/sh\nprintf escaped > ${JSON.stringify(marker)}\n`);
  chmodSync(hook, 0o755);
  const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
  const isolation = await resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
      driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: worktreePath, readOnlyPaths: requiredReadOnlyPaths,
      protectedWorktree: {
        path: worktreePath,
        gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
        requiredReadOnlyPaths,
      },
      preserveProviderHome: true,
    },
  );
  assert.equal(isolation?.backend, "bwrap");
  const script = `printf '[core]\\n\\thooksPath = ${hooks}\\n' > ${JSON.stringify(worktreeConfig)}`;
  const attempted = run(isolation!.command, buildBwrapArgs({ command: "/bin/sh", args: ["-c", script], cwd: worktreePath },
    isolation as Extract<typeof isolation, { backend: "bwrap" }>), worktreePath);
  const hostCheckout = run("git", ["checkout", "--quiet", "-b", "agent/host-checkout"], worktreePath);
  assert.equal(hostCheckout.status, 0, hostCheckout.output);
  assert.equal(existsSync(marker), false, "host Git must not execute a provider-selected hook");
  assert.notEqual(attempted.status, 0, "the provider must not create config.worktree through its Git admin bind");
});

test("a symlinked worktree config fails closed before constructing a writable Git mount", async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
  const link = readFileSync(join(worktreePath, ".git"), "utf8");
  const adminDir = realpathSync(resolve(worktreePath, link.trim().replace(/^gitdir: /u, "")));
  symlinkSync(join(repoPath, ".git", "config"), join(adminDir, "config.worktree"));
  const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
  assert.equal(requiredReadOnlyPaths.includes(join(adminDir, "config.worktree")), false);
  await assert.rejects(resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
      driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: worktreePath, readOnlyPaths: requiredReadOnlyPaths,
      protectedWorktree: {
        path: worktreePath,
        gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
        requiredReadOnlyPaths,
      },
      preserveProviderHome: true,
    },
  ), /config cannot be protected/);
});

test("every managed writable mount rejects aliases into Git administration or the selected worktree", async () => {
  for (const role of ["credentials", "cache", "requested", "provider state", "requested child"] as const) {
    const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
    const commonGit = realpathSync(join(repoPath, ".git"));
    const providerHome = join(home, ".claude");
    const requested = join(root, "worktrees", "s_managed.requested");
    const dataDir = join(root, "state-alias");
    if (role === "credentials") symlinkSync(commonGit, providerHome);
    if (role === "cache") symlinkSync(commonGit, join(home, ".cache"));
    if (role === "requested" || role === "requested child") {
      symlinkSync(role === "requested" ? commonGit : worktreePath, requested);
    }
    if (role === "provider state") symlinkSync(commonGit, dataDir);
    const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
    await assert.rejects(resolveExecutionIsolation(
      { mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
        driver: "claude-code", dataDir, env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
        sessionId: "s_managed", cwd: worktreePath, readOnlyPaths: requiredReadOnlyPaths,
        additionalWritableRoots: role.startsWith("requested") ? [requested] : [],
        protectedWorktree: {
          path: worktreePath,
          gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
          requiredReadOnlyPaths,
        },
        preserveProviderHome: role !== "provider state",
      },
    ), /writable mount overlaps protected worktree roots or Git administration/, role);
    assert.equal(existsSync(join(commonGit, "hooks", "post-checkout")), false, role);
    assert.equal(existsSync(join(commonGit, "provider-state")), false, role);
    assert.ok(lstatSync(worktreePath).isDirectory(), role);
  }
});

test("a cache symlink to a separate disk remains writable without widening Git access", async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
  const externalCache = join(root, "external-cache");
  mkdirSync(externalCache);
  symlinkSync(externalCache, join(home, ".cache"));
  const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
  const isolation = await resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
      driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: worktreePath, readOnlyPaths: requiredReadOnlyPaths,
      protectedWorktree: {
        path: worktreePath,
        gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
        requiredReadOnlyPaths,
      },
      preserveProviderHome: true,
    },
  );
  assert.equal(isolation?.backend, "bwrap");
  assert.ok(isolation?.backend === "bwrap" && isolation.writableBinds?.some((bind) =>
    bind.source === externalCache && bind.target === externalCache));
  assert.equal(isolation?.backend === "bwrap" && isolation.writableBinds?.some((bind) =>
    bind.target === realpathSync(join(repoPath, ".git"))), false);
});

function gitAdminDirectory(worktreePath: string): string {
  const link = readFileSync(join(worktreePath, ".git"), "utf8");
  return realpathSync(resolve(worktreePath, link.trim().replace(/^gitdir: /u, "")));
}

const COMMITTER = "git -c user.email=runner@example.invalid -c user.name=Runner";

/** Outside the masked /tmp; see managedWorktreeFixture. */
const UNMASKED_FIXTURE_BASE = join(homedir(), ".cache", "wollipog-bwrap-fixtures");

test("every managed worktree the session owns stays usable while another session's stays read-only (#3316)", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture(UNMASKED_FIXTURE_BASE);
  const boundary = join(root, "worktrees", "s_managed.requested");
  const slot = join(boundary, "slot");
  const other = join(root, "worktrees", "s_other");
  mkdirSync(boundary);
  for (const [branch, path] of [["agent/requested", slot], ["agent/s_other", other]] as const) {
    const added = run("git", ["worktree", "add", "--quiet", "-b", branch, path, "main"], repoPath);
    assert.equal(added.status, 0, added.output);
  }
  writeFileSync(join(repoPath, "upstream.txt"), "upstream\n");
  assert.equal(run("git", ["add", "upstream.txt"], repoPath).status, 0);
  assert.equal(run("git", ["commit", "--quiet", "-m", "upstream"], repoPath).status, 0);
  const ownedAdmin = gitAdminDirectory(worktreePath);
  const otherAdmin = gitAdminDirectory(other);
  const otherHead = readFileSync(join(otherAdmin, "HEAD"), "utf8");
  const ownedLink = readFileSync(join(worktreePath, ".git"), "utf8");
  const ownedGitdir = readFileSync(join(ownedAdmin, "gitdir"), "utf8");
  const protections = [{ worktreePath: slot, repoPath }, { worktreePath, repoPath }];
  const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths(protections, true);
  const isolation = await resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
      driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: slot, additionalWritableRoots: [boundary],
      readOnlyPaths: requiredReadOnlyPaths,
      protectedWorktree: {
        path: slot,
        gitWritableRoots: managedWorktreeGitWritableRoots(slot, [{ worktreePath: slot, repoPath }]),
        requiredReadOnlyPaths,
        ownedWorktrees: [{ path: worktreePath, gitAdmin: ownedAdmin }],
      },
      preserveProviderHome: true,
    },
  );
  assert.equal(isolation?.backend, "bwrap");
  assert.ok(isolation?.backend === "bwrap" && isolation.protectedWorktree?.gitWritableRoots.includes(ownedAdmin));
  assert.ok(isolation?.backend === "bwrap" && isolation.readOnlyBinds?.includes(join(ownedAdmin, "config.worktree")));
  const sandboxed = (script: string) => run(isolation!.command, buildBwrapArgs(
    { command: "/bin/sh", args: ["-c", script], cwd: slot },
    isolation as Extract<typeof isolation, { backend: "bwrap" }>,
  ), slot);

  const work = sandboxed([
    "set -e",
    `cd ${JSON.stringify(worktreePath)}`,
    "git merge --ff-only --quiet main",
    "printf owned > owned.txt",
    "git add owned.txt",
    `${COMMITTER} commit --quiet -m owned`,
    `cd ${JSON.stringify(slot)}`,
    "printf selected > selected.txt",
    "git add selected.txt",
    `${COMMITTER} commit --quiet -m selected`,
  ].join("\n"));
  assert.equal(work.status, 0, work.output);
  assert.equal(run("git", ["log", "--format=%s", "-3"], worktreePath).output.trim(), "owned\nupstream\nbase");
  assert.equal(run("git", ["log", "--format=%s", "-1"], slot).output.trim(), "selected");

  for (const script of [
    `printf x > ${JSON.stringify(join(other, "new.txt"))}`,
    `printf x >> ${JSON.stringify(join(otherAdmin, "HEAD"))}`,
    `cd ${JSON.stringify(other)} && ${COMMITTER} commit --allow-empty -qm escape`,
    `printf x > ${JSON.stringify(join(worktreePath, ".git"))}`,
    `printf x > ${JSON.stringify(join(ownedAdmin, "gitdir"))}`,
    `printf '[core]\\n\\thooksPath = /tmp\\n' > ${JSON.stringify(join(ownedAdmin, "config.worktree"))}`,
    `mv ${JSON.stringify(worktreePath)} ${JSON.stringify(`${worktreePath}.moved`)}`,
  ]) {
    const attempted = sandboxed(script);
    assert.notEqual(attempted.status, 0, `${script}: ${attempted.output}`);
  }
  assert.equal(existsSync(join(other, "new.txt")), false);
  assert.equal(readFileSync(join(otherAdmin, "HEAD"), "utf8"), otherHead);
  assert.equal(readFileSync(join(worktreePath, ".git"), "utf8"), ownedLink);
  assert.equal(readFileSync(join(ownedAdmin, "gitdir"), "utf8"), ownedGitdir);
  assert.equal(readFileSync(join(ownedAdmin, "config.worktree"), "utf8"), "");
  assert.ok(lstatSync(worktreePath).isDirectory());
});

test("a conflict in a real sandbox commits cleanly while rerere's shared cache stays read-only", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture(UNMASKED_FIXTURE_BASE);
  const common = join(repoPath, ".git");
  const setup = (args: string[], cwd = repoPath) => {
    const result = run("git", args, cwd);
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.output}`);
  };
  setup(["config", "rerere.enabled", "true"]);
  const recorded = join(common, "rr-cache", "0".repeat(40));
  mkdirSync(recorded, { recursive: true });
  writeFileSync(join(recorded, "postimage"), "recorded\n");
  writeFileSync(join(repoPath, "tracked.txt"), "main\n");
  setup(["commit", "--quiet", "-am", "main"]);
  setup(["pack-refs", "--all"]);
  const packedRefs = readFileSync(join(common, "packed-refs"), "utf8");
  const config = readFileSync(join(common, "config"), "utf8");
  const readOnlyPaths = managedWorktreeReadOnlyPaths([{ worktreePath, repoPath }], true);
  const isolation = await resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
      driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: worktreePath, readOnlyPaths,
      protectedWorktree: { path: worktreePath,
        gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
        requiredReadOnlyPaths: readOnlyPaths },
      preserveProviderHome: true,
    },
  );
  assert.equal(isolation?.backend, "bwrap");
  // Through the launcher a provider uses, so the environment it gives the provider is the one tested.
  const sandboxed = async (script: string) => {
    const child = spawnAgent({
      command: "/bin/sh", args: ["-c", script], cwd: worktreePath, context: { kind: "native" },
      env: { GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'" },
      isolation: isolation as Extract<typeof isolation, { backend: "bwrap" }>, trackDescendants: false,
    });
    child.stdin.end();
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    });
    return { status, output };
  };
  const admin = gitAdminDirectory(worktreePath);

  const configured = await sandboxed("git config --type=bool --get rerere.enabled; git config --type=bool --get core.fsmonitor");
  assert.equal(configured.output.trim(), "false\nfalse", "rerere off, and the launch's own setting kept");
  const work = await sandboxed([
    "set -e",
    "printf feature > tracked.txt",
    `${COMMITTER} commit --quiet -am feature`,
    `if ${COMMITTER} merge --no-edit main; then echo expected-a-conflict; exit 9; fi`,
    "printf resolved > tracked.txt",
    "git add tracked.txt",
    `${COMMITTER} commit --no-edit`,
    "printf later > tracked.txt",
    `${COMMITTER} commit --quiet -am later`,
  ].join("\n"));
  assert.equal(work.status, 0, work.output);
  assert.deepEqual(run("git", ["log", "--format=%s", "-2"], worktreePath).output.trim().split("\n"),
    ["later", "Merge branch 'main' into agent/s_managed"]);
  assert.equal(existsSync(join(admin, "MERGE_RR.lock")), false);

  // Everything that would have made rerere work by widening the boundary stays closed.
  for (const script of [
    `printf x > ${JSON.stringify(join(common, "rr-cache", "planted"))}`,
    `printf x > ${JSON.stringify(join(recorded, "postimage"))}`,
    `printf x >> ${JSON.stringify(join(common, "config"))}`,
    `printf x >> ${JSON.stringify(join(common, "packed-refs"))}`,
    `printf x > ${JSON.stringify(join(common, "packed-refs.lock"))}`,
    `printf x >> ${JSON.stringify(join(admin, "config.worktree"))}`,
  ]) {
    const attempted = await sandboxed(script);
    assert.notEqual(attempted.status, 0, `${script}: ${attempted.output}`);
  }
  assert.deepEqual(readdirSync(join(common, "rr-cache")), ["0".repeat(40)]);
  assert.equal(readFileSync(join(recorded, "postimage"), "utf8"), "recorded\n");
  assert.equal(readFileSync(join(common, "config"), "utf8"), config);
  assert.equal(readFileSync(join(common, "packed-refs"), "utf8"), packedRefs);
  assert.equal(existsSync(join(common, "packed-refs.lock")), false);
});

test("another owned worktree cannot widen the selected worktree's boundary", async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture();
  const second = join(root, "worktrees", "s_managed.requested", "slot");
  mkdirSync(dirname(second));
  assert.equal(run("git", ["worktree", "add", "--quiet", "-b", "agent/slot", second, "main"], repoPath).status, 0);
  const common = realpathSync(join(repoPath, ".git"));
  const selectedAdmin = gitAdminDirectory(worktreePath);
  const secondAdmin = gitAdminDirectory(second);
  const other = join(root, "worktrees", "s_other");
  assert.equal(run("git", ["worktree", "add", "--quiet", "-b", "agent/s_other", other, "main"], repoPath).status, 0);
  const otherAdmin = gitAdminDirectory(other);
  const nested = join(worktreePath, "nested");
  mkdirSync(nested);
  const launch = (ownedWorktrees: Array<{ path: string; gitAdmin: string }>) => {
    const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths([
      { worktreePath, repoPath }, { worktreePath: second, repoPath },
    ], true);
    return resolveExecutionIsolation({ mode: "bwrap", network: "inherit" }, { kind: "native" }, {
      platform: "linux", uid: () => 1000,
      resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path", launch: { command: "/usr/bin/bwrap", args: [] } }),
    }, {
      driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: worktreePath, readOnlyPaths: requiredReadOnlyPaths,
      protectedWorktree: {
        path: worktreePath,
        gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, [{ worktreePath, repoPath }]),
        requiredReadOnlyPaths,
        ownedWorktrees,
      },
    });
  };
  const rejected: Array<[string, { path: string; gitAdmin: string }]> = [
    ["inside the selected worktree", { path: nested, gitAdmin: secondAdmin }],
    ["the selected admin directory", { path: second, gitAdmin: selectedAdmin }],
    ["an admin directory outside worktrees", { path: second, gitAdmin: join(common, "refs") }],
    ["the common Git directory", { path: common, gitAdmin: secondAdmin }],
    ["the worktree parent", { path: dirname(worktreePath), gitAdmin: secondAdmin }],
    ["a missing worktree", { path: join(root, "worktrees", "missing"), gitAdmin: secondAdmin }],
    ["another worktree's admin directory", { path: second, gitAdmin: otherAdmin }],
  ];
  for (const [label, owned] of rejected) {
    await assert.rejects(launch([owned]), /cannot be bound without widening its boundary/, label);
  }
  await assert.rejects(launch([{ path: second, gitAdmin: secondAdmin }, { path: second, gitAdmin: secondAdmin }]),
    /cannot be bound without widening its boundary/, "a duplicate");
  assert.equal(existsSync(join(root, "worktrees", "missing")), false);

  const isolation = await launch([{ path: second, gitAdmin: secondAdmin }]);
  assert.equal(isolation?.backend, "bwrap");
  if (isolation?.backend !== "bwrap") return;
  assert.ok(isolation.writableBinds?.some((bind) => bind.source === second && bind.target === second));
  assert.equal(isolation.protectedWorktree?.gitWritableRoots.at(-1), secondAdmin);
  for (const path of [join(second, ".git"), join(secondAdmin, "gitdir"), join(secondAdmin, "config.worktree")]) {
    assert.ok(isolation.readOnlyBinds?.includes(path), path);
  }
  assert.equal(readFileSync(join(secondAdmin, "config.worktree"), "utf8"), "");
});

/** Every per-worktree leftover the sandbox could not delete, with the value it holds. */
function sequencerLeftovers(adminDir: string): Array<{ ref: string; oldOid: string }> {
  return SEQUENCER_LEFTOVER_REFS.filter((ref) => existsSync(join(adminDir, ref)))
    .map((ref) => ({ ref, oldOid: readFileSync(join(adminDir, ref), "utf8").trim() }));
}

test("refs an isolated session cannot delete itself are deleted by the runner, and fsck stays clean (#3316)", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const { root, repoPath, worktreePath, home } = managedWorktreeFixture(UNMASKED_FIXTURE_BASE);
  const host = (args: string[], cwd = repoPath) => {
    const result = run("git", ["-c", "user.email=runner@example.invalid", "-c", "user.name=Runner", ...args], cwd);
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.output}`);
    return result.output.trim();
  };
  const other = join(root, "worktrees", "s_other");
  host(["worktree", "add", "--quiet", "-b", "agent/s_other", other, "main"]);
  host(["remote", "add", "origin", "https://example.invalid/repo.git"]);
  const base = host(["rev-parse", "main"]);
  host(["branch", "agent/s_managed-old", "main"]);
  host(["update-ref", "refs/remotes/origin/agent/s_managed", base]);
  host(["update-ref", "refs/remotes/origin/agent/s_other", base]);
  host(["pack-refs", "--all"]);
  // An upstream commit to rebase onto, and one that conflicts with the session's own edit.
  writeFileSync(join(repoPath, "upstream.txt"), "upstream\n");
  host(["add", "upstream.txt"]);
  host(["commit", "--quiet", "-m", "upstream"]);
  writeFileSync(join(repoPath, "tracked.txt"), "main edit\n");
  host(["commit", "--quiet", "-am", "conflicting"]);
  const conflicting = host(["rev-parse", "main"]);
  host(["reset", "--quiet", "--hard", "HEAD~1"]);
  const upstream = host(["rev-parse", "main"]);

  const common = realpathSync(join(repoPath, ".git"));
  const admin = gitAdminDirectory(worktreePath);
  const otherAdmin = gitAdminDirectory(other);
  mkdirSync(join(common, "hooks"), { recursive: true });
  const fingerprint = () => JSON.stringify({
    config: readFileSync(join(common, "config"), "utf8"),
    hooks: readdirSync(join(common, "hooks")).sort(),
    otherHead: readFileSync(join(otherAdmin, "HEAD"), "utf8"),
    otherRefs: host(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/agent/s_other", "refs/remotes/origin/agent/s_other"]),
  });
  const before = fingerprint();
  const protections = [{ worktreePath, repoPath }];
  const requiredReadOnlyPaths = managedWorktreeReadOnlyPaths(protections, true);
  const isolation = await resolveExecutionIsolation(
    { mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
      driver: "claude-code", dataDir: join(root, "state"), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sessionId: "s_managed", cwd: worktreePath, readOnlyPaths: requiredReadOnlyPaths,
      protectedWorktree: {
        path: worktreePath,
        gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, protections),
        requiredReadOnlyPaths,
      },
      preserveProviderHome: true,
    },
  );
  assert.equal(isolation?.backend, "bwrap");
  const sandboxed = (script: string) => run(isolation!.command, buildBwrapArgs(
    { command: "/bin/sh", args: ["-c", script], cwd: worktreePath },
    isolation as Extract<typeof isolation, { backend: "bwrap" }>,
  ), worktreePath);
  const layout = managedWorktreeGitLayout(worktreePath, repoPath);
  assert.deepEqual(layout, { commonGitDir: common, worktreeGitDir: admin });
  const scope = {
    worktreePath, worktreeGitDir: admin, commonGitDir: common,
    ownedBranches: ["agent/s_managed", "agent/s_managed-old"],
  };
  // Exactly as the runner deletes them on Linux: its own Git in its own confined mount view.
  const confined = await confinedGitRunner(scope, (await findBubblewrap())!);
  const runnerDeletes = (requests: Parameters<typeof deleteOwnedWorktreeRefs>[1]) =>
    deleteOwnedWorktreeRefs(scope, requests, confined);

  // The reason the runner has to do it: inside the sandbox every ref deletion needs the lock.
  const ownDeletion = sandboxed(`git update-ref -d refs/heads/agent/s_managed-old ${base}`);
  assert.notEqual(ownDeletion.status, 0, ownDeletion.output);
  assert.match(ownDeletion.output, /packed-refs\.lock/u);

  // A rebase rewrites the branch; whatever it could not clean up, the runner deletes.
  const rebase = sandboxed(`printf own > own.txt && git add own.txt && ${COMMITTER} commit -qm own && ${COMMITTER} rebase main`);
  assert.equal(rebase.status, 0, rebase.output);
  assert.match(rebase.output, /packed-refs\.lock/u, "the documented deviation: Git prints the lock error first");
  assert.equal(host(["log", "--format=%s", "-3"], worktreePath), "own\nupstream\nbase");
  await runnerDeletes(sequencerLeftovers(admin));
  assert.deepEqual(sequencerLeftovers(admin), []);
  assert.doesNotMatch(host(["status"], worktreePath), /cherry-pick|rebase/iu);

  // The session's own loose branch and its packed remote-tracking ref.
  const deleted = await runnerDeletes([
    { ref: "refs/heads/agent/s_managed-old", oldOid: base },
    { ref: "refs/remotes/origin/agent/s_managed", oldOid: base },
  ]);
  assert.deepEqual(deleted, {
    deleted: ["refs/heads/agent/s_managed-old", "refs/remotes/origin/agent/s_managed"],
    deletedRefs: [{ ref: "refs/heads/agent/s_managed-old", oldOid: base }, { ref: "refs/remotes/origin/agent/s_managed", oldOid: base }],
    absent: [],
  });
  assert.equal(host(["for-each-ref", "--format=%(refname)", "refs/heads/agent/s_managed-old", "refs/remotes/origin/agent/s_managed"]), "");

  // A conflicted cherry-pick, quit inside the sandbox, leaves CHERRY_PICK_HEAD for the runner.
  const pick = sandboxed(`printf 'own edit\\n' > tracked.txt && ${COMMITTER} commit -qam edit && ${COMMITTER} cherry-pick ${conflicting}; ${COMMITTER} cherry-pick --quit`);
  assert.match(pick.output, /packed-refs\.lock/u);
  const leftovers = sequencerLeftovers(admin);
  assert.ok(leftovers.some((entry) => entry.ref === "CHERRY_PICK_HEAD"), JSON.stringify(leftovers));
  assert.equal(existsSync(join(admin, "sequencer")), false);
  assert.deepEqual((await runnerDeletes(leftovers)).deleted, leftovers.map((entry) => entry.ref));
  assert.deepEqual(sequencerLeftovers(admin), []);
  assert.doesNotMatch(host(["status"], worktreePath), /cherry-pick/iu);
  const reset = sandboxed("git reset --quiet --hard HEAD");
  assert.equal(reset.status, 0, reset.output);

  // Nothing outside the session's own refs moved, and the repository is still consistent.
  assert.equal(host(["rev-parse", "main"]), upstream);
  assert.equal(fingerprint(), before);
  host(["fsck", "--no-progress", "--strict"]);
});

test("a ref directory swapped for a symlink cannot make the runner's confined Git delete elsewhere (#3316)", {
  skip: bubblewrapUsable() ? false : "bubblewrap cannot create a user namespace on this host",
}, async () => {
  const { root, repoPath, worktreePath } = managedWorktreeFixture(UNMASKED_FIXTURE_BASE);
  const other = join(root, "worktrees", "s_other");
  assert.equal(run("git", ["worktree", "add", "--quiet", "-b", "agent/s_other", other, "main"], repoPath).status, 0);
  const common = realpathSync(join(repoPath, ".git"));
  const admin = gitAdminDirectory(worktreePath);
  const otherAdmin = gitAdminDirectory(other);
  const oid = run("git", ["rev-parse", "main"], repoPath).output.trim();
  // Ref-shaped victims: another checkout's branch outside this repository, and another session's
  // admin file. Each holds exactly the object id the request expects, as Git's own check needs.
  const outside = join(root, "elsewhere", "refs", "heads");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "victim"), `${oid}\n`);
  writeFileSync(join(otherAdmin, "ORIG_HEAD"), `${oid}\n`);
  // The state a session reaches by swapping the directory after the runner's own path checks.
  symlinkSync(outside, join(common, "refs", "heads", "swapped"));
  symlinkSync(otherAdmin, join(common, "refs", "heads", "foreign"));
  const confined = await confinedGitRunner(
    { worktreePath, worktreeGitDir: admin, commonGitDir: common, ownedBranches: [] }, (await findBubblewrap())!);
  const env = {
    PATH: process.env.PATH, GIT_DIR: admin, GIT_COMMON_DIR: common,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const ref of ["refs/heads/swapped/victim", "refs/heads/foreign/ORIG_HEAD"]) {
    const result = await confined(["-c", "core.hooksPath=/dev/null", "update-ref", "--no-deref", "-d", ref, oid], { env });
    assert.notEqual(result.code, 0, ref);
  }
  assert.equal(readFileSync(join(outside, "victim"), "utf8"), `${oid}\n`);
  assert.equal(readFileSync(join(otherAdmin, "ORIG_HEAD"), "utf8"), `${oid}\n`);
  // The same deletion by unconfined host Git follows the symlink: this is what confinement stops.
  const unconfined = run("git", ["--git-dir", admin, "update-ref", "--no-deref", "-d", "refs/heads/swapped/victim", oid], worktreePath);
  assert.equal(unconfined.status, 0, unconfined.output);
  assert.equal(existsSync(join(outside, "victim")), false);
});
