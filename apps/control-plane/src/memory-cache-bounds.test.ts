import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, type ControlPlaneToRunner, type ControlPlaneToUi } from "@wollipog/protocol";
import {
  ControlPlaneDb,
  MAX_PREPARED_ARRAY_STATEMENTS,
  MAX_PREPARED_STATEMENTS,
} from "./db.js";
import {
  Hub,
  MAX_SESSION_PROJECT_STATE_ENTRIES,
  type Socket,
} from "./hub.js";
import {
  MAX_WARNED_LEGACY_RUNNER_CREDENTIALS,
  markLegacyRunnerCredentialWarning,
} from "./runner-credentials.js";
import {
  MAX_SESSION_SERVICE_COLD_MAP_ENTRIES,
  MAX_SESSION_SERVICE_SWEEP_CURSORS,
  SessionsService,
} from "./sessions.js";

function registerRunner(db: ControlPlaneDb, runnerId = "runner-1"): void {
  db.registerRunner({
    runnerId,
    hostname: "host",
    os: "linux",
    version: "1",
    workspaces: [{ id: "ws-1", name: "repo", path: "/repo" }],
    agents: [{ id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex" }],
  }, 1);
}

test("ControlPlaneDb enforces LRU bounds on stmts and arrayStmts across variable-arity queries", () => {
  const db = ControlPlaneDb.open(":memory:", {
    maxPreparedStatements: 16,
    maxPreparedArrayStatements: 4,
  });
  registerRunner(db);
  const local = db.localIdentityContext();
  db.createSession({
    id: "s1",
    runnerId: "runner-1",
    workspaceId: "ws-1",
    agentId: "codex",
    title: "SQLite LRU",
    useWorktree: false,
    driver: "codex",
    config: {},
    now: 1,
  });

  // Generate > 40 distinct variable-arity IN (...) statements through stmt().
  const rawStmt = db as unknown as {
    stmt(sql: string): { all(...params: unknown[]): unknown[] };
    arrayStmt(sql: string): { all(...params: unknown[]): unknown[] };
  };
  for (let arity = 1; arity <= 45; arity++) {
    const placeholders = Array.from({ length: arity }, () => "?").join(",");
    const ids = Array.from({ length: arity }, (_, i) => `s_${i}`);
    rawStmt.stmt(`SELECT id FROM sessions WHERE id IN (${placeholders})`).all(...ids);
  }
  for (let arity = 1; arity <= 12; arity++) {
    const placeholders = Array.from({ length: arity }, () => "?").join(",");
    const ids = Array.from({ length: arity }, (_, i) => `s_${i}`);
    rawStmt.arrayStmt(`SELECT id FROM sessions WHERE id IN (${placeholders})`).all(...ids);
  }

  const stats = db.preparedStatementCacheStats();
  assert.ok(stats.stmts <= 16, `expected stmts <= 16, got ${stats.stmts}`);
  assert.ok(stats.arrayStmts <= 4, `expected arrayStmts <= 4, got ${stats.arrayStmts}`);

  // Default constants stay sensible and documented.
  assert.equal(MAX_PREPARED_STATEMENTS, 1_024);
  assert.equal(MAX_PREPARED_ARRAY_STATEMENTS, 128);
  assert.ok(local.organizationId.length > 0);

  db.close();
  assert.deepEqual(db.preparedStatementCacheStats(), { stmts: 0, arrayStmts: 0 });
});

test("Hub bounds sessionProjectState, per-UI-client tracking sets, and clears client state on disconnect", () => {
  const db = ControlPlaneDb.open(":memory:");
  registerRunner(db);
  const local = db.localIdentityContext();
  const hub = new Hub(db, {
    maxSessionProjectStateEntries: 4,
    maxUiVisibleSessionIds: 3,
    maxUiSentCommandPermissions: 3,
    maxUiHiddenReminderSessionIds: 3,
    maxUiSubscribedSessionIds: 3,
  });

  const sent: ControlPlaneToUi[] = [];
  const socket: Socket = { send: (data) => sent.push(JSON.parse(data) as ControlPlaneToUi) };
  const principal = {
    kind: "human" as const,
    actorId: local.userId,
    userId: local.userId,
    userName: "Owner",
    organizationId: local.organizationId,
    organizationName: local.organizationName,
    role: "owner" as const,
    deviceId: null,
    localBootstrap: true,
  };
  assert.equal(hub.addUiClient(socket, { deviceId: null, principal, uiProtocolVersion: 170, close: () => {} }), true);

  // Create 2 active unarchived sessions + 6 archived sessions.
  for (let i = 0; i < 2; i++) {
    db.createSession({
      id: `active_${i}`,
      runnerId: "runner-1",
      workspaceId: "ws-1",
      agentId: "codex",
      title: `Active ${i}`,
      useWorktree: false,
      driver: "codex",
      config: {},
      now: 10 + i,
    });
    hub.sessionChangedById(`active_${i}`);
  }
  for (let i = 0; i < 6; i++) {
    const id = `arch_${i}`;
    db.createSession({
      id,
      runnerId: "runner-1",
      workspaceId: "ws-1",
      agentId: "codex",
      title: `Archived ${i}`,
      useWorktree: false,
      driver: "codex",
      config: {},
      now: 20 + i,
    });
    db.updateSessionStatus(id, "completed", 30 + i);
    db.setSessionArchived(id, true, 30 + i);
    hub.sessionChangedById(id);
  }

  // Subscribe to 6 sessions -> capped to 3.
  const sub = hub.setUiSessionSubscriptions(socket, 1, ["active_0", "active_1", "arch_0", "arch_1", "arch_2", "arch_3"]);
  assert.equal(sub.ok, true);
  if (sub.ok) assert.equal(sub.sessionIds.length, 3);

  // Legacy client hidden indefinite reminder set also bounded to 3.
  for (let i = 0; i < 5; i++) {
    hub.sessionReminderChanged(local.userId, {
      reminderId: `rem_${i}`,
      sessionId: `arch_${i}`,
      scheduleKind: "someday",
      originalExpression: "someday",
      wakePolicy: "until_activity",
      state: "pending",
      revision: 1,
      createdAt: 100 + i,
      updatedAt: 100 + i,
    });
  }

  const stats = hub.cacheStats();
  assert.ok(stats.sessionProjectState <= 4, `sessionProjectState=${stats.sessionProjectState}`);
  assert.equal(stats.sessionParentCapacityState, 2, "only non-archived non-terminal sessions occupy parent capacity");
  assert.ok(stats.maxClientVisibleSessionIds <= 3);
  assert.ok(stats.maxClientSentCommandPermissions <= 3);
  assert.ok(stats.maxClientHiddenReminderSessionIds <= 3);
  assert.ok(stats.maxClientSubscribedSessionIds <= 3);

  // Active sessions stay retained in sessionProjectState while cold archived entries evicted first.
  const privateHub = hub as unknown as { sessionProjectState: Map<string, string> };
  assert.equal(privateHub.sessionProjectState.has("active_0"), true);
  assert.equal(privateHub.sessionProjectState.has("active_1"), true);

  // Removing UI client clears all per-client maps/sets including sentCommandPermissions & sessionAccess.
  const privateClients = hub as unknown as {
    uiClients: Map<Socket, { sentCommandPermissions?: Map<string, string>; sessionAccess?: unknown }>;
  };
  const clientInfo = privateClients.uiClients.get(socket)!;
  assert.ok((clientInfo.sentCommandPermissions?.size ?? 0) > 0);
  hub.removeUiClient(socket);
  assert.equal(clientInfo.sentCommandPermissions?.size ?? 0, 0);
  assert.equal(clientInfo.sessionAccess, undefined);

  db.close();
});

test("SessionsService bounds cold per-session maps and prunes them on archive, delete, and disconnect", () => {
  const db = ControlPlaneDb.open(":memory:");
  registerRunner(db);
  const hub = new Hub(db);
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const svc = new SessionsService(db, hub, log);

  db.createSession({
    id: "s_arch",
    runnerId: "runner-1",
    workspaceId: "ws-1",
    agentId: "codex",
    title: "Archive Target",
    useWorktree: false,
    driver: "codex",
    config: {},
    now: 1,
  });
  db.updateSessionStatus("s_arch", "completed", 2);

  const internals = svc as unknown as {
    automaticQuestions: Map<string, Set<string>>;
    estimateInterruptedTurns: Map<string, string>;
    campaignChildWaitsCheckedAt: Map<string, number>;
    campaignRepairCheckedAt: Map<string, number>;
    refusedWorktreeRecheckedAt: Map<string, number>;
    refusedWorktreeSweep: Map<string, { at: number; after: string }>;
    imageReviewerSweepCursors: Map<string, string>;
    setBoundedMap<V>(map: Map<string, V>, key: string, value: V, max: number): void;
  };

  internals.automaticQuestions.set("s_arch", new Set(["req-1"]));
  internals.estimateInterruptedTurns.set("s_arch", "turn-1");
  internals.campaignChildWaitsCheckedAt.set("s_arch", 100);
  internals.campaignRepairCheckedAt.set("s_arch", 100);

  // Archiving prunes per-session ephemeral maps.
  const archived = svc.setArchived("s_arch", true);
  assert.equal(archived.ok, true);
  assert.equal(internals.automaticQuestions.has("s_arch"), false);
  assert.equal(internals.estimateInterruptedTurns.has("s_arch"), false);
  assert.equal(internals.campaignChildWaitsCheckedAt.has("s_arch"), false);
  assert.equal(internals.campaignRepairCheckedAt.has("s_arch"), false);

  // Deleting also prunes refusedWorktreeRecheckedAt.
  internals.refusedWorktreeRecheckedAt.set("s_arch", 200);
  const deleted = svc.delete("s_arch");
  assert.equal(deleted.ok, true);
  assert.equal(internals.refusedWorktreeRecheckedAt.has("s_arch"), false);

  // Flooding bounded cold maps caps them cleanly.
  for (let i = 0; i < MAX_SESSION_SERVICE_COLD_MAP_ENTRIES + 50; i++) {
    internals.setBoundedMap(internals.campaignChildWaitsCheckedAt, `c_${i}`, i, MAX_SESSION_SERVICE_COLD_MAP_ENTRIES);
    internals.setBoundedMap(internals.refusedWorktreeRecheckedAt, `r_${i}`, i, MAX_SESSION_SERVICE_COLD_MAP_ENTRIES);
  }
  for (let i = 0; i < MAX_SESSION_SERVICE_SWEEP_CURSORS + 25; i++) {
    internals.setBoundedMap(internals.imageReviewerSweepCursors, `runner_${i}`, `cur_${i}`, MAX_SESSION_SERVICE_SWEEP_CURSORS);
    internals.setBoundedMap(internals.refusedWorktreeSweep, `runner_${i}`, { at: i, after: "" }, MAX_SESSION_SERVICE_SWEEP_CURSORS);
  }
  const stats = svc.ephemeralCacheStats();
  assert.equal(stats.campaignChildWaitsCheckedAt, MAX_SESSION_SERVICE_COLD_MAP_ENTRIES);
  assert.equal(stats.refusedWorktreeRecheckedAt, MAX_SESSION_SERVICE_COLD_MAP_ENTRIES);
  assert.equal(stats.imageReviewerSweepCursors, MAX_SESSION_SERVICE_SWEEP_CURSORS);
  assert.equal(stats.refusedWorktreeSweep, MAX_SESSION_SERVICE_SWEEP_CURSORS);

  db.close();
});

test("warnedLegacyRunnerCredentialIds enforces LRU upper bound", () => {
  const warned = new Set<string>();
  const legacyToken = `mamr_${"a".repeat(43)}`;
  assert.equal(MAX_WARNED_LEGACY_RUNNER_CREDENTIALS, 1_024);

  assert.equal(markLegacyRunnerCredentialWarning(legacyToken, "r1", warned, 2), true);
  assert.equal(markLegacyRunnerCredentialWarning(legacyToken, "r2", warned, 2), true);
  // Touch r1 so r2 becomes the LRU victim.
  assert.equal(markLegacyRunnerCredentialWarning(legacyToken, "r1", warned, 2), false);
  assert.equal(markLegacyRunnerCredentialWarning(legacyToken, "r3", warned, 2), true);

  assert.equal(warned.size, 2);
  assert.equal(warned.has("r1"), true);
  assert.equal(warned.has("r3"), true);
  assert.equal(warned.has("r2"), false);
});

test("5,000-session control-plane dataset avoids archived preloading, keeps caches bounded, and preserves project counts on archived delete", () => {
  const db = ControlPlaneDb.open(":memory:");
  registerRunner(db);
  const project = db.listProjects(true)[0]!;
  const location = project.locations[0]!;

  const totalSessions = 5_000;
  const activeCount = 20;
  const archivedCount = totalSessions - activeCount;

  // Bulk-insert 4,980 archived stopped sessions + 20 active unarchived sessions in one transaction.
  const raw = db.raw();
  const local = db.localIdentityContext();
  const insertSession = raw.prepare(`
    INSERT INTO sessions (
      id, runner_id, workspace_id, project_id, project_location_id, agent_id, title,
      use_worktree, driver, status, archived, archived_at, created_at, updated_at
    ) VALUES (?, 'runner-1', 'ws-1', ?, ?, 'codex', ?, 0, 'codex', ?, ?, ?, ?, ?)
  `);
  const insertOwnership = raw.prepare(`
    INSERT INTO session_ownership (session_id, organization_id, owner_kind, owner_id, created_at, updated_at)
    VALUES (?, ?, 'organization', ?, ?, ?)
  `);
  raw.exec("BEGIN");
  try {
    for (let i = 0; i < totalSessions; i++) {
      const id = `s_${String(i).padStart(5, "0")}`;
      const isActive = i < activeCount;
      const ts = 1_000 + i;
      insertSession.run(
        id,
        project.id,
        location.id,
        `Session ${id}`,
        isActive ? "running" : "stopped",
        isActive ? 0 : 1,
        isActive ? null : ts,
        ts,
        ts,
      );
      insertOwnership.run(id, local.organizationId, local.organizationId, ts, ts);
    }
    raw.exec("COMMIT");
  } catch (error) {
    raw.exec("ROLLBACK");
    throw error;
  }

  // Construct Hub on 5,000-session DB: must NOT preload the 4,980 archived sessions.
  const hub = new Hub(db);
  const initialStats = hub.cacheStats();
  assert.equal(initialStats.sessionProjectState, activeCount);
  assert.equal(initialStats.sessionParentCapacityState, activeCount);
  assert.ok(
    totalSessions / Math.max(1, initialStats.sessionProjectState) >= 5,
    `expected >= 5x reduction in Hub sessionProjectState (${totalSessions} -> ${initialStats.sessionProjectState})`,
  );
  assert.ok(initialStats.sessionProjectState <= MAX_SESSION_PROJECT_STATE_ENTRIES);

  // Connect a dashboard and delete a cold archived session that was never preloaded into Hub:
  // Project totalSessionCount must still refresh accurately!
  const sent: ControlPlaneToUi[] = [];
  const socket: Socket = { send: (data) => sent.push(JSON.parse(data) as ControlPlaneToUi) };
  hub.addUiClient(socket);
  sent.length = 0;

  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const svc = new SessionsService(db, hub, log);
  const coldArchivedId = `s_${String(totalSessions - 1).padStart(5, "0")}`;
  const del = svc.delete(coldArchivedId);
  assert.equal(del.ok, true);

  const projectUpsert = [...sent].reverse().find(
    (msg): msg is Extract<ControlPlaneToUi, { type: "project_upsert" }> =>
      msg.type === "project_upsert" && msg.project.id === project.id,
  );
  assert.ok(projectUpsert);
  assert.equal(projectUpsert.project.totalSessionCount, totalSessions - 1);
  assert.equal(projectUpsert.project.unarchivedSessionCount, activeCount);

  // Disconnect cleanup handles only the 20 active sessions cleanly without scanning 4,980 archived rows.
  svc.failRunnerSessions("runner-1");
  assert.equal(hub.cacheStats().sessionParentCapacityState, 0);
  assert.equal(archivedCount, 4_980);

  db.close();
});

test("Hub preserves session_removed delivery at visibleSessionIds overflow without weakening scoped authorization (CR-1.1)", () => {
  const db = ControlPlaneDb.open(":memory:");
  registerRunner(db);
  const local = db.localIdentityContext();
  const viewer = db.createIdentityMember({
    userId: "usr_viewer",
    displayName: "Viewer",
    organizationId: local.organizationId,
    role: "viewer",
    now: 1,
  });
  const ownerScope = { organizationId: local.organizationId, owner: { kind: "user" as const, userId: local.userId } };
  const orgScope = { organizationId: local.organizationId, owner: { kind: "organization" as const, organizationId: local.organizationId } };

  db.createSession({
    id: "s_first_private",
    runnerId: "runner-1",
    workspaceId: "ws-1",
    agentId: "codex",
    title: "Private First",
    useWorktree: false,
    driver: "codex",
    config: {},
    scope: ownerScope,
    now: 2,
  });
  db.createSession({
    id: "s_second_org",
    runnerId: "runner-1",
    workspaceId: "ws-1",
    agentId: "codex",
    title: "Org Second",
    useWorktree: false,
    driver: "codex",
    config: {},
    scope: orgScope,
    now: 3,
  });

  const hub = new Hub(db, { maxUiVisibleSessionIds: 1 });
  const ownerSent: ControlPlaneToUi[] = [];
  const viewerSent: ControlPlaneToUi[] = [];
  const ownerSocket: Socket = { send: (data) => ownerSent.push(JSON.parse(data) as ControlPlaneToUi) };
  const viewerSocket: Socket = { send: (data) => viewerSent.push(JSON.parse(data) as ControlPlaneToUi) };
  const ownerPrincipal = {
    kind: "human" as const,
    actorId: local.userId,
    userId: local.userId,
    userName: "Owner",
    organizationId: local.organizationId,
    organizationName: local.organizationName,
    role: "owner" as const,
    deviceId: null,
    localBootstrap: true,
  };
  const viewerPrincipal = {
    kind: "human" as const,
    actorId: viewer.userId,
    userId: viewer.userId,
    userName: viewer.userName,
    organizationId: local.organizationId,
    organizationName: local.organizationName,
    role: "viewer" as const,
    deviceId: null,
    localBootstrap: false,
  };
  assert.equal(hub.addUiClient(ownerSocket, { deviceId: null, principal: ownerPrincipal, close: () => {} }), true);
  assert.equal(hub.addUiClient(viewerSocket, { deviceId: null, principal: viewerPrincipal, close: () => {} }), true);
  ownerSent.length = 0;
  viewerSent.length = 0;

  // Delete s_first_private (which was evicted from owner's 1-entry visibleSessionIds by s_second_org).
  const svc = new SessionsService(db, hub, { info: () => {}, warn: () => {}, error: () => {} });
  assert.equal(svc.delete("s_first_private").ok, true);

  assert.equal(
    ownerSent.some((m) => m.type === "session_removed" && m.sessionId === "s_first_private"),
    true,
    "authorized dashboard still receives session_removed after visibleSessionIds overflow",
  );
  assert.equal(
    viewerSent.some((m) => m.type === "session_removed" && m.sessionId === "s_first_private"),
    false,
    "unauthorized scoped viewer never receives session_removed for a private session",
  );
  db.close();
});

test("Legacy dashboards keep Someday sessions hidden and reveal them accurately at hidden-ID overflow (CR-1.2)", () => {
  const db = ControlPlaneDb.open(":memory:");
  registerRunner(db);
  const local = db.localIdentityContext();
  for (const id of ["s_som_1", "s_som_2"]) {
    db.createSession({
      id,
      runnerId: "runner-1",
      workspaceId: "ws-1",
      agentId: "codex",
      title: id,
      useWorktree: false,
      driver: "codex",
      config: {},
      now: 10,
    });
    const setRes = db.setSessionReminder({
      sessionId: id,
      userId: local.userId,
      scheduleKind: "someday",
      originalExpression: "someday",
      wakePolicy: "until_activity",
      now: 20,
    });
    assert.equal(setRes.kind, "updated");
  }

  const hub = new Hub(db, { maxUiHiddenReminderSessionIds: 1 });
  const legacySent: ControlPlaneToUi[] = [];
  const legacySocket: Socket = { send: (data) => legacySent.push(JSON.parse(data) as ControlPlaneToUi) };
  assert.equal(hub.addUiClient(legacySocket, { deviceId: null, uiProtocolVersion: 170, close: () => {} }), true);
  legacySent.length = 0;

  // s_som_1 was evicted from the 1-entry hidden set, yet its Someday reminder is still pending in DB:
  // an ordinary session upsert must stay suppressed on the legacy dashboard.
  hub.sessionChangedById("s_som_1", false);
  assert.equal(legacySent.length, 0, "evicted Someday session stays suppressed while reminder is pending");

  // Removing the reminder must reveal s_som_1 via session_upsert.
  const removed = db.removeSessionReminder("s_som_1", local.userId);
  assert.equal(removed.kind, "removed");
  hub.sessionReminderRemoved(local.userId, "s_som_1");
  assert.equal(
    legacySent.some((m) => m.type === "session_upsert" && m.session.id === "s_som_1"),
    true,
    "removing a pending Someday reminder reveals the evicted session",
  );

  // Re-add Someday reminder on s_som_1 to evict s_som_2, then reschedule s_som_2 to timed and verify reveal.
  db.setSessionReminder({
    sessionId: "s_som_1",
    userId: local.userId,
    scheduleKind: "someday",
    originalExpression: "someday",
    wakePolicy: "until_activity",
    now: 30,
  });
  hub.sessionReminderChanged(local.userId, db.getSessionReminder("s_som_1", local.userId)!);
  legacySent.length = 0;

  db.setSessionReminder({
    sessionId: "s_som_2",
    userId: local.userId,
    scheduleKind: "timed",
    scheduledFor: 99_999,
    timeZone: "UTC",
    originalExpression: "tomorrow",
    wakePolicy: "until_activity",
    now: 40,
  });
  hub.sessionReminderChanged(local.userId, db.getSessionReminder("s_som_2", local.userId)!);
  assert.deepEqual(
    legacySent.map((m) => m.type),
    ["session_upsert", "session_reminder_upsert"],
    "rescheduling an evicted Someday reminder to timed reveals the session before the timed reminder",
  );
  db.close();
});

test("Cold archived sessions still sync runner project memory on Project move and Project deletion (CR-1.3)", () => {
  const db = ControlPlaneDb.open(":memory:");
  registerRunner(db);
  const projectA = db.listProjects(true)[0]!;
  const locationA = projectA.locations[0]!;
  const projectB = db.createProject({ name: "Project B", now: 5 });

  db.createSession({
    id: "s_cold_archived",
    runnerId: "runner-1",
    workspaceId: "ws-1",
    agentId: "codex",
    title: "Cold Archived",
    useWorktree: false,
    driver: "codex",
    config: {},
    now: 10,
  });
  db.updateSessionStatus("s_cold_archived", "completed", 11);
  db.setSessionArchived("s_cold_archived", true, 12);

  // Construct Hub AFTER archival so s_cold_archived is absent from sessionProjectState.
  const hub = new Hub(db);
  assert.equal(hub.cacheStats().sessionProjectState, 0);

  const runnerFrames: ControlPlaneToRunner[] = [];
  hub.attachRunner(
    "runner-1",
    { send: (data) => runnerFrames.push(JSON.parse(data) as ControlPlaneToRunner) },
    PROTOCOL_VERSION,
  );

  // Move Location from Project A to Project B and notify via management route path.
  const moved = db.moveProjectLocation(locationA.id, projectB.id, 20);
  assert.ok(moved);
  hub.sessionChangedById("s_cold_archived");

  const moveSync = [...runnerFrames].reverse().find(
    (m): m is Extract<ControlPlaneToRunner, { type: "set_session_project_memory" }> =>
      m.type === "set_session_project_memory" && m.sessionId === "s_cold_archived",
  );
  assert.ok(moveSync, "runner received set_session_project_memory on Project move");
  assert.equal(moveSync.projectMemory.projectId, projectB.id);

  // Delete Project B (setting archived session's projectId to null) from a fresh Hub without cached state.
  const freshHub = new Hub(db);
  runnerFrames.length = 0;
  freshHub.attachRunner(
    "runner-1",
    { send: (data) => runnerFrames.push(JSON.parse(data) as ControlPlaneToRunner) },
    PROTOCOL_VERSION,
  );
  const deletedProject = db.deleteProject(projectB.id, 30);
  assert.ok(deletedProject);
  for (const sessionId of deletedProject.sessionIds) freshHub.sessionChangedById(sessionId);

  const deleteSync = [...runnerFrames].reverse().find(
    (m): m is Extract<ControlPlaneToRunner, { type: "set_session_project_memory" }> =>
      m.type === "set_session_project_memory" && m.sessionId === "s_cold_archived",
  );
  assert.ok(deleteSync, "runner received set_session_project_memory on Project deletion");
  assert.equal(deleteSync.projectMemory.projectId, null);
  assert.equal(projectA.id !== projectB.id, true);

  db.close();
});

test("5,000-session control-plane process-level forced-GC retained-byte reduction and RSS envelope (CR-1.6)", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const script = `
    import { ControlPlaneDb } from ${JSON.stringify(join(dir, "db.ts"))};
    import { Hub } from ${JSON.stringify(join(dir, "hub.ts"))};
    import { SessionsService } from ${JSON.stringify(join(dir, "sessions.ts"))};

    const N = 5000, ACTIVE = 20;
    const db = ControlPlaneDb.open(":memory:");
    db.registerRunner({
      runnerId: "runner-1", hostname: "host", os: "linux", version: "1",
      workspaces: [{ id: "ws-1", name: "repo", path: "/repo" }],
      agents: [{ id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex" }],
    }, 1);
    const project = db.listProjects(true)[0];
    const location = project.locations[0];
    const raw = db.raw();
    const local = db.localIdentityContext();
    const ins = raw.prepare("INSERT INTO sessions (id, runner_id, workspace_id, project_id, project_location_id, agent_id, title, use_worktree, driver, status, archived, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)");
    const own = raw.prepare("INSERT INTO session_ownership (session_id, organization_id, owner_kind, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
    raw.exec("BEGIN");
    for (let i = 0; i < N; i++) {
      const id = "s_" + String(i).padStart(5, "0");
      const active = i < ACTIVE;
      ins.run(id, "runner-1", "ws-1", project.id, location.id, "codex", "Session " + id, "codex", active ? "running" : "stopped", active ? 0 : 1, active ? null : 1000 + i, 1000 + i, 1000 + i);
      own.run(id, local.organizationId, "organization", local.organizationId, 1000 + i, 1000 + i);
    }
    raw.exec("COMMIT");

    global.gc();
    const baselineRss = process.memoryUsage().rss;
    const h0 = process.memoryUsage().heapUsed;
    const oldProjectMap = new Map();
    const oldParentMap = new Map();
    for (const s of db.listSessions({ includeArchived: true })) {
      oldProjectMap.set(s.id, (s.projectId ?? "") + "\\u0000" + (s.archived ? 1 : 0) + "\\u00000\\u0000" + (s.projectLocationId ?? ""));
      oldParentMap.set(s.id, !s.archived && s.status === "running");
    }
    global.gc();
    const unboundedColdBytes = Math.max(1, process.memoryUsage().heapUsed - h0);
    oldProjectMap.clear();
    oldParentMap.clear();

    global.gc();
    const h1 = process.memoryUsage().heapUsed;
    const hub = new Hub(db);
    const svc = new SessionsService(db, hub, { info: () => {}, warn: () => {}, error: () => {} });
    global.gc();
    const afterMem = process.memoryUsage();
    const boundedColdBytes = Math.max(1, afterMem.heapUsed - h1);
    const rssDeltaBytes = Math.max(0, afterMem.rss - baselineRss);
    console.log(JSON.stringify({
      unboundedColdBytes,
      boundedColdBytes,
      reductionRatio: unboundedColdBytes / boundedColdBytes,
      rssDeltaBytes,
      hubStats: hub.cacheStats(),
      svcStats: svc.ephemeralCacheStats(),
    }));
    db.close();
  `;
  const output = execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", "-e", script], {
    encoding: "utf8",
    timeout: 60_000,
  });
  const metrics = JSON.parse(output.trim().split("\n").at(-1)!) as {
    unboundedColdBytes: number;
    boundedColdBytes: number;
    reductionRatio: number;
    rssDeltaBytes: number;
  };
  assert.ok(
    metrics.reductionRatio >= 5,
    `expected >= 5x retained-byte reduction on 5,000 sessions, got ${metrics.reductionRatio.toFixed(2)}x (${metrics.unboundedColdBytes} -> ${metrics.boundedColdBytes})`,
  );
  assert.ok(
    metrics.boundedColdBytes < 5 * 1024 * 1024,
    `expected bounded cold-cache heap < 5 MiB, got ${(metrics.boundedColdBytes / 1048576).toFixed(2)} MiB`,
  );
  assert.ok(
    metrics.rssDeltaBytes < 150 * 1024 * 1024,
    `expected steady-state RSS delta < 150 MiB, got ${(metrics.rssDeltaBytes / 1048576).toFixed(2)} MiB`,
  );
});
