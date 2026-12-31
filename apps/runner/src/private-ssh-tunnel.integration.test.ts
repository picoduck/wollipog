import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "@wollipog/protocol";
import { privateTunnelDirectory } from "@wollipog/protocol/ssh-tunnel";
import { preparePrivateTunnelCommand, privateTunnelArgs, privateTunnelFailure } from "../../control-plane/src/ssh-runner-launch.js";
import { skipLoopbackSsh, startLoopbackSsh, stopProcess } from "../../control-plane/test-support/loopback-sshd.js";
import { markAgentControlCredentialReady, provisionAgentControl, relayAgentControlRequest, removeAgentControlFiles } from "./agent-control.js";
import { AgentControlRelaySockets } from "./agent-control-relay.js";
import { startFakeControlPlane, withTimeout } from "./fixtures/fake-control-plane.js";
import { transportRunnerEnvironment, waitForTransportRunnerProbe } from "./fixtures/transport-runner-environment.js";
import { startPrivateSshTunnel } from "./private-ssh-tunnel.js";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const headers = { authorization: "Bearer fixture", "x-wollipog-agent-session": "s_direct" };

function machine(t: TestContext) {
  const boxId = "box-" + randomBytes(4).toString("hex");
  const dir = privateTunnelDirectory(boxId, process.getuid!());
  mkdirSync(dir, { mode: 0o700 }); // never reuse another test's or machine's directory
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { boxId, dir, socket: join(dir, "control") };
}

function open(ssh: Awaited<ReturnType<typeof startLoopbackSsh>>, boxId: string, cpPort: number) {
  const preparedUid = ssh.run(["-p", String(ssh.sshPort), "--", ssh.sshTarget, preparePrivateTunnelCommand(boxId)]);
  const child = ssh.spawn(privateTunnelArgs({ ...ssh, boxId, cpPort, preparedUid }));
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  return { child, error: () => stderr };
}

async function until(condition: () => boolean, message: () => string, timeoutMs = 4_000) {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) assert.fail(message());
    await delay(20);
  }
}

// Provision once and keep each real stdio MCP process alive across all tunnel changes.
async function agent(t: TestContext, root: string, controlPlaneUrl: string, mode: "provider" | "bwrap") {
  const configDir = join(root, mode);
  const sessionId = "s_" + mode;
  const relays = new AgentControlRelaySockets(relayAgentControlRequest);
  const launch: Parameters<typeof provisionAgentControl>[0] = {
    sessionId, command: "claude", driver: "claude-code", args: [], env: {}, context: { kind: "native" },
  };
  let hash = "";
  t.after(async () => { await relays.closeAll(); removeAgentControlFiles(sessionId, configDir); });
  await provisionAgentControl(launch, {
    controlPlaneUrl, controlPlaneProtocolVersion: PROTOCOL_VERSION, executionIsolationMode: mode,
    providerRelayEndpoint: mode === "provider" ? await relays.ensure(sessionId) : undefined,
    registerCredential: (_, value) => { hash = value; },
  }, () => {}, { isSea: true, execPath: "/fixture", execArgv: [], configDir, platform: "linux" });
  markAgentControlCredentialReady(configDir, sessionId, hash);
  const processEnv = { ...transportRunnerEnvironment(root), ...launch.env };
  const child = spawn(process.execPath, ["--import", "tsx", cli, "--agent-control-mcp"], { env: processEnv });
  t.after(() => stopProcess(child));
  const lines = createInterface({ input: child.stdout });
  let diagnostics = "";
  child.stderr.on("data", data => { diagnostics += data; });
  let id = 0;
  return {
    url: launch.env.WOLLIPOG_CONTROL_PLANE_URL, hash, sessionId,
    async call(name = "list_sessions", args = {}) {
      const arrived = once(lines, "line");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) + "\n");
      const [line] = await withTimeout(arrived, 5_000, () => "MCP call timed out: " + diagnostics);
      const reply = JSON.parse(line);
      assert.equal(reply.id, id);
      return reply.result.content[0].text as string;
    },
  };
}

test("real SSH reconnects one runner and the same direct and relayed agents without replay", {
  skip: skipLoopbackSsh, timeout: 90_000,
}, async t => {
  const ssh = await startLoopbackSsh(t);
  const { boxId, dir, socket } = machine(t);
  const credentials = new Map<string, string>();
  const mutations: string[] = [];
  let interruptResponse = false;
  let registrations = 0;
  const cp = await startFakeControlPlane({
    pongAfterPingCount: 1,
    onMessage: (_, message) => { if (message.type === "register") registrations++; },
    onRequest(req, res) {
      if (req.url === "/healthz") return res.end("{}");
      const actor = String(req.headers["x-wollipog-agent-session"]);
      if (credentials.get(actor) !== createHash("sha256").update(req.headers.authorization?.slice(7) ?? "").digest("hex")) {
        return res.writeHead(401).end();
      }
      if (req.method === "POST") {
        mutations.push(req.url!);
        if (interruptResponse) return;
      }
      res.end(JSON.stringify({ sessions: [] }));
    },
  });
  t.after(async () => { for (const socket of cp.connections) socket.terminate(); await cp.close(); });
  let tunnel = open(ssh, boxId, cp.port);
  const env = transportRunnerEnvironment(ssh.dir);
  const longHome = join(ssh.dir, "h".repeat(150));
  mkdirSync(longHome);
  const runner = spawn(process.execPath, ["--import", "tsx", cli], {
    env: { ...env, HOME: longHome, RUNNER_ID: boxId, RUNNER_TOKEN: "test", CONTROL_PLANE_URL: "ssh-tunnel" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    try { await waitForTransportRunnerProbe(runner, env.RUNNER_DATA_DIR!); } finally { await stopProcess(runner); }
  });
  let output = "";
  const capture = (data: Buffer) => { output = (output + data).slice(-8000); };
  runner.stdout.on("data", capture);
  runner.stderr.on("data", capture);
  const diagnostics = () => tunnel.error() + output;
  await until(() => registrations === 1, diagnostics, 30_000);
  const url = output.match(/connecting to (ws:\/\/127\.0\.0\.1:\d+\/runner)/u)![1]!;
  assert.equal(lstatSync(dir).mode & 0o777, 0o700);
  assert.equal(lstatSync(socket).mode & 0o077, 0);
  assert.ok(Buffer.byteLength(socket) < 104);
  const agents = [await agent(t, ssh.dir, url, "provider"), await agent(t, ssh.dir, url, "bwrap")];
  for (const a of agents) {
    credentials.set(a.sessionId, a.hash);
    assert.equal(a.url, url.replace("ws:", "http:").replace("/runner", ""));
    assert.deepEqual(JSON.parse(await a.call()), { sessions: [] });
  }
  const unavailable = async () => {
    const start = performance.now();
    const replies = await Promise.all(agents.map(a => a.call("stop_session", { sessionId: "s_other" })));
    for (const reply of replies) assert.match(reply, /control plane is unreachable through the SSH tunnel/u);
    t.diagnostic(`Relay and direct MCP within ${Math.round(performance.now() - start)} ms: ${replies[0]}`);
    assert.ok(performance.now() - start < 3_500);
  };
  // A black hole still accepts local socket connections. Never send a mutation into it.
  tunnel.child.kill("SIGSTOP");
  try { await unavailable(); } finally { tunnel.child.kill("SIGCONT"); }
  for (let round = 1; round <= 3; round++) {
    await stopProcess(tunnel.child);
    assert.ok(existsSync(socket), "killed SSH left its socket");
    await unavailable();
    if (round === 1) await delay(8_000); // past the normal exponential retry window
    tunnel = open(ssh, boxId, cp.port);
    await until(() => registrations === round + 1, diagnostics);
    for (const a of agents) assert.deepEqual(JSON.parse(await a.call()), { sessions: [] });
    assert.equal(runner.exitCode, null);
    assert.equal(runner.signalCode, null);
  }
  const old = tunnel;
  tunnel = open(ssh, boxId, cp.port);
  await until(() => registrations === 5, diagnostics);
  await stopProcess(old.child);
  for (const a of agents) assert.deepEqual(JSON.parse(await a.call()), { sessions: [] });
  assert.deepEqual(mutations, []);
  await agents[0]!.call("stop_session", { sessionId: "s_other" });
  assert.deepEqual(mutations, ["/api/sessions/s_other/stop"]);
  interruptResponse = true;
  const interrupted = agents[1]!.call("stop_session", { sessionId: "s_interrupted" });
  await until(() => mutations.length === 2, diagnostics);
  await stopProcess(tunnel.child);
  const error = await interrupted;
  assert.match(error, /control plane is unreachable.*may have been applied/u);
  t.diagnostic("Interrupted after dispatch: " + error);
  tunnel = open(ssh, boxId, cp.port);
  await until(() => registrations === 6, diagnostics);
  const restored = await agents[1]!.call();
  assert.deepEqual(JSON.parse(restored), { sessions: [] });
  t.diagnostic("Next list_sessions after reconnect: " + restored);
  assert.deepEqual(mutations, ["/api/sessions/s_other/stop", "/api/sessions/s_interrupted/stop"]);
  assert.equal(new Set([...output.matchAll(/connecting to (ws:\/\/\S+)/gu)].map(match => match[1])).size, 1);
});

test("a slow control plane does not cancel healthy SSH requests", {
  skip: skipLoopbackSsh, timeout: 20_000,
}, async t => {
  const ssh = await startLoopbackSsh(t);
  const { boxId, socket } = machine(t);
  let mutations = 0;
  let probes = 0;
  const cp = await startFakeControlPlane({ onRequest(req, res) {
    if (req.url === "/healthz") {
      probes++;
      // An in-flight upload could starve any subsequent probes indefinitely.
      if (!mutations) setTimeout(() => res.end("{}"), 2_000);
    } else {
      if (req.method === "POST") mutations++;
      setTimeout(() => res.end("complete"), 5_000);
    }
  } });
  const proxy = await startPrivateSshTunnel(boxId);
  t.after(async () => { proxy.close(); await cp.close(); });
  const tunnel = open(ssh, boxId, cp.port);
  await until(() => existsSync(socket), tunnel.error);
  const url = new URL(proxy.controlPlaneUrl.replace("ws:", "http:")).origin + "/api/sessions";
  const replies = await Promise.all(["POST", "GET"].map(async method => {
    const response = await fetch(url, { method, headers });
    return [response.status, await response.text()];
  }));
  assert.deepEqual(replies, [[200, "complete"], [200, "complete"]]);
  assert.equal(mutations, 1);
  assert.ok(probes > 0);
});

test("two setups on the same SSH account stay separate and recheck privacy on every call", {
  skip: skipLoopbackSsh, timeout: 30_000,
}, async t => {
  const ssh = await startLoopbackSsh(t);
  const seen: string[] = [];
  async function setup() {
    const box = machine(t);
    const cp = await startFakeControlPlane({ onRequest(req, res) {
      if (req.url !== "/healthz") seen.push(req.url!);
      res.end(box.boxId);
    } });
    const proxy = await startPrivateSshTunnel(box.boxId);
    t.after(async () => { proxy.close(); await cp.close(); });
    const tunnel = open(ssh, box.boxId, cp.port);
    await until(() => existsSync(box.socket), tunnel.error);
    const base = new URL(proxy.controlPlaneUrl.replace("ws:", "http:")).origin;
    return { ...box, base, read: () => fetch(base + "/api/sessions", { headers }) };
  }
  const a = await setup();
  const b = await setup();
  assert.notEqual(a.socket, b.socket);
  assert.notEqual(a.base, b.base);
  assert.equal(await (await a.read()).text(), a.boxId);
  assert.equal(await (await b.read()).text(), b.boxId);
  for (const path of ["/", "/api/admin/status", "/api/devices", "/ui", "/runner/attestation/" + b.boxId,
    "/api/sessions/s_id%2fstop", "/api/sessions/s_id/stop"]) {
    assert.equal((await fetch(a.base + path, { headers })).status, 403);
  }
  assert.equal((await fetch(a.base + "/api/sessions")).status, 403);
  assert.deepEqual(seen, ["/api/sessions", "/api/sessions"]);
  chmodSync(a.dir, 0o755);
  assert.equal((await a.read()).status, 503);
  await assert.rejects(startPrivateSshTunnel(a.boxId), /Unsafe/u);
  chmodSync(a.dir, 0o700);
  chmodSync(a.socket, 0o660);
  assert.equal((await a.read()).status, 503);
  await assert.rejects(startPrivateSshTunnel(a.boxId), /Unsafe/u);
  rmSync(a.socket);
  symlinkSync(b.socket, a.socket);
  await assert.rejects(startPrivateSshTunnel(a.boxId), /Unsafe/u);
  assert.equal((await a.read()).status, 503);
  rmSync(a.dir, { recursive: true });
  symlinkSync(b.dir, a.dir);
  assert.throws(() => open(ssh, a.boxId, 12345), /wollipog-unsafe-tunnel-path/u);
  await assert.rejects(startPrivateSshTunnel(a.boxId), /Unsafe/u);
  assert.equal((await a.read()).status, 503);
  assert.equal(await (await b.read()).text(), b.boxId);
  rmSync(a.dir);
  mkdirSync(a.dir, { mode: 0o700 });
  writeFileSync(a.socket, "preserve", { mode: 0o600 });
  assert.throws(() => open(ssh, a.boxId, 12345), /wollipog-unsafe-tunnel-path/u);
  assert.ok(lstatSync(a.socket).isFile());
});

test("a server refusing socket forwards returns a distinct fallback reason", { skip: skipLoopbackSsh }, async t => {
  const ssh = await startLoopbackSsh(t, false);
  const tunnel = open(ssh, machine(t).boxId, 12345);
  const [code] = await once(tunnel.child, "close");
  assert.equal(code, 255);
  assert.match(privateTunnelFailure(tunnel.error())!, /server refused Unix socket forwarding/u);
  t.diagnostic(privateTunnelFailure(tunnel.error())!);
  assert.equal(privateTunnelFailure("Permission denied (publickey)"), null);
});

test("unsupported control planes fail explicitly before SSH, macOS uses OpenSSH argv", () => {
  assert.throws(() => preparePrivateTunnelCommand("box-12345678", "win32"), /Windows/u);
  assert.equal(preparePrivateTunnelCommand("box-12345678", "darwin"), preparePrivateTunnelCommand("box-12345678", "linux"));
  assert.throws(() => preparePrivateTunnelCommand("../bad", "linux"), /identity/u);
  assert.match(privateTunnelFailure("Bad remote forwarding specification")!, /local SSH client/u);
});
