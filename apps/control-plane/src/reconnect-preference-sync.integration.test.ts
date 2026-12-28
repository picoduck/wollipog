import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_ORCHESTRATOR_DEFAULTS,
  PROTOCOL_VERSION,
} from "@wollipog/protocol";
import {
  stopControlPlaneProcess,
  waitForControlPlaneListeningPort,
} from "@wollipog/test-support/control-plane-process";
import { transportRunnerEnvironment } from "../../runner/src/fixtures/transport-runner-environment.js";
import { hashToken } from "./auth.js";
import { ControlPlaneDb } from "./db.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

async function stopRunner(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
}

function seedRunnerSessionFiles(
  sessionsRoot: string,
  sessionId: string,
  options: {
    status: "stopped" | "idle";
    workspacePath: string;
    artifactUploads?: "manual" | "wollipog_automatic" | "external_hosting";
    agentQuestions?: "structured" | "text" | "none";
    orchestrator?: { rootSessionId: string; depth: number; role: "root" | "child" };
  },
): void {
  const dir = join(sessionsRoot, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.ndjson"), "");
  const meta: Record<string, unknown> = {
    sessionId,
    workspaceId: "ws-pref-sync",
    workspacePath: options.workspacePath,
    repoPath: options.workspacePath,
    agentId: "claude-code",
    driver: "claude-code",
    command: "claude",
    args: [],
    env: {},
    context: { kind: "native" },
    useWorktree: false,
    worktreePath: null,
    worktreePending: false,
    status: options.status,
    title: sessionId,
    titleSource: "generated",
    config: {},
    projectMemory: { projectId: null, sharing: "separate" },
    ...(options.artifactUploads !== undefined ? { artifactUploads: options.artifactUploads } : {}),
    ...(options.agentQuestions !== undefined ? { agentQuestions: options.agentQuestions } : {}),
    ...(options.orchestrator ? { orchestrator: options.orchestrator } : {}),
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    preview: null,
    pendingApproval: null,
    adopted: false,
    indexReset: true,
    seq: 0,
    logEpoch: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    turnCount: 0,
    forkPoints: {},
  };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2));
}

function readDiskMeta(sessionsRoot: string, sessionId: string): {
  artifactUploads?: string;
  agentQuestions?: string;
  promptSuggestions?: boolean;
  updatedAt: number;
} {
  return JSON.parse(readFileSync(join(sessionsRoot, sessionId, "meta.json"), "utf8")) as {
    artifactUploads?: string;
    agentQuestions?: string;
    promptSuggestions?: boolean;
    updatedAt: number;
  };
}

test(
  "registration preference sync keeps runner heartbeats responsive under slow storage and never interrupts campaigns (#5219)",
  { timeout: 60_000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), "wollipog-pref-sync-e2e-"));
    const dbPath = join(temp, "control-plane.db");
    const workspacePath = join(temp, "workspace");
    mkdirSync(workspacePath, { recursive: true });
    const runnerEnv = transportRunnerEnvironment(temp);
    const runnerDataDir = runnerEnv.RUNNER_DATA_DIR!;
    const sessionsRoot = join(runnerDataDir, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });

    const runnerId = "runner-pref-sync";
    const token = "wollipogr_prefsync000000000000000000000000000001";
    const retainedCount = 300;
    const campaignRootId = "s_campaign_root";
    const campaignChildId = "s_campaign_child";

    // Seed control-plane DB and matching runner disk inventory. Every retained session initially
    // lacks `agentQuestions` and carries `artifactUploads: "manual"`, while the user's preferences
    // are `wollipog_automatic` and `structured`, so Pass 1 forces a full initial synchronization
    // across all retained sessions.
    const db = ControlPlaneDb.open(dbPath);
    try {
      const identity = db.localIdentityContext();
      const localUserId = identity.userId;
      db.setArtifactUploadPreference(localUserId, "wollipog_automatic");
      db.setAgentQuestionPreference(localUserId, "structured");
      db.issueRunnerCredential({
        credentialId: "rcred_pref_sync_test",
        runnerId,
        organizationId: identity.organizationId,
        ownerKind: "organization",
        ownerId: identity.organizationId,
        label: "Pref Sync Test",
        tokenHash: hashToken(token),
        createdByUserId: localUserId,
        now: Date.now(),
        expiresAt: Date.now() + 300_000,
      });
      db.registerRunner(
        {
          runnerId,
          hostname: "pref-sync-host",
          os: "linux",
          version: "1.0.0",
          agents: [],
          workspaces: [{ id: "ws-pref-sync", name: "Repo", path: workspacePath }],
        },
        1_000,
        PROTOCOL_VERSION,
      );

      const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
      db.createSession({
        id: campaignRootId,
        runnerId,
        workspaceId: "ws-pref-sync",
        agentId: "claude-code",
        title: "Active Campaign Root",
        useWorktree: false,
        driver: "claude-code",
        config: {},
        role: "orchestrator",
        orchestratorPolicy: policy,
        now: 1_000,
      });
      db.updateSessionStatus(campaignRootId, "idle", 1_000);
      seedRunnerSessionFiles(sessionsRoot, campaignRootId, {
        status: "idle",
        workspacePath,
        artifactUploads: "manual",
        orchestrator: { rootSessionId: campaignRootId, depth: 0, role: "root" },
      });

      db.createSession({
        id: campaignChildId,
        runnerId,
        workspaceId: "ws-pref-sync",
        agentId: "claude-code",
        title: "Active Campaign Child",
        useWorktree: false,
        driver: "claude-code",
        config: {},
        parentSessionId: campaignRootId,
        now: 1_000,
      });
      db.updateSessionStatus(campaignChildId, "idle", 1_000);
      seedRunnerSessionFiles(sessionsRoot, campaignChildId, {
        status: "idle",
        workspacePath,
        artifactUploads: "manual",
        orchestrator: { rootSessionId: campaignRootId, depth: 1, role: "child" },
      });

      db.raw().exec("BEGIN");
      try {
        for (let i = 0; i < retainedCount; i++) {
          const id = `s_retained_${String(i).padStart(4, "0")}`;
          db.createSession({
            id,
            runnerId,
            workspaceId: "ws-pref-sync",
            agentId: "claude-code",
            title: `Retained ${i}`,
            useWorktree: false,
            driver: "claude-code",
            config: {},
            now: 1_000 + i,
          });
          db.updateSessionStatus(id, "stopped", 1_000 + i, { cause: "unrecorded", confirmation: "runner_terminal" });
          db.raw().prepare("UPDATE sessions SET archived=1 WHERE id=?").run(id);
          seedRunnerSessionFiles(sessionsRoot, id, {
            status: "stopped",
            workspacePath,
            artifactUploads: "manual",
          });
        }
        db.raw().exec("COMMIT");
      } catch (error) {
        db.raw().exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }

    // Preload injected into the runner process to simulate slow storage (10 ms per fsync):
    // - Synchronous fsyncSync busy-waits 10 ms on the main thread (500 sessions x 2 syncs = 10 s,
    //   which blows the 1.5 s heartbeat timeout if preference replay writes synchronously).
    // - Async FileHandle.prototype.sync delays 10 ms off the main thread so heartbeats stay alive.
    const preloadPath = join(temp, "slow-storage-preload.mjs");
    writeFileSync(
      preloadPath,
      `import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { performance } from "node:perf_hooks";

const delayMs = Number(process.env.WOLLIPOG_TEST_FSYNC_DELAY_MS ?? "10");
let syncFsyncCount = 0;
let asyncSyncCount = 0;
const origFsyncSync = fs.fsyncSync;
fs.fsyncSync = function patchedFsyncSync(fd) {
  syncFsyncCount++;
  const until = performance.now() + delayMs;
  while (performance.now() < until) { /* simulate slow blocking fsync */ }
  return origFsyncSync.call(fs, fd);
};
syncBuiltinESMExports();

const origOpen = fsp.open;
fsp.open = async function patchedOpen(...args) {
  const handle = await origOpen.apply(fsp, args);
  const origSync = handle.sync.bind(handle);
  handle.sync = async function patchedSync() {
    asyncSyncCount++;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return origSync();
  };
  return handle;
};
syncBuiltinESMExports();

setInterval(() => {
  console.error("FSYNC_STATS=" + JSON.stringify({ syncFsyncCount, asyncSyncCount }));
}, 250).unref();
`,
    );

    let cpOutput = "";
    const cp = spawn(process.execPath, ["--import", "tsx", "apps/control-plane/src/index.ts"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CONTROL_PLANE_HOST: "127.0.0.1",
        CONTROL_PLANE_PORT: "0",
        CONTROL_PLANE_DB: dbPath,
        // Tight heartbeat budget: 500 ms interval -> 1,500 ms disconnect timeout.
        CONTROL_PLANE_HEARTBEAT_MS: "500",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    cp.stdout?.on("data", (chunk) => { cpOutput = (cpOutput + String(chunk)).slice(-128_000); });
    cp.stderr?.on("data", (chunk) => { cpOutput = (cpOutput + String(chunk)).slice(-128_000); });

    let runner: ChildProcess | null = null;
    let readDb: DatabaseSync | undefined;
    t.after(async () => {
      if (runner) await stopRunner(runner);
      await stopControlPlaneProcess(cp);
      readDb?.close();
      rmSync(temp, { recursive: true, force: true });
    });

    const cpPort = await waitForControlPlaneListeningPort(cp, { getLogs: () => cpOutput, timeoutMs: 20_000 });

    const launchRunner = (extraArgs: string[] = []) => {
      let runnerOutput = "";
      let latestStats = { syncFsyncCount: 0, asyncSyncCount: 0 };
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--import", preloadPath, "apps/runner/src/cli.ts", ...extraArgs],
        {
          cwd: REPO_ROOT,
          env: {
            ...runnerEnv,
            RUNNER_ID: runnerId,
            RUNNER_TOKEN: token,
            CONTROL_PLANE_URL: `ws://127.0.0.1:${cpPort}/runner`,
            WOLLIPOG_TEST_FSYNC_DELAY_MS: "12",
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      const capture = (chunk: unknown) => {
        const text = String(chunk);
        runnerOutput = (runnerOutput + text).slice(-128_000);
        for (const match of text.matchAll(/FSYNC_STATS=(\{[^\n]+\})/g)) {
          try { latestStats = JSON.parse(match[1]!) as typeof latestStats; } catch { /* partial line */ }
        }
      };
      child.stdout?.on("data", capture);
      child.stderr?.on("data", capture);
      return { child, output: () => runnerOutput, stats: () => latestStats };
    };

    // --- Pass 1: Initial preference synchronization across 502 sessions under slow storage ---
    const pass1 = launchRunner(["--adopt-legacy-data-dir"]);
    runner = pass1.child;

    const firstRetainedId = "s_retained_0000";
    const lastRetainedId = `s_retained_${String(retainedCount - 1).padStart(4, "0")}`;

    const deadlinePass1 = Date.now() + 25_000;
    while (Date.now() < deadlinePass1) {
      assert.equal(pass1.child.exitCode, null, `runner exited during Pass 1\n${pass1.output()}\nCP:\n${cpOutput}`);
      const rootMeta = readDiskMeta(sessionsRoot, campaignRootId);
      const childMeta = readDiskMeta(sessionsRoot, campaignChildId);
      const firstMeta = readDiskMeta(sessionsRoot, firstRetainedId);
      const lastMeta = readDiskMeta(sessionsRoot, lastRetainedId);
      if (
        cpOutput.includes(`runner online: ${runnerId}`) &&
        rootMeta.artifactUploads === "wollipog_automatic" &&
        rootMeta.agentQuestions === "none" &&
        rootMeta.promptSuggestions === true &&
        childMeta.artifactUploads === "wollipog_automatic" &&
        childMeta.agentQuestions === "none" &&
        childMeta.promptSuggestions === false &&
        firstMeta.artifactUploads === "wollipog_automatic" &&
        firstMeta.agentQuestions === "structured" &&
        firstMeta.promptSuggestions === true &&
        lastMeta.artifactUploads === "wollipog_automatic" &&
        lastMeta.agentQuestions === "structured" &&
        lastMeta.promptSuggestions === true
      ) {
        break;
      }
      await delay(50);
    }

    assert.equal(readDiskMeta(sessionsRoot, campaignRootId).agentQuestions, "none", "campaign root keeps none");
    assert.equal(readDiskMeta(sessionsRoot, campaignChildId).agentQuestions, "none", "campaign child keeps none");
    assert.equal(readDiskMeta(sessionsRoot, firstRetainedId).artifactUploads, "wollipog_automatic");
    assert.equal(readDiskMeta(sessionsRoot, firstRetainedId).agentQuestions, "structured");
    assert.equal(readDiskMeta(sessionsRoot, lastRetainedId).artifactUploads, "wollipog_automatic");
    assert.equal(readDiskMeta(sessionsRoot, lastRetainedId).agentQuestions, "structured");
    // Prompt Suggestions (#5536): a campaign's root may offer them, its child may not, and false is stored.
    assert.deepEqual([campaignRootId, campaignChildId, firstRetainedId, lastRetainedId]
      .map((id) => readDiskMeta(sessionsRoot, id).promptSuggestions), [true, false, true, true]);
    // Stay connected across multiple heartbeat intervals after sync finishes.
    await delay(1_200);

    assert.doesNotMatch(cpOutput, /runner heartbeat timed out/, `control plane timed out runner in Pass 1:\n${cpOutput}`);
    assert.doesNotMatch(pass1.output(), /control plane heartbeat unanswered/, `runner missed pongs in Pass 1:\n${pass1.output()}`);
    assert.doesNotMatch(pass1.output(), /reconnecting in/, `runner reconnected in Pass 1:\n${pass1.output()}`);
    assert.ok(pass1.stats().asyncSyncCount >= retainedCount, `expected async slow fsyncs to run off-loop (got ${JSON.stringify(pass1.stats())})`);

    readDb = new DatabaseSync(dbPath, { readOnly: true });
    const countDisconnectEvents = () => {
      const row = readDb!.prepare(
        `SELECT COUNT(*) AS count FROM session_events
          WHERE session_id IN (?, ?) AND payload LIKE '%runner disconnected — session interrupted%'`,
      ).get(campaignRootId, campaignChildId) as { count: number };
      return row.count;
    };
    const campaignStatuses = () => {
      const rows = readDb!.prepare(
        `SELECT id, status FROM sessions WHERE id IN (?, ?) ORDER BY id`,
      ).all(campaignRootId, campaignChildId) as Array<{ id: string; status: string }>;
      return Object.fromEntries(rows.map((r) => [r.id, r.status]));
    };

    assert.equal(countDisconnectEvents(), 0, "initial preference sync must not interrupt campaigns");
    const pass1Statuses = campaignStatuses();
    assert.ok(pass1Statuses[campaignRootId] !== "stopped", `campaign root was interrupted: ${JSON.stringify(pass1Statuses)}`);
    assert.equal(pass1Statuses[campaignChildId], "idle");

    // Stop Pass 1 cleanly, then wait until the control plane finishes recording Pass 1's intentional
    // shutdown disconnect before resetting campaign state for Pass 2.
    await stopRunner(pass1.child);
    runner = null;
    const disconnectDeadline = Date.now() + 10_000;
    while (countDisconnectEvents() < 2 && Date.now() < disconnectDeadline) {
      await delay(50);
    }
    assert.equal(countDisconnectEvents(), 2, "control plane recorded Pass 1's intentional shutdown before Pass 2");
    // Reset campaign sessions to their active pre-disconnect states and clear the disconnect events
    // from Pass 1's intentional test restart so Pass 2 asserts 0 new interruptions.
    const resetDb = new DatabaseSync(dbPath);
    try {
      // The control plane is still writing; wait out brief contention as other live DB fixtures do.
      resetDb.exec("PRAGMA busy_timeout=5000");
      resetDb.prepare(`DELETE FROM session_events WHERE session_id IN (?, ?)`).run(campaignRootId, campaignChildId);
      resetDb.prepare(`UPDATE sessions SET status=? WHERE id=?`).run(pass1Statuses[campaignRootId]!, campaignRootId);
      resetDb.prepare(`UPDATE sessions SET status='idle' WHERE id=?`).run(campaignChildId);
    } finally {
      resetDb.close();
    }

    // Campaign root intentionally records restart-recovery metadata on a fresh runner process;
    // every retained session and campaign child must have zero metadata rewrites on Pass 2.
    const unchangedIds = [
      campaignChildId,
      ...Array.from({ length: retainedCount }, (_, i) => `s_retained_${String(i).padStart(4, "0")}`),
    ];
    const beforePass2 = new Map(
      unchangedIds.map((id) => {
        const metaFile = join(sessionsRoot, id, "meta.json");
        const st = statSync(metaFile, { bigint: true });
        return [id, { ino: st.ino, mtimeNs: st.mtimeNs, updatedAt: readDiskMeta(sessionsRoot, id).updatedAt }];
      }),
    );

    const cpOnlineCountBeforePass2 = (cpOutput.match(new RegExp(`runner online: ${runnerId}`, "g")) ?? []).length;

    // --- Pass 2: Subsequent reconnect with all 302 sessions unchanged ---
    const pass2 = launchRunner();
    runner = pass2.child;

    const deadlinePass2 = Date.now() + 15_000;
    while (Date.now() < deadlinePass2) {
      assert.equal(pass2.child.exitCode, null, `runner exited during Pass 2\n${pass2.output()}\nCP:\n${cpOutput}`);
      const onlineCount = (cpOutput.match(new RegExp(`runner online: ${runnerId}`, "g")) ?? []).length;
      if (onlineCount > cpOnlineCountBeforePass2) break;
      await delay(50);
    }
    assert.ok(
      (cpOutput.match(new RegExp(`runner online: ${runnerId}`, "g")) ?? []).length > cpOnlineCountBeforePass2,
      `runner never came online in Pass 2\n${pass2.output()}\nCP:\n${cpOutput}`,
    );

    // Wait across multiple heartbeat intervals to give any preference replay plenty of time to settle.
    await delay(1_500);

    for (const id of unchangedIds) {
      const metaFile = join(sessionsRoot, id, "meta.json");
      const st = statSync(metaFile, { bigint: true });
      const prev = beforePass2.get(id)!;
      assert.equal(st.ino, prev.ino, `unchanged reconnect must not rewrite ${id}/meta.json`);
      assert.equal(st.mtimeNs, prev.mtimeNs, `unchanged reconnect must not touch mtime of ${id}/meta.json`);
      assert.equal(readDiskMeta(sessionsRoot, id).updatedAt, prev.updatedAt, `unchanged reconnect must not bump updatedAt of ${id}`);
    }
    assert.equal(pass2.stats().asyncSyncCount, 0, `unchanged reconnect must perform zero async metadata fsyncs (${JSON.stringify(pass2.stats())})`);
    assert.doesNotMatch(cpOutput, /runner heartbeat timed out/, `control plane timed out runner in Pass 2:\n${cpOutput}`);
    assert.doesNotMatch(pass2.output(), /control plane heartbeat unanswered/, `runner missed pongs in Pass 2:\n${pass2.output()}`);
    assert.doesNotMatch(pass2.output(), /reconnecting in/, `runner reconnected in Pass 2:\n${pass2.output()}`);
    assert.equal(countDisconnectEvents(), 0, "subsequent reconnect preference replay must not interrupt campaigns");
    const pass2Statuses = campaignStatuses();
    assert.ok(pass2Statuses[campaignRootId] !== "stopped", `campaign root was interrupted in Pass 2: ${JSON.stringify(pass2Statuses)}`);
    assert.equal(pass2Statuses[campaignChildId], "idle");
  },
);
