import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startControlPlaneProcess, type StartedControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import {
  PROTOCOL_VERSION,
  WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
  type SessionSnapshot,
  type RunnerMetadata,
  type RunnerView,
  type SessionView,
  type ShellView,
} from "@wollipog/protocol";
import { hashToken } from "./auth.js";
import { ControlPlaneDb } from "./db.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const OWNER_TOKEN = "runner-disconnect-owner-token";
const MODERN_TOKEN = `wollipogr_${"m".repeat(43)}`;
const LEGACY_TOKEN = `wollipogr_${"l".repeat(43)}`;

type JsonObject = Record<string, unknown>;

class JsonInbox {
  private readonly queued: JsonObject[] = [];
  private readonly waiters = new Set<{
    predicate: (message: JsonObject) => boolean;
    resolve: (message: JsonObject) => void;
  }>();

  constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      const object = message as JsonObject;
      for (const waiter of this.waiters) {
        if (!waiter.predicate(object)) continue;
        this.waiters.delete(waiter);
        waiter.resolve(object);
        return;
      }
      this.queued.push(object);
    });
  }

  take(predicate: (message: JsonObject) => boolean, timeoutMs = 5_000): Promise<JsonObject> {
    const existing = this.queued.findIndex(predicate);
    if (existing !== -1) return Promise.resolve(this.queued.splice(existing, 1)[0]!);
    return new Promise((resolvePromise, reject) => {
      const waiter = {
        predicate,
        resolve: (message: JsonObject) => {
          clearTimeout(timer);
          resolvePromise(message);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error("timed out waiting for runner websocket message"));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }
}

async function waitForLog(logs: () => string, needle: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!logs().includes(needle)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for log: ${needle}\n${logs()}`);
    await delay(10);
  }
}

async function openRegisteredRunner(
  wsBase: string,
  runner: RunnerMetadata,
  token: string,
  protocolVersion: number,
  liveSessionId: string,
  snapshot?: SessionSnapshot,
): Promise<WebSocket> {
  const socket = new WebSocket(`${wsBase}/runner`);
  const inbox = new JsonInbox(socket);
  await new Promise<void>((resolvePromise, reject) => {
    socket.addEventListener("open", () => resolvePromise(), { once: true });
    socket.addEventListener("error", () => reject(new Error("runner websocket failed to open")), { once: true });
  });
  socket.send(JSON.stringify({
    type: "register",
    token,
    protocolVersion,
    runner,
    liveSessions: [liveSessionId],
    sessionSnapshots: snapshot && [snapshot],
  }));
  await inbox.take((message) => message.type === "registered");
  return socket;
}

function closed(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolvePromise) => socket.addEventListener("close", () => resolvePromise(), { once: true }));
}

function publishRunningShell(socket: WebSocket, sessionId: string, shellId: string): void {
  socket.send(JSON.stringify({
    type: "shell_snapshot",
    sessionId,
    shellId,
    name: "Shell 1",
    createdAt: 1,
    pty: true,
    kind: "shell",
    status: "running",
    exitCode: null,
    outputStartSeq: 1,
    outputEndSeq: 0,
    outputTruncated: false,
    chunks: [],
  }));
}

interface RouteState {
  runnerStatus?: RunnerView["status"];
  sessionStatus?: SessionView["status"];
  shellStatus?: ShellView["status"];
}

async function readRouteState(
  httpBase: string,
  runnerId: string,
  sessionId: string,
  shellId: string,
): Promise<RouteState> {
  const headers = { authorization: `Bearer ${OWNER_TOKEN}` };
  const [runnersResponse, sessionResponse, shellsResponse] = await Promise.all([
    fetch(`${httpBase}/api/runners`, { headers }),
    fetch(`${httpBase}/api/sessions/${sessionId}`, { headers }),
    fetch(`${httpBase}/api/sessions/${sessionId}/shells`, { headers }),
  ]);
  const runners = runnersResponse.ok
    ? await runnersResponse.json() as { runners: RunnerView[] }
    : { runners: [] };
  const session = sessionResponse.ok
    ? await sessionResponse.json() as { session: SessionView }
    : undefined;
  const shells = shellsResponse.ok
    ? await shellsResponse.json() as { shells: ShellView[] }
    : { shells: [] };
  return {
    runnerStatus: runners.runners.find((runner) => runner.runnerId === runnerId)?.status,
    sessionStatus: session?.session.status,
    shellStatus: shells.shells.find((shell) => shell.shellId === shellId)?.status,
  };
}

async function waitForRouteState(
  httpBase: string,
  runnerId: string,
  sessionId: string,
  shellId: string,
  expected: RouteState,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  let state = await readRouteState(httpBase, runnerId, sessionId, shellId);
  while (Object.entries(expected).some(([key, value]) => state[key as keyof RouteState] !== value)) {
    if (Date.now() >= deadline) {
      assert.deepEqual(state, expected, `timed out waiting for ${runnerId} disconnect state`);
    }
    await delay(20);
    state = await readRouteState(httpBase, runnerId, sessionId, shellId);
  }
}

function runnerMetadata(runnerId: string, workspaceId: string): RunnerMetadata {
  return {
    runnerId,
    hostname: `${runnerId}-host`,
    os: "linux",
    version: "integration",
    agents: [],
    workspaces: [{ id: workspaceId, name: workspaceId, path: `/workspaces/${workspaceId}` }],
  };
}

test("running Orchestrator resumes Agent Control after disconnect and reports a refused binding until verified use (#5188)", { timeout: 45_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-access-reconnect-"));
  const databasePath = join(temp, "control-plane.db");
  const runner = runnerMetadata("runner-access", "workspace");
  const { runnerId } = runner;
  const now = Date.now();
  const snapshot: SessionSnapshot = {
    id: "root", title: "Orchestrator", driver: "codex-app-server", config: { permissionMode: "orchestrator" },
    workspaceId: "workspace", agentId: null, status: "running", useWorktree: false, worktreePath: null,
    preview: null, pendingApproval: null, tokensIn: 0, tokensOut: 0, costUsd: 0, seq: 0, createdAt: now, updatedAt: now,
  };
  let cp: StartedControlPlaneProcess | undefined;
  let socket: WebSocket | undefined;
  t.after(async () => {
    socket?.close();
    await cp?.stop();
    rmSync(temp, { recursive: true, force: true });
  });
  const db = ControlPlaneDb.open(databasePath);
  try {
    const local = db.localIdentityContext();
    db.createDevice({ id: "device_access", name: "Owner", tokenHash: hashToken(OWNER_TOKEN), now });
    db.registerRunner(runner, now, PROTOCOL_VERSION);
    db.issueRunnerCredential({
      credentialId: "rcred_73000000000000000000000000000000", runnerId, organizationId: local.organizationId,
      ownerKind: "organization", ownerId: local.organizationId, label: "Fixture", tokenHash: hashToken(MODERN_TOKEN),
      createdByUserId: local.userId, now, expiresAt: now + 60_000,
    });
    db.createSession({ ...snapshot, runnerId, role: "orchestrator", now });
  } finally { db.close(); }
  cp = await startControlPlaneProcess({ cwd: REPO_ROOT, env: { PATH: process.env.PATH, HOME: temp, CONTROL_PLANE_DB: databasePath } });
  const { origin, wsOrigin } = cp;
  const connect = () => openRegisteredRunner(wsOrigin, runner, MODERN_TOKEN, PROTOCOL_VERSION, "root", snapshot);
  const access = async (token: string) => (await fetch(origin + "/api/compatibility", {
    headers: { authorization: "Bearer " + token, [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: "root" },
  })).status;
  const ownerView = async () => (await (await fetch(origin + "/api/sessions/root", {
    headers: { authorization: "Bearer " + OWNER_TOKEN },
  })).json() as { session: SessionView }).session;
  const register = async (token: string, recovery?: "refused" | "reconnect", retry = false) => {
    const inbox = new JsonInbox(socket!);
    socket!.send(JSON.stringify({ type: "agent_control_credential", sessionId: "root", tokenHash: hashToken(token), recovery }));
    const answer = await inbox.take((m) => m.type === "agent_control_credential_registered");
    assert.equal(answer.retryAfterRoleConversion, retry || undefined);
    return answer.accepted;
  };
  socket = await connect();
  await waitForRouteState(origin, runnerId, "root", "", { sessionStatus: "running" });
  assert.equal(await access("fixture"), 401);
  assert.equal((await ownerView()).agentControlRefused, undefined, "an actor header is not evidence");
  assert.equal(await register("fixture", "refused"), true);
  assert.equal((await ownerView()).agentControlRefused, true);
  assert.equal(await access("fixture"), 200);
  assert.equal((await ownerView()).agentControlRefused, undefined);
  socket.close();
  await closed(socket);
  await waitForRouteState(origin, runnerId, "root", "", { sessionStatus: "stopped" });
  assert.equal(await access("fixture"), 401);
  assert.equal((await ownerView()).agentControlRefused, true, "a verified refusal survives the disconnect");
  socket = await connect();
  await waitForRouteState(origin, runnerId, "root", "", { sessionStatus: "running" });
  assert.equal(await register("fixture", "reconnect"), true);
  assert.equal(await access("fixture"), 200);
  assert.equal(await register("previous", "refused"), false);
  assert.equal(await access("previous"), 401);
  assert.equal(await access("fixture"), 200);
  const conversion = ControlPlaneDb.open(databasePath);
  try {
    conversion.beginSessionRoleConversion({
      type: "prepare_session_role", sessionId: "root", requestId: "request", conversionId: "conversion",
      expectedRole: "orchestrator", targetRole: "normal", permissionMode: null, command: "fixture", args: [],
    }, undefined, Date.now());
    assert.equal(await access("fixture"), 401);
    assert.equal(await register("fixture", "refused", true), false);
    assert.equal(await register("previous", "reconnect"), false);
    conversion.abandonSessionRoleConversion("root", "conversion");
    assert.equal(await register("fixture", "refused"), true);
    assert.equal(await access("fixture"), 200);
  } finally { conversion.close(); }
});

test("real /runner disconnect applies protocol-gated cleanup and ignores a replaced socket", { timeout: 45_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-runner-disconnect-"));
  const databasePath = join(temp, "control-plane.db");
  const modernRunner = runnerMetadata("runner-modern-disconnect", "workspace-modern-disconnect");
  const legacyRunner = runnerMetadata("runner-legacy-disconnect", "workspace-legacy-disconnect");
  const now = Date.now();
  const seed = ControlPlaneDb.open(databasePath);
  const identity = seed.localIdentityContext();
  seed.createDevice({
    id: "device_runner_disconnect",
    name: "Runner Disconnect Device",
    tokenHash: hashToken(OWNER_TOKEN),
    now,
  });
  for (const [runner, token, protocolVersion, sessionId] of [
    [modernRunner, MODERN_TOKEN, 57, "session-modern-disconnect"],
    [legacyRunner, LEGACY_TOKEN, 56, "session-legacy-disconnect"],
  ] as const) {
    seed.registerRunner(runner, now, protocolVersion);
    seed.issueRunnerCredential({
      credentialId: `rcred_${runner.runnerId.replaceAll("-", "").padEnd(32, "0").slice(0, 32)}`,
      runnerId: runner.runnerId,
      organizationId: identity.organizationId,
      ownerKind: "organization",
      ownerId: identity.organizationId,
      label: `${runner.runnerId} fixture`,
      tokenHash: hashToken(token),
      createdByUserId: identity.userId,
      now,
      expiresAt: now + 60_000,
    });
    seed.createSession({
      id: sessionId,
      runnerId: runner.runnerId,
      workspaceId: runner.workspaces[0]!.id,
      agentId: null,
      title: sessionId,
      titleSource: "user",
      useWorktree: false,
      driver: "acp",
      config: {},
      now,
    });
  }
  seed.close();

  const sockets = new Set<WebSocket>();
  let cp: StartedControlPlaneProcess | undefined;
  t.after(async () => {
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
    }
    await cp?.stop();
    rmSync(temp, { recursive: true, force: true });
  });
  cp = await startControlPlaneProcess({
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CONTROL_PLANE_DB: databasePath,
    },
    timeoutMs: 20_000,
  });

  const httpBase = cp.origin;
  const wsBase = cp.wsOrigin;

  const firstModern = await openRegisteredRunner(
    wsBase,
    modernRunner,
    MODERN_TOKEN,
    57,
    "session-modern-disconnect",
  );
  sockets.add(firstModern);
  publishRunningShell(firstModern, "session-modern-disconnect", "shell-modern-disconnect");
  await waitForRouteState(httpBase, modernRunner.runnerId, "session-modern-disconnect", "shell-modern-disconnect", {
    runnerStatus: "online",
    sessionStatus: "idle",
    shellStatus: "running",
  });

  const firstModernClosed = closed(firstModern);
  const replacementModern = await openRegisteredRunner(
    wsBase,
    modernRunner,
    MODERN_TOKEN,
    57,
    "session-modern-disconnect",
  );
  sockets.add(replacementModern);
  await firstModernClosed;
  await waitForLog(cp.logs, `stale socket closed for ${modernRunner.runnerId}`);
  assert.deepEqual(
    await readRouteState(httpBase, modernRunner.runnerId, "session-modern-disconnect", "shell-modern-disconnect"),
    { runnerStatus: "online", sessionStatus: "idle", shellStatus: "running" },
    "the replaced socket's stale close must not run any durable disconnect cleanup",
  );

  const replacementClosed = closed(replacementModern);
  replacementModern.close();
  await replacementClosed;
  await waitForRouteState(httpBase, modernRunner.runnerId, "session-modern-disconnect", "shell-modern-disconnect", {
    runnerStatus: "offline",
    sessionStatus: "stopped",
    shellStatus: "reconnecting",
  });

  const legacy = await openRegisteredRunner(
    wsBase,
    legacyRunner,
    LEGACY_TOKEN,
    56,
    "session-legacy-disconnect",
  );
  sockets.add(legacy);
  publishRunningShell(legacy, "session-legacy-disconnect", "shell-legacy-disconnect");
  await waitForRouteState(httpBase, legacyRunner.runnerId, "session-legacy-disconnect", "shell-legacy-disconnect", {
    runnerStatus: "online",
    sessionStatus: "idle",
    shellStatus: "running",
  });
  const legacyClosed = closed(legacy);
  legacy.close();
  await legacyClosed;
  await waitForRouteState(httpBase, legacyRunner.runnerId, "session-legacy-disconnect", "shell-legacy-disconnect", {
    runnerStatus: "offline",
    sessionStatus: "stopped",
    shellStatus: "exited",
  });
});
