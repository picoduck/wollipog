/**
 * Issue #1379: an Orchestrator TUI open whose session is deleted while it prepares must write no
 * runner-owned agent-control files, exactly as #1337 required of the managed-worktree guard's
 * hook files.
 *
 * These tests drive the REAL credential provisioning (`provisionAgentControl`) into a temp config
 * directory against a REAL `SessionStore`, and delete the session through the store the way
 * `delete_session` does — marking the permanent fence and removing this session's agent-control
 * files — while `prepareAgentTuiLaunch` is still awaiting scratch preparation.
 *
 * Issue #1735: the same open keeps awaiting after it has provisioned. A deletion landing in any of
 * those awaits must stop it, and the open must remove what it provisioned.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "@wollipog/protocol";
import type { ShellOpenResultMessage } from "@wollipog/protocol";
import { prepareAgentTuiLaunch } from "./agent-tui.js";
import {
  agentControlRegistrationsToResend,
  agentControlTokenPath,
  provisionAgentControl,
  relayAgentControlRequest,
  releaseDeletedSessionAgentControl,
  removeAgentControlFiles,
  type AgentControlHost,
} from "./agent-control.js";
import { AgentControlRelaySockets, agentControlRelayFetch } from "./agent-control-relay.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import { handleShellOpenCommand } from "./shell-open-command.js";

const SESSION = "s1379orc";

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: SESSION,
    agentId: "codex",
    workspaceId: "workspace",
    repoPath: "/repo",
    worktreePath: "/repo-wt",
    // A Codex Orchestrator: its configuration probe is what makes TUI preparation slow enough for
    // a delete to land inside the window this fence covers.
    driver: "codex-app-server",
    command: "codex",
    args: [],
    env: {},
    context: { kind: "native" },
    agentSessionId: "structured-provider-session",
    status: "idle",
    title: "Test",
    config: { permissionMode: "orchestrator" },
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    preview: null,
    pendingApproval: null,
    seq: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function agentControlHost(configDir: string): AgentControlHost {
  return {
    configDir,
    execPath: process.execPath,
    scriptPath: "/runner/cli.ts",
    execArgv: [],
    isSea: false,
    platform: "linux",
  };
}

/** Exactly the wiring `index.ts` gives `prepareAgentTuiLaunch`, against a temp config directory. */
function dependencies(
  store: SessionStore,
  configDir: string,
  registered: string[],
  prepareScratch: () => Promise<string>,
) {
  return {
    controlPlaneProtocolVersion: PROTOCOL_VERSION,
    executionIsolationMode: "bwrap" as const,
    platform: "linux" as const,
    prepareScratch,
    // `index.ts` resolves this through the same store fence the guard's protection source uses.
    assertSessionNotDeleted: (sessionId: string) => {
      if (!store.readMeta(sessionId) || store.isDeleted(sessionId)) {
        throw new Error("session is being deleted");
      }
    },
    provision: (prepared: SessionMeta) => provisionAgentControl(prepared, {
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: "bwrap" as const,
      registerCredential: (sessionId: string) => registered.push(sessionId),
    }, () => {}, agentControlHost(configDir)),
    provisionManagedWorktreeGuard: (spec: SessionMeta) => ({
      protections: [],
      args: spec.args,
      guardActive: false,
    }),
    probe: async () => ["-c", "mcp_servers.ambient.enabled=false"],
  };
}

test("a session deleted while the TUI prepares leaves no agent-control files behind (#1379)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-tui-agent-control-"));
  const store = new SessionStore(join(root, "sessions"));
  const configDir = join(root, "agent-control");
  const registered: string[] = [];
  try {
    const source = meta();
    store.create(source);
    let probes = 0;
    await assert.rejects(
      prepareAgentTuiLaunch(source, {
        ...dependencies(store, configDir, registered, async () => {
          // `delete_session` lands while scratch preparation is still in flight: it fences the id
          // and removes this session's runner-owned agent-control files.
          store.markDeleted(SESSION);
          store.remove(SESSION);
          removeAgentControlFiles(SESSION, configDir);
          return join(root, "scratch");
        }),
        probe: async () => { probes++; return []; },
      }),
      /session is being deleted/u,
    );
    // Nothing runner-owned may survive the refusal: not a credential file, not a registration, and
    // not the provider-side probe the launch would have run next.
    assert.deepEqual(existsSync(configDir) ? readdirSync(configDir) : [], []);
    assert.deepEqual(registered, []);
    assert.equal(probes, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an undeleted Orchestrator TUI still provisions its agent-control credential", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-tui-agent-control-"));
  const store = new SessionStore(join(root, "sessions"));
  const configDir = join(root, "agent-control");
  const registered: string[] = [];
  try {
    const source = meta();
    store.create(source);
    const launch = await prepareAgentTuiLaunch(
      source,
      dependencies(store, configDir, registered, async () => join(root, "scratch")),
    );
    // The control for the assertions above: provisioning does write and register here, so an empty
    // config directory in the deleted case is the fence's doing and not a launch that never ran.
    assert.ok(launch);
    assert.equal(existsSync(agentControlTokenPath(configDir, SESSION)), true);
    assert.deepEqual(registered, [SESSION]);
    assert.ok(launch.env?.WOLLIPOG_SESSION_TOKEN_FILE);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

type Mode = "bwrap" | "seatbelt" | "provider";
/** Every await between the start of provisioning and the spawn of the TUI. */
type Stage = "relay" | "inventory" | "provision" | "home" | "current" | "probe" | "guard" | "target";

/**
 * One Codex Orchestrator TUI open through the real shell-open handler, launch preparation,
 * credential provisioning and loopback relay, wired as `index.ts` wires them against a temp
 * directory. `at` runs inside the await each stage names, so a deletion lands exactly there.
 */
function fixture(mode: Mode, at: (stage: Stage) => Promise<void> | void, readInventory = false) {
  const root = mkdtempSync(join(tmpdir(), "wollipog-tui-delete-race-"));
  const configDir = join(root, "agent-control");
  const store = new SessionStore(join(root, "sessions"));
  const relays = new AgentControlRelaySockets(relayAgentControlRequest);
  const deletion = new AbortController();
  const source = meta({
    orchestrator: { strictProjectIsolation: mode !== "provider" },
    // The inventory check reads Codex's configuration from its home and the launch directory up.
    env: { HOME: root, CODEX_HOME: root },
    repoPath: root,
    worktreePath: root,
  });
  store.create(source);
  const replies: ShellOpenResultMessage[] = [];
  const logs: string[] = [];
  const reached: Stage[] = [];
  let relayEndpoint: string | undefined;
  let opens = 0;
  const stage = async (name: Stage) => { reached.push(name); await at(name); };
  const provision = (prepared: SessionMeta, owner: object, providerRelayEndpoint?: string) =>
    provisionAgentControl(prepared, {
      owner,
      signal: deletion.signal,
      controlPlaneUrl: "ws://127.0.0.1:4317/runner",
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      executionIsolationMode: mode,
      registerCredential: () => {},
      ...(providerRelayEndpoint ? { providerRelayEndpoint } : {}),
    }, () => {}, {
      ...agentControlHost(configDir),
      ...(readInventory ? {
        // A Codex that never answers: only the open's own signal ends this read.
        readCodexMcpInventory: async ({ signal }) => {
          assert.ok(signal, "deletion can end the inventory read");
          const cancelled = new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
          });
          cancelled.catch(() => {});
          await stage("inventory");
          return cancelled;
        },
      } : {}),
    });
  const state = {
    store, configDir, replies, logs, reached, deletion, provision,
    get opens() { return opens; },
    closeRelays: (sessionId: string): Promise<unknown> => relays.close(sessionId),
    /** Fence the session, as `delete_session` does before anything else. */
    fence() {
      store.markDeleted(SESSION);
      store.remove(SESSION);
      deletion.abort();
    },
    /** All of `delete_session`: the fence, then its own removal of this session's state. */
    delete() {
      state.fence();
      removeAgentControlFiles(SESSION, configDir);
      void relays.close(SESSION);
    },
    open: () => handleShellOpenCommand({
      type: "shell_open", requestId: "request", sessionId: SESSION, shellId: "shell", kind: "agent_tui",
    }, {
      waitForSessionStart: async () => true,
      registerPending: () => {},
      unregisterPending: () => {},
      consumeCancellation: () => false,
      sessionCanOpen: (sessionId) => !store.isDeleted(sessionId),
      launchEpoch: () => 0,
      resolveTarget: async () => {
        // The last await before the spawn. The first call only resolves the launch snapshot.
        if (reached.includes("guard")) await stage("target");
        return { root: "/repo", context: { kind: "native" }, meta: source };
      },
      targetError: (target) => target ? null : "unknown session",
      resolveCleanupBoundary: () => ({ cleanupOwnsDescendants: false }),
      resolveAgentTuiLaunch: (target) => prepareAgentTuiLaunch(target, {
        ...dependencies(store, configDir, [], async () => join(root, "scratch")),
        executionIsolationMode: mode,
        platform: mode === "seatbelt" ? "darwin" : "linux",
        signal: deletion.signal,
        provision: async (prepared) => {
          relayEndpoint = mode === "provider" ? await relays.ensure(SESSION) : undefined;
          await stage("relay");
          await provision(prepared, deletion, relayEndpoint);
          await stage("provision");
        },
        releaseProvisioned: (sessionId) => releaseDeletedSessionAgentControl({ sessionId, owner: deletion }, {
          configDir,
          isDeleted: (id) => store.isDeleted(id),
          closeRelays: (id) => state.closeRelays(id),
          log: (message) => logs.push(message),
        }),
        acquireProviderHome: async () => { await stage("home"); },
        assertLaunchCurrent: () => stage("current"),
        probe: async (launch) => {
          assert.equal(launch.signal, deletion.signal, "deletion can end the probe");
          await stage("probe");
          return [];
        },
        provisionManagedWorktreeGuard: async (spec) => {
          await stage("guard");
          return { protections: [], args: spec.args, guardActive: false };
        },
      }),
      open: () => { opens++; return { pty: true }; },
      send: (reply) => replies.push(reply),
      errorText: (error) => error instanceof Error ? error.message : String(error),
    }),
    files: () => existsSync(configDir) ? readdirSync(configDir) : [],
    registered: () => agentControlRegistrationsToResend(0).some(({ sessionId }) => sessionId === SESSION),
    async assertRefusedAndEmpty(label: string) {
      assert.equal(opens, 0, `${label}: no TUI opens`);
      assert.deepEqual(replies.map((reply) => reply.ok ? "opened" : reply.error), ["session is being deleted"], label);
      assert.deepEqual(state.files(), [], `${label}: no agent-control file remains`);
      assert.equal(state.registered(), false, `${label}: no credential is left in memory to register`);
      if (relayEndpoint) {
        await assert.rejects(agentControlRelayFetch(relayEndpoint, "k".repeat(32))("http://127.0.0.1:4317/api/sessions"),
          /ECONNREFUSED/u, `${label}: the relay listener is closed`);
      }
    },
    async dispose() {
      removeAgentControlFiles(SESSION, configDir);
      await relays.close(SESSION);
      rmSync(root, { recursive: true, force: true });
    },
  };
  return state;
}

for (const mode of ["bwrap", "seatbelt", "provider"] as const) {
  for (const outcome of ["resolves", "rejects"] as const) {
    test(`a session deleted during the MCP probe opens no TUI and keeps no ${mode} state when the probe ${outcome} (#1735)`, async () => {
      let started!: () => void;
      let settle!: () => void;
      const probing = new Promise<void>((resolve) => { started = resolve; });
      const result = new Promise<void>((resolve, reject) => {
        settle = () => outcome === "resolves" ? resolve() : reject(new Error("probe failed after the deletion"));
      });
      const race = fixture(mode, (stage) => {
        if (stage !== "probe") return;
        started();
        return result;
      });
      try {
        const opening = race.open();
        await probing;
        assert.ok(race.files().length > 0, "the open really had provisioned state");
        assert.equal(race.registered(), true);
        // Only the fence: deletion's own removal is best effort, so the open answers for its state.
        race.fence();
        settle();
        await opening;
        await race.assertRefusedAndEmpty(mode);
        assert.equal(race.reached.at(-1), "probe", "nothing is prepared after the deletion");
      } finally {
        await race.dispose();
      }
    });
  }

  test(`a deletion in any await after ${mode} provisioning begins stops the open and leaves no state (#1735)`, async () => {
    for (const stage of ["relay", "provision", "home", "current", "probe", "guard", "target"] as const) {
      const race = fixture(mode, (reached) => { if (reached === stage) race.delete(); });
      try {
        await race.open();
        await race.assertRefusedAndEmpty(`${mode}/${stage}`);
        assert.equal(race.reached.at(-1), stage === "relay" ? "provision" : stage);
      } finally {
        await race.dispose();
      }
    }
  });
}

// Codex's system files cannot be redirected, and naming this setting there skips the read under test.
const systemCodexConfigSkipsInventory = ["/etc/codex/config.toml", "/etc/codex/managed_config.toml"].some((file) => {
  try { return readFileSync(file, "utf8").includes("direct_only_tool_namespaces"); } catch { return false; }
});

test("a deletion ends the MCP inventory read inside provider-mode provisioning (#1735)", {
  timeout: 30_000, skip: systemCodexConfigSkipsInventory && "this machine's Codex configuration skips the inventory read",
}, async () => {
  const race = fixture("provider", (stage) => {
    if (stage !== "inventory") return;
    assert.ok(race.files().length > 0, "the credential state is already provisioned");
    race.fence();
  }, true);
  try {
    await race.open();
    await race.assertRefusedAndEmpty("inventory");
    assert.deepEqual(race.reached, ["relay", "inventory", "provision"]);
  } finally {
    await race.dispose();
  }
});

test("an open that fails for a session that still exists keeps its agent-control state (#1735)", async () => {
  for (const mode of ["bwrap", "provider"] as const) {
    const race = fixture(mode, (stage) => { if (stage === "probe") throw new Error("probe failed"); });
    try {
      await race.open();
      assert.deepEqual(race.replies.map((reply) => reply.ok ? "opened" : reply.error), ["probe failed"]);
      // The session's structured provider uses the same credential and relay.
      assert.ok(race.files().length > 0);
      assert.equal(race.registered(), true);
    } finally {
      await race.dispose();
    }
  }
});

test("an abandoned open never removes state a later launch provisioned (#1735)", async () => {
  const race = fixture("bwrap", async (stage) => {
    if (stage !== "probe") return;
    await race.provision(meta(), {});
    race.fence();
  });
  try {
    await race.open();
    assert.equal(race.opens, 0);
    assert.equal(existsSync(agentControlTokenPath(race.configDir, SESSION)), true);
    assert.equal(race.registered(), true);
  } finally {
    await race.dispose();
  }
});

test("a failed cleanup is logged and never replaces the reason the open stopped (#1735)", async () => {
  const race = fixture("provider", (stage) => { if (stage === "probe") race.fence(); });
  const closeRelays = race.closeRelays;
  race.closeRelays = async (sessionId) => { await closeRelays(sessionId); throw new Error("relay close failed"); };
  try {
    await race.open();
    await race.assertRefusedAndEmpty("failed cleanup");
    assert.equal(race.logs.length, 1);
    assert.match(race.logs[0]!, /cleanup after deletion failed: relay close failed/u);
  } finally {
    await race.dispose();
  }
});
