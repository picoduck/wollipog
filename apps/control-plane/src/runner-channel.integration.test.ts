import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  stopControlPlaneProcess,
  waitForControlPlaneListeningPort,
} from "@wollipog/test-support/control-plane-process";
import { PROTOCOL_VERSION } from "@wollipog/protocol";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, type SessionSnapshot } from "@wollipog/protocol";
import { DatabaseSync } from "node:sqlite";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { hashToken } from "./auth.js";
import { ControlPlaneDb } from "./db.js";
import { MAX_RUNNER_CLIENT_MESSAGE_BYTES, MAX_RUNNER_CONNECTIONS_PER_IP } from "./runner-channel.js";
import { DurableCommandStore } from "../../runner/src/durable-command-store.js";
import { SessionCommandReceiptStore, sessionCommandInvocationPayloadDigest } from "../../runner/src/session-command-receipt-store.js";
import { ProcessingWindow } from "../../runner/src/processing-window.js";
import { projectReconnectOutboxMessage, republishReconnectState } from "../../runner/src/reconnect-republish.js";
import { Outbox, flushProjectedOutbox } from "../../runner/src/outbox.js";
import { RunnerFrameQueue, setRunnerReceivePressure } from "./runner-frame-queue.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const testRequire = createRequire(import.meta.url);
const websocketPluginRequire = createRequire(testRequire.resolve("@fastify/websocket"));
const StrictWebSocket = websocketPluginRequire("ws").WebSocket as new (url: string) => StrictSocket;

interface StrictSocket {
  readyState: number;
  readonly isPaused: boolean;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  pause(): void;
  resume(): void;
  ping(data?: Buffer): void;
  once(event: "pong", listener: () => void): void;
  on(event: "message", listener: (data: Buffer) => void): void;
  once(event: "open", listener: () => void): void;
  once(event: "error", listener: (error: Error) => void): void;
  once(event: "close", listener: (code: number, reason: Buffer) => void): void;
}

async function openSocket(url: string): Promise<StrictSocket> {
  const socket = new StrictWebSocket(url);
  await new Promise<void>((resolvePromise, reject) => {
    socket.once("open", resolvePromise);
    socket.once("error", reject);
  });
  return socket;
}

function runnerToken(index: number): string {
  return `wollipogr_${String(index).padStart(43, "a")}`;
}

test("a real WebSocket closing under queue pressure completes its handshake without the close timer", { timeout: 10_000 }, async (t) => {
  const WebSocketServer = websocketPluginRequire("ws").WebSocketServer as new (options: { host: string; port: number }) => {
    address(): { port: number };
    once(event: "listening", listener: () => void): void;
    once(event: "connection", listener: (socket: StrictSocket) => void): void;
    close(callback: () => void): void;
  };
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolvePromise) => server.once("listening", resolvePromise));
  const connected = new Promise<StrictSocket>((resolvePromise) => server.once("connection", resolvePromise));
  const client = await openSocket(`ws://127.0.0.1:${server.address().port}`);
  const peer = await connected;
  t.after(async () => {
    client.terminate();
    peer.terminate();
    await new Promise<void>((resolvePromise) => server.close(resolvePromise));
  });
  let release!: () => void;
  const held = new Promise<void>((resolvePromise) => { release = resolvePromise; });
  const queue = new RunnerFrameQueue<number>(async (n) => {
    if (n === 0) await held;
    if (n === 1) peer.close(1008, "Synthetic invalid frame");
  }, () => assert.fail("synthetic backlog must remain below hard limits"), { frames: 8, bytes: 100 }, undefined,
  (paused) => { setRunnerReceivePressure(peer, paused); });
  queue.enqueue(0, 1);
  for (let n = 1; n <= 5; n++) queue.enqueue(n, 10);
  assert.equal(peer.isPaused, true, "the failure starts on a receive-paused socket");
  const closed = waitForClose(peer, 2000);
  release();
  assert.equal((await closed).code, 1008, "the peer's close acknowledgement is read promptly");
  assert.equal(peer.isPaused, false);
  queue.close();
});

// Health request logs can overwrite all reconciliation evidence in the raw output tail.
// Keep a small, numeric-only trace separately; each stream owns its partial-line buffer.
class ReconciliationDiagnostics {
  firstWriteCredentialReady: boolean | undefined;
  receiptDiagnostics = "";
  private receivePaused = false;
  private serverSamples: Record<string, number>[] = [];
  private lifecycle: Record<string, string | number>[] = [];
  private slowUpdates: Record<string, string | number>[] = [];

  capture(): (chunk: unknown) => void {
    let partial = "";
    return (chunk) => {
      const lines = (partial + String(chunk)).split("\n");
      partial = (lines.pop() ?? "").slice(-16_384);
      for (const line of lines) {
        // Whole-run failure evidence must survive eviction from either diagnostic tail.
        this.receivePaused ||= /^BULK_PRESSURE=.*"paused":true/.test(line);
        // Sampler output must not evict the bulk fixture's pressure/receipt evidence.
        if (/^(BULK_PRESSURE|RECEIPT_COST|INVOCATION_RECEIPTS|FIRST_ACK_INJECTED_MS)=/.test(line)) {
          this.receiptDiagnostics = (this.receiptDiagnostics + line + "\n").slice(-16_000);
        }
        // Retain the first observation before the raw tail or lifecycle ring can evict it.
        // A later success must never hide an ordering violation at the first write.
        if (this.firstWriteCredentialReady === undefined && /^FIRST_WRITE_CREDENTIAL_READY=(true|false)$/.test(line)) {
          this.firstWriteCredentialReady = line === "FIRST_WRITE_CREDENTIAL_READY=true";
        }
        if (line.includes('"event":"reconciliation_server_probe"')) {
          try {
            const item: Record<string, number> = {};
            for (const [key, field] of Object.entries(JSON.parse(line)))
              if (typeof field === "number" && Number.isFinite(field)) item[key] = field;
            this.serverSamples.push(item);
            if (this.serverSamples.length > 12) this.serverSamples.shift();
          } catch { /* A partial line is never evidence. */ }
          continue;
        }
        if (!line.includes("runner_reconciliation_") && !line.includes("session_runtime_update_slow") && !line.includes("runner_credential_")) continue;
        try {
          let value = JSON.parse(line);
          if (!value?.event && typeof value?.msg === "string") value = JSON.parse(value.msg);
          if (!["runner_reconciliation_started", "runner_reconciliation_completed", "runner_reconciliation_cancelled",
            "runner_reconciliation_failed", "runner_reconciliation_first_step_started", "runner_reconciliation_first_step_completed",
            "runner_reconciliation_first_batch_started", "runner_reconciliation_first_batch_completed",
            "runner_credential_received", "runner_credential_deferred", "runner_credential_ack_sent", "session_runtime_update_slow"].includes(value?.event)) continue;
          const item: Record<string, string | number> = { event: value.event };
          for (const key of ["snapshotCount", "batches", "snapshotBatchLimit", "affectedCampaigns", "maxBatchMs", "durationMs"])
            if (typeof value[key] === "number" && Number.isFinite(value[key])) item[key] = value[key];
          const events = value.event === "session_runtime_update_slow" ? this.slowUpdates : this.lifecycle;
          events.push(item);
          if (events.length > 16) events.shift();
        } catch { /* Ignore malformed or truncated log lines; they remain in the raw tail. */ }
      }
    };
  }

  assertReceiveNotPaused(): void {
    assert.equal(this.receivePaused, false, "compatible replay must not pause receive");
  }

  summary(): string { return JSON.stringify({ reconciliation: this.lifecycle, slowUpdates: this.slowUpdates, serverSamples: this.serverSamples }); }
}

test("reconciliation diagnostics survive noisy split logs while remaining bounded and numeric-only", () => {
  const trace = new ReconciliationDiagnostics();
  const stdout = trace.capture();
  const stderr = trace.capture();
  const start = JSON.stringify({ msg: JSON.stringify({ event: "runner_reconciliation_started", snapshotCount: 1500,
    hostname: "synthetic-private-host", token: "synthetic-private-token" }) }) + "\n";
  stdout(start.slice(0, 37));
  stderr("unrelated stderr line\n");
  stdout(start.slice(37));
  stdout((JSON.stringify({ msg: "request completed", durationMs: 1 }) + "\n").repeat(10_000));
  for (let i = 0; i < 40; i++) stderr(JSON.stringify({ event: "session_runtime_update_slow", durationMs: i,
    arbitrary: "must not be retained" }) + "\n");
  stdout("{".repeat(20_000));
  stdout("\n{invalid runner_reconciliation_started\n");
  stderr(JSON.stringify({ msg: JSON.stringify({ event: "runner_reconciliation_completed", maxBatchMs: 75 }) }) + "\n");
  const result = JSON.parse(trace.summary());
  assert.deepEqual(result.reconciliation, [{ event: "runner_reconciliation_started", snapshotCount: 1500 },
    { event: "runner_reconciliation_completed", maxBatchMs: 75 }]);
  assert.equal(result.slowUpdates.length, 16);
  assert.equal(result.slowUpdates[0].durationMs, 24);
  assert.equal(result.slowUpdates.at(-1).durationMs, 39);
  for (const event of ["runner_reconciliation_first_step_started", "runner_reconciliation_first_step_completed",
    "runner_reconciliation_first_batch_started", "runner_reconciliation_first_batch_completed",
    "runner_credential_received", "runner_credential_deferred", "runner_credential_ack_sent"]) {
    stderr(JSON.stringify({ event, durationMs: 12, sessionId: "synthetic-private-session", tokenHash: "synthetic-private-token" }) + "\n");
    assert.deepEqual(JSON.parse(trace.summary()).reconciliation.at(-1), { event, durationMs: 12 });
  }
  assert.doesNotMatch(trace.summary(), /synthetic-private|must not be retained/);
});

test("first-write credential evidence survives split streams and raw-tail eviction", () => {
  const trace = new ReconciliationDiagnostics();
  const stdout = trace.capture();
  const stderr = trace.capture();
  const marker = "FIRST_WRITE_CREDENTIAL_READY=true\n";
  for (let split = 1; split < marker.length; split++) {
    const splitTrace = new ReconciliationDiagnostics();
    const capture = splitTrace.capture();
    capture(marker.slice(0, split));
    capture(marker.slice(split));
    assert.equal(splitTrace.firstWriteCredentialReady, true);
  }
  stderr(marker.slice(0, 17));
  stdout("unrelated stdout\n");
  stderr(marker.slice(17));
  const noise = (JSON.stringify({ event: "runner_reconciliation_completed" }) + "\n").repeat(4_000);
  assert.ok(noise.length > 128_000);
  stdout(noise);
  stderr(noise);
  assert.doesNotMatch((marker + noise).slice(-128_000), /FIRST_WRITE_CREDENTIAL_READY/);
  assert.equal(trace.firstWriteCredentialReady, true);
});

test("server diagnostics remain available while the server main thread is blocked", { timeout: 20_000 }, async (t) => {
  const trace = new ReconciliationDiagnostics();
  const capture = trace.capture();
  let output = "";
  const child = spawn(process.execPath, ["--import", "tsx", "--import",
    fileURLToPath(new URL("./test-support/reconciliation-probe.ts", import.meta.url)),
    "--input-type=module", "--eval",
    `
      import { createServer } from 'node:http';
      import { createRequire } from 'node:module';
      import { Worker } from 'node:worker_threads';
      // Like the production WAL checkpointer, inherit the server's preload arguments.
      const inheritedWorker = new Worker('setInterval(() => {}, 1000)', { eval: true });
      await new Promise(resolve => inheritedWorker.once('online', resolve));
      const req = createRequire(${JSON.stringify(import.meta.url)});
      const { WebSocketServer, WebSocket } = createRequire(req.resolve('@fastify/websocket'))('ws');
      const server = createServer((req, res) => res.end('ok'));
      const wss = new WebSocketServer({ server });
      server.listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      const address = '127.0.0.1:' + server.address().port;
      const socket = new WebSocket('ws://' + address);
      await new Promise(resolve => socket.once('open', resolve));
      await fetch('http://' + address + '/healthz?reconciliationProbe=7');
      const pong = new Promise(resolve => socket.once('pong', resolve));
      const payload = Buffer.alloc(4); payload.writeUInt32BE(7); socket.ping(payload);
      await pong;
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(':memory:');
      db.function('stall', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800); return 1; });
      db.prepare('SELECT stall()').get();
      db.exec('SELECT stall()');
      db.close();
      await new Promise(resolve => setTimeout(resolve, 300));
      process.exit(0);
    `],
  { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, timeout: 15_000, killSignal: "SIGKILL" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  child.stderr!.on("data", (chunk) => { output = (output + String(chunk)).slice(-16_384); capture(chunk); });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject); child.once("close", resolve);
  });
  assert.equal(code, 0, output);
  const samples = JSON.parse(trace.summary()).serverSamples as Record<string, number>[];
  assert.ok(samples.some((s) => s.loopTickAgeMs! >= 500), output);
  assert.ok(samples.some((s) => s.stage === 3 && s.sqliteOperation === 4), output);
  assert.ok(samples.some((s) => s.stage === 3 && s.sqliteOperation === 1), output);
  assert.ok(samples.some((s) => s.stage === 0 && s.sqliteOperation === 0 && s.httpProbe === 7), output);
  assert.ok(samples.every((s) => s.intervalMs! > 0 && s.cpuUserUs! >= 0 && s.cpuSystemUs! >= 0), output);
  assert.ok(samples.some((s) => s.httpProbe === 7 && s.httpReceivedAt! > 0 && s.httpDispatchedAt! >= s.httpReceivedAt!), output);
  assert.ok(samples.some((s) => s.pingProbe === 7 && s.pingReceivedAt! > 0 && s.pongDispatchedAt! >= s.pingReceivedAt!), output);
  // An inherited worker must never contribute its own healthy ticks and zero probe IDs.
  const firstProbe = samples.findIndex((s) => s.httpProbe === 7);
  assert.ok(firstProbe >= 0, output);
  assert.ok(samples.slice(firstProbe).every((s) => s.httpProbe === 7), output);
  for (const sample of samples) {
    if (sample.mainRuntimeNs !== undefined) assert.ok(sample.mainRuntimeNs >= 0, output);
    if (sample.mainRunqueueWaitNs !== undefined) assert.ok(sample.mainRunqueueWaitNs >= 0, output);
  }
});

test("server diagnostics retain only a bounded numeric sample tail across split logs", () => {
  const trace = new ReconciliationDiagnostics();
  const capture = trace.capture();
  for (let at = 0; at < 40; at++) {
    const line = JSON.stringify({ event: "reconciliation_server_probe", at, privateValue: "must not be retained" }) + "\n";
    capture(line.slice(0, 20)); capture(line.slice(20));
  }
  const samples = JSON.parse(trace.summary()).serverSamples;
  assert.equal(samples.length, 12);
  assert.deepEqual(samples[0], { at: 28 });
  assert.deepEqual(samples.at(-1), { at: 39 });
});

test("server samples cannot evict split bulk pressure and receipt markers", () => {
  const trace = new ReconciliationDiagnostics();
  const capture = trace.capture();
  const markers = 'BULK_PRESSURE={"paused":true}\nFIRST_ACK_INJECTED_MS=350;\nRECEIPT_COST={"count":4000}\nINVOCATION_RECEIPTS=64\n';
  for (let offset = 0; offset < markers.length; offset += 7) capture(markers.slice(offset, offset + 7));
  for (let at = 0; at < 1000; at++) {
    const sample = JSON.stringify({ event: "reconciliation_server_probe", at }) + "\n";
    capture(sample.slice(0, 20)); capture(sample.slice(20));
  }
  assert.equal(trace.receiptDiagnostics, markers);
  assert.equal(JSON.parse(trace.summary()).serverSamples.length, 12);
});

test("receive pause evidence survives raw output and pressure marker eviction", () => {
  for (const pausedStream of ["stdout", "stderr"]) {
    const trace = new ReconciliationDiagnostics();
    const stdout = trace.capture();
    const stderr = trace.capture();
    let output = "";
    const capture = (stream: (chunk: unknown) => void, chunk: string) => {
      stream(chunk);
      output = (output + chunk).slice(-128_000);
    };
    trace.assertReceiveNotPaused();
    const paused = pausedStream === "stdout" ? stdout : stderr;
    capture(paused, 'BULK_PRESSURE={"paused":');
    capture(pausedStream === "stdout" ? stderr : stdout, "unrelated log\n");
    capture(paused, 'true}\n');
    assert.throws(() => trace.assertReceiveNotPaused(), /compatible replay must not pause receive/);
    for (let i = 0; i < 6000; i++) {
      capture(stdout, 'BULK_PRESSURE={"paused":false}\n');
      capture(stderr, "request completed\n");
    }
    assert.equal(output.length, 128_000);
    assert.equal(trace.receiptDiagnostics.length, 16_000);
    assert.doesNotMatch(output, /"paused":true/);
    assert.doesNotMatch(trace.receiptDiagnostics, /"paused":true/);
    assert.throws(() => trace.assertReceiveNotPaused(), /compatible replay must not pause receive/);
  }
});

test("missing or false first-write credential evidence fails even after a later success", () => {
  const trace = new ReconciliationDiagnostics();
  const capture = trace.capture();
  capture("unrelated log\n");
  assert.equal(trace.firstWriteCredentialReady, undefined);
  assert.throws(() => assert.equal(trace.firstWriteCredentialReady, true), { name: "AssertionError" });
  capture("FIRST_WRITE_CREDENTIAL_READY=false\n");
  capture("FIRST_WRITE_CREDENTIAL_READY=true\n");
  assert.equal(trace.firstWriteCredentialReady, false);
  assert.throws(() => assert.equal(trace.firstWriteCredentialReady, true), { name: "AssertionError" });
});

test("1500 retained campaign children reconcile while real HTTP and heartbeat pongs make progress", { timeout: 180_000 }, (t) => retainedCampaignChildren(t));
test("1500 retained campaign children acknowledge credentials before a slow first inventory write", { timeout: 180_000 }, (t) => retainedCampaignChildren(t, true));

async function retainedCampaignChildren(t: TestContext, slowFirstWrite = false): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-reconcile-responsive-"));
  const databasePath = join(temp, "control-plane.db");
  const seed = ControlPlaneDb.open(databasePath);
  // Only fixture construction skips fsync; the real server opens its own normally durable
  // connection. Thousands of setup commits should not dominate concurrent suite I/O.
  seed.raw().exec("PRAGMA synchronous=OFF");
  const identity = seed.localIdentityContext();
  const frame = JSON.parse(registerFrame(555));
  const runnerId = frame.runner.runnerId as string;
  seed.issueRunnerCredential({ credentialId: "rcred_reconcile_responsiveness_test", runnerId,
    organizationId: identity.organizationId, ownerKind: "organization", ownerId: identity.organizationId,
    label: "Synthetic", tokenHash: hashToken(runnerToken(555)), createdByUserId: identity.userId,
    now: Date.now(), expiresAt: Date.now() + 120_000 });
  seed.registerRunner(frame.runner, 1, PROTOCOL_VERSION);
  const base = { runnerId, workspaceId: "ws", agentId: "claude", title: "Synthetic",
    driver: "claude-code" as const, useWorktree: false, config: {}, now: 1 };
  for (let i = 0; i < 10; i++) seed.createSession({ ...base, id: `campaign-${i}`,
    orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default") });
  const snapshots: SessionSnapshot[] = [];
  for (let i = 0; i < 1500; i++) {
    const id = `child-${i}`;
    seed.createSession({ ...base, id, parentSessionId: `campaign-${i % 10}` });
    seed.updateSessionStatus(id, "completed", 2);
    snapshots.push({ id, workspaceId: "ws", agentId: "claude", title: "Synthetic", status: "completed",
      driver: "claude-code", useWorktree: false, worktreePath: null, config: {}, preview: null,
      pendingApproval: null, tokensIn: 0, tokensOut: 0, costUsd: 0, seq: 0, createdAt: 1, updatedAt: 2 });
  }
  seed.createShell({ shellId: "burst-shell", sessionId: "child-1499", runnerId, name: "Synthetic Burst", createdAt: 1 });
  seed.raw().exec("PRAGMA synchronous=FULL");
  seed.close();
  const preload = join(temp, "slow-first-write.mjs");
  if (slowFirstWrite) writeFileSync(preload, `
import { ControlPlaneDb } from ${JSON.stringify(new URL("./db.ts", import.meta.url).href)};
const update = ControlPlaneDb.prototype.updateSessionsFromSnapshots;
let first = true;
ControlPlaneDb.prototype.updateSessionsFromSnapshots = function(...args) {
  if (first) {
    first = false;
    const credentialReady = this.agentControlCredentialValid('child-1499', 'runner-limits-555', 'a'.repeat(64));
    console.error('FIRST_WRITE_CREDENTIAL_READY=' + credentialReady);
    if (!credentialReady) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2200);
  }
  return Reflect.apply(update, this, args);
};
`);
  let output = "";
  let reconciliationCompleted = false;
  const trace = new ReconciliationDiagnostics();
  const captureStdout = trace.capture();
  const captureStderr = trace.capture();
  const clientLoopDelay = monitorEventLoopDelay({ resolution: 20 });
  clientLoopDelay.enable();
  t.after(() => clientLoopDelay.disable());
  const child = spawn(process.execPath, ["--import", "tsx", "--import", fileURLToPath(new URL("./test-support/reconciliation-probe.ts", import.meta.url)), ...(slowFirstWrite ? ["--import", preload] : []), "apps/control-plane/src/index.ts"], {
    cwd: REPO_ROOT, env: { ...process.env, CONTROL_PLANE_HOST: "127.0.0.1",
      CONTROL_PLANE_PORT: "0", CONTROL_PLANE_DB: databasePath },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  child.stdout?.on("data", (chunk) => {
    captureStdout(chunk);
    output = (output + String(chunk)).slice(-128_000);
    reconciliationCompleted ||= output.includes("runner_reconciliation_completed");
  });
  child.stderr?.on("data", (chunk) => { captureStderr(chunk); output = (output + String(chunk)).slice(-128_000); });
  const sockets: StrictSocket[] = [];
  let read: DatabaseSync | undefined;
  t.after(async () => {
    for (const socket of sockets) if (socket.readyState < 2) socket.close();
    await stopControlPlaneProcess(child);
    read?.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  const url = `http://127.0.0.1:${port}`;
  read = new DatabaseSync(databasePath, { readOnly: true });
  let maxHealthMs = 0;
  let maxPongMs = 0;
  let maxHandshakeMs = 0;
  let maxConvergenceMs = 0;
  let probeSequence = 0;
  const failureContext = (pass: number, started: number) => JSON.stringify({
    pass, elapsedMs: Math.round(performance.now() - started),
    maxHandshakeMs: Math.round(maxHandshakeMs), maxHealthMs: Math.round(maxHealthMs), maxPongMs: Math.round(maxPongMs),
    clientLoopDelayMs: Math.round(clientLoopDelay.max / 1_000_000), progress: JSON.parse(trace.summary()),
  });
  for (let pass = 0; pass < 3; pass++) {
    clientLoopDelay.reset();
    const socket = await openSocket(`ws://127.0.0.1:${port}/runner`);
    sockets.push(socket);
    // Behave like a real runner throughout the convergence wait, not just during probe samples.
    const heartbeat = setInterval(() => {
      if (socket.readyState === 1) socket.send(JSON.stringify({ type: "heartbeat" }));
    }, 500);
    t.after(() => clearInterval(heartbeat));
    const registered = new Promise<void>((resolvePromise) => socket.on("message", (raw) => {
      if (JSON.parse(raw.toString()).type === "registered") resolvePromise();
    }));
    socket.send(JSON.stringify({ ...frame, sessionSnapshots: pass === 2
      ? [...snapshots, { ...snapshots[0]!, id: "new-credential-session" }] : snapshots }));
    await registered;
    let newBindings: Promise<boolean[]> | undefined;
    if (pass === 2) {
      newBindings = new Promise<boolean[]>((resolvePromise) => {
        const answers: boolean[] = [];
        const timer = setTimeout(() => resolvePromise([false]), 60_000);
        socket.on("message", (raw) => {
          const message = JSON.parse(raw.toString());
          if (message.sessionId !== "new-credential-session" || ![
            "agent_control_credential_registered", "policy_hook_credential_registered",
          ].includes(message.type)) return;
          answers.push(message.accepted);
          if (answers.length === 2) { clearTimeout(timer); resolvePromise(answers); }
        });
      });
      // Unlike existing-session handshakes, these bindings must wait for their first inventory
      // row instead of rejecting a valid runner-held session that has not been materialized yet.
      socket.send(JSON.stringify({ type: "agent_control_credential", sessionId: "new-credential-session", tokenHash: "b".repeat(64) }));
      socket.send(JSON.stringify({ type: "policy_hook_credential", sessionId: "new-credential-session", tokenHash: "c".repeat(64) }));
    }
    const handshakeStarted = performance.now();
    const credentialHandshake = new Promise<void>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`Agent Control handshake stalled during inventory\n${failureContext(pass, handshakeStarted)}\n${output}`)), 2000);
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.type !== "agent_control_credential_registered" || message.sessionId !== "child-1499") return;
        clearTimeout(timer);
        assert.equal(message.accepted, true);
        resolvePromise();
      });
    });
    socket.send(JSON.stringify({ type: "agent_control_credential", sessionId: "child-1499", tokenHash: "a".repeat(64) }));
    await credentialHandshake;
    maxHandshakeMs = Math.max(maxHandshakeMs, performance.now() - handshakeStarted);
    assert.ok(maxHandshakeMs < 2000, `Agent Control handshake latency exceeded 2s\n${failureContext(pass, handshakeStarted)}`);
    // The real runner republishes negotiated metadata for every retained session immediately
    // after registration. Exercise that burst, not just one isolated live update.
    for (const snap of snapshots) socket.send(JSON.stringify({ type: "session_runtime_updated",
      snapshot: { ...snap, preview: `Negotiated ${pass}` } }));
    // A live update arriving during the inventory must win, even on a replacement socket.
    const liveSnapshot = {
      ...snapshots[1499], title: `Live ${pass}`, updatedAt: 3 + pass,
    };
    const fingerprint = createHash("sha256").update(JSON.stringify(liveSnapshot)).digest("hex");
    socket.send(JSON.stringify({ type: "session_runtime_updated", snapshot: liveSnapshot }));
    const probe = async () => {
      const start = performance.now();
      const sequence = ++probeSequence;
      const sentAt = Date.now();
      const payload = Buffer.alloc(4);
      payload.writeUInt32BE(sequence);
      const answered: { HTTP?: number; pong?: number } = {};
      const pong = new Promise<void>((resolvePromise, reject) => {
        const timer = setTimeout(() => reject(new Error("pong exceeded 2s")), 2000);
        socket.once("pong", () => {
          clearTimeout(timer);
          answered.pong = performance.now() - start;
          maxPongMs = Math.max(maxPongMs, answered.pong);
          resolvePromise();
        });
      });
      socket.ping(payload);
      socket.send(JSON.stringify({ type: "heartbeat" }));
      const http = fetch(`${url}/healthz?reconciliationProbe=${sequence}`, { signal: AbortSignal.timeout(2000) })
        .then((response) => { answered.HTTP = performance.now() - start; return response; });
      // Name each starved path with its own latency; a shared failure hides which one stalled.
      const [response] = await Promise.all([http, pong]).catch((error: unknown) => {
        const elapsed = Math.round(performance.now() - start);
        const paths = (["HTTP", "pong"] as const).map((path) => answered[path] === undefined
          ? `${path} unanswered after ${elapsed}ms` : `${path} answered in ${Math.round(answered[path])}ms`);
        const starved = (["HTTP", "pong"] as const).filter((path) => answered[path] === undefined).join(" and ");
        throw new Error(`${starved} probe starved during inventory (${paths.join(", ")})\n${JSON.stringify({ sequence, sentAt })}\n${failureContext(pass, start)}\n${output}`,
          { cause: error });
      });
      assert.equal(response.status, 200);
      maxHealthMs = Math.max(maxHealthMs, performance.now() - start);
    };
    for (let sample = 0; sample < (pass === 0 ? 1 : 10); sample++) await probe();
    if (pass === 0) continue; // replace a still-reconciling socket, not just a settled runner
    // Pin application of the exact newer snapshot, not title projection: a CP-owned rename is
    // intentionally preserved even when newer runner state is successfully applied. Allow slow
    // file-backed test hosts to converge under full-suite fsync contention. Probe throughout the
    // entire replay, not just its first few steps; HTTP/pong deadlines remain two seconds.
    const convergenceStarted = performance.now();
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (read.prepare("SELECT runner_snapshot_fingerprint FROM sessions WHERE id='child-1499'").get()?.runner_snapshot_fingerprint === fingerprint) break;
      await probe();
      await delay(50);
    }
    assert.equal(read.prepare("SELECT runner_snapshot_fingerprint FROM sessions WHERE id='child-1499'").get()?.runner_snapshot_fingerprint,
      fingerprint, `newer snapshot did not converge\n${failureContext(pass, convergenceStarted)}\n${output}`);
    maxConvergenceMs = Math.max(maxConvergenceMs, performance.now() - convergenceStarted);
    if (newBindings) assert.deepEqual(await newBindings, [true, true], "new session bindings wait for materialization rather than being rejected");
  }
  // Shell output bypasses the runner outbox and legitimately exceeds the queue's byte ceiling
  // over time. Transport flow control must pace it, not disconnect every session on this runner.
  const burstSocket = sockets.at(-1)!;
  const data = "x".repeat(64 * 1024);
  let disconnected = false;
  burstSocket.once("close", () => { disconnected = true; });
  for (let seq = 1; seq <= 2000; seq++) burstSocket.send(JSON.stringify({ type: "shell_output",
    sessionId: "child-1499", shellId: "burst-shell", stream: "stdout", data, seq }));
  const burstDeadline = Date.now() + 60_000;
  while (Date.now() < burstDeadline && !disconnected) {
    if (read.prepare("SELECT output_end_seq FROM session_shells WHERE shell_id='burst-shell'").get()?.output_end_seq === 2000) break;
    const response = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200);
    await delay(50);
  }
  assert.equal(disconnected, false, `ordinary shell output disconnected the runner\n${output}`);
  assert.equal(read.prepare("SELECT output_end_seq FROM session_shells WHERE shell_id='burst-shell'").get()?.output_end_seq, 2000,
    `the bounded shell tail did not reach the end of the burst\n${output}`);
  assert.ok(maxHealthMs < 2000, `health latency ${maxHealthMs}ms`);
  assert.ok(maxPongMs < 2000, `heartbeat latency ${maxPongMs}ms`);
  t.diagnostic(`Three registrations: max handshake ${Math.round(maxHandshakeMs)}ms, max HTTP ${Math.round(maxHealthMs)}ms, max pong ${Math.round(maxPongMs)}ms, max convergence ${Math.round(maxConvergenceMs)}ms`);
  assert.equal(reconciliationCompleted, true);
  t.diagnostic(`Reconciliation cancellation observed: ${/runner_reconciliation_cancelled/.test(output)}`);
  assert.doesNotMatch(output, /runner frame handler threw|runner_frame_queue_closed/);
  if (slowFirstWrite) {
    t.diagnostic(`First-write credential ready: ${trace.firstWriteCredentialReady}; marker retained in raw tail: ${/FIRST_WRITE_CREDENTIAL_READY=/.test(output)}; raw tail characters: ${output.length}`);
    assert.equal(trace.firstWriteCredentialReady, true, `credentials must be ready before the first inventory write\n${output}`);
  }
}

// Guard the launch wiring itself: the sampler test alone cannot detect a fixture
// that collects diagnostics but forgets to install their producer in its server.
test("retained-children responsiveness fixtures install the server diagnostics probe", () => {
  for (const fixture of [retainedCampaignChildren, retainedBulk]) {
    const args = /spawn\(process\.execPath,\s*\[([\s\S]*?)\],\s*\{/.exec(fixture.toString())?.[1];
    assert.ok(args, `${fixture.name}: real server spawn must be checked`);
    assert.match(args, /["']--import["'],\s*["']tsx["']/);
    assert.match(args, /["']--import["'],\s*fileURLToPath\(new URL\(["']\.\/test-support\/reconciliation-probe\.ts["']/,
      `${fixture.name}: failure-context server samples need the test-only probe`);
  }
});

test("2100 retained children with bidirectional bulk reconcile while real HTTP and heartbeat pongs make progress", { timeout: 180_000 }, (t) => retainedBulk(t));
test("2444 retained children with small reconnect queue frames keep pongs and the first processing ACK responsive", { timeout: 240_000 }, (t) => retainedBulk(t, true));

test("4000 durable receipts and 64 invocation receipts with 2444 retained children keep replay responsive", { timeout: 180_000 }, (t) => retainedBulk(t, true, true));

async function retainedBulk(t: TestContext, smallFrames = false, receiptReplay = false): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-reconcile-responsive-"));
  let databaseDir = temp;
  let seed: ControlPlaneDb | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  const sockets: StrictSocket[] = [];
  let read: DatabaseSync | undefined;
  // Own resources before any assertion or seeding can throw; stop users before unlinking files.
  t.after(async () => {
    for (const socket of sockets) if (socket.readyState < 2) socket.close();
    if (child) await stopControlPlaneProcess(child);
    read?.close();
    seed?.close();
    rmSync(temp, { recursive: true, force: true });
    if (databaseDir !== temp) rmSync(databaseDir, { recursive: true, force: true });
  });
  // NORMAL still syncs a restarted WAL's header. These are responsiveness tests, not storage
  // benchmarks: Linux CI uses tmpfs while keeping real SQLite connections and durability modes.
  // Other platforms retain their normal temp filesystem and its storage-latency limitation.
  if (process.platform === "linux") {
    const volume = statfsSync("/dev/shm");
    assert.equal(volume.type, 0x01021994, "responsiveness database requires tmpfs");
    assert.ok(volume.bavail * volume.bsize >= 128 * 1024 * 1024,
      "responsiveness database requires at least 128 MiB free in /dev/shm; increase the container's --shm-size");
    databaseDir = mkdtempSync("/dev/shm/wollipog-responsive-");
  }
  const databasePath = join(databaseDir, "control-plane.db");
  seed = ControlPlaneDb.open(databasePath);
  // Only fixture construction skips fsync; the real server opens its own normally durable
  // connection. Thousands of setup commits should not dominate concurrent suite I/O.
  seed.raw().exec("PRAGMA synchronous=OFF");
  const identity = seed.localIdentityContext();
  const frame = JSON.parse(registerFrame(555));
  const runnerId = frame.runner.runnerId as string;
  seed.issueRunnerCredential({ credentialId: "rcred_reconcile_responsiveness_test", runnerId,
    organizationId: identity.organizationId, ownerKind: "organization", ownerId: identity.organizationId,
    label: "Synthetic", tokenHash: hashToken(runnerToken(555)), createdByUserId: identity.userId,
    now: Date.now(), expiresAt: Date.now() + 120_000 });
  seed.registerRunner(frame.runner, 1, PROTOCOL_VERSION);
  const base = { runnerId, workspaceId: "ws", agentId: "claude", title: "Synthetic",
    driver: "claude-code" as const, useWorktree: false, config: {}, now: 1 };
  for (let i = 0; i < 10; i++) seed.createSession({ ...base, id: `campaign-${i}`,
    orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default") });
  const snapshots: SessionSnapshot[] = [];
  for (let i = 0; i < (smallFrames ? 2444 : 2100); i++) {
    const id = `child-${i}`;
    seed.createSession({ ...base, id, parentSessionId: `campaign-${i % 10}` });
    seed.updateSessionStatus(id, "completed", 2);
    snapshots.push({ id, workspaceId: "ws", agentId: "claude", title: "Synthetic", status: "completed",
      driver: "claude-code", useWorktree: false, worktreePath: null, config: {}, preview: null,
      pendingApproval: null, tokensIn: 0, tokensOut: 0, costUsd: 0, seq: 0, createdAt: 1, updatedAt: 2 });
  }
  const durableRoot = join(temp, "durable-receipts");
  const durable = receiptReplay ? new DurableCommandStore(durableRoot, { now: () => Date.now() }) : undefined;
  const invocations = receiptReplay ? new SessionCommandReceiptStore(join(temp, "invocation-receipts"), { now: () => Date.now() }) : undefined;
  if (durable && invocations) {
    const now = Date.now();
    for (let i = 0; i < 4000; i++) {
      const commandId = `receipt-${String(i).padStart(4, "0")}`;
      const sessionId = `child-${i % snapshots.length}`;
      seed.stageSessionPromptCommand({ commandId, sessionId, runnerId, payloadJson: "null",
        payloadSha256: "a".repeat(64), expiresAt: now + 600_000, now });
      seed.recordSessionPromptCommandReceipt({ commandId, sessionId, runnerId, state: "completed", revision: 3, now });
      // Fixture-only disk population avoids thousands of runner-side flushes during setup.
      const digest = createHash("sha256").update(commandId).digest("hex");
      const shard = join(durableRoot, digest.slice(0, 2));
      mkdirSync(shard, { recursive: true });
      writeFileSync(join(shard, `${digest}.json`), JSON.stringify({ version: 1, commandId,
        executionId: `manual-prompt:${sessionId}`, kind: "prompt_session", sessionId, payloadHmac: "a".repeat(64),
        state: "completed", revision: 3, ownerId: durable.ownerId, createdAt: now, updatedAt: now, expiresAt: now + 600_000 }));
    }
    for (let i = 0; i < 64; i++) {
      const envelope = { type: "invoke_session_command" as const, requestId: `request-${i}`, invocationId: `invocation-${i}`,
        submissionId: `submission-${i}`, sessionId: `child-${i}`, providerCommandId: "provider", catalogRevision: "catalog",
        expectedExecutionMode: "passthrough" as const, argumentText: "", expiresAt: now + 600_000, payloadDigest: "" };
      envelope.payloadDigest = sessionCommandInvocationPayloadDigest(envelope);
      const claimed: ReturnType<SessionCommandReceiptStore["claim"]> = invocations.claim(envelope);
      assert.equal(claimed.kind, "new");
      if (claimed.kind === "new") claimed.handle.completed();
    }
    assert.equal(durable.recentUpdates().length, 4000);
    assert.equal(invocations.recentUpdates().length, 64);
  }
  seed.createShell({ shellId: "burst-shell", sessionId: "child-1499", runnerId, name: "Synthetic Burst", createdAt: 1 });
  seed.raw().exec("PRAGMA synchronous=FULL");
  seed.close();
  seed = undefined;
  const preloadPath = join(temp, "bulk-probe.mjs");
  writeFileSync(preloadPath, `
import { createRequire } from 'node:module';
import { skillVersionDigest } from ${JSON.stringify(new URL("../../../packages/protocol/src/skills-digest.ts", import.meta.url).href)};
import { setTimeout as delay } from 'node:timers/promises';
import { RunnerFrameQueue } from ${JSON.stringify(new URL("./runner-frame-queue.ts", import.meta.url).href)};
import { SessionsService } from ${JSON.stringify(new URL("./sessions.ts", import.meta.url).href)};
const req = createRequire(${JSON.stringify(import.meta.url)});
const ws = createRequire(req.resolve('@fastify/websocket'))('ws').WebSocket;
const send = ws.prototype.send;
// What this fixture itself slept in the frame queue, reported at the first processing ACK. Frames
// wait behind the inventory, so all of it falls between runner online and that ACK.
let injectedMs = 0;
let firstAckReported = false;
ws.prototype.send = function(data, ...args) {
  const result = Reflect.apply(send, this, [data, ...args]);
  const sentType = typeof data === 'string' ? JSON.parse(data).type : undefined;
  if (sentType === 'runner_processing_ack' && !firstAckReported) {
    firstAckReported = true;
    console.error('FIRST_ACK_INJECTED_MS=' + injectedMs + ';');
  }
  if (sentType === 'registered') {
    const files = [{path:'SKILL.md',content:['---','name: synthetic','description: Test','---','x'.repeat(65536)].join(String.fromCharCode(10)),encoding:'utf8'}];
    Reflect.apply(send,this,[JSON.stringify({type:'skills_sync_manifest',runnerId:'runner-limits-555',syncId:'synthetic',skills:[{name:'synthetic',versionDigest:skillVersionDigest(files),targets:[]}]})]);
    setTimeout(() => {
      Reflect.apply(send,this,[JSON.stringify({type:'skills_sync_content',runnerId:'runner-limits-555',syncId:'synthetic',name:'synthetic',versionDigest:skillVersionDigest(files),files})]);
      Reflect.apply(send,this,[JSON.stringify({type:'skills_sync_complete',runnerId:'runner-limits-555',syncId:'synthetic'})]);
    }, 1000);
    let i = 0;
    const scopeTimer = setInterval(() => {
      Reflect.apply(send,this,[JSON.stringify({type:'campaign_issue_scope',requestId:'synthetic-'+i,sessionId:'campaign-'+(i%10),operation:'synchronize',scope:{repository:'example/synthetic',issueNumbers:Array.from({length:100},(_,n)=>n+1),revision:1,authorizedByUserId:'synthetic',authorizedAt:1}})]);
      if (++i === 60) clearInterval(scopeTimer);
    }, 100);
    this.once('close', () => clearInterval(scopeTimer));
    console.error('BULK_SENT=' + this.bufferedAmount);
  }
  return result;
};
const enqueue = RunnerFrameQueue.prototype.enqueue;
const smallFrames = ${smallFrames};
const receiptReplay = ${receiptReplay};
if (receiptReplay) {
  const receipt = SessionsService.prototype.onDurablePromptReceipt;
  let count = 0, totalMs = 0, maxMs = 0;
  SessionsService.prototype.onDurablePromptReceipt = function(...args) {
    const start = performance.now();
    try { return Reflect.apply(receipt, this, args); }
    finally {
      const elapsed = performance.now() - start;
      totalMs += elapsed; maxMs = Math.max(maxMs, elapsed);
      if (++count === 4000) console.error('RECEIPT_COST='+JSON.stringify({count,totalMs,maxMs,meanMs:totalMs/count}));
    }
  };
  const invocation = SessionsService.prototype.onSessionCommandInvocationReceipt;
  let invocationCount = 0;
  SessionsService.prototype.onSessionCommandInvocationReceipt = function(...args) {
    const result = Reflect.apply(invocation, this, args);
    if (++invocationCount === 64) console.error('INVOCATION_RECEIPTS=' + invocationCount);
    return result;
  };
}
// Receipt replay starts only after runner online, so this wait could not overlap it. All it did
// there was spend 16 of the 30 seconds that test allows registration (#4325).
if (!receiptReplay) {
  const hydrate = SessionsService.prototype.hydrateRunnerSessionsCooperatively;
  SessionsService.prototype.hydrateRunnerSessionsCooperatively = async function(...args) {
    // An early registration ACK admits republish before inventory completes. Keep HTTP/pongs
    // running while making that initial registration exceed the inter-window stall budget.
    await delay(16000);
    return Reflect.apply(hydrate, this, args);
  };
}
const wrapped = new WeakSet();
RunnerFrameQueue.prototype.enqueue = function(message,bytes) {
  if (!wrapped.has(this)) {
    const runs = Reflect.get(this,'runs');
    const handle = runs.handle;
    runs.handle = async function(messages) { if(messages[0]?.type==='session_runtime_updated') { injectedMs += 350; await delay(350); } return Reflect.apply(handle,this,[messages]); };
    const pressure = Reflect.get(this,'onPressure');
    Reflect.set(this,'onPressure',(paused)=>{ console.error('BULK_PRESSURE='+JSON.stringify({paused,at:Date.now(),...this.pressureStats})); return pressure(paused); });
    if (smallFrames) {
      const handleSingle = Reflect.get(this,'handle');
      Reflect.set(this,'handle',async (message, preparation) => {
        if (message.type === 'session_queue' || (receiptReplay && (message.type === 'durable_session_command_update' || message.type === 'session_command_invocation_update'))) { injectedMs += 2; await delay(2); }
        return handleSingle(message, preparation);
      });
    }
    wrapped.add(this);
  }
  return Reflect.apply(enqueue,this,[message,bytes]);
};
`);
  let probeId = 0;
  let runnerOnlineAt: number | undefined;
  let output = "";
  let firstAckInjectedMs: string | undefined;
  let reconciliationCompleted = false;
  const trace = new ReconciliationDiagnostics();
  const captureStdout = trace.capture();
  const captureStderr = trace.capture();
  const clientLoopDelay = monitorEventLoopDelay({ resolution: 20 });
  clientLoopDelay.enable();
  t.after(() => clientLoopDelay.disable());
  child = spawn(process.execPath, ["--import", "tsx", "--import",
    fileURLToPath(new URL("./test-support/reconciliation-probe.ts", import.meta.url)),
    "--import", preloadPath, "apps/control-plane/src/index.ts"], {
    cwd: REPO_ROOT, env: { ...process.env, CONTROL_PLANE_HOST: "127.0.0.1",
      CONTROL_PLANE_PORT: "0", CONTROL_PLANE_DB: databasePath },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  child.stdout?.on("data", (chunk) => {
    captureStdout(chunk);
    output = (output + String(chunk)).slice(-128_000);
    reconciliationCompleted ||= output.includes("runner_reconciliation_completed");
    if (output.includes("runner online:")) runnerOnlineAt ??= performance.now();
  });
  child.stderr?.on("data", (chunk) => {
    captureStderr(chunk);
    output = (output + String(chunk)).slice(-128_000);
    firstAckInjectedMs ??= /FIRST_ACK_INJECTED_MS=(\d+);/.exec(trace.receiptDiagnostics)?.[1];
  });
  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  const url = `http://127.0.0.1:${port}`;
  read = new DatabaseSync(databasePath, { readOnly: true });
  let maxHealthMs = 0;
  let maxPongMs = 0;
  let maxHandshakeMs = 0;
  let maxConvergenceMs = 0;
  const failureContext = (pass: number, started: number) => JSON.stringify({
    pass, elapsedMs: Math.round(performance.now() - started),
    maxHandshakeMs: Math.round(maxHandshakeMs), maxHealthMs: Math.round(maxHealthMs), maxPongMs: Math.round(maxPongMs),
    clientLoopDelayMs: Math.round(clientLoopDelay.max / 1_000_000), progress: JSON.parse(trace.summary()),
  });
  {
    const pass = 1;
    clientLoopDelay.reset();
    const socket = await openSocket(`ws://127.0.0.1:${port}/runner`);
    sockets.push(socket);
    let window: ProcessingWindow | undefined;
    t.after(() => window?.close());
    let downstreamScopeCount = 0;
    let downstreamSkillBytes = 0;
    let barrierSupported = false;
    let processingAcknowledgements = 0;
    let lastProcessingAckAt = performance.now();
    let republishStarted = 0;
    let firstAckMs: number | undefined;
    let firstAckAt: number | undefined;
    let unsentBarrier = { frames: 0, bytes: 0 };
    let openWindow: { barrierId: number; frames: number; bytes: number; sentAt: number } | undefined;
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === "registered") barrierSupported = message.protocolVersion >= 270;
      if (message.type === "runner_processing_ack") {
        firstAckMs ??= performance.now() - republishStarted;
        firstAckAt ??= performance.now();
        if (openWindow?.barrierId === message.barrierId) openWindow = undefined;
        window?.acknowledge(message.barrierId);
        processingAcknowledgements++;
        lastProcessingAckAt = performance.now();
      }
      if (message.type === "campaign_issue_scope") downstreamScopeCount++;
      if (message.type === "skills_sync_content") downstreamSkillBytes += message.files[0].content.length;
    });
    // Behave like a real runner throughout the convergence wait, not just during probe samples.
    const heartbeat = setInterval(() => {
      if (socket.readyState === 1) socket.send(JSON.stringify({ type: "heartbeat" }));
    }, 500);
    t.after(() => clearInterval(heartbeat));
    const registered = new Promise<void>((resolvePromise) => socket.on("message", (raw) => {
      if (JSON.parse(raw.toString()).type === "registered") resolvePromise();
    }));
    socket.send(JSON.stringify({ ...frame, sessionSnapshots: snapshots }));
    await registered;
    const handshakeStarted = performance.now();
    const credentialHandshake = new Promise<void>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`Agent Control handshake stalled during inventory\n${failureContext(pass, handshakeStarted)}\n${output}`)), 2000);
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.type !== "agent_control_credential_registered" || message.sessionId !== "child-1499") return;
        clearTimeout(timer);
        assert.equal(message.accepted, true);
        resolvePromise();
      });
    });
    socket.send(JSON.stringify({ type: "agent_control_credential", sessionId: "child-1499", tokenHash: "a".repeat(64) }));
    await credentialHandshake;
    maxHandshakeMs = Math.max(maxHandshakeMs, performance.now() - handshakeStarted);
    assert.ok(maxHandshakeMs < 2000, `Agent Control handshake latency exceeded 2s\n${failureContext(pass, handshakeStarted)}`);
    // The real runner republishes negotiated metadata for every retained session immediately
    // after registration. Exercise that burst, not just one isolated live update.
    const current = new Map<string, SessionSnapshot>(snapshots.map((snapshot) => [snapshot.id, { ...snapshot, preview: "x".repeat(smallFrames ? 100 : 15000) }]));
    if (smallFrames) {
      // A full disconnected outbox followed by reportQueues' authoritative inventory. Both
      // carry real, small queue frames. The per-frame delay above models FULL-write contention.
      const outbox = new Outbox<{ type: "session_queue"; sessionId: string; queue: [] }>();
      for (const snapshot of snapshots.slice(0, 1000)) outbox.enqueue({ type: "session_queue", sessionId: snapshot.id, queue: [] });
      flushProjectedOutbox(outbox, (message) => projectReconnectOutboxMessage(message, barrierSupported, (value) => value),
        (message) => socket.send(JSON.stringify(message)), () => assert.fail("projection failed"), () => assert.fail("send failed"));
    }
    if (receiptReplay) {
      // The live receipt burst was observed after runner online. Isolate that phase from the
      // deliberately slow registration fixture so a pause measures receipt handling alone.
      const onlineDeadline = performance.now() + 30_000;
      while (runnerOnlineAt === undefined) {
        assert.ok(performance.now() < onlineDeadline, `runner did not come online before receipt replay\n${failureContext(pass, handshakeStarted)}`);
        await delay(20);
      }
    }
    republishStarted = performance.now();
    if (barrierSupported) {
      // Republish writes a window of frames and then its barrier, so the barrier names the window.
      const writeWindow = (wire: string) => {
        socket.send(wire);
        const barrier = /^\{"type":"runner_processing_barrier","barrierId":(\d+)/.exec(wire);
        if (!barrier) { unsentBarrier.frames++; unsentBarrier.bytes += Buffer.byteLength(wire); return; }
        openWindow = { barrierId: Number(barrier[1]), frames: unsentBarrier.frames, bytes: unsentBarrier.bytes, sentAt: performance.now() };
        unsentBarrier = { frames: 0, bytes: 0 };
      };
      window = smallFrames ? republishReconnectState({
        republishSessionIds: () => snapshots.map((snapshot) => snapshot.id),
        republishSessionSnapshot: (id) => current.get(id),
        republishSessionQueue: (id) => ({ type: "session_queue", sessionId: id, queue: [] }),
        republishPromptSuggestion: () => null,
      }, (message) => message, writeWindow, () => socket.terminate(),
      (details) => t.diagnostic(JSON.stringify(details)), durable && invocations ? { durable, invocations } : undefined) : new ProcessingWindow(snapshots.map((snapshot) => snapshot.id), (id) => {
        const snapshot = current.get(id);
        return snapshot ? JSON.stringify({ type: "session_runtime_updated", snapshot }) : null;
      }, writeWindow, () => socket.terminate(), (details) => t.diagnostic(JSON.stringify(details)));
      lastProcessingAckAt = performance.now();
    } else {
      for (const snapshot of current.values()) socket.send(JSON.stringify({ type: "session_runtime_updated", snapshot }));
    }
    // Let the first window reach the wire. Child 0 is now in flight; child 1499 is still pending.
    await delay(20);
    const liveSnapshot = { ...snapshots[1499]!, title: `Live ${pass}`, updatedAt: 3 + pass };
    const earlyLive = { ...snapshots[0]!, preview: "Live In Flight", updatedAt: 3 + pass };
    current.set(liveSnapshot.id, liveSnapshot);
    current.set(earlyLive.id, earlyLive);
    const fingerprint = createHash("sha256").update(JSON.stringify(liveSnapshot)).digest("hex");
    const earlyFingerprint = createHash("sha256").update(JSON.stringify(earlyLive)).digest("hex");
    // Live traffic keeps the production immediate path; it never joins the republish producer.
    socket.send(JSON.stringify({ type: "session_runtime_updated", snapshot: liveSnapshot }));
    socket.send(JSON.stringify({ type: "session_runtime_updated", snapshot: earlyLive }));
    const probe = async () => {
      const start = performance.now();
      const answered: { HTTP?: number; pong?: number } = {};
      const pong = new Promise<void>((resolvePromise, reject) => {
        const timer = setTimeout(() => reject(new Error("pong exceeded 2s")), 2000);
        socket.once("pong", () => {
          clearTimeout(timer);
          answered.pong = performance.now() - start;
          maxPongMs = Math.max(maxPongMs, answered.pong);
          resolvePromise();
        });
      });
      const id = ++probeId;
      const payload = Buffer.alloc(4); payload.writeUInt32BE(id);
      socket.ping(payload);
      socket.send(JSON.stringify({ type: "heartbeat" }));
      const http = fetch(`${url}/healthz?reconciliationProbe=${id}`, { signal: AbortSignal.timeout(2000) })
        .then((response) => { answered.HTTP = performance.now() - start; return response; });
      // Name each starved path with its own latency; a shared failure hides which one stalled.
      const [response] = await Promise.all([http, pong]).catch((error: unknown) => {
        const elapsed = Math.round(performance.now() - start);
        const paths = (["HTTP", "pong"] as const).map((path) => answered[path] === undefined
          ? `${path} unanswered after ${elapsed}ms` : `${path} answered in ${Math.round(answered[path])}ms`);
        const starved = (["HTTP", "pong"] as const).filter((path) => answered[path] === undefined).join(" and ");
        throw new Error(`${starved} probe starved during inventory (${paths.join(", ")})\n${failureContext(pass, start)}\n${output}`,
          { cause: error });
      });
      assert.equal(response.status, 200);
      maxHealthMs = Math.max(maxHealthMs, performance.now() - start);
    };
    await delay(1000);
    for (let sample = 0; sample < 10; sample++) await probe();


    // Pin application of the exact newer snapshot, not title projection: a CP-owned rename is
    // intentionally preserved even when newer runner state is successfully applied. Allow slow
    // file-backed test hosts to converge under full-suite fsync contention. Probe throughout the
    // entire replay, not just its first few steps; HTTP/pong deadlines remain two seconds.
    const convergenceStarted = performance.now();
    // A finite replay can exceed a minute under suite-wide fsync contention while every
    // processing window still advances. Bound the whole replay and stalled credit separately;
    // HTTP and pong probes retain their independent two-second responsiveness deadlines.
    // The small-frame fixture also sleeps 350ms per runtime run and 2ms per queue frame,
    // on top of the 16s registration delay. Twelve copies on two CPUs exhausted 120s
    // while credits kept advancing; allow 180s for that finite replay (#4796). The
    // 15s credit watchdog and all interactive latency assertions remain independent.
    const replayBudgetMs = smallFrames && !receiptReplay ? 180_000 : 120_000;
    const deadline = performance.now() + replayBudgetMs;
    let convergenceOutcome = "deadline";
    while (performance.now() < deadline) {
      if ((!window || window.complete) && read.prepare("SELECT runner_snapshot_fingerprint FROM sessions WHERE id='child-1499'").get()?.runner_snapshot_fingerprint === fingerprint) {
        convergenceOutcome = "converged";
        break;
      }
      // The early registration ACK admits the first window before the inventory is applied, so
      // its credit is not eligible until runner online. From there every credit gets the same
      // inter-window watchdog. This only ends the wait for a window that stopped; the five-second
      // first-ACK acceptance (#4163) is asserted below on what the product itself took.
      const creditWaitingSince = processingAcknowledgements === 0 ? runnerOnlineAt : lastProcessingAckAt;
      const creditStalled = creditWaitingSince !== undefined && performance.now() - creditWaitingSince > 15_000;
      if (window && !window.complete && creditStalled) {
        convergenceOutcome = "stalled";
        break;
      }
      await probe();
      await delay(50);
    }
    const stalledWindow = openWindow
      ? `; barrier ${openWindow.barrierId} (${openWindow.frames} frames, ${openWindow.bytes} bytes) unacknowledged after ${Math.round(performance.now() - openWindow.sentAt)}ms`
      : "";
    const convergenceContext = `${convergenceOutcome}; ${processingAcknowledgements} acknowledgements${stalledWindow}\n${failureContext(pass, convergenceStarted)}`;
    assert.equal(read.prepare("SELECT runner_snapshot_fingerprint FROM sessions WHERE id='child-1499'").get()?.runner_snapshot_fingerprint,
      fingerprint, `newer snapshot did not converge\n${convergenceContext}\n${output}`);
    maxConvergenceMs = Math.max(maxConvergenceMs, performance.now() - convergenceStarted);
    assert.equal(window?.complete, true,
      `all windows must be processed before checking newer live state\n${convergenceContext}`);
    assert.equal(read.prepare("SELECT runner_snapshot_fingerprint FROM sessions WHERE id='child-0'").get()?.runner_snapshot_fingerprint,
      earlyFingerprint, "the live update following an in-flight republish must win");
    assert.equal(downstreamScopeCount, 60);
    assert.ok(downstreamSkillBytes >= 65536);
    if (receiptReplay) {
      assert.match(trace.receiptDiagnostics, /RECEIPT_COST=\{"count":4000,/);
      assert.match(trace.receiptDiagnostics, /INVOCATION_RECEIPTS=64/);
      assert.equal(read.prepare("SELECT COUNT(*) AS n FROM session_prompt_commands WHERE state='completed' AND revision=3").get()?.n,
        4000, "duplicate receipt replay preserves all terminal command revisions");
      t.diagnostic(trace.receiptDiagnostics.match(/RECEIPT_COST=.*/)![0]);
    }
    trace.assertReceiveNotPaused();
    assert.ok(maxHealthMs < 2000);
    assert.ok(maxPongMs < 2000);
    assert.equal(reconciliationCompleted, true);
    assert.ok(firstAckAt !== undefined && runnerOnlineAt !== undefined);
    const firstAckAfterOnlineMs = Math.max(0, firstAckAt - runnerOnlineAt);
    // #4163 accepts five seconds of product latency. The fixture's own sleeps sit in the same queue
    // ahead of this ACK and set the 2.1 s floor seen on hosted runners, so they do not count.
    const injectedMs = Number(firstAckInjectedMs);
    assert.ok(Number.isFinite(injectedMs), "the fixture reported what it injected before the first ACK");
    assert.ok(firstAckAfterOnlineMs - injectedMs < 5000,
      `first processing ACK after runner online took ${firstAckAfterOnlineMs}ms, ${injectedMs}ms of it injected by this fixture`);
    t.diagnostic(`${snapshots.length} children: first ACK ${Math.round(firstAckAfterOnlineMs)}ms after runner online (${injectedMs}ms injected), ${Math.round(firstAckMs!)}ms after republish start`);
    if (!receiptReplay) t.diagnostic("Initial registration includes a test-only asynchronous 16000ms wait before hydration; the trace below measures hydration separately.");
    t.diagnostic(`Registration measured separately: ${trace.summary()}`);
    const serverSamples = JSON.parse(trace.summary()).serverSamples as Record<string, number>[];
    assert.ok(serverSamples.some((sample) => sample.httpProbe! > 0 && sample.httpDispatchedAt! > 0), "bulk HTTP probes must reach server diagnostics");
    assert.ok(serverSamples.some((sample) => sample.pingProbe! > 0 && sample.pongDispatchedAt! > 0), "bulk ping probes must reach server diagnostics");
    t.diagnostic(`${snapshots.length} children: HTTP ${Math.round(maxHealthMs)}ms, pong ${Math.round(maxPongMs)}ms, convergence ${Math.round(maxConvergenceMs)}ms, receive pause 0ms`);
  }
}

test("a receive-paused runner stays online while authenticated replay advances, then expires when idle", { timeout: 60_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-replay-liveness-"));
  const databasePath = join(temp, "control-plane.db");
  const seed = ControlPlaneDb.open(databasePath);
  const identity = seed.localIdentityContext();
  const frame = JSON.parse(registerFrame(556));
  const runnerId = frame.runner.runnerId as string;
  seed.issueRunnerCredential({ credentialId: "rcred_replay_liveness_test", runnerId,
    organizationId: identity.organizationId, ownerKind: "organization", ownerId: identity.organizationId,
    label: "Synthetic", tokenHash: hashToken(runnerToken(556)), createdByUserId: identity.userId,
    now: Date.now(), expiresAt: Date.now() + 600_000 });
  seed.registerRunner(frame.runner, 1, PROTOCOL_VERSION);
  seed.createSession({ id: "pressure-session", runnerId, workspaceId: "ws", agentId: "claude",
    title: "Synthetic", driver: "claude-code", useWorktree: false, config: {}, now: 1 });
  seed.updateSessionStatus("pressure-session", "completed", 2);
  seed.createShell({ shellId: "pressure-shell", sessionId: "pressure-session", runnerId, name: "Synthetic", createdAt: 1 });
  seed.close();
  frame.sessionSnapshots = [{ id: "pressure-session", workspaceId: "ws", agentId: "claude",
    title: "Synthetic", status: "completed", driver: "claude-code", useWorktree: false,
    worktreePath: null, config: {}, preview: null, pendingApproval: null,
    tokensIn: 0, tokensOut: 0, costUsd: 0, seq: 0, createdAt: 1, updatedAt: 2 }];

  // Control only Date in the disposable child. Real timers, sockets, pressure and the production
  // liveness sweep still run. Wall-clock scheduling cannot turn the synthetic 20ms processing
  // delay into an idle timeout; each frame advances logical time instead. In particular, the
  // injected long wait below proves immunity to a wall-clock gap longer than the idle deadline;
  // liveness is asserted against logical replay time. After the full replay, age the idle peer.
  const preloadPath = join(temp, "slow-replay.mjs");
  writeFileSync(preloadPath, `
import { setTimeout as delay } from 'node:timers/promises';
import { mock } from 'node:test';
import { RunnerFrameQueue } from ${JSON.stringify(new URL("./runner-frame-queue.ts", import.meta.url).href)};
mock.timers.enable({ apis: ['Date'], now: Date.now() });
process.on('message', (message) => {
  if (message === 'expire-idle') mock.timers.setTime(Date.now() + 1501);
});
const enqueue = RunnerFrameQueue.prototype.enqueue;
const wrapped = new WeakSet();
let n = 0;
let maxWaitMs = 0;
let maxApplyMs = 0;
RunnerFrameQueue.prototype.enqueue = function(message, bytes) {
  if (!wrapped.has(this)) {
    const handle = Reflect.get(this, 'handle');
    const pressure = Reflect.get(this, 'onPressure');
    if (typeof handle !== 'function' || typeof pressure !== 'function') throw new Error('queue fault injection seam changed');
    Reflect.set(this, 'handle', async (frame) => {
      if (frame.type === 'shell_output') {
        const start = performance.now();
        await delay(n === 200 ? 1600 : 20);
        const ready = performance.now();
        maxWaitMs = Math.max(maxWaitMs, ready - start);
        mock.timers.setTime(Date.now() + 20);
        const result = await Reflect.apply(handle, this, [frame]);
        maxApplyMs = Math.max(maxApplyMs, performance.now() - ready);
        if (++n === 600) process.send({ type: 'replay-drained', frames: n, logicalElapsedMs: n * 20,
          maxWaitMs: Math.round(maxWaitMs), maxApplyMs: Math.round(maxApplyMs) });
        return result;
      }
      return Reflect.apply(handle, this, [frame]);
    });
    Reflect.set(this, 'onPressure', (paused) => {
      console.error('TEST_REPLAY_PRESSURE=' + paused);
      return Reflect.apply(pressure, this, [paused]);
    });
    wrapped.add(this);
  }
  return Reflect.apply(enqueue, this, [message, bytes]);
};
`);
  let output = "";
  const child = spawn(process.execPath, ["--import", "tsx", "--import", preloadPath, "apps/control-plane/src/index.ts"], {
    cwd: REPO_ROOT, env: { ...process.env, CONTROL_PLANE_HOST: "127.0.0.1",
      CONTROL_PLANE_PORT: "0", CONTROL_PLANE_DB: databasePath, CONTROL_PLANE_HEARTBEAT_MS: "500" },
    stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
  });
  const drained = new Promise<Record<string, unknown>>((resolvePromise) => {
    child.on("message", (message) => {
      if (message && typeof message === "object" && "type" in message && message.type === "replay-drained") {
        resolvePromise(message as Record<string, unknown>);
      }
    });
  });
  child.stdout?.on("data", (chunk) => { output = (output + String(chunk)).slice(-128_000); });
  child.stderr?.on("data", (chunk) => { output = (output + String(chunk)).slice(-128_000); });
  let socket: StrictSocket | undefined;
  let read: DatabaseSync | undefined;
  t.after(async () => {
    socket?.terminate();
    await stopControlPlaneProcess(child);
    read?.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  read = new DatabaseSync(databasePath, { readOnly: true });
  socket = await openSocket(`ws://127.0.0.1:${port}/runner`);
  const registered = new Promise<void>((resolvePromise) => socket!.on("message", (raw) => {
    if (JSON.parse(raw.toString()).type === "registered") resolvePromise();
  }));
  socket.send(JSON.stringify(frame));
  await registered;
  let disconnected = false;
  socket.once("close", () => { disconnected = true; });
  const count = 600;
  const data = "x".repeat(64 * 1024);
  // No heartbeat is sent: authenticated replay must keep the connection alive on its own.
  for (let seq = 1; seq <= count; seq++) socket.send(JSON.stringify({ type: "shell_output",
    sessionId: "pressure-session", shellId: "pressure-shell", stream: "stdout", data, seq }));
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline && !disconnected) {
    if (read.prepare("SELECT output_end_seq FROM session_shells WHERE shell_id='pressure-shell'").get()?.output_end_seq === count) break;
    await delay(50);
  }
  assert.equal(disconnected, false, `read-paused replay was mistaken for a dead runner\n${output}`);
  assert.equal(read.prepare("SELECT output_end_seq FROM session_shells WHERE shell_id='pressure-shell'").get()?.output_end_seq,
    count, `the authenticated replay did not finish\n${output}`);
  assert.match(output, /TEST_REPLAY_PRESSURE=true/, "the test must exercise an actual socket read pause");
  assert.match(output, /TEST_REPLAY_PRESSURE=false/, "draining must release socket read pressure");
  const timing = await drained;
  assert.equal(timing.logicalElapsedMs, 12_000, "replay crosses the 1.5s liveness deadline repeatedly");
  assert.ok(Number(timing.maxWaitMs) >= 1500, "exercise a scheduler gap longer than the idle deadline");
  t.diagnostic(JSON.stringify(timing));
  const closed = waitForClose(socket);
  child.send("expire-idle");
  assert.equal((await closed).code, 1006,
    "after the bounded backlog drains, a silent runner still reaches forced half-open termination");
});

function registerFrame(index: number): string {
  return JSON.stringify({
    type: "register",
    token: runnerToken(index),
    protocolVersion: PROTOCOL_VERSION,
    runner: {
      runnerId: `runner-limits-${index}`,
      hostname: `runner-limits-${index}`,
      os: "linux",
      version: "integration",
      workspaces: [],
      agents: [],
    },
    sessionSnapshots: [],
  });
}

async function openRegisteredSocket(url: string, index: number): Promise<StrictSocket> {
  const socket = await openSocket(url);
  const registered = new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for runner registration")), 5_000);
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as { type?: unknown };
      if (message.type !== "registered") return;
      clearTimeout(timer);
      resolvePromise();
    });
  });
  socket.send(registerFrame(index));
  await registered;
  return socket;
}

function waitForClose(socket: StrictSocket, timeoutMs = 5_000): Promise<{ code: number; reason: string }> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for runner socket close")), timeoutMs);
    socket.once("close", (code, reason) => {
      clearTimeout(timer);
      resolvePromise({ code, reason: reason.toString("utf8") });
    });
  });
}

// Upgrades a raw TCP socket to /runner, sends only the header of a masked binary frame declaring
// `payloadBytes`, and returns the code of the close frame the server sent before dropping it.
async function closeCodeForDeclaredFrame(port: number, payloadBytes: number, timeoutMs = 5_000): Promise<number> {
  const key = randomBytes(16).toString("base64");
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  const socket = connect(port, "127.0.0.1");
  try {
    const received = await new Promise<Buffer>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for the server to drop the socket")), timeoutMs);
      let buffered = Buffer.alloc(0);
      let upgraded = false;
      socket.on("data", (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        if (upgraded) return;
        const end = buffered.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buffered.subarray(0, end).toString("latin1");
        if (!head.startsWith("HTTP/1.1 101 ") || !head.includes(`\r\nSec-WebSocket-Accept: ${accept}`)) {
          reject(new Error(`unexpected upgrade response\n${head}`));
          return;
        }
        upgraded = true;
        buffered = buffered.subarray(end + 4);
        const header = Buffer.alloc(14);
        header[0] = 0x82; // FIN, binary
        header[1] = 0x80 | 127; // masked, 64-bit length
        header.writeBigUInt64BE(BigInt(payloadBytes), 2);
        randomBytes(4).copy(header, 10); // masking key; no payload follows
        socket.write(header);
      });
      socket.once("error", (error) => { clearTimeout(timer); reject(error); });
      socket.once("close", () => {
        clearTimeout(timer);
        if (upgraded) resolvePromise(buffered);
        else reject(new Error("socket closed before the upgrade completed"));
      });
      socket.write(`GET /runner HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    assert.ok(received.length >= 4 && received[0] === 0x88, `expected a close frame, received ${received.toString("hex")}`);
    return received.readUInt16BE(2);
  } finally {
    socket.destroy();
  }
}

test("the real /runner route bounds unauthenticated sockets and payloads", { timeout: 45_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-runner-limits-"));
  const databasePath = join(temp, "control-plane.db");
  const seed = ControlPlaneDb.open(databasePath);
  const identity = seed.localIdentityContext();
  for (let index = 0; index <= MAX_RUNNER_CONNECTIONS_PER_IP; index++) {
    const now = Date.now();
    seed.issueRunnerCredential({
      credentialId: `rcred_runner_limits_${String(index).padStart(20, "0")}`,
      runnerId: `runner-limits-${index}`,
      organizationId: identity.organizationId,
      ownerKind: "organization",
      ownerId: identity.organizationId,
      label: `Runner limits ${index}`,
      tokenHash: hashToken(runnerToken(index)),
      createdByUserId: identity.userId,
      now,
      expiresAt: now + 60_000,
    });
  }
  seed.close();
  let output = "";
  const child = spawn(process.execPath, ["--import", "tsx", "apps/control-plane/src/index.ts"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CONTROL_PLANE_HOST: "127.0.0.1",
      CONTROL_PLANE_PORT: "0",
      CONTROL_PLANE_DB: databasePath,
      CONTROL_PLANE_RUNNER_AUTH_TIMEOUT_MS: "2000",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const capture = (chunk: unknown) => { output = (output + String(chunk)).slice(-32_768); };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  const sockets = new Set<StrictSocket>();
  t.after(async () => {
    for (const socket of sockets) if (socket.readyState < 2) socket.close();
    await stopControlPlaneProcess(child);
    rmSync(temp, { recursive: true, force: true });
  });

  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  const httpBase = `http://127.0.0.1:${port}`;
  const runnerUrl = `ws://127.0.0.1:${port}/runner`;

  // Managed SSH runners reverse-tunnel into the control plane and therefore share loopback as
  // their transport source. Successful authentication must release only that pre-auth IP slot.
  for (let index = 0; index <= MAX_RUNNER_CONNECTIONS_PER_IP; index++) {
    sockets.add(await openRegisteredSocket(runnerUrl, index));
  }
  assert.equal(sockets.size, MAX_RUNNER_CONNECTIONS_PER_IP + 1);
  for (const socket of sockets) socket.close();
  sockets.clear();
  await delay(100);

  for (let i = 0; i < MAX_RUNNER_CONNECTIONS_PER_IP; i++) {
    sockets.add(await openSocket(runnerUrl));
  }
  const excessOpenedAt = Date.now();
  const excess = await openSocket(runnerUrl);
  const excessClosed = await waitForClose(excess);
  assert.deepEqual(excessClosed, { code: 1006, reason: "" }, "excess transport is force-dropped");
  assert.ok(Date.now() - excessOpenedAt < 1_000, "cap rejection occurs well before the auth timeout");

  for (const socket of sockets) socket.close();
  sockets.clear();
  await delay(100);

  // ws rejects an oversized frame from its header and queues a 1009 close, then @fastify/websocket's
  // default error handler terminates the socket. Streaming the real payload left unread bytes in the
  // server's receive buffer, so that terminate could reset the connection and discard the close
  // frame (#3774: 1006, not 1009). Declaring the length without sending a payload byte makes the drop
  // a clean FIN behind the close frame, and a 1009 then proves the declared length alone was refused.
  assert.equal(await closeCodeForDeclaredFrame(port, MAX_RUNNER_CLIENT_MESSAGE_BYTES + 1), 1009,
    "ws rejects an oversized frame from its declared length");

  const idle = await openSocket(runnerUrl);
  sockets.add(idle);
  assert.deepEqual(await waitForClose(idle), { code: 1006, reason: "" }, "silent transport is force-dropped");
  sockets.delete(idle);

  assert.equal(child.exitCode, null, `control plane exited while enforcing runner limits\n${output}`);
  assert.equal((await fetch(`${httpBase}/healthz`)).status, 200);
}
);
