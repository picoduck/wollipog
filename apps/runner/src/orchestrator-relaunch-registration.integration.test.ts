import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, type StartSessionMessage } from "@wollipog/protocol";
import { agentControlFifoRelayBase, sweepAgentControlFifoRelays } from "./agent-control-fifo-relay.js";
import { startFakeControlPlane } from "./fixtures/fake-control-plane.js";
import { transportRunnerEnvironment } from "./fixtures/transport-runner-environment.js";
import { LAUNCH_REGISTRATION_WAIT_NOTICE } from "./launch-registration-wait.js";
import { acquireRunnerDataDirLease } from "./runner-data-dir.js";
import { SessionStore } from "./session-store.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
// Every wait below ends on an observed event. The bound only turns a hang into a readable failure,
// so it is generous enough for a loaded CI runner and never decides the outcome.
const STEP_TIMEOUT_MS = 60_000;

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
}

async function relaunchFixture(t: TestContext, scenario: "disconnect" | "inventory") {
  const heartbeats: number[] = [];
  const sessionStatuses = new Map<string, string[]>();
  const registrations = new Set<number>();
  const credentialConnections: number[] = [];
  const statuses: string[] = [];
  let fixtureAvailable = false;
  const cp = await startFakeControlPlane({
    manualRegistration: true,
    pongAfterPingCount: 1,
    onMessage: (socket, message, connection) => {
      if (message.type === "heartbeat") heartbeats.push(performance.now());
      if (message.type === "register") registrations.add(connection);
      if (message.type === "runner_processing_barrier") {
        socket.send(JSON.stringify({ type: "runner_processing_ack", barrierId: message.barrierId }));
      }
      if (message.type === "agents_updated" &&
          (message as { agents?: { id: string; available?: boolean }[] }).agents
            ?.some((agent) => agent.id === "fixture-claude" && agent.available === true)) {
        fixtureAvailable = true;
      }
      if (message.type === "agent_control_credential" && message.sessionId) {
        credentialConnections.push(connection);
        // Answer as the control plane does. The runner may still re-send a frame it sent before this
        // acknowledgement arrived, so the test checks which connection each frame uses, not how many.
        const { tokenHash } = message as { tokenHash?: string };
        socket.send(JSON.stringify({ type: "agent_control_credential_registered", sessionId: message.sessionId, tokenHash, accepted: true }));
      }
      if (message.type === "session_status" && message.sessionId) {
        const { status } = message as { status?: string };
        if (!status) return;
        const history = sessionStatuses.get(message.sessionId) ?? [];
        history.push(status);
        sessionStatuses.set(message.sessionId, history);
        if (message.sessionId === "relaunch") statuses.push(`${connection}:${status}`);
      }
    },
  });
  // Short, private paths: Unix sockets under this directory must fit the platform's path limit.
  const temp = mkdtempSync(join(tmpdir(), "wollipog-relaunch-"));
  chmodSync(temp, 0o700);
  const dataDir = join(temp, "runner-data");
  const bin = join(temp, "bin");
  mkdirSync(bin);
  const runnerId = "relaunch-registration";
  const controlPlaneUrl = `ws://127.0.0.1:${cp.port}/runner`;
  const gate = join(temp, "continue-launch");
  const preload = join(temp, "observe-launch.mjs");
  const guardProbe = join(temp, "guard-refresh");
  const config = join(temp, "runner.json");
  // Named `claude` in the only provider directory discovery may search, so the runner verifies it
  // as the configured launch target. Without that, host authorization refuses the relaunch before
  // it reaches provisioning, and the registration wait is never exercised.
  const command = join(bin, "claude");
  copyFileSync(fileURLToPath(new URL("./drivers/fixtures/fake-claude-code-question.mjs", import.meta.url)), command);
  chmodSync(command, 0o755);
  const agent = {
    id: "fixture-claude",
    name: "Fixture Claude",
    command,
    args: [],
    driver: "claude-code" as const,
    context: { kind: "native" as const },
    env: { WOLLIPOG_FAKE_CLAUDE_RECEIPT: join(temp, "receipt") },
  };
  writeFileSync(config, JSON.stringify({
    runnerId, controlPlaneUrl, dataDir, token: "fixture-runner",
    agents: [agent],
    workspaces: [{ id: "fixture", name: "Fixture", path: temp }],
  }));
  const relaunch: StartSessionMessage = {
    type: "start_session",
    spec: {
      sessionId: "relaunch", agentId: agent.id, workspaceId: "fixture", workspacePath: temp,
      command: agent.command, args: agent.args, driver: agent.driver, context: agent.context,
      env: {}, useWorktree: false, config: { permissionMode: "default" },
      orchestrator: { strictProjectIsolation: false, integrationIsolation: false },
    },
  };
  acquireRunnerDataDirLease(dataDir, { runnerId, controlPlaneUrl, controlPlaneInstanceId: cp.instanceId }).release();
  const store = new SessionStore(join(dataDir, "sessions"));
  store.create({
    sessionId: "relaunch", agentId: agent.id, workspaceId: "fixture",
    command: agent.command, args: agent.args, driver: agent.driver, context: agent.context,
    env: {}, config: { permissionMode: "default" },
    orchestrator: { strictProjectIsolation: false, integrationIsolation: false },
    repoPath: temp, worktreePath: null, agentSessionId: null, status: "stopped", title: "Relaunch",
    tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
  });
  if (scenario === "inventory") {
    // Seed on-disk history before startup without fsyncing thousands of fixture files.
    const original = store.readMeta("relaunch")!;
    for (let i = 0; i < 1500; i++) {
      const sessionId = `retained-${i}`;
      const dir = join(dataDir, "sessions", sessionId);
      mkdirSync(dir);
      writeFileSync(join(dir, "events.ndjson"), "");
      writeFileSync(join(dir, "meta.json"), JSON.stringify({
        ...original, sessionId, orchestrator: i < 120 ? original.orchestrator : undefined,
      }));
    }
    // Record the first refresh without suppressing the real writer. Even a fast machine
    // that finishes unnecessary scans between heartbeats must catch a regression.
    writeFileSync(preload, `
import { writeFileSync } from "node:fs";
import { SessionManager } from ${JSON.stringify(new URL("./session-manager.ts", import.meta.url).href)};
const install = SessionManager.prototype.setManagedWorktreeGuardRefresh;
const probe = ${JSON.stringify(guardProbe)};
SessionManager.prototype.setManagedWorktreeGuardRefresh = function(refresh) {
  writeFileSync(probe, "installed");
  let observed = false;
  return install.call(this, (session, protections) => {
    if (!observed) writeFileSync(probe, session.sessionId);
    observed = true;
    return refresh(session, protections);
  });
};
`);
  } else {
    // Hold the accepted command across a real close event, before its normal preparation runs.
    writeFileSync(preload, `
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from ${JSON.stringify(new URL("./session-manager.ts", import.meta.url).href)};
const start = SessionManager.prototype.start;
SessionManager.prototype.start = async function(...args) {
  if (args[0].sessionId === "relaunch") {
    console.error("TEST_RELAUNCH_DISPATCHED");
    while (!existsSync(${JSON.stringify(gate)})) await delay(10);
  }
  return Reflect.apply(start, this, args);
};
`);
  }
  let output = "";
  const child = spawn(process.execPath, ["--import", "tsx", "--import", preload, "apps/runner/src/cli.ts", "--config", config], {
    cwd: REPO_ROOT,
    env: {
      // A private HOME and data directory: discovery and provider launches never touch the
      // invoking user's HOME, credentials or provider configuration.
      ...transportRunnerEnvironment(temp),
      WOLLIPOG_TEST_PROVIDER_BIN: bin,
      // Only the fixture, Node and system tools: discovery must not find or probe a real harness.
      PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const capture = (chunk: unknown) => { output = (output + String(chunk)).slice(-65_536); };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  t.after(async () => {
    await stopChild(child);
    await cp.close();
    sweepAgentControlFifoRelays(agentControlFifoRelayBase(join(dataDir, "agent-control")));
    rmSync(temp, { recursive: true, force: true });
  });
  const until = async (condition: () => boolean, message: string) => {
    const deadline = performance.now() + STEP_TIMEOUT_MS;
    while (!condition()) {
      assert.equal(child.exitCode, null, `runner exited: ${message}\n${output}`);
      if (performance.now() >= deadline) throw new Error(`${message}\n${output}`);
      await delay(20);
    }
  };
  const register = (socket: import("ws").WebSocket) => socket.send(JSON.stringify({
    type: "registered", ok: true, serverTime: Date.now(), heartbeatIntervalMs: 250, protocolVersion: PROTOCOL_VERSION,
  }));

  const first = await cp.waitForConnection(0, STEP_TIMEOUT_MS, () => output);
  await until(() => registrations.has(0), "initial registration not received");
  register(first);
  await until(() => fixtureAvailable, "the configured fixture provider was not verified by discovery");
  return { first, cp, relaunch, until, registrations, register, credentialConnections, statuses,
    gate, getOutput: () => output, heartbeats, sessionStatuses, guardProbe };
}

// #5076: a relaunch accepted on one control-plane socket reaches Agent Control provisioning after
// that socket dropped. While the replacement registers, the peer's protocol is unknown, and a
// current control plane must not be mistaken for one too old for independent provider permissions.
test("an accepted Orchestrator relaunch waits for registration on the current socket after a disconnect", {
  timeout: 4 * STEP_TIMEOUT_MS,
  // The fixture provider is a Node script with a shebang, discovered from one fixture directory.
  skip: process.platform === "win32" ? "the fixture provider is a POSIX executable script" : false,
}, async (t) => {
  const { first, cp, relaunch, until, registrations, register, credentialConnections, statuses,
    gate, getOutput } = await relaunchFixture(t, "disconnect");
  first.send(JSON.stringify(relaunch));
  await until(() => getOutput().includes("TEST_RELAUNCH_DISPATCHED"), "relaunch not dispatched");
  first.terminate();

  // The replacement socket connects but is not registered yet; the held launch now resumes.
  const second = await cp.waitForConnection(1, STEP_TIMEOUT_MS, getOutput);
  await until(() => registrations.has(1), "reconnect registration not received");
  writeFileSync(gate, "");
  await until(() => getOutput().includes(LAUNCH_REGISTRATION_WAIT_NOTICE) || /control plane protocol unknown/.test(getOutput()),
    "launch did not reach the registration boundary");
  assert.doesNotMatch(getOutput(), /control plane protocol unknown/);
  assert.deepEqual(credentialConnections, [], "no credential is registered before a socket registers");

  // Replace the socket again while the launch waits: the credential belongs on the socket that is
  // current when registration finally arrives, never on one that has gone away.
  second.terminate();
  const third = await cp.waitForConnection(2, STEP_TIMEOUT_MS, getOutput);
  await until(() => registrations.has(2), "second reconnect registration not received");
  assert.deepEqual(credentialConnections, [], "no credential is registered before the replacement registers");
  register(third);
  // The provider launch settling is the milestone. A single launch is proven by its statuses; the
  // credential may legitimately be re-sent until acknowledged, so only where it goes is asserted.
  await until(() => statuses.includes("2:idle"), "the relaunched provider did not finish launching");
  assert.deepEqual(statuses, ["2:starting", "2:idle"], "the relaunch starts once, on the registered replacement");
  assert.ok(credentialConnections.length > 0, "the relaunch registers its credential");
  assert.ok(
    credentialConnections.every((connection) => connection === 2),
    `every credential frame uses the registered replacement: ${JSON.stringify(credentialConnections)}`,
  );
  assert.doesNotMatch(getOutput(), /control plane protocol unknown|still reconnecting to Wollipog/);
});

// #5335: exercise real launch finalization, guard wiring and the runner heartbeat timer together.
test("three campaign relaunches keep heartbeating on one socket with 1500 retained sessions", {
  timeout: 4 * STEP_TIMEOUT_MS,
  skip: process.platform === "win32" ? "the fixture provider is a POSIX executable script" : false,
}, async (t) => {
  const { first, cp, relaunch, until, heartbeats, sessionStatuses, guardProbe } = await relaunchFixture(t, "inventory");
  await until(() => heartbeats.length > 0, "no initial heartbeat");
  const start = heartbeats.length - 1;
  const ids = ["retained-0", "retained-1", "retained-2"];
  for (const sessionId of ids) {
    first.send(JSON.stringify({ ...relaunch, spec: { ...relaunch.spec, sessionId } }));
  }
  await until(() => ids.every((id) => sessionStatuses.get(id)?.includes("idle")), "campaigns did not relaunch");
  const settled = heartbeats.length;
  await until(() => heartbeats.length > settled, "no heartbeat after launch");
  assert.equal(cp.connections.length, 1);
  assert.equal(first.readyState, first.OPEN);
  for (const id of ids) assert.deepEqual(sessionStatuses.get(id), ["starting", "idle"]);
  assert.equal(readFileSync(guardProbe, "utf8"), "installed", "unchanged relaunches must never invoke the guard writer");
  // Leave headroom over the 250ms interval for loaded CI workers.
  const gaps = heartbeats.slice(start + 1).map((beat, i) => beat - heartbeats[start + i]!);
  const longest = Math.max(...gaps);
  t.diagnostic(`Longest heartbeat gap during relaunch: ${Math.round(longest)}ms`);
  assert.ok(longest < 5000, `heartbeat stalled for ${longest}ms`);
});
