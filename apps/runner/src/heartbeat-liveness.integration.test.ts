import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, type StartSessionMessage } from "@wollipog/protocol";
import { transportRunnerEnvironment, waitForTransportRunnerProbe } from "./fixtures/transport-runner-environment.js";
import { startFakeControlPlane, withTimeout } from "./fixtures/fake-control-plane.js";
import { agentControlFifoRelayBase, sweepAgentControlFifoRelays } from "./agent-control-fifo-relay.js";
import { acquireRunnerDataDirLease } from "./runner-data-dir.js";
import { SessionStore } from "./session-store.js";
const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
}

async function waitForSocketClose(
  socket: import("ws").WebSocket,
  timeoutMs: number,
  context: () => string,
): Promise<void> {
  if (socket.readyState >= 2) return;
  await withTimeout(
    new Promise<void>((resolvePromise) => socket.once("close", () => resolvePromise())),
    timeoutMs,
    context,
  );
}


test(
  "the runner terminates a half-open control-plane socket and reconnects when pongs stop",
  { timeout: 60_000 },
  async (t) => {
    const cp = await startFakeControlPlane();
    const temp = mkdtempSync(join(tmpdir(), "wollipog-runner-liveness-"));
    let output = "";
    const child = spawn(process.execPath, ["--import", "tsx", "apps/runner/src/cli.ts"], {
      cwd: REPO_ROOT,
      env: {
        ...transportRunnerEnvironment(temp),
        RUNNER_ID: "runner-liveness",
        RUNNER_TOKEN: "runner-liveness-token",
        CONTROL_PLANE_URL: `ws://127.0.0.1:${cp.port}/runner`,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const capture = (chunk: unknown) => { output = (output + String(chunk)).slice(-65_536); };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);

    t.after(async () => {
      try {
        await waitForTransportRunnerProbe(child, join(temp, "runner-data"));
      } finally {
        await stopChild(child);
        await cp.close();
        rmSync(temp, { recursive: true, force: true });
      }
    });

    // First connection: the runner attests, registers, and starts heartbeating (pinging) at 250ms.
    // The server never pongs, so after the bounded initial grace the runner must terminate this
    // socket rather than keep writing frames into it.
    const first = await cp.waitForConnection(0, 30_000, () => `runner never connected\n${output}`);
    for (let attempt = 0; attempt < 100 && !output.includes("terminating socket to reconnect"); attempt++) {
      assert.equal(child.exitCode, null, `runner exited before detecting the dead socket\n${output}`);
      await delay(100);
    }
    assert.match(
      output,
      /control plane heartbeat unanswered \(\d+ missed pongs\) — terminating socket to reconnect/,
      `runner did not terminate the half-open socket\n${output}`,
    );
    // The runner logs its local terminate before the close frame reaches this peer. Wait for the
    // server-side close event rather than assuming stdout and WebSocket propagation are ordered.
    await waitForSocketClose(
      first,
      30_000,
      () => `runner logged terminate but the original socket stayed open\n${output}`,
    );
    // ws marks a terminated socket CLOSED (readyState 3) rather than leaving it OPEN.
    assert.ok(first.readyState >= 2, "the runner's original socket was torn down");

    // The terminate must drop the runner into its existing reconnect path — a brand-new /runner
    // connection proves it recovered rather than wedging on the dead socket.
    await cp.waitForConnection(1, 30_000, () => `runner never reconnected after terminate\n${output}`);
    assert.equal(child.exitCode, null, `runner exited instead of reconnecting\n${output}`);
  },
);

test(
  "the runner allows a delayed first pong during control-plane registration",
  { timeout: 60_000 },
  async (t) => {
    // A production control plane can spend more than two heartbeat intervals synchronously
    // reconciling retained sessions after it sends `registered`. Answer the third ping to model the
    // queued pong becoming processable once that registration work yields.
    const cp = await startFakeControlPlane({ pongAfterPingCount: 3 });
    const temp = mkdtempSync(join(tmpdir(), "wollipog-runner-startup-grace-"));
    let output = "";
    const child = spawn(process.execPath, ["--import", "tsx", "apps/runner/src/cli.ts"], {
      cwd: REPO_ROOT,
      env: {
        ...transportRunnerEnvironment(temp),
        RUNNER_ID: "runner-startup-grace",
        RUNNER_TOKEN: "runner-startup-grace-token",
        CONTROL_PLANE_URL: `ws://127.0.0.1:${cp.port}/runner`,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const capture = (chunk: unknown) => { output = (output + String(chunk)).slice(-65_536); };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);

    t.after(async () => {
      try {
        await waitForTransportRunnerProbe(child, join(temp, "runner-data"));
      } finally {
        await stopChild(child);
        await cp.close();
        rmSync(temp, { recursive: true, force: true });
      }
    });

    const first = await cp.waitForConnection(0, 30_000, () => `runner never connected\n${output}`);
    await delay(1_500);

    assert.equal(child.exitCode, null, `runner exited during initial pong grace\n${output}`);
    assert.ok(cp.pingCount(0) >= 3, `runner did not exercise the delayed-pong grace path\n${output}`);
    assert.equal(first.readyState, 1, `runner replaced the healthy startup socket\n${output}`);
    assert.equal(cp.connections.length, 1, `runner reconnected despite the delayed pong\n${output}`);
    assert.doesNotMatch(output, /control plane heartbeat unanswered/, output);
  },
);

test("an accepted Orchestrator relaunch waits for registration after a disconnect", {
  timeout: 45_000,
}, async (t) => {
  const registrations = new Set<number>();
  let credentialConnection: number | undefined;
  const cp = await startFakeControlPlane({
    manualRegistration: true,
    pongAfterPingCount: 1,
    onMessage: (socket, message, connection) => {
      if (message.type === "register") registrations.add(connection);
      if (message.type === "runner_processing_barrier") {
        socket.send(JSON.stringify({ type: "runner_processing_ack", barrierId: message.barrierId }));
      }
      if (message.type === "agent_control_credential" && message.sessionId === "relaunch") {
        credentialConnection = connection;
      }
    },
  });
  const temp = mkdtempSync(join(tmpdir(), "wollipog-relaunch-registration-"));
  const dataDir = join(temp, "runner-data");
  const runnerId = "relaunch-registration";
  const controlPlaneUrl = `ws://127.0.0.1:${cp.port}/runner`;
  const gate = join(temp, "continue-launch");
  const preload = join(temp, "pause-launch.mjs");
  const config = join(temp, "runner.json");
  const fixture = fileURLToPath(new URL("./drivers/fixtures/fake-claude-code-question.mjs", import.meta.url));
  const command = join(temp, process.platform === "win32" ? "claude.cmd" : "claude");
  if (process.platform === "win32") {
    writeFileSync(command, `@"${process.execPath}" "${fixture}" %*\r\n`);
  } else {
    copyFileSync(fixture, command);
    chmodSync(command, 0o755);
  }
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
  new SessionStore(join(dataDir, "sessions")).create({
    ...relaunch.spec, driver: agent.driver, context: agent.context, config: relaunch.spec.config!,
    repoPath: temp, worktreePath: null, agentSessionId: null, status: "stopped", title: "Relaunch",
    tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
  });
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
  let output = "";
  const child = spawn(process.execPath, ["--import", "tsx", "--import", preload, "apps/runner/src/cli.ts", "--config", config], {
    cwd: REPO_ROOT, env: transportRunnerEnvironment(temp), stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const capture = (chunk: unknown) => { output = (output + String(chunk)).slice(-65_536); };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  t.after(async () => {
    try { await waitForTransportRunnerProbe(child, dataDir); }
    finally {
      await stopChild(child);
      await cp.close();
      sweepAgentControlFifoRelays(agentControlFifoRelayBase(join(dataDir, "agent-control")));
      rmSync(temp, { recursive: true, force: true });
    }
  });
  const until = async (condition: () => boolean, message: string) => {
    const deadline = performance.now() + 12_000;
    while (!condition()) {
      assert.equal(child.exitCode, null, output);
      if (performance.now() >= deadline) throw new Error(`${message}\n${output}`);
      await delay(20);
    }
  };
  const register = (socket: import("ws").WebSocket) => socket.send(JSON.stringify({
    type: "registered", ok: true, serverTime: Date.now(), heartbeatIntervalMs: 250, protocolVersion: PROTOCOL_VERSION,
  }));

  const first = await cp.waitForConnection(0, 12_000, () => output);
  await until(() => registrations.has(0), "initial registration not received");
  register(first);
  await until(() => output.includes("discovery:"), "configured fixture was not discovered");
  first.send(JSON.stringify(relaunch));
  await until(() => output.includes("TEST_RELAUNCH_DISPATCHED"), "relaunch not dispatched");
  first.terminate();
  const second = await cp.waitForConnection(1, 12_000, () => output);
  await until(() => registrations.has(1), "reconnect registration not received");
  writeFileSync(gate, "");
  await until(() => /Orchestrator launch is waiting|control plane protocol unknown/.test(output),
    "launch did not reach the registration boundary");
  assert.doesNotMatch(output, /control plane protocol unknown/);
  assert.equal(credentialConnection, undefined);
  register(second);
  await until(() => credentialConnection === 1, "relaunch did not register its credential on the new connection");
});
