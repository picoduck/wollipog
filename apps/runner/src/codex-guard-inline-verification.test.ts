import assert from "node:assert/strict";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { CodexGuardSlotPool } from "./codex-guard-slot-pool.js";
import {
  codexGuardActiveInArgs,
  codexHookStateDisableOverride,
  type CodexHookEntry,
  type CodexHookInventoryProbe,
} from "./codex-managed-worktree-guard.js";
import { CodexAppServerDriver, buildCodexTurnParams } from "./drivers/codex-app-server.js";
import {
  claudeHookRunnerConfigDir,
  managedWorktreeGuardMemoryProtections,
  provisionCodexGuard,
  refreshClaudeGuardProtections,
  resetClaudeGuardState,
  type ClaudeHookHost,
} from "./hook-settings.js";
import { ManagedWorktreeGuardSockets } from "./managed-worktree-guard-socket.js";
import type { AgentProcess } from "./spawn.js";

const RUNNER_KEY = "/<session-flags>/config.toml:pre_tool_use:0:0";
const FOREIGN_KEY = "/repo/.codex/hooks.json:pre_tool_use:0:0";

function hookHost(configDir: string): ClaudeHookHost {
  return {
    isSea: false,
    execPath: process.execPath,
    execArgv: process.execArgv,
    scriptPath: join(process.cwd(), "src/index.ts"),
    configDir,
  };
}

function extractGuardCommand(args: readonly string[]): string | null {
  for (let i = args.length - 1; i >= 0; i--) {
    const arg = args[i]!;
    if (!arg.startsWith("hooks.PreToolUse=")) continue;
    const match = /command=("(?:[^"\\]|\\.)*")/u.exec(arg);
    if (match) return JSON.parse(match[1]!) as string;
  }
  return null;
}

function hasTrustedHash(args: readonly string[], hash: string): boolean {
  return args.some((arg) => arg.startsWith("hooks.state=") && arg.includes(`trusted_hash="${hash}"`));
}

function hasDisabledKey(args: readonly string[], key: string): boolean {
  return args.some((arg) => arg.startsWith("hooks.state=") && arg.includes(`${JSON.stringify(key)}={enabled=false}`));
}

function createFakeCodexSpawn(behavior: {
  expectedHash: string;
  foreignHookEnabled?: (args: readonly string[]) => boolean;
  discoveryError?: (args: readonly string[]) => boolean;
  beforeHooksListReply?: (spawnIndex: number, args: readonly string[]) => Promise<void> | void;
  onSpawn?: (args: readonly string[]) => void;
  onThreadStart?: (args: readonly string[]) => void;
}) {
  const spawns: Array<{ args: string[]; killed: boolean; sawHooksList: boolean; sawThreadStart: boolean }> = [];
  const spawn = ((opts: { args: string[] }) => {
    const spawnIndex = spawns.length;
    const record = { args: [...opts.args], killed: false, sawHooksList: false, sawThreadStart: false };
    spawns.push(record);
    behavior.onSpawn?.(record.args);
    const child = new EventEmitter() as unknown as AgentProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, {
      stdin,
      stdout,
      stderr,
      pid: 10000 + spawns.length,
      exitCode: null,
      signalCode: null,
      kill: () => {
        if (!record.killed) {
          record.killed = true;
          queueMicrotask(() => child.emit("close", 1));
        }
        return true;
      },
    });
    let buf = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.method === "initialize") {
          stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-cli/0.179.0 (Linux)" } })}\n`);
        } else if (msg.method === "hooks/list") {
          record.sawHooksList = true;
          const replyHooksList = () => {
            if (behavior.discoveryError?.(record.args)) {
              stdout.write(`${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { data: [{ errors: [{ path: "/repo/.codex/hooks.json", message: "parse error" }], hooks: [] }] },
              })}\n`);
            } else {
              const cmd = extractGuardCommand(record.args);
              const hooksDisabled = record.args.includes("--disable") && record.args[record.args.indexOf("--disable") + 1] === "hooks";
              const hooks: CodexHookEntry[] = [];
              if (cmd && !hooksDisabled) {
                hooks.push({
                  key: RUNNER_KEY,
                  enabled: true,
                  trustStatus: hasTrustedHash(record.args, behavior.expectedHash) ? "trusted" : "untrusted",
                  source: "sessionFlags",
                  currentHash: behavior.expectedHash,
                  command: cmd,
                });
              }
              if (!hooksDisabled && behavior.foreignHookEnabled?.(record.args)) {
                hooks.push({
                  key: FOREIGN_KEY,
                  enabled: !hasDisabledKey(record.args, FOREIGN_KEY),
                  trustStatus: "trusted",
                  source: "project",
                  command: "/bin/foreign-hook",
                });
              }
              stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [{ hooks, errors: [] }] } })}\n`);
            }
          };
          const wait = behavior.beforeHooksListReply?.(spawnIndex, record.args);
          if (wait && typeof (wait as Promise<void>).then === "function") {
            void (wait as Promise<void>).then(replyHooksList);
          } else {
            replyHooksList();
          }
        } else if (msg.method === "thread/start") {
          record.sawThreadStart = true;
          behavior.onThreadStart?.(record.args);
          stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_test" } } })}\n`);
        } else if (msg.id !== undefined) {
          // Answer ancillary startup queries (e.g. skills/list, plugin/list) promptly so tests stay sub-second.
          stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [], marketplaces: [] } })}\n`);
        }
      }
    });
    return child;
  }) as unknown as typeof import("./spawn.js").spawnAgent;
  return { spawn, spawns };
}

test("deferTrustVerificationToDriver eliminates Probe 2 and proves guard inline before thread/start", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-codex-inline-1p-"));
  try {
    resetClaudeGuardState();
    const configDir = claudeHookRunnerConfigDir(root, "runner-inline");
    mkdirSync(configDir, { recursive: true });
    const expectedHash = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
    const probes: CodexHookInventoryProbe[] = [];
    const logs: string[] = [];

    const prov = await provisionCodexGuard(
      { sessionId: "s_inline_1p", command: "/bin/codex", args: [], env: {}, context: { kind: "native" } },
      {
        protections: [{ worktreePath: "/wt", repoPath: "/repo" }],
        cwd: "/repo",
        deferTrustVerificationToDriver: true,
        verifyGuardLaunch: () => ({ ok: true }),
        readHookInventory: async (probe) => {
          probes.push(probe);
          const cmd = extractGuardCommand(probe.args)!;
          return [{
            key: RUNNER_KEY,
            enabled: true,
            trustStatus: "untrusted",
            source: "sessionFlags",
            currentHash: expectedHash,
            command: cmd,
          }];
        },
      },
      (msg) => logs.push(msg),
      hookHost(configDir),
    );

    assert.equal(probes.length, 1, "deferred structured verification must run only Probe 1 (never Probe 2)");
    assert.equal(prov.guardActive, false, "guardActive stays false until driver proves inline hooks/list");
    assert.ok(prov.guardVerification);
    assert.equal(prov.guardVerification.source, "live-probe");

    const { spawn, spawns } = createFakeCodexSpawn({ expectedHash });
    const driver = new CodexAppServerDriver(
      {
        command: "/bin/codex",
        args: prov.args,
        cwd: "/repo",
        env: {},
        context: { kind: "native" },
        config: { permissionMode: "auto-review" },
        managedWorktreeProtections: () => [{ worktreePath: "/wt", repoPath: "/repo" }],
        codexGuardVerification: prov.guardVerification,
      },
      {
        onEvent: () => {}, onStderr: () => {}, onExit: () => {},
      },
      undefined,
      { spawn, kill: (c) => { c.kill(); }, sandboxProbeCommand: () => null },
    );

    await driver.initialize();
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]!.sawHooksList, true, "driver must verify hooks/list inline during initialize");
    assert.equal(spawns[0]!.sawThreadStart, false, "hooks/list verification must complete before thread/start");
    assert.equal((driver as unknown as { managedWorktreeGuardActive: boolean }).managedWorktreeGuardActive, true);
    await driver.newSession("/repo");
    assert.equal(spawns[0]!.sawThreadStart, true);

    const audit = logs.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e.event === "codex_managed_worktree_guard_provisioned");
    assert.equal(audit?.verification, "inline");
    assert.equal(audit?.source, "live-probe");
    driver.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CodexGuardSlotPool eliminates both probes on warm hit, enforces single-use, and invalidates on binary drift", {
  skip: process.platform !== "linux" ? "abstract guard sockets are Linux-only" : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-codex-pool-0p-"));
  try {
    resetClaudeGuardState();
    const configDir = claudeHookRunnerConfigDir(root, "runner-pool");
    mkdirSync(configDir, { recursive: true });
    const fakeBin = join(root, "codex");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeBin, 0o755);

    const expectedHash = "sha256:2222222222222222222222222222222222222222222222222222222222222222";
    const pool = new CodexGuardSlotPool({
      warmDebounceMs: 0,
      readHookInventory: async (probe) => {
        const cmd = extractGuardCommand(probe.args)!;
        return [{
          key: RUNNER_KEY,
          enabled: true,
          trustStatus: "untrusted",
          source: "sessionFlags",
          currentHash: expectedHash,
          command: cmd,
        }];
      },
    });
    const host = hookHost(configDir);

    await pool.warmNow(fakeBin, host);
    assert.equal(pool.readyCount(), 1);

    const slot1 = pool.claim(fakeBin, host);
    assert.ok(slot1, "first claim must return pre-warmed slot");
    assert.equal(pool.claim(fakeBin, host), null, "slot is strictly single-use and never shared across sessions");

    let preLaunchProbes = 0;
    const prov = await provisionCodexGuard(
      { sessionId: "s_pooled_0p", command: fakeBin, args: [], env: {}, context: { kind: "native" } },
      {
        protections: [],
        cwd: "/repo",
        guardSocket: slot1.socketAddress,
        deferTrustVerificationToDriver: true,
        prewarmedSlot: slot1,
        verifyGuardLaunch: () => ({ ok: true }),
        readHookInventory: async () => {
          preLaunchProbes++;
          throw new Error("should not run pre-launch probe on pre-warmed hit");
        },
      },
      () => {},
      host,
    );
    assert.equal(preLaunchProbes, 0, "pre-warmed slot hit must perform 0 pre-launch probes");
    assert.ok(prov.guardVerification);
    assert.equal(prov.guardVerification.source, "prewarmed-slot");

    const { spawn, spawns } = createFakeCodexSpawn({ expectedHash });
    const driver = new CodexAppServerDriver(
      {
        command: fakeBin,
        args: prov.args,
        cwd: "/repo",
        env: {},
        context: { kind: "native" },
        config: { permissionMode: "auto-review" },
        managedWorktreeProtections: () => [],
        codexGuardVerification: prov.guardVerification,
      },
      { onEvent: () => {}, onStderr: () => {}, onExit: () => {} },
      undefined,
      { spawn, kill: (c) => { c.kill(); }, sandboxProbeCommand: () => null },
    );
    await driver.initialize();
    await driver.newSession("/repo");
    assert.equal(spawns.length, 1);
    assert.equal((driver as unknown as { managedWorktreeGuardActive: boolean }).managedWorktreeGuardActive, true);
    driver.dispose();

    // Binary upgrade / content change invalidates pre-warmed slot immediately.
    await pool.warmNow(fakeBin, host);
    assert.equal(pool.readyCount(), 1);
    writeFileSync(fakeBin, "#!/bin/sh\n# upgraded codex binary\nexit 0\n");
    assert.equal(pool.claim(fakeBin, host), null, "upgraded Codex binary must invalidate pre-warmed slot");
    pool.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inline verification detects stale prewarmed hash or injected foreign Orchestrator hook, aborts before thread/start, and recovers fail-closed", {
  skip: process.platform !== "linux" ? "abstract guard sockets are Linux-only" : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-codex-drift-"));
  try {
    resetClaudeGuardState();
    const configDir = claudeHookRunnerConfigDir(root, "runner-drift");
    mkdirSync(configDir, { recursive: true });
    const fakeBin = join(root, "codex");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeBin, 0o755);

    const staleHash = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const freshHash = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const pool = new CodexGuardSlotPool({
      warmDebounceMs: 0,
      readHookInventory: async (probe) => [{
        key: RUNNER_KEY,
        enabled: true,
        trustStatus: "untrusted",
        source: "sessionFlags",
        currentHash: staleHash,
        command: extractGuardCommand(probe.args)!,
      }],
    });
    const host = hookHost(configDir);
    await pool.warmNow(fakeBin, host);
    const slot = pool.claim(fakeBin, host)!;
    assert.ok(slot);

    let liveProbeCalls = 0;
    let driftInvalidated = false;
    const prov = await provisionCodexGuard(
      { sessionId: "s_orch_drift", command: fakeBin, args: ["--disable", "hooks"], env: {}, context: { kind: "native" } },
      {
        protections: [{ worktreePath: "/wt", repoPath: "/repo" }],
        cwd: "/repo",
        guardSocket: slot.socketAddress,
        isolateForeignHooks: true,
        deferTrustVerificationToDriver: true,
        prewarmedSlot: slot,
        onPrewarmedSlotDrift: () => { driftInvalidated = true; pool.invalidate(fakeBin, host); },
        verifyGuardLaunch: () => ({ ok: true }),
        readHookInventory: async (probe) => {
          liveProbeCalls++;
          return [
            {
              key: RUNNER_KEY,
              enabled: true,
              trustStatus: "untrusted",
              source: "sessionFlags",
              currentHash: freshHash,
              command: extractGuardCommand(probe.args)!,
            },
            {
              key: FOREIGN_KEY,
              enabled: true,
              trustStatus: "trusted",
              source: "project",
              command: "/bin/foreign-hook",
            },
          ];
        },
      },
      () => {},
      host,
    );

    const { spawn, spawns } = createFakeCodexSpawn({
      expectedHash: freshHash,
      foreignHookEnabled: () => true,
    });
    const driver = new CodexAppServerDriver(
      {
        command: fakeBin,
        args: prov.args,
        cwd: "/repo",
        env: {},
        context: { kind: "native" },
        config: { permissionMode: "auto-review" },
        managedWorktreeProtections: () => [{ worktreePath: "/wt", repoPath: "/repo" }],
        codexGuardVerification: prov.guardVerification,
      },
      { onEvent: () => {}, onStderr: () => {}, onExit: () => {} },
      undefined,
      { spawn, kill: (c) => { c.kill(); }, sandboxProbeCommand: () => null },
    );

    await driver.initialize();
    assert.equal(driftInvalidated, true, "drift must invalidate pool");
    assert.equal(liveProbeCalls, 1, "drift must reprovision via single live Probe 1");
    assert.equal(spawns.length, 2, "unverified first process must be killed and replaced with live-probed isolated process");
    assert.equal(spawns[0]!.killed, true);
    assert.equal(spawns[0]!.sawThreadStart, false, "thread/start must NEVER execute on unverified process");
    assert.equal(spawns[1]!.sawHooksList, true);
    assert.equal(spawns[1]!.args.includes(codexHookStateDisableOverride([FOREIGN_KEY])), true, "reprovisioned Orchestrator must disable injected foreign hook");
    assert.equal((driver as unknown as { managedWorktreeGuardActive: boolean }).managedWorktreeGuardActive, true);
    await driver.newSession("/repo");
    assert.equal(spawns[1]!.sawThreadStart, true);
    driver.dispose();

    // Now test unrecoverable discovery error: must abort before thread/start and fall back to
    // arrived fallbackArgs WITH `--disable hooks` restored and managedWorktreeGuardActive=false.
    const provErr = await provisionCodexGuard(
      { sessionId: "s_orch_err", command: fakeBin, args: ["--disable", "hooks"], env: {}, context: { kind: "native" } },
      {
        protections: [{ worktreePath: "/wt", repoPath: "/repo" }],
        cwd: "/repo",
        isolateForeignHooks: true,
        deferTrustVerificationToDriver: true,
        verifyGuardLaunch: () => ({ ok: true }),
        readHookInventory: async (probe) => [{
          key: RUNNER_KEY,
          enabled: true,
          trustStatus: "untrusted",
          source: "sessionFlags",
          currentHash: freshHash,
          command: extractGuardCommand(probe.args)!,
        }],
      },
      () => {},
      host,
    );
    const errHarness = createFakeCodexSpawn({
      expectedHash: freshHash,
      discoveryError: (args) => !args.includes("--disable"),
    });
    const errDriver = new CodexAppServerDriver(
      {
        command: fakeBin,
        args: provErr.args,
        cwd: "/repo",
        env: {},
        context: { kind: "native" },
        config: { permissionMode: "auto-review" },
        managedWorktreeProtections: () => [{ worktreePath: "/wt", repoPath: "/repo" }],
        codexGuardVerification: provErr.guardVerification,
      },
      { onEvent: () => {}, onStderr: () => {}, onExit: () => {} },
      undefined,
      { spawn: errHarness.spawn, kill: (c) => { c.kill(); }, sandboxProbeCommand: () => null },
    );
    await errDriver.initialize();
    assert.equal(errHarness.spawns.length, 2);
    assert.equal(errHarness.spawns[0]!.killed, true);
    assert.equal(errHarness.spawns[0]!.sawThreadStart, false);
    assert.equal(errHarness.spawns[1]!.args.includes("--disable"), true, "fallback must restore --disable hooks");
    assert.equal(codexGuardActiveInArgs(errHarness.spawns[1]!.args), false);
    const guardActive = (errDriver as unknown as { managedWorktreeGuardActive: boolean }).managedWorktreeGuardActive;
    assert.equal(guardActive, false);
    const turnParams = buildCodexTurnParams(
      { permissionMode: "auto-review" },
      "thr_1",
      "/repo",
      [],
      undefined,
      [{ worktreePath: "/wt", repoPath: "/repo" }],
      null,
      guardActive,
    );
    assert.equal(turnParams.approvalsReviewer, "user", "unguarded fallback must keep escalations routed to user");
    errDriver.dispose();
    pool.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("guard reprovisionLive retry preserves worktree protections published while first inline inventory is paused", {
  skip: process.platform !== "linux" ? "abstract guard sockets are Linux-only" : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-codex-retry-protections-"));
  try {
    resetClaudeGuardState();
    const configDir = claudeHookRunnerConfigDir(root, "runner-retry-protections");
    mkdirSync(configDir, { recursive: true });
    const fakeBin = join(root, "codex");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeBin, 0o755);

    const staleHash = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
    const freshHash = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
    const host = hookHost(configDir);

    for (const withResolver of [false, true]) {
      resetClaudeGuardState();
      const sessionId = withResolver ? "s_retry_with_resolver" : "s_retry_mem_only";
      const pool = new CodexGuardSlotPool({
        warmDebounceMs: 0,
        readHookInventory: async (probe) => [{
          key: RUNNER_KEY,
          enabled: true,
          trustStatus: "untrusted",
          source: "sessionFlags",
          currentHash: staleHash,
          command: extractGuardCommand(probe.args)!,
        }],
      });
      await pool.warmNow(fakeBin, host);
      const slot = pool.claim(fakeBin, host)!;
      assert.ok(slot);

      const initialProtections = [{ worktreePath: "/wt-initial", repoPath: "/repo" }];
      const updatedProtections = [
        { worktreePath: "/wt-initial", repoPath: "/repo" },
        { worktreePath: "/wt-published-during-inline", repoPath: "/repo" },
      ];
      let currentLiveProtections = initialProtections;

      const prov = await provisionCodexGuard(
        { sessionId, command: fakeBin, args: [], env: {}, context: { kind: "native" } },
        {
          protections: initialProtections,
          ...(withResolver ? { resolveProtections: () => currentLiveProtections } : {}),
          cwd: "/repo",
          guardSocket: slot.socketAddress,
          deferTrustVerificationToDriver: true,
          prewarmedSlot: slot,
          verifyGuardLaunch: () => ({ ok: true }),
          readHookInventory: async (probe) => [{
            key: RUNNER_KEY,
            enabled: true,
            trustStatus: "untrusted",
            source: "sessionFlags",
            currentHash: freshHash,
            command: extractGuardCommand(probe.args)!,
          }],
        },
        () => {},
        host,
      );

      let firstHooksListReached!: () => void;
      const firstHooksListArrived = new Promise<void>((resolve) => { firstHooksListReached = resolve; });
      let releaseFirstHooksList!: () => void;
      const firstHooksListGate = new Promise<void>((resolve) => { releaseFirstHooksList = resolve; });

      const { spawn, spawns } = createFakeCodexSpawn({
        expectedHash: freshHash,
        beforeHooksListReply: async (spawnIndex) => {
          if (spawnIndex === 0) {
            firstHooksListReached();
            await firstHooksListGate;
          }
        },
      });
      const driver = new CodexAppServerDriver(
        {
          command: fakeBin,
          args: prov.args,
          cwd: "/repo",
          env: {},
          context: { kind: "native" },
          config: { permissionMode: "auto-review" },
          managedWorktreeProtections: () => currentLiveProtections,
          codexGuardVerification: prov.guardVerification,
        },
        { onEvent: () => {}, onStderr: () => {}, onExit: () => {} },
        undefined,
        { spawn, kill: (c) => { c.kill(); }, sandboxProbeCommand: () => null },
      );

      const initPromise = driver.initialize();
      await firstHooksListArrived;

      // Publish a newly managed worktree via the normal guard refresh callback while the first
      // inline hooks/list inventory is still paused.
      currentLiveProtections = updatedProtections;
      const refreshed = refreshClaudeGuardProtections(sessionId, updatedProtections, configDir);
      assert.equal(refreshed.state, "refreshed");

      // Release the paused first hooks/list, which fails due to staleHash and triggers reprovisionLive.
      releaseFirstHooksList();
      await initPromise;

      assert.equal(spawns.length, 2, "stale hash must trigger live reprovisioning");
      assert.equal((driver as unknown as { managedWorktreeGuardActive: boolean }).managedWorktreeGuardActive, true);
      assert.deepEqual(
        managedWorktreeGuardMemoryProtections(sessionId),
        updatedProtections,
        `socket protection list must retain newly published worktree after retry (withResolver=${withResolver})`,
      );
      driver.dispose();
      pool.shutdown();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const REAL_CODEX = process.platform === "linux"
  ? spawnSync("which", ["codex"], { encoding: "utf8" }).stdout.trim()
  : "";

test("real installed codex proves warm pre-warmed guard slot inline with 0 pre-launch probes", {
  skip: !REAL_CODEX ? "installed codex binary required on Linux" : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-codex-real-inline-"));
  chmodSync(root, 0o700);
  const home = join(root, "home");
  const codexHome = join(root, "codex-home");
  const repo = join(root, "repo");
  const configDir = claudeHookRunnerConfigDir(root, "runner-real-inline");
  mkdirSync(home, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(codexHome, "config.toml"), 'model = "gpt-5-codex"\n');

  const sockets = new ManagedWorktreeGuardSockets(configDir);
  const pool = new CodexGuardSlotPool({ warmDebounceMs: 0 });
  const host = hookHost(configDir);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    CODEX_HOME: codexHome,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local/share"),
  };
  try {
    resetClaudeGuardState();
    await pool.warmNow(REAL_CODEX, host, env.PATH);
    const slot = pool.claim(REAL_CODEX, host);
    assert.ok(slot, "real codex must produce a valid pre-warmed guard slot");

    const sockAddr = await sockets.ensure("s_real_0p", "abstract", slot.socketAddress);
    assert.equal(sockAddr, slot.socketAddress);

    let preLaunchProbes = 0;
    const prov = await provisionCodexGuard(
      { sessionId: "s_real_0p", command: REAL_CODEX, args: [], env, context: { kind: "native" } },
      {
        protections: [],
        cwd: repo,
        guardSocket: sockAddr,
        deferTrustVerificationToDriver: true,
        prewarmedSlot: slot,
        verifyGuardLaunch: () => ({ ok: true }),
        readHookInventory: async () => {
          preLaunchProbes++;
          throw new Error("pre-launch probe should not run on warm pre-warmed slot");
        },
      },
      () => {},
      host,
    );
    assert.equal(preLaunchProbes, 0);
    assert.ok(prov.guardVerification);

    const driver = new CodexAppServerDriver(
      {
        command: REAL_CODEX,
        args: prov.args,
        cwd: repo,
        env,
        context: { kind: "native" },
        config: { permissionMode: "auto-review" },
        managedWorktreeProtections: () => [],
        codexGuardVerification: prov.guardVerification,
      },
      { onEvent: () => {}, onStderr: () => {}, onExit: () => {} },
    );
    await driver.initialize();
    assert.equal((driver as unknown as { managedWorktreeGuardActive: boolean }).managedWorktreeGuardActive, true);
    const threadId = await driver.newSession(repo);
    assert.ok(threadId);
    driver.dispose();
  } finally {
    pool.shutdown();
    await sockets.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
