import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import { runnerFrameBypassesInventory } from "./runner-frame-queue.js";
import { SessionsService } from "./sessions.js";

function noopLogger() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
}

function fakeSocket(frames?: string[]) {
  return {
    readyState: 1,
    OPEN: 1,
    send: (data: string) => { frames?.push(data); },
    close: () => {},
    terminate: () => {},
    on: () => {},
    ping: () => {},
  } as never;
}

test("campaign RPC replies and assistant credentials bypass register inventory queue", () => {
  for (const frameType of [
    "owner_administration_result",
    "campaign_issue_scope_result",
    "campaign_launch_inspection_result",
    "campaign_command_result",
    "github_issue_closure_result",
    "assistant_credential",
  ]) {
    assert.equal(
      runnerFrameBypassesInventory(frameType),
      true,
      `${frameType} must bypass RunnerFrameQueue inventory drain`,
    );
  }
});

test("reconnect hydration skips unchanged terminal UI fanout and coalesces project_upsert broadcasts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-cp-perf-"));
  const db = ControlPlaneDb.open(join(dir, "cp.sqlite"));
  try {
    const now = Date.now();
    const runnerId = "r_perf";
    db.registerRunner({
      runnerId,
      hostname: "perf-host",
      os: "linux",
      version: "0.40.0",
      agents: [{
        id: "claude-code",
        name: "Claude Code",
        command: "claude",
        args: [],
        env: {},
        driver: "claude-code",
        context: { kind: "native" },
        available: true,
        capabilities: { models: [], permissionModes: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false, orchestratorAdditive: true },
      }],
      workspaces: [{ id: "ws_1", name: "repo", path: "/tmp/repo" }],
    }, now, 200);
    const project = db.createProject({ name: "Perf Project", now });
    const loc = db.addProjectLocation(project.id, { runnerId, workspaceId: "ws_1" }, now);

    const sessionCount = 80;
    db.runnerDisconnectTransaction(() => {
      for (let i = 0; i < sessionCount; i++) {
        db.createSession({
          id: `s_${i}`,
          runnerId,
          workspaceId: "ws_1",
          workspacePath: "/tmp/repo",
          projectId: project.id,
          projectLocationId: loc.id,
          agentId: "claude-code",
          driver: "claude-code",
          title: `Session ${i}`,
          config: {},
          useWorktree: false,
          now: now - 10_000 + i,
        });
      }
    });

    const uiFrames: string[] = [];
    const hub = new Hub(db);
    hub.attachRunner(runnerId, fakeSocket(), 200);
    hub.addUiClient(fakeSocket(uiFrames));
    const svc = new SessionsService(db, hub, noopLogger());

    // Disconnect: failRunnerSessions should coalesce project_upsert to once per affected project.
    uiFrames.length = 0;
    svc.failRunnerSessions(runnerId);
    const disconnectProjectUpserts = uiFrames.filter((raw) => JSON.parse(raw).type === "project_upsert");
    assert.equal(disconnectProjectUpserts.length, 1, "failRunnerSessions should broadcast project_upsert once per project");

    // Reconnect #1: hydrate all terminal sessions; project_upsert still coalesces to once.
    const snapshots = Array.from({ length: sessionCount }, (_, i) => ({
      id: `s_${i}`,
      workspaceId: "ws_1",
      repoPath: "/tmp/repo",
      worktreePath: null,
      agentId: "claude-code",
      driver: "claude-code" as const,
      command: "claude",
      args: [],
      status: "stopped" as const,
      title: `Session ${i}`,
      config: {},
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      preview: null,
      pendingApproval: null,
      seq: 0,
      createdAt: now - 10_000 + i,
      updatedAt: now - 5_000,
    }));

    uiFrames.length = 0;
    await svc.hydrateRunnerSessionsCooperatively(runnerId, snapshots as never, { isCurrent: () => true });
    const firstProjectUpserts = uiFrames.filter((raw) => JSON.parse(raw).type === "project_upsert");
    assert.ok(firstProjectUpserts.length <= 1, `expected <= 1 project_upsert on first hydration, got ${firstProjectUpserts.length}`);

    // Reconnect #2: identical unchanged terminal snapshots must emit zero session_upsert frames.
    uiFrames.length = 0;
    await svc.hydrateRunnerSessionsCooperatively(runnerId, snapshots as never, { isCurrent: () => true });
    const secondSessionUpserts = uiFrames.filter((raw) => JSON.parse(raw).type === "session_upsert");
    assert.equal(secondSessionUpserts.length, 0, "unchanged terminal snapshots should not fan out session_upsert frames");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wakeHeldSessionPromptCommands releases hold-deferred commands without bypassing retry backoff", () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-cp-wake-"));
  const db = ControlPlaneDb.open(join(dir, "cp.sqlite"));
  try {
    const now = 1_000_000;
    const runnerId = "r_wake";
    db.registerRunner({
      runnerId,
      hostname: "wake-host",
      os: "linux",
      version: "0.40.0",
      agents: [],
      workspaces: [{ id: "ws_1", name: "repo", path: "/tmp/repo" }],
    }, now, 200);
    db.createSession({
      id: "s_camp",
      runnerId,
      workspaceId: "ws_1",
      workspacePath: "/tmp/repo",
      agentId: "claude-code",
      driver: "claude-code",
      title: "Campaign",
      config: {},
      useWorktree: false,
      now,
    });

    // Command 1: hold-deferred (attempt_count = 0, next_attempt_at = now + 10_000)
    db.stageRetriableSessionPromptCommand({
      baseCommandId: "campaign_resume_1",
      sessionId: "s_camp",
      runnerId,
      payloadJson: "{}",
      payloadSha256: "a".repeat(64),
      expiresAt: now + 60_000,
      now,
    });
    db.deferSessionPromptCommand("campaign_resume_1", now + 10_000, now);

    // Command 2: already attempted and in transport retry backoff (attempt_count = 1)
    db.stageRetriableSessionPromptCommand({
      baseCommandId: "prompt_retry_1",
      sessionId: "s_camp",
      runnerId,
      payloadJson: "{}",
      payloadSha256: "b".repeat(64),
      expiresAt: now + 60_000,
      now,
    });
    db.markSessionPromptCommandSent("prompt_retry_1", "req_1", now, now + 5_000);

    const woken = db.wakeHeldSessionPromptCommands("s_camp", now + 100);
    assert.equal(woken, 1, "only the hold-deferred command (attempt_count=0) should wake immediately");
    const due = db.dueSessionPromptCommands(now + 100, runnerId, 10);
    assert.deepEqual(due.map((row) => row.commandId), ["campaign_resume_1"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interactive hydrateHistory runs ahead of queued background search hydrations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-cp-prio-"));
  const db = ControlPlaneDb.open(join(dir, "cp.sqlite"));
  try {
    const now = Date.now();
    const runnerId = "r_prio";
    db.registerRunner({
      runnerId,
      hostname: "prio-host",
      os: "linux",
      version: "0.40.0",
      agents: [],
      workspaces: [{ id: "ws_1", name: "repo", path: "/tmp/repo" }],
    }, now, 200);
    for (const id of ["s_bg1", "s_bg2", "s_bg3", "s_interactive"]) {
      db.createSession({
        id,
        runnerId,
        workspaceId: "ws_1",
        workspacePath: "/tmp/repo",
        agentId: "claude-code",
        driver: "claude-code",
        title: id,
        config: {},
        useWorktree: false,
        now,
      });
    }
    const hub = new Hub(db);
    hub.attachRunner(runnerId, fakeSocket(), 200);
    const svc = new SessionsService(db, hub, noopLogger());

    const order: string[] = [];
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => { markFirstStarted = r; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    (svc as unknown as { fetchIndexedHistoryChain: (id: string) => Promise<void> }).fetchIndexedHistoryChain =
      async (id: string) => {
        order.push(id);
        if (id === "s_bg1") {
          markFirstStarted();
          await firstGate;
        }
      };

    const p1 = svc.hydrateHistory("s_bg1", { priority: "background" });
    await firstStarted;
    const p2 = svc.hydrateHistory("s_bg2", { priority: "background" });
    const p3 = svc.hydrateHistory("s_bg3", { priority: "background" });
    const pInteractive = svc.hydrateHistory("s_interactive", { priority: "interactive" });
    releaseFirst();
    await Promise.all([p1, p2, p3, pInteractive]);

    assert.deepEqual(order, ["s_bg1", "s_interactive", "s_bg2", "s_bg3"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("projectView SQL aggregation returns exact location and project session counts", () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-cp-proj-"));
  const db = ControlPlaneDb.open(join(dir, "cp.sqlite"));
  try {
    const now = Date.now();
    const runnerId = "r_proj";
    db.registerRunner({
      runnerId,
      hostname: "proj-host",
      os: "linux",
      version: "0.40.0",
      agents: [],
      workspaces: [
        { id: "ws_1", name: "a", path: "/tmp/a" },
        { id: "ws_2", name: "b", path: "/tmp/b" },
      ],
    }, now, 200);
    const project = db.createProject({ name: "Agg Project", now });
    const loc1 = db.addProjectLocation(project.id, { runnerId, workspaceId: "ws_1" }, now);
    const loc2 = db.addProjectLocation(project.id, { runnerId, workspaceId: "ws_2" }, now);

    db.createSession({
      id: "s_active", runnerId, workspaceId: "ws_1", workspacePath: "/tmp/a",
      projectId: project.id, projectLocationId: loc1.id, agentId: "claude-code", driver: "claude-code",
      title: "Active", config: {}, useWorktree: false, now,
    });
    db.createSession({
      id: "s_stopped", runnerId, workspaceId: "ws_1", workspacePath: "/tmp/a",
      projectId: project.id, projectLocationId: loc1.id, agentId: "claude-code", driver: "claude-code",
      title: "Stopped", config: {}, useWorktree: false, now,
    });
    db.updateSessionStatus("s_stopped", "stopped", now, { cause: "requested" });
    db.createSession({
      id: "s_archived", runnerId, workspaceId: "ws_2", workspacePath: "/tmp/b",
      projectId: project.id, projectLocationId: loc2.id, agentId: "claude-code", driver: "claude-code",
      title: "Archived", config: {}, useWorktree: false, archived: true, now,
    });

    const view = db.getProject(project.id)!;
    assert.equal(view.totalSessionCount, 3);
    assert.equal(view.unarchivedSessionCount, 2);
    assert.equal(view.activeSessionCount, 1);
    const v1 = view.locations.find((l) => l.id === loc1.id)!;
    const v2 = view.locations.find((l) => l.id === loc2.id)!;
    assert.equal(v1.totalSessionCount, 2);
    assert.equal(v1.unarchivedSessionCount, 2);
    assert.equal(v1.activeSessionCount, 1);
    assert.equal(v2.totalSessionCount, 1);
    assert.equal(v2.unarchivedSessionCount, 0);
    assert.equal(v2.activeSessionCount, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failRunnerSessions atomically aborts open policy hook approvals and tolerates minimal hubs and Node 22.13", () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-cp-disconnect-"));
  const db = ControlPlaneDb.open(join(dir, "cp.sqlite"));
  try {
    const now = Date.now();
    const runnerId = "r_disconnect";
    db.registerRunner({
      runnerId,
      hostname: "disconnect-host",
      os: "linux",
      version: "0.40.0",
      agents: [],
      workspaces: [{ id: "ws_1", name: "repo", path: "/tmp/repo" }],
    }, now, 200);
    db.createSession({
      id: "s_hook",
      runnerId,
      workspaceId: "ws_1",
      workspacePath: "/tmp/repo",
      agentId: "claude-code",
      driver: "claude-code",
      title: "Pending Policy Hook",
      config: {},
      useWorktree: false,
      now,
    });
    db.createSession({
      id: "s_plain",
      runnerId,
      workspaceId: "ws_1",
      workspacePath: "/tmp/repo",
      agentId: "claude-code",
      driver: "claude-code",
      title: "Plain Active Session",
      config: {},
      useWorktree: false,
      now,
    });
    const begun = db.beginPolicyHookApproval({
      sessionId: "s_hook",
      requestId: "req_hook_1",
      requestFingerprint: "fp_1",
      governancePolicyId: "pol_1",
      approval: {
        requestId: "req_hook_1",
        kind: "policy_hook",
        title: "Approve tool",
        options: [],
      },
      now,
    });
    assert.equal(begun.kind, "created");

    // Simulate Node 22.13 where DatabaseSync.prototype.isTransaction does not exist (undefined).
    const dbHolder = db as unknown as { db: object };
    const realRawDb = dbHolder.db;
    dbHolder.db = new Proxy(realRawDb, {
      get(target, prop) {
        if (prop === "isTransaction") return undefined;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      const notifiedSessions: string[] = [];
      const minimalHub = {
        isRunnerOnline: () => false,
        sessionEvent: () => {},
        sessionChangedById: (id: string) => { notifiedSessions.push(id); },
        sessionChanged: () => {},
      } as unknown as Hub;
      const svc = new SessionsService(db, minimalHub, noopLogger());

      svc.failRunnerSessions(runnerId);

      assert.equal(db.getSession("s_hook")?.status, "stopped");
      assert.equal(db.getSession("s_plain")?.status, "stopped");
      assert.equal(db.getPolicyHookApproval("s_hook", "req_hook_1")?.status, "denied");
      assert.equal(db.listEvents("s_hook").some((ev) => ev.payload.kind === "stderr"), true);
      assert.equal(db.listEvents("s_plain").some((ev) => ev.payload.kind === "stderr"), true);
      assert.deepEqual(notifiedSessions.sort(), ["s_hook", "s_plain"]);
    } finally {
      dbHolder.db = realRawDb;
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
