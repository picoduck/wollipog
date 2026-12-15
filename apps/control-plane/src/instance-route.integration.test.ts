import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  startControlPlaneProcess,
  stopControlPlaneProcess,
  type StartedControlPlaneProcess,
} from "@wollipog/test-support/control-plane-process";
import {
  CONTROL_PLANE_API_VERSION,
  PROTOCOL_VERSION,
  SPAWN_APPROVAL_ABANDONMENT_MS,
  WOLLIPOG_CONTROL_PLANE_SERVICE,
  WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
  type ControlPlaneInstanceInfo,
  type RunnerView,
  type SessionView,
} from "@wollipog/protocol";
import { hashToken } from "./auth.js";
import { ControlPlaneDb } from "./db.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const CONTROL_PLANE_TOKEN = "instance-route-integration-token";
const SHARED_RUNNER_ID = "runner_shared";
const SHARED_WORKSPACE_ID = "workspace_shared";
const SHARED_SESSION_ID = "session_shared";

interface SeededControlPlane {
  hostname: string;
  workspaceName: string;
  sessionTitle: string;
  deviceToken: string;
  operatorToken: string;
  agentToken: string;
}

function seedControlPlane(database: string, seed: SeededControlPlane, includeBox = false): void {
  const db = ControlPlaneDb.open(database);
  try {
    const now = Date.now();
    if (includeBox) {
      db.createBox({
        boxId: "box_shared",
        runnerId: SHARED_RUNNER_ID,
        sshTarget: "test@shared-host",
        sshPort: 22,
        workspaces: [{ id: SHARED_WORKSPACE_ID, name: seed.workspaceName, path: `/workspaces/${seed.workspaceName}` }],
        autoReconnect: false,
        runnerDataDir: null,
        now: now - 1,
      });
    }
    db.registerRunner({
      runnerId: SHARED_RUNNER_ID,
      hostname: seed.hostname,
      os: "linux",
      version: "test",
      agents: [],
      workspaces: [{
        id: SHARED_WORKSPACE_ID,
        name: seed.workspaceName,
        path: `/workspaces/${seed.workspaceName}`,
      }],
    }, now);
    const identity = db.localIdentityContext();
    const operatorUserId = `operator_${seed.hostname}`;
    db.createIdentityMember({
      userId: operatorUserId,
      displayName: `${seed.hostname} Operator`,
      organizationId: identity.organizationId,
      role: "operator",
      now: now + 1,
    });
    db.createSession({
      id: SHARED_SESSION_ID,
      runnerId: SHARED_RUNNER_ID,
      workspaceId: SHARED_WORKSPACE_ID,
      agentId: null,
      title: seed.sessionTitle,
      titleSource: "user",
      useWorktree: false,
      driver: "acp",
      config: {},
      scope: { organizationId: identity.organizationId, owner: { kind: "user", userId: operatorUserId } },
      now: now + 2,
    });
    assert.equal(db.setAgentControlCredential(
      SHARED_SESSION_ID,
      SHARED_RUNNER_ID,
      hashToken(seed.agentToken),
      now + 3,
    ), true);
    db.createDevice({
      id: `device_${seed.hostname}`,
      name: `${seed.hostname} Test Device`,
      tokenHash: hashToken(seed.deviceToken),
      now: now + 4,
    });
    db.createDevice({
      id: `operator_device_${seed.hostname}`,
      name: `${seed.hostname} Operator Device`,
      tokenHash: hashToken(seed.operatorToken),
      userId: operatorUserId,
      organizationId: identity.organizationId,
      now: now + 5,
    });
  } finally {
    db.close();
  }
}

function spawnControlPlaneOnPort(port: number, database: string): { child: ChildProcess; logs: () => string } {
  let output = "";
  const child = spawn(process.execPath, ["--import", "tsx", "apps/control-plane/src/index.ts"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CONTROL_PLANE_HOST: "127.0.0.1",
      CONTROL_PLANE_PORT: String(port),
      CONTROL_PLANE_DB: database,
      CONTROL_PLANE_TOKEN,
      CONTROL_PLANE_USAGE_PRICING_URL: "off",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const capture = (chunk: unknown) => { output = (output + String(chunk)).slice(-32_768); };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  return { child, logs: () => output };
}

function startControlPlane(database: string, onSpawn?: (child: ChildProcess) => void) {
  return startControlPlaneProcess({
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CONTROL_PLANE_DB: database,
      CONTROL_PLANE_TOKEN,
      CONTROL_PLANE_USAGE_PRICING_URL: "off",
    },
    timeoutMs: 20_000,
    onSpawn,
  });
}

async function waitForChildExit(child: ChildProcess, logs: () => string, timeoutMs = 10_000): Promise<number | null> {
  // Called synchronously after spawn, before close can fire.
  return await new Promise<number | null>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.removeListener("close", onClose);
      reject(new Error(`child ${child.pid} did not close within ${timeoutMs}ms: ${logs()}`));
    }, timeoutMs);
    const onClose = (code: number | null) => {
      clearTimeout(timer);
      resolvePromise(code);
    };
    // close, unlike exit, includes the final stdout/stderr diagnostics.
    child.once("close", onClose);
  });
}

async function openWebSocket(url: string): Promise<WebSocket> {
  const socket = new WebSocket(url);
  await new Promise<void>((resolvePromise, reject) => {
    socket.addEventListener("open", () => resolvePromise(), { once: true });
    socket.addEventListener("error", () => reject(new Error(`websocket failed to open: ${url}`)), { once: true });
  });
  return socket;
}

function waitForSocketMessage(
  socket: WebSocket,
  predicate: (message: Record<string, unknown>) => boolean,
  timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener("message", onMessage);
      reject(new Error("timed out waiting for websocket message"));
    }, timeoutMs);
    const onMessage = (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !predicate(parsed as Record<string, unknown>)) return;
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      resolvePromise(parsed as Record<string, unknown>);
    };
    socket.addEventListener("message", onMessage);
  });
}

async function runnerBarrier(runner: WebSocket, barrierId: number): Promise<void> {
  const ack = waitForSocketMessage(runner, (message) =>
    message.type === "runner_processing_ack" && message.barrierId === barrierId);
  runner.send(JSON.stringify({ type: "runner_processing_barrier", barrierId }));
  await ack;
}

function sessionSnapshot(status: "running" | "idle" = "running") {
  return {
    id: SHARED_SESSION_ID,
    workspaceId: SHARED_WORKSPACE_ID,
    agentId: null,
    title: "Live Shared Session",
    status,
    driver: "acp",
    useWorktree: false,
    worktreePath: null,
    config: {},
    preview: null,
    pendingApproval: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    seq: 0,
    historyEpoch: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

function sharedRows(
  database: string,
): Record<"runners" | "boxes" | "sessions" | "session_shells", Array<Record<string, unknown>>> {
  const raw = new DatabaseSync(database, { readOnly: true });
  try {
    const rows = (table: "runners" | "boxes" | "sessions" | "session_shells", orderBy: string) =>
      (raw.prepare(`SELECT * FROM ${table} ORDER BY ${orderBy}`).all() as Array<Record<string, unknown>>)
        .map((row) => ({ ...row }));
    return {
      runners: rows("runners", "runner_id"),
      boxes: rows("boxes", "box_id"),
      sessions: rows("sessions", "id"),
      session_shells: rows("session_shells", "shell_id"),
    };
  } finally {
    raw.close();
  }
}

function insertRunningShellFixture(database: string): void {
  const raw = new DatabaseSync(database);
  try {
    // The live control plane keeps writing after registration. Give this one fixture write the
    // same bounded contention window as other integration fixtures instead of failing immediately.
    raw.exec("PRAGMA busy_timeout=5000");
    raw.prepare(
      `INSERT INTO session_shells (shell_id, session_id, runner_id, name, created_at, updated_at)
       VALUES ('shell_shared', ?, ?, 'Shell 1', 1, 1)`,
    ).run(SHARED_SESSION_ID, SHARED_RUNNER_ID);
  } catch (error) {
    throw new Error(
      "duplicate-start fixture failed to INSERT session_shells during live-state setup",
      { cause: error },
    );
  } finally {
    raw.close();
  }
}

async function waitForLiveSharedRows(database: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = sharedRows(database);
    if (state.runners[0]?.status === "online" && state.boxes[0]?.status === "online" &&
        state.sessions[0]?.status === "running") return;
    await delay(25);
  }
  throw new Error(`shared state did not become live: ${JSON.stringify(sharedRows(database))}`);
}

async function printPairingUrl(
  port: number,
  database: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/control-plane/src/index.ts", "--print-pair-url"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        // Keep captured CLI streams deterministic when the parent test runner forces ANSI output.
        // This also prevents Node's FORCE_COLOR/NO_COLOR conflict warning from becoming CLI stderr.
        FORCE_COLOR: undefined,
        NO_COLOR: "1",
        CONTROL_PLANE_PORT: String(port),
        CONTROL_PLANE_DB: database,
        // Recovery is read-only and must not depend on unrelated startup validation succeeding.
        CONTROL_PLANE_PUBLIC_ORIGIN: "not-an-origin",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  const code = await new Promise<number | null>((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("exit", resolvePromise);
  });
  return { code, stdout, stderr };
}

async function waitForInstance(
  port: number,
  token: string,
  child: ChildProcess,
  logs: () => string,
): Promise<ControlPlaneInstanceInfo> {
  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 400; attempt++) {
    if (child.exitCode !== null) throw new Error(`control plane exited early (${child.exitCode})\n${logs()}`);
    try {
      const health = await fetch(`${origin}/healthz`);
      if (health.ok) {
        const response = await fetch(`${origin}/api/instance`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (response.ok) return await response.json() as ControlPlaneInstanceInfo;
      }
    } catch {
      /* process is still starting */
    }
    await delay(50);
  }
  throw new Error(`control plane did not become ready\n${logs()}`);
}

async function fetchAsPairedDevice<T>(port: number, path: string, token: string): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      // The production auth gate treats any proxy-forwarding header as non-loopback. This lets
      // the real spawned server exercise paired-device authentication without relying on a host
      // machine's particular LAN adapters or firewall configuration.
      "x-forwarded-for": "203.0.113.42",
    },
  });
  if (response.status !== 200) {
    const body = await response.text();
    assert.equal(response.status, 200, body);
  }
  return await response.json() as T;
}

async function assertSeededPayload(port: number, seed: SeededControlPlane): Promise<void> {
  const runners = await fetchAsPairedDevice<{ runners: RunnerView[] }>(
    port,
    "/api/runners",
    seed.deviceToken,
  );
  assert.deepEqual(runners.runners.map((runner) => runner.runnerId), [SHARED_RUNNER_ID]);
  assert.equal(runners.runners[0]?.hostname, seed.hostname);
  assert.equal(runners.runners[0]?.workspaces[0]?.id, SHARED_WORKSPACE_ID);
  assert.equal(runners.runners[0]?.workspaces[0]?.name, seed.workspaceName);

  const listed = await fetchAsPairedDevice<{ sessions: SessionView[] }>(
    port,
    "/api/sessions",
    seed.deviceToken,
  );
  assert.deepEqual(listed.sessions.map((session) => session.id), [SHARED_SESSION_ID]);
  assert.equal(listed.sessions[0]?.runnerId, SHARED_RUNNER_ID);
  assert.equal(listed.sessions[0]?.workspaceId, SHARED_WORKSPACE_ID);
  assert.equal(listed.sessions[0]?.workspaceName, seed.workspaceName);
  assert.equal(listed.sessions[0]?.title, seed.sessionTitle);

  const exact = await fetchAsPairedDevice<{ session: SessionView }>(
    port,
    `/api/sessions/lookup/by-id?id=${encodeURIComponent(SHARED_SESSION_ID)}`,
    seed.deviceToken,
  );
  assert.equal(exact.session.id, SHARED_SESSION_ID);
  assert.equal(exact.session.runnerId, SHARED_RUNNER_ID);
  assert.equal(exact.session.workspaceId, SHARED_WORKSPACE_ID);
  assert.equal(exact.session.workspaceName, seed.workspaceName);
  assert.equal(exact.session.title, seed.sessionTitle);
}

test("two real control planes isolate identical ids and persist identity and data", { timeout: 60_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-instance-pair-"));
  const firstDb = join(temp, "first.db");
  const secondDb = join(temp, "second.db");
  const firstSeed: SeededControlPlane = {
    hostname: "first-host",
    workspaceName: "First Workspace",
    sessionTitle: "First Control Plane Session",
    deviceToken: "first-device-token",
    operatorToken: "first-operator-token",
    agentToken: "first-agent-token",
  };
  const secondSeed: SeededControlPlane = {
    hostname: "second-host",
    workspaceName: "Second Workspace",
    sessionTitle: "Second Control Plane Session",
    deviceToken: "second-device-token",
    operatorToken: "second-operator-token",
    agentToken: "second-agent-token",
  };
  const children = new Set<ChildProcess>();
  const pendingStarts = new Set<Promise<unknown>>();
  t.after(async () => {
    await Promise.all([...children].map((child) => stopControlPlaneProcess(child)));
    await Promise.allSettled([...pendingStarts]);
    await Promise.all([...children].map((child) => stopControlPlaneProcess(child)));
    rmSync(temp, { recursive: true, force: true });
  });

  const missingDb = join(temp, "missing.db");
  const missingPrint = await printPairingUrl(4317, missingDb);
  assert.notEqual(missingPrint.code, 0);
  assert.equal(missingPrint.stdout, "");
  assert.match(missingPrint.stderr, /Start the control plane once/);
  assert.equal(existsSync(`${missingDb}.local-device-token`), false);

  // Seed through the production database API before either process opens its database. Both
  // stores deliberately reuse every entity id, so any accidental cross-instance cache or client
  // state bleed is visible in the host/workspace/title assertions below.
  seedControlPlane(firstDb, firstSeed);
  seedControlPlane(secondDb, secondSeed);

  // Register each child synchronously at spawn time and track in-flight start promises so a
  // partial Promise.all failure stops any still-starting sibling before teardown removes `temp`.
  const startTracked = (database: string) => {
    const started = startControlPlane(database, (child) => { children.add(child); });
    pendingStarts.add(started);
    void started.then(
      () => { pendingStarts.delete(started); },
      () => { pendingStarts.delete(started); },
    );
    return started;
  };
  const [first, second] = await Promise.all([
    startTracked(firstDb),
    startTracked(secondDb),
  ]);
  const firstPort = first.port;
  const secondPort = second.port;
  assert.notEqual(firstPort, secondPort);
  const [firstInfo, secondInfo] = await Promise.all([
    waitForInstance(firstPort, firstSeed.deviceToken, first.child, first.logs),
    waitForInstance(secondPort, secondSeed.deviceToken, second.child, second.logs),
  ]);

  for (const port of [firstPort, secondPort]) {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(response.status, 200);
    const health = await response.json() as { service?: unknown; protocolVersion?: unknown };
    assert.equal(health.service, WOLLIPOG_CONTROL_PLANE_SERVICE);
    assert.equal(health.protocolVersion, undefined, "the unauthenticated health probe does not fingerprint protocol support");
  }
  for (const info of [firstInfo, secondInfo]) {
    assert.equal(info.service, WOLLIPOG_CONTROL_PLANE_SERVICE);
    assert.equal(info.apiVersion, CONTROL_PLANE_API_VERSION);
    assert.match(info.instanceId, /^[0-9a-f-]{36}$/u);
  }
  assert.notEqual(firstInfo.instanceId, secondInfo.instanceId);
  assert.doesNotMatch(first.logs(), /#pair=|local-device-token/u,
    "ordinary piped startup must not put its durable credential into captured logs");

  const directLoopbackAnonymous = await fetch(`http://127.0.0.1:${firstPort}/api/instance`);
  assert.equal(directLoopbackAnonymous.status, 401, "loopback no longer substitutes for authentication");
  const anonymousCompatibility = await fetch(`http://127.0.0.1:${firstPort}/api/compatibility`);
  assert.equal(anonymousCompatibility.status, 401);
  const compatibility = await fetch(`http://127.0.0.1:${firstPort}/api/compatibility`, {
    headers: { authorization: `Bearer ${firstSeed.deviceToken}` },
  });
  assert.equal(compatibility.status, 200);
  assert.equal((await compatibility.json() as { protocolVersion?: unknown }).protocolVersion, PROTOCOL_VERSION);
  const operatorCompatibility = await fetch(`http://127.0.0.1:${firstPort}/api/compatibility`, {
    headers: { authorization: `Bearer ${firstSeed.operatorToken}` },
  });
  assert.equal(operatorCompatibility.status, 200, "an organization member can read compatibility metadata");
  const liveDb = ControlPlaneDb.attach(firstDb);
  try {
    liveDb.updateSessionStatus(SHARED_SESSION_ID, "running", Date.now());
    assert.equal(liveDb.setAgentControlCredential(
      SHARED_SESSION_ID,
      SHARED_RUNNER_ID,
      hashToken(firstSeed.agentToken),
      Date.now(),
    ), true);
  } finally {
    liveDb.close();
  }
  const scopedAgentCompatibility = await fetch(`http://127.0.0.1:${firstPort}/api/compatibility`, {
    headers: {
      authorization: `Bearer ${firstSeed.agentToken}`,
      [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: SHARED_SESSION_ID,
    },
  });
  assert.equal(scopedAgentCompatibility.status, 200, "a user-scoped session credential can preflight its CLI");
  assert.equal(
    (await scopedAgentCompatibility.json() as { spawnApprovalAbandonmentMs?: unknown }).spawnApprovalAbandonmentMs,
    SPAWN_APPROVAL_ABANDONMENT_MS,
    "the session credential reads the spawn-approval fence its create tools quote",
  );
  const unauthenticated = await fetch(`http://127.0.0.1:${firstPort}/api/instance`, {
    headers: { "x-forwarded-for": "203.0.113.42" },
  });
  assert.equal(unauthenticated.status, 401);
  const crossInstanceCredential = await fetch(`http://127.0.0.1:${secondPort}/api/instance`, {
    headers: {
      authorization: `Bearer ${firstSeed.deviceToken}`,
      "x-forwarded-for": "203.0.113.42",
    },
  });
  assert.equal(crossInstanceCredential.status, 401);

  const printed = await printPairingUrl(firstPort, firstDb);
  assert.equal(printed.code, 0, printed.stderr);
  assert.equal(printed.stderr, "");
  const match = /^http:\/\/127\.0\.0\.1:\d+\/#pair=([A-Za-z0-9_-]{43})\r?\n$/u.exec(printed.stdout);
  assert.ok(match, `unexpected --print-pair-url output: ${JSON.stringify(printed.stdout)}`);
  const bootstrapResponse = await fetch(`http://127.0.0.1:${firstPort}/api/instance`, {
    headers: { authorization: `Bearer ${match[1]}` },
  });
  assert.equal(bootstrapResponse.status, 200, "the reprinted local startup credential authenticates on loopback");
  const forwardedBootstrap = await fetch(`http://127.0.0.1:${firstPort}/api/instance`, {
    headers: {
      authorization: `Bearer ${match[1]}`,
      "x-forwarded-for": "203.0.113.42",
    },
  });
  assert.equal(forwardedBootstrap.status, 401, "the startup credential is never a remote owner credential");
  const [firstAuthedInfo, secondAuthedInfo] = await Promise.all([
    fetchAsPairedDevice<ControlPlaneInstanceInfo>(firstPort, "/api/instance", firstSeed.deviceToken),
    fetchAsPairedDevice<ControlPlaneInstanceInfo>(secondPort, "/api/instance", secondSeed.deviceToken),
  ]);
  assert.equal(firstAuthedInfo.instanceId, firstInfo.instanceId);
  assert.equal(secondAuthedInfo.instanceId, secondInfo.instanceId);

  await Promise.all([
    assertSeededPayload(firstPort, firstSeed),
    assertSeededPayload(secondPort, secondSeed),
  ]);

  await first.stop();
  children.delete(first.child);
  const restarted = await startTracked(firstDb);
  const restartedInfo = await waitForInstance(restarted.port, firstSeed.deviceToken, restarted.child, restarted.logs);
  assert.equal(restartedInfo.instanceId, firstInfo.instanceId);
  assert.notEqual(restartedInfo.instanceId, secondInfo.instanceId);
  await assertSeededPayload(restarted.port, firstSeed);

  // The untouched second process still resolves the same shared ids to its own distinct data.
  await assertSeededPayload(secondPort, secondSeed);
});

for (const failureMode of ["shared database", "occupied port", "SQLite contention"] as const) {
test(`a duplicate start with ${failureMode} leaves the live control plane's runner, box, session, and shells untouched`, { timeout: 60_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-duplicate-start-"));
  const database = join(temp, "control-plane.db");
  const seed: SeededControlPlane = {
    hostname: "shared-host",
    workspaceName: "Shared Workspace",
    sessionTitle: "Live Shared Session",
    deviceToken: "duplicate-start-device-token",
    operatorToken: "duplicate-start-operator-token",
    agentToken: "duplicate-start-agent-token",
  };
  seedControlPlane(database, seed, true);
  if (failureMode === "SQLite contention") {
    const fixtureDb = ControlPlaneDb.open(database);
    try {
      fixtureDb.createAutomation({
        automationId: "automation_after_contention",
        spec: {
          name: "Resume After Contention", cron: "* * * * *", timezone: "UTC", enabled: false,
          misfirePolicy: { kind: "fire_once" }, runnerPolicy: { kind: "wait" }, concurrencyPolicy: "wait",
          limits: { maxCostUsd: 1, maxToolCalls: 10 }, notifications: { pushEvents: [] },
          action: { kind: "prompt_session", sessionId: SHARED_SESSION_ID,
            request: { text: "Automation resumed after contention" } },
        },
        nextFireAt: null, actor: { kind: "system", id: "integration" }, now: Date.now(),
      });
    } finally {
      fixtureDb.close();
    }
  }

  const children = new Set<ChildProcess>();
  const sockets = new Set<WebSocket>();
  t.after(async () => {
    for (const socket of sockets) {
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    }
    await Promise.all([...children].map((child) => stopControlPlaneProcess(child)));
    rmSync(temp, { recursive: true, force: true });
  });

  const first = await startControlPlane(database);
  const port = first.port;
  children.add(first.child);
  await waitForInstance(port, seed.deviceToken, first.child, first.logs);

  const runner = await openWebSocket(`ws://127.0.0.1:${port}/runner`);
  sockets.add(runner);
  const registered = waitForSocketMessage(runner, (message) => message.type === "registered");
  runner.send(JSON.stringify({
    type: "register",
    token: CONTROL_PLANE_TOKEN,
    protocolVersion: PROTOCOL_VERSION,
    runner: {
      runnerId: SHARED_RUNNER_ID,
      hostname: seed.hostname,
      os: "linux",
      version: "integration",
      agents: [],
      workspaces: [{
        id: SHARED_WORKSPACE_ID,
        name: seed.workspaceName,
        path: `/workspaces/${seed.workspaceName}`,
      }],
    },
    sessionSnapshots: [sessionSnapshot()],
  }));
  await registered;
  // `registered` precedes cooperative hydration and the final db.touch in index.ts.
  // Status polling alone can observe all live statuses before that last runner write.
  await runnerBarrier(runner, 1);
  await waitForLiveSharedRows(database);

  // A running shell is connection-owned state too: the duplicate's startup shell reconciliation
  // must not flip it to `reconnecting`.
  insertRunningShellFixture(database);

  const beforeDuplicate = sharedRows(database);
  assert.equal(beforeDuplicate.session_shells[0]?.status, "running");

  // Exercise an attributed live write AFTER the preservation snapshot. Only the first server
  // receives this heartbeat; db.touch changes precisely runners.last_seen and updated_at.
  // The FIFO acknowledgment proves it committed before starting the duplicate (and taking
  // the contention lock). Retry acknowledged frames if the clock still has the same ms value.
  let liveWrite = beforeDuplicate;
  const heartbeatDeadline = Date.now() + 5_000;
  let barrierId = 2;
  do {
    runner.send(JSON.stringify({ type: "heartbeat" }));
    await runnerBarrier(runner, barrierId++);
    liveWrite = sharedRows(database);
  } while (liveWrite.runners[0]?.last_seen === beforeDuplicate.runners[0]?.last_seen &&
    Date.now() < heartbeatDeadline);
  const liveRunner = liveWrite.runners[0]!;
  assert.ok(Number(liveRunner.last_seen) > Number(beforeDuplicate.runners[0]!.last_seen),
    "the live server heartbeat must advance the runner timestamp across the snapshot boundary");
  assert.equal(liveRunner.updated_at, liveRunner.last_seen);
  const expectedAfterLiveWrite = {
    ...beforeDuplicate,
    runners: beforeDuplicate.runners.map((row) => ({
      ...row, last_seen: liveRunner.last_seen, updated_at: liveRunner.updated_at,
    })),
  };
  assert.deepEqual(liveWrite, expectedAfterLiveWrite,
    "the acknowledged heartbeat may change only the two runner liveness timestamps");
  // A distinct, fully seeded database isolates port rejection from writes by the first server.
  // In the shared-database cases, DB initialization/recovery runs before listen(), so a busy
  // writer may reject startup before the occupied-port check can run.
  const duplicateDatabase = failureMode === "occupied port" ? join(temp, "duplicate.db") : database;
  if (failureMode === "occupied port") seedControlPlane(duplicateDatabase, seed);
  const lock = failureMode === "SQLite contention" ? new DatabaseSync(database) : undefined;
  let duplicateExit: number | null;
  let duplicateLogs = "";
  try {
    if (lock) {
      // Seed one expired trigger invocation and acquire BEGIN IMMEDIATE while verifying the row
      // is still eligible (prevents the live 5s automation tick from compacting it in the gap
      // between INSERT and BEGIN IMMEDIATE; idle ticks skip writes when nothing is due, #5191).
      lock.exec("PRAGMA busy_timeout=5000");
      for (;;) {
        lock.exec("PRAGMA foreign_keys=OFF");
        try {
          lock.prepare(`INSERT OR REPLACE INTO automation_trigger_invocations
            (invocation_id, trigger_id, automation_id, event_id, body_sha256, automation_revision,
             state, spec_json, received_at, updated_at)
            VALUES ('contention-inv', 'contention-trig', 'contention-auto', 'contention-evt',
                    'sha', 1, 'dispatched', '{"a":1}', 1, 1)`).run();
        } finally {
          lock.exec("PRAGMA foreign_keys=ON");
        }
        // WAL permits the first server's readers while this deterministic writer lock is held.
        lock.exec("BEGIN IMMEDIATE");
        const stillEligible = lock.prepare(
          "SELECT 1 FROM automation_trigger_invocations WHERE invocation_id = 'contention-inv' AND spec_json IS NOT NULL",
        ).get();
        if (stillEligible) break;
        lock.exec("ROLLBACK");
      }
    }
    if (lock) {
      // Synchronize with an actual periodic write, not a sleep that can miss the 5s timer.
      // Before the fix, that tick escaped as uncaughtException and shut down the first server.
      const deadline = Date.now() + 10_000;
      while (!first.logs().includes('"msg":"automation tick deferred"') && Date.now() < deadline) {
        assert.equal(first.child.exitCode, null, first.logs());
        await delay(25);
      }
      assert.match(first.logs(), /"msg":"automation tick deferred"/, "automation timer observed the held writer lock");
    }
    const duplicate = spawnControlPlaneOnPort(port, duplicateDatabase);
    children.add(duplicate.child);
    duplicateExit = await waitForChildExit(duplicate.child, duplicate.logs);
    children.delete(duplicate.child);
    duplicateLogs = duplicate.logs();
  } finally {
    if (lock) {
      if (lock.isTransaction) lock.exec("ROLLBACK");
      lock.close();
    }
  }

  assert.deepEqual(
    sharedRows(database),
    expectedAfterLiveWrite,
    "a process that never acquired the port must not mutate shared live-state rows",
  );
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);

  const promptDelivery = waitForSocketMessage(
    runner,
    (message) => message.type === "prompt_session" && message.sessionId === SHARED_SESSION_ID,
  );
  const promptResponse = await fetch(`http://127.0.0.1:${port}/api/sessions/${SHARED_SESSION_ID}/prompt`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.deviceToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ text: "Still connected after duplicate start" }),
  });
  const promptBody = await promptResponse.text();
  assert.equal(promptResponse.status, 200, promptBody);
  assert.doesNotMatch(promptBody, /runner is offline/i);
  assert.equal((await promptDelivery).text, "Still connected after duplicate start");

  if (lock) {
    // A caught tick must remain scheduled: prove the next unlocked tick delivers real work.
    const automationDelivery = waitForSocketMessage(runner, (message) =>
      message.type === "durable_session_command" &&
      (message.command as Record<string, unknown> | undefined)?.text === "Automation resumed after contention", 10_000);
    // If a fixture write fails, preserve that failure without a later unhandled waiter rejection.
    void automationDelivery.catch(() => {});
    const liveDb = new DatabaseSync(database);
    try {
      // Setup writes may briefly overlap a normal first-server write after the forced lock ends.
      liveDb.exec("PRAGMA busy_timeout=1000; BEGIN IMMEDIATE");
      liveDb.prepare("UPDATE sessions SET status='idle' WHERE id=?").run(SHARED_SESSION_ID);
      liveDb.prepare("UPDATE automations SET enabled=1, next_fire_at=? WHERE automation_id=?")
        .run(Date.now(), "automation_after_contention");
      liveDb.exec("COMMIT");
    } finally {
      liveDb.close();
    }
    const delivered = await automationDelivery;
    assert.equal((delivered.command as Record<string, unknown>).sessionId, SHARED_SESSION_ID);
  }

  // Keep failure diagnostics after BOTH safety invariants: an unexpected startup error must not
  // prevent us from checking shared rows or delivery through the original runner connection.
  assert.notEqual(duplicateExit, 0, duplicateLogs);
  assert.match(duplicateLogs, failureMode === "occupied port" ? /EADDRINUSE/
    : failureMode === "SQLite contention" ? /database is locked/
    : /EADDRINUSE|database is locked/);
});
}

test("a cold start still recovers stale live runner, box, session, and shell state", { timeout: 30_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-cold-start-"));
  const database = join(temp, "control-plane.db");
  const seed: SeededControlPlane = {
    hostname: "cold-host", workspaceName: "Cold Workspace", sessionTitle: "Interrupted Session",
    deviceToken: "cold-device-token", operatorToken: "cold-operator-token", agentToken: "cold-agent-token",
  };
  seedControlPlane(database, seed, true);
  insertRunningShellFixture(database);
  const fixture = new DatabaseSync(database);
  try {
    fixture.exec("UPDATE boxes SET status='online'; UPDATE sessions SET status='running'");
  } finally {
    fixture.close();
  }
  const stale = sharedRows(database);
  assert.equal(stale.runners[0]?.status, "online");
  assert.equal(stale.boxes[0]?.status, "online");
  assert.equal(stale.sessions[0]?.status, "running");
  assert.equal(stale.session_shells[0]?.status, "running");
  let server: StartedControlPlaneProcess | undefined;
  t.after(async () => {
    await server?.stop();
    rmSync(temp, { recursive: true, force: true });
  });
  server = await startControlPlane(database);
  await waitForInstance(server.port, seed.deviceToken, server.child, server.logs);
  const recovered = sharedRows(database);
  assert.equal(recovered.runners[0]?.status, "offline");
  assert.equal(recovered.runners[0]?.connected_at, null);
  assert.equal(recovered.boxes[0]?.status, "offline");
  assert.equal(recovered.sessions[0]?.status, "stopped");
  assert.equal(recovered.session_shells[0]?.status, "reconnecting");
});
