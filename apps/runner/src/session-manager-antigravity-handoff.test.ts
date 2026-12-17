/** Google Antigravity keeps a conversation in the folder it was created in, whatever folder a resume
 * names. A launch that would resume it in another folder (a worktree switch, or a relaunch after
 * one: parking, a runner restart, a retry) therefore starts a fresh conversation there, seeded once
 * with the conversation so far. An explicit Restart never resumes an ACP conversation, so it is a
 * new conversation by design and is not covered here. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverCallbacks, DriverOptions } from "./drivers/driver.js";
import type { AcpMcpServerConfig } from "@wollipog/protocol";
import { resolveAcpSessionContext } from "./acp-session-context.js";
import { resolveExecutionIsolation } from "./execution-isolation.js";
import { SessionManager, type AcpContextResolver } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";

async function launchWith(conversationCwd: "elsewhere" | "here" | "unknown", profile: "antigravity" | "none" = "antigravity",
  behavior: { failFresh?: boolean; captureDuringNewSession?: boolean; failMarkerClear?: "always" | "once";
    campaignConfig?: SessionMeta["config"]; fullControlChild?: boolean;
    /** The runner's boundary resolver for the launch and for later broker calls. */
    isolation?: typeof resolveExecutionIsolation;
    acpContext?: { resolve: AcpContextResolver; recorded: SessionMeta["acpSessionContext"]; overrides?: SessionMeta["acpSessionOverrides"] } } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-antigravity-handoff-")));
  const repoPath = join(root, "repo");
  execFileSync("git", ["init", "-q", repoPath]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repoPath, "commit", "-q", "--allow-empty", "-m", "base"]);
  const elsewhere = join(root, "primary-checkout");
  mkdirSync(elsewhere);
  const store = new SessionStore(join(root, "sessions"));
  const meta: SessionMeta = {
    sessionId: "s1", agentId: "google-antigravity", workspaceId: "repo", repoPath, worktreePath: null,
    driver: "acp", command: "agy", args: ["acp"], env: {}, context: { kind: "native" },
    agentSessionId: "conv-a", status: "idle", title: "s1", config: behavior.campaignConfig ?? {}, tokensIn: 0, tokensOut: 0,
    costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
    acpCapabilities: { sessionResume: true, loadSession: false } as never,
    ...(behavior.campaignConfig ? { campaignBudgetDispatch: { rootSessionId: "root", generation: "generation" } } : {}),
    ...(conversationCwd === "elsewhere" ? { providerConversationCwd: elsewhere }
      : conversationCwd === "here" ? { providerConversationCwd: repoPath } : {}),
  };
  if (behavior.fullControlChild) {
    // Full Control launches only in its generated managed worktree, beside a configured "wollipog" server.
    const worktreePath = join(root, "worktree");
    execFileSync("git", ["-C", repoPath, "worktree", "add", "-q", "-b", "agent/s1", worktreePath]);
    const baseCommit = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    Object.assign(meta, {
      antigravityFullControlChild: true, worktreePath, worktreeBranch: "agent/s1", providerConversationCwd: worktreePath,
      worktrees: [{ id: "generated", path: worktreePath, branch: "agent/s1", source: "created", baseCommit }],
      acpSessionContext: { mcpServers: [{ type: "stdio", name: "wollipog", command: "configured-wollipog" }] },
    } satisfies Partial<SessionMeta>);
  }
  if (behavior.acpContext) {
    Object.assign(meta, {
      acpSessionContext: behavior.acpContext.recorded,
      acpSessionOverrides: behavior.acpContext.overrides,
    } satisfies Partial<SessionMeta>);
  }
  store.create(meta);
  store.appendEvent("s1", { kind: "user_message", text: "Remember the code word HERON-42." });
  store.appendEvent("s1", { kind: "agent_message", text: "Noted" });
  store.appendEvent("s1", { kind: "agent_message", text: ", HERON-42.", final: false });
  store.appendEvent("s1", { kind: "agent_response_completed" });
  store.appendEvent("s1", { kind: "agent_message", text: "a subagent's note", parentToolUseId: "tool-1" });
  const launched: DriverOptions[] = [];
  const callbacks: DriverCallbacks[] = [];
  const patches: Array<Partial<SessionMeta>> = [];
  const patchMeta = store.patchMeta.bind(store);
  let clearFailures = 0;
  store.patchMeta = ((id: string, patch: Partial<SessionMeta>) => {
    patches.push(patch);
    // A store that rejects clearing an existing handoff marker while other writes still work.
    const clearing = Object.prototype.hasOwnProperty.call(patch, "pendingConversationHandoffFrom") &&
      patch.pendingConversationHandoffFrom === undefined && store.readMeta(id)?.pendingConversationHandoffFrom !== undefined;
    if (clearing && (behavior.failMarkerClear === "always" || (behavior.failMarkerClear === "once" && clearFailures === 0))) {
      clearFailures += 1;
      throw new Error("EIO: metadata write failed");
    }
    return patchMeta(id, patch);
  }) as typeof store.patchMeta;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let internals: any;
  const captured: Array<SessionMeta | null> = [];
  const factory = (_driver: unknown, options: DriverOptions, cb: DriverCallbacks) => {
    launched.push(options);
    callbacks.push(cb);
    return {
      pid: 1,
      initialize: async () => {
        // A failure before the fresh conversation exists, so before its id is captured.
        if (behavior.failFresh && !options.resumeId) throw new Error("agy did not start");
      },
      newSession: async () => {
        // Another path (a worktree selection) captures the id while agy still restores its config.
        if (behavior.captureDuringNewSession && !options.resumeId) {
          internals.captureAgentSessionId("s1", internals.active.get("s1").client);
          captured.push(store.readMeta("s1"));
        }
        return options.resumeId ?? "conv-b";
      },
      // As AcpClient does once the agent answered the prompt carrying the handoff: report it, and
      // never let that bookkeeping fail the accepted turn.
      prompt: async () => {
        if (options.acpConversationHandoff) {
          try { cb.onConversationHandoffDelivered?.(); } catch { /* AcpClient logs it to stderr */ }
        }
        return "end_turn" as const;
      },
      cancel: () => {}, dispose: () => {},
      setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => options.resumeId ?? "conv-b",
    };
  };
  const logs: string[] = [];
  const manager = new SessionManager(
    () => {}, (line: string) => { logs.push(line); }, store, "runner", undefined, factory as never, join(root, "state"), 2,
    undefined, behavior.acpContext?.resolve, { agentLimits: {}, agentWeights: {} },
    { mode: "provider", network: "inherit" }, behavior.isolation ?? (async () => undefined),
    async () => {}, async () => {}, async () => {}, undefined, [],
    () => profile === "antigravity" ? { acpCompatibility: { profile: "antigravity" as const, resumable: true },
      ...(behavior.fullControlChild ? { antigravityMcp: { type: "stdio" as const, name: "wollipog", command: "runner",
        args: ["--agent-control-mcp"] } } : {}) } : undefined,
  );
  internals = manager;
  // The real proof needs a bubblewrap-protected worktree; this fixture covers only what the launch registers.
  if (behavior.fullControlChild) internals.proveAntigravityCampaignBroker = async () => {};
  assert.equal(await internals.acquireAdmission("s1"), true);
  const ok = await internals.launch(store.readMeta("s1"), "conv-a");
  const stderr = store.readEvents("s1").filter((event) => event.payload.kind === "stderr")
    .map((event) => (event.payload as { text: string }).text);
  return {
    ok, options: launched[0], meta: store.readMeta("s1"), stderr, repoPath, elsewhere, launched, callbacks, patches, store, captured,
    manager, internals, logs,
    /** An ordinary prompt through the manager, settled. */
    promptAndSettle: async (text: string) => {
      assert.equal(manager.prompt("s1", text), true);
      const deadline = Date.now() + 5_000;
      while (internals.active.get("s1")?.running || store.readMeta("s1")?.status === "running") {
        if (Date.now() > deadline) throw new Error("the turn did not settle");
        await new Promise((done) => setTimeout(done, 10));
      }
      await new Promise((done) => setTimeout(done, 20));
      return store.readMeta("s1");
    },
    /** The replacement retired before its first ordinary prompt (parked, or the runner restarted),
     * then launched again by the next prompt with whatever the session records now. */
    relaunch: async () => {
      const entry = internals.active.get("s1");
      if (entry) internals.deleteActiveSession("s1", entry, false);
      internals.releaseAdmission("s1");
      assert.equal(await internals.acquireAdmission("s1"), true);
      const current = store.readMeta("s1")!;
      assert.equal(await internals.launch(current, current.agentSessionId ?? undefined), true);
      return launched.at(-1)!;
    },
    deleteSession: () => manager.delete("s1"),
    hasDeliveredHandoff: () => manager["deliveredHandoffs"].has("s1"),
    cleanup: () => { manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); },
  };
}

for (const [profile, campaignConfig] of [
  ["none", { maxToolCalls: 3 }],
  ["antigravity", { costBudgetUsd: 5 }],
] as const) {
  test(`runner refuses a campaign ACP launch with ${profile === "none" ? "no verified profile" : "a cost ceiling"} before starting a driver`, async () => {
    const f = await launchWith("here", profile, { campaignConfig });
    try {
      assert.equal(f.ok, false);
      assert.deepEqual(f.launched, []);
      assert.equal(f.meta?.status, "failed");
      assert.ok(f.store.readEvents("s1").some(({ payload }) =>
        payload.kind === "error" && payload.message.includes("Campaign limits require the verified Google Antigravity profile")));
    } finally { f.cleanup(); }
  });
}

test("a conversation created in another folder continues fresh in this one, seeded once with the conversation so far", async () => {
  const f = await launchWith("elsewhere");
  try {
    assert.equal(f.ok, true);
    assert.equal(f.options?.resumeId, undefined, "agy would keep running commands in the old folder");
    assert.equal(f.options?.acpResumedConversationCwd, undefined, "a fresh conversation proves its own folder");
    const handoff = f.options?.acpConversationHandoff ?? "";
    assert.match(handoff, new RegExp(`moved from ${f.elsewhere} to ${f.repoPath}`, "u"));
    assert.match(handoff, /user: Remember the code word HERON-42\.\nassistant: Noted, HERON-42\./u);
    assert.doesNotMatch(handoff, /subagent/u, "only top-level replies are carried");
    assert.equal(f.meta?.providerConversationCwd, f.repoPath, "the new conversation belongs to this folder");
    assert.equal(f.meta?.agentSessionId, "conv-b");
    assert.ok(f.stderr.some((text) => text.includes("continues in a new conversation")), f.stderr.join("\n"));
    // One write names the new conversation and where it was created: a crash can never leave the
    // new id beside a missing or earlier folder.
    assert.ok(f.patches.some((patch) => patch.agentSessionId === "conv-b" && patch.providerConversationCwd === f.repoPath &&
      patch.pendingConversationHandoffFrom === f.elsewhere),
      JSON.stringify(f.patches.filter((patch) => "agentSessionId" in patch || "providerConversationCwd" in patch)));
    assert.ok(!f.patches.some((patch) => (patch.providerConversationCwd !== undefined ||
      patch.pendingConversationHandoffFrom !== undefined) && patch.agentSessionId === undefined),
      "nothing about the new conversation is written before, or apart from, its id");
  } finally {
    f.cleanup();
  }
});

test("another path capturing the fresh id mid-launch still records it with its own folder and handoff", async () => {
  const f = await launchWith("elsewhere", "antigravity", { captureDuringNewSession: true });
  try {
    assert.equal(f.ok, true);
    const early = f.captured[0];
    assert.equal(early?.agentSessionId, "conv-b");
    assert.equal(early?.providerConversationCwd, f.repoPath, "never conv-b beside the replaced folder");
    assert.equal(early?.pendingConversationHandoffFrom, f.elsewhere);
    assert.ok(!f.patches.some((patch) => patch.agentSessionId === "conv-b" && patch.providerConversationCwd !== f.repoPath));
  } finally {
    f.cleanup();
  }
});

test("a replacement that fails before it exists leaves the old conversation to resume untouched in its folder", async () => {
  const f = await launchWith("elsewhere", "antigravity", { failFresh: true });
  try {
    assert.equal(f.ok, false);
    assert.equal(f.meta?.agentSessionId, "conv-a");
    assert.equal(f.meta?.providerConversationCwd, f.elsewhere);
    assert.equal(f.meta?.pendingConversationHandoffFrom, undefined, "no seed for a conversation that holds its history");
    // Back in the old folder: conv-a resumes there, and is never sent its own history again.
    f.store.patchMeta("s1", { repoPath: f.elsewhere });
    const back = await f.relaunch();
    assert.equal(back.resumeId, "conv-a");
    assert.equal(back.acpConversationHandoff, undefined);
  } finally {
    f.cleanup();
  }
});

test("a failure clearing a delivered handoff's marker never fails the turn the agent completed", async () => {
  const f = await launchWith("elsewhere", "antigravity", { failMarkerClear: "always" });
  try {
    const after = await f.promptAndSettle("What was the code word?");
    assert.notEqual(after?.status, "failed", f.store.readEvents("s1").map((event) => JSON.stringify(event.payload)).join("\n"));
    assert.ok(!f.store.readEvents("s1").some((event) => event.payload.kind === "error"),
      "no prompt failure for bookkeeping the agent never saw");
  } finally {
    f.cleanup();
  }
});

test("permanently deleting a session releases its delivered handoff after a failed marker clear", async () => {
  const f = await launchWith("elsewhere", "antigravity", { failMarkerClear: "always" });
  try {
    const after = await f.promptAndSettle("What was the code word?");
    assert.equal(after?.pendingConversationHandoffFrom, f.elsewhere, "the clear did not land");
    assert.equal(f.hasDeliveredHandoff(), true, "the runner recorded acceptance in memory");

    await f.deleteSession();

    assert.equal(f.store.has("s1"), false);
    assert.equal(f.hasDeliveredHandoff(), false);
  } finally {
    f.cleanup();
  }
});

test("a resumed replacement whose marker clear failed once is not sent its handoff again", async () => {
  const f = await launchWith("elsewhere", "antigravity", { failMarkerClear: "once" });
  try {
    // Parked before its first ordinary prompt, then resumed: this entry is not the fresh launch.
    const resumed = await f.relaunch();
    assert.equal(resumed.resumeId, "conv-b");
    assert.ok(resumed.acpConversationHandoff, "the replacement still needs its history");
    // The agent accepts it; clearing the durable marker fails once.
    assert.throws(() => f.callbacks.at(-1)!.onConversationHandoffDelivered?.(), /EIO/u);
    assert.equal(f.store.readMeta("s1")?.pendingConversationHandoffFrom, f.elsewhere, "the clear did not land");
    // Storage recovers and the session is parked and resumed again.
    const again = await f.relaunch();
    assert.equal(again.acpConversationHandoff, undefined, "history the agent already holds is never re-sent");
    assert.equal(f.store.readMeta("s1")?.pendingConversationHandoffFrom, undefined, "the clear is retried");
  } finally {
    f.cleanup();
  }
});

test("a handoff not yet delivered survives the replacement's parking or a runner restart, once", async () => {
  const f = await launchWith("elsewhere");
  try {
    assert.equal(f.meta?.pendingConversationHandoffFrom, f.elsewhere, "durable until agy has it");
    // Parked before any ordinary prompt: the next launch resumes the replacement in its own folder,
    // and the conversation so far must still reach it.
    const again = await f.relaunch();
    assert.equal(again.resumeId, "conv-b", "the replacement conversation is resumed, not replaced again");
    assert.equal(again.acpResumedConversationCwd, f.repoPath, "the resume carries the folder conv-b was created in");
    assert.match(again.acpConversationHandoff ?? "", /user: Remember the code word HERON-42\./u);
    // Delivered: the agent accepted the prompt that carried it.
    f.callbacks.at(-1)!.onConversationHandoffDelivered?.();
    assert.equal(f.store.readMeta("s1")?.pendingConversationHandoffFrom, undefined);
    const after = await f.relaunch();
    assert.equal(after.acpConversationHandoff, undefined, "never sent twice");
  } finally {
    f.cleanup();
  }
});

for (const [name, conversationCwd, profile] of [
  ["a conversation created in this folder resumes", "here", "antigravity"],
  ["an older session that never recorded its folder keeps resuming", "unknown", "antigravity"],
  ["an ACP agent without Antigravity's profile resumes as before", "elsewhere", "none"],
] as const) {
  test(name, async () => {
    const f = await launchWith(conversationCwd, profile);
    try {
      assert.equal(f.ok, true);
      assert.equal(f.options?.resumeId, "conv-a");
      assert.equal(f.options?.acpConversationHandoff, undefined);
      assert.equal(f.meta?.agentSessionId, "conv-a");
      // Only a recorded folder reaches the client, which vouches for it only when it equals the cwd.
      assert.equal(f.options?.acpResumedConversationCwd,
        conversationCwd === "here" ? f.repoPath : conversationCwd === "elsewhere" ? f.elsewhere : undefined);
    } finally {
      f.cleanup();
    }
  });
}

test("a Full Control Antigravity child registers its Agent Control server under a fresh per-launch name", async () => {
  const f = await launchWith("here", "antigravity", { fullControlChild: true });
  try {
    assert.equal(f.ok, true);
    const options = f.options;
    assert.ok(options);
    const own = options.acpAgentControlServerName;
    assert.match(own ?? "", /^wollipog[0-9a-f]{16}$/u);
    assert.equal(options.acpCompatibility?.campaignOperationAttestation, true);
    const servers = options.acpSessionContext?.mcpServers ?? [];
    assert.deepEqual(servers.map(({ name }) => name), ["wollipog", own]);
    // The configured server keeps its name, so the delegated exemption never matches its calls.
    assert.deepEqual(servers[0], { type: "stdio", name: "wollipog", command: "configured-wollipog" });
    assert.deepEqual(servers[1], { type: "stdio", name: own, command: "runner", args: ["--agent-control-mcp"] });
  } finally { f.cleanup(); }
});

/** A session started from the example config before its placeholder was disabled recorded the
 * enabled entry; agy then skipped it, but an agy that advertises HTTP MCP would resolve its secret. */
const RECORDED_PLACEHOLDER: AcpMcpServerConfig = {
  type: "http", name: "company-docs", url: "https://mcp.example.com/rpc",
  headers: { Authorization: { fromEnv: "COMPANY_MCP_AUTH" } },
};
const SESSION_OVERRIDE: AcpMcpServerConfig = { type: "stdio", name: "session-tools", command: "/usr/bin/session-mcp" };
const exampleMcpServers = () => (JSON.parse(readFileSync(new URL("../../../runner.config.example.json", import.meta.url), "utf8")) as {
  mcpServers: AcpMcpServerConfig[];
}).mcpServers;
/** The runner's own resolver (index.ts): runner scope, session overrides, and directory policy,
 * here with no directory granted. */
const runnerResolver = (runner: AcpMcpServerConfig[], calls: unknown[] = [], workspace: AcpMcpServerConfig[] = []): AcpContextResolver =>
  (spec, options) => {
    calls.push(spec);
    return resolveAcpSessionContext({
      runner, workspace, session: spec.acpSessionContext, additionalDirectoryGrants: [], additionalDirectoriesEnabled: true,
      context: spec.context, uncappedServerInventory: options?.uncappedServerInventory,
    });
  };

test("a relaunch applies the current example config, so a recorded placeholder MCP server is not passed again", async () => {
  const resolved: unknown[] = [];
  const f = await launchWith("here", "antigravity", { acpContext: {
    resolve: runnerResolver(exampleMcpServers(), resolved),
    recorded: { mcpServers: [RECORDED_PLACEHOLDER, SESSION_OVERRIDE] },
    overrides: { mcpServers: [SESSION_OVERRIDE] },
  } });
  try {
    assert.equal(f.ok, true);
    assert.equal(f.options?.resumeId, "conv-a");
    assert.deepEqual(f.options?.acpSessionContext, { mcpServers: [SESSION_OVERRIDE] },
      "the session's own override stays; the placeholder the config now disables is dropped");
    assert.deepEqual(resolved, [{ workspaceId: "repo", agentId: "google-antigravity", context: { kind: "native" },
      acpSessionContext: { mcpServers: [SESSION_OVERRIDE] } }]);
    const again = await f.relaunch();
    assert.deepEqual(again.acpSessionContext, { mcpServers: [SESSION_OVERRIDE] });
  } finally { f.cleanup(); }
});

test("a revoked directory grant cannot keep a disabled placeholder; recorded directories stay as they were", async () => {
  const f = await launchWith("here", "antigravity", { acpContext: {
    resolve: runnerResolver(exampleMcpServers()),
    recorded: { mcpServers: [RECORDED_PLACEHOLDER, SESSION_OVERRIDE], additionalDirectories: ["/srv/revoked"] },
    overrides: { mcpServers: [SESSION_OVERRIDE], additionalDirectories: ["/srv/revoked"] },
  } });
  try {
    assert.equal(f.ok, true);
    assert.deepEqual(f.options?.acpSessionContext, { additionalDirectories: ["/srv/revoked"], mcpServers: [SESSION_OVERRIDE] });
  } finally { f.cleanup(); }
});

test("a conversation that recorded no MCP servers, such as an adopted one, gains none from runner defaults", async () => {
  const calls: unknown[] = [];
  const f = await launchWith("here", "antigravity", { acpContext: {
    resolve: runnerResolver([{ type: "stdio", name: "runner-tool", command: "/usr/bin/runner-mcp", env: { TOKEN: { fromEnv: "UNSET_TOKEN" } } }], calls),
    recorded: undefined,
  } });
  try {
    assert.equal(f.ok, true);
    assert.equal(f.options?.acpSessionContext, undefined);
    assert.deepEqual(calls, []);
  } finally { f.cleanup(); }
});

test("a relaunch whose MCP servers the current policy rejects keeps the recorded context", async () => {
  const f = await launchWith("here", "antigravity", { acpContext: {
    resolve: () => { throw new Error("ACP MCP server 'session-tools' contains unsupported fields"); },
    recorded: { mcpServers: [SESSION_OVERRIDE] },
    overrides: { mcpServers: [SESSION_OVERRIDE] },
  } });
  try {
    assert.equal(f.ok, true);
    assert.deepEqual(f.options?.acpSessionContext, { mcpServers: [SESSION_OVERRIDE] });
  } finally { f.cleanup(); }
});

test("a merged inventory above the enabled-server ceiling still drops the disabled placeholder", async () => {
  // Each scope passes config validation alone; together they hold 33 enabled servers.
  const many = Array.from({ length: 32 }, (_, index): AcpMcpServerConfig =>
    ({ type: "stdio", name: `runner-${index}`, command: `/usr/bin/runner-${index}` }));
  const f = await launchWith("here", "antigravity", { acpContext: {
    resolve: runnerResolver([...exampleMcpServers(), ...many], [],
      [{ type: "stdio", name: "workspace-tool", command: "/usr/bin/workspace-tool" }]),
    recorded: { mcpServers: [RECORDED_PLACEHOLDER, SESSION_OVERRIDE] },
    overrides: { mcpServers: [SESSION_OVERRIDE] },
  } });
  try {
    assert.equal(f.ok, true);
    assert.deepEqual(f.options?.acpSessionContext, { mcpServers: [SESSION_OVERRIDE] });
  } finally { f.cleanup(); }
});

test("a recorded server name now defined by another scope takes its current definition", async () => {
  const workspaceDocs: AcpMcpServerConfig = {
    type: "http", name: "company-docs", url: "https://docs.internal.example/mcp",
    headers: { Authorization: { fromEnv: "WORKSPACE_DOCS_AUTH" } },
  };
  const f = await launchWith("here", "antigravity", { acpContext: {
    resolve: runnerResolver(exampleMcpServers(), [], [workspaceDocs]),
    recorded: { mcpServers: [RECORDED_PLACEHOLDER] },
  } });
  try {
    assert.equal(f.ok, true);
    assert.deepEqual(f.options?.acpSessionContext, { mcpServers: [workspaceDocs] });
    assert.doesNotMatch(JSON.stringify(f.options?.acpSessionContext), /COMPANY_MCP_AUTH/u);
  } finally { f.cleanup(); }
});

/** The real boundary resolver, with bubblewrap discovered at its system path (nothing is spawned)
 * and the runner's HOME replaced by a temporary one: agy's state and the managed caches it prepares
 * stay inside the fixture. The session store keeps no launch environment, so HOME comes from here. */
type IsolationState = NonNullable<Parameters<typeof resolveExecutionIsolation>[3]>;
function recordingResolver(calls: IsolationState[], fail?: (call: number) => Error | undefined) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-antigravity-home-")));
  const resolve: typeof resolveExecutionIsolation = async (policy, context, deps, state) => {
    if (state) calls.push(state);
    const failure = fail?.(calls.length);
    if (failure) throw failure;
    return resolveExecutionIsolation(policy, context, {
      ...deps, platform: "linux", uid: () => 1000,
      nativeHome: () => home, nativeEnvironment: () => ({ ...process.env, HOME: home }),
      resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path", launch: { command: "/usr/bin/bwrap", args: [] } }),
    }, state);
  };
  return { resolve, home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

const LINUX_ONLY = { skip: process.platform === "linux" ? false : "managed worktrees use Linux bubblewrap" };

test("a Full Control child's confined command resolves the boundary its Antigravity launch verified", LINUX_ONLY, async (t) => {
  // A runner without its own isolation mode (provider) protects the managed worktree with bubblewrap
  // and preserves agy's state directory, which only Antigravity's verified profile names (#4973).
  const calls: IsolationState[] = [];
  const resolver = recordingResolver(calls);
  t.after(resolver.cleanup);
  const f = await launchWith("here", "antigravity", { fullControlChild: true, isolation: resolver.resolve });
  try {
    assert.equal(f.ok, true);
    const worktreePath = f.meta!.worktreePath!;
    // An agent turn is in flight, as it is when agy calls the tool.
    f.internals.active.get("s1").providerInitiatedTurnActive = true;
    const answer = await f.manager.runConfinedCampaignCommand({
      type: "run_campaign_command", requestId: "r1", sessionId: "s1", worktreePath,
      // A directory that does not exist stops the broker before it spawns anything.
      input: { command: "git diff -- README.md", directory: "missing" },
    });
    assert.equal(answer.result.outcome, "refused");
    // The broker's own refusal: the boundary was prepared and the command reached the broker.
    assert.match((answer.result as { reason: string }).reason,
      /^A confined command requires a protected native Linux worktree and a usable runner sandbox\. Check: /u,
      f.logs.filter((line) => line.includes("campaign_command_failed")).join("\n"));
    assert.equal(calls.length, 2);
    for (const state of calls) {
      assert.equal(state.preserveProviderHome, true);
      assert.equal(state.antigravityTerminalHelper, true);
      assert.equal(state.protectedWorktree?.path, worktreePath);
    }
    // agy's preserved state lives in the fixture's HOME, never the test runner's.
    assert.equal(lstatSync(join(resolver.home, ".gemini/antigravity-cli/bin")).isDirectory(), true);
  } finally { f.cleanup(); }
});

test("a confined command whose boundary cannot be prepared logs why and refuses with a content-free category", LINUX_ONLY, async (t) => {
  const calls: IsolationState[] = [];
  const hostPath = "/srv/example/private-worktree";
  const resolver = recordingResolver(calls, (call) => call === 2 ? new Error(`cannot protect ${hostPath}`) : undefined);
  t.after(resolver.cleanup);
  const f = await launchWith("here", "antigravity", { fullControlChild: true, isolation: resolver.resolve });
  try {
    assert.equal(f.ok, true);
    f.internals.active.get("s1").providerInitiatedTurnActive = true;
    const command = "echo do-not-log-this-command";
    const answer = await f.manager.runConfinedCampaignCommand({
      type: "run_campaign_command", requestId: "r2", sessionId: "s1", worktreePath: f.meta!.worktreePath!,
      input: { command },
    });
    assert.deepEqual(answer.result, { outcome: "refused",
      reason: "The runner could not prepare confined execution. Check: sandbox_boundary." });
    const logged = f.logs.filter((line) => line.includes("campaign_command_failed")).map((line) => JSON.parse(line));
    assert.deepEqual(logged, [{ event: "campaign_command_failed", sessionId: "s1", requestId: "r2",
      stage: "sandbox_boundary", error: `cannot protect ${hostPath}` }]);
    assert.ok(!f.logs.some((line) => line.includes(command)));
  } finally { f.cleanup(); }
});
