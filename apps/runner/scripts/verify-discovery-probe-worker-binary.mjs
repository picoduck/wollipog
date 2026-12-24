/** Prove that a packaged runner runs discovery probes on its embedded worker (#5370).
 * Usage: node apps/runner/scripts/verify-discovery-probe-worker-binary.mjs <runner binary | --packaged>
 *
 * Starts the real daemon against a loopback peer, with a private HOME and fake provider commands.
 * While `codex --version` runs, a preload blocks only the daemon's main thread until long after
 * that probe's five-second deadline. The version must still be advertised. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { LEDGER_PATH, parseLedger } from "../../../scripts/protocol-version-ledger.mjs";

const BLOCK_MS = 8_000;
const VERSION = "0.155.1";
const windows = process.platform === "win32";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const protocol = parseLedger(readFileSync(join(repo, LEDGER_PATH), "utf8")).version;

function packagedBinary() {
  const directory = join(repo, "apps/runner/dist-bin");
  const names = readdirSync(directory).filter((name) => name.startsWith("wollipog-runner-"));
  assert.equal(names.length, 1, "expected exactly one native packaged runner");
  return join(directory, names[0]);
}
assert.ok(process.argv[2], "name a runner binary, or pass --packaged");
const binary = process.argv[2] === "--packaged" ? packagedBinary() : resolve(process.argv[2]);

const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-probe-binary-")));
const [home, temp, bin, data] = ["home", "tmp", "bin", "data"].map((name) => join(root, name));
for (const directory of [home, temp, bin, data]) mkdirSync(directory, { mode: 0o700 });
const started = join(root, "codex-started"), blocked = join(root, "blocked"), hungPid = join(root, "pi-pid");

// Shell commands, because Node ones would inherit the preload below.
if (windows) {
  writeFileSync(join(bin, "codex.cmd"), ["@echo off", `if "%1"=="--version" goto version`,
    "echo Usage: codex app-server stdio:// generate-json-schema", "exit /b 0",
    ":version", `echo started> "${started}"`, "ping -n 2 127.0.0.1 >nul", `echo ${VERSION}`, ""].join("\r\n"));
} else {
  writeFileSync(join(bin, "codex"), ["#!/bin/sh", `if [ "$1" = "--version" ]; then`,
    `  : > "${started}"; sleep 1; echo ${VERSION}; exit 0`, "fi",
    "echo 'Usage: codex app-server stdio:// generate-json-schema'", ""].join("\n"), { mode: 0o700 });
  // Never answers: a real timeout must still be a timeout, and must not leave the process behind.
  writeFileSync(join(bin, "pi"), ["#!/bin/sh", `echo $$ >> "${hungPid}"`, "exec sleep 120", ""].join("\n"), { mode: 0o700 });
}
const preload = join(root, "block-main-thread.cjs");
writeFileSync(preload, `
  const { existsSync, writeFileSync } = require("node:fs");
  if (require("node:worker_threads").isMainThread && require("node:sea").isSea()) {
    const poll = setInterval(() => {
      if (!existsSync(${JSON.stringify(started)})) return;
      clearInterval(poll);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${BLOCK_MS});
      writeFileSync(${JSON.stringify(blocked)}, "");
    }, 5);
  }`);

let output = "", agents = [];
const instanceId = randomUUID();
const wss = new WebSocketServer({ noServer: true });
const server = createServer((request, response) => {
  if (!request.url?.includes("/runner/attestation/")) { response.writeHead(404).end(); return; }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ service: "wollipog-control-plane", instanceId, protocolVersion: protocol }));
});
server.on("upgrade", (request, socket, head) => wss.handleUpgrade(request, socket, head, (peer) => {
  peer.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    if (Array.isArray(message.agents)) agents = message.agents;
    if (message.type === "register") peer.send(JSON.stringify({ type: "registered", ok: true,
      serverTime: Date.now(), heartbeatIntervalMs: 10_000, protocolVersion: protocol }));
  });
}));

/** The runner's own diagnostics, which also show that the worker, not the main thread, ran a probe. */
function diagnostics() {
  return output.split(/\r?\n/u).flatMap((line) => {
    const at = line.indexOf('{"event":"discovery_probe"');
    return at < 0 ? [] : [JSON.parse(line.slice(at))];
  });
}
async function until(predicate, description, child) {
  for (const end = performance.now() + 60_000; !predicate(); await pause(50)) {
    assert.equal(child.exitCode, null, `${description}: the runner exited\n${output}`);
    assert.ok(performance.now() < end, `${description}\n${output}`);
  }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

let child;
try {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const controlPlaneUrl = `ws://127.0.0.1:${server.address().port}/runner`;
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ runnerId: "probe-worker", controlPlaneUrl, token: "isolated-smoke-token",
    dataDir: data, agents: [], workspaces: [], features: { acpRegistry: false } }));
  // Provider-HOME admission compiles its helper through PowerShell, which needs the ordinary Windows
  // environment. As in the provider-HOME verifier, only the search path is reduced to system tools.
  const inherited = windows ? Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value])
    .filter(([key]) => !/^(?:ANTHROPIC|CLAUDE|CODEX|OPENAI|PI|WOLLIPOG)_/u.test(key)))
    : { PATH: process.env.PATH };
  if (windows) inherited.PATH = `${inherited.SYSTEMROOT}\\System32;${inherited.SYSTEMROOT}\\System32\\WindowsPowerShell\\v1.0`;
  child = spawn(binary, ["--config", config], { cwd: data, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: { ...inherited, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "local"), APPDATA: join(home, "roaming"),
      TMPDIR: temp, TMP: temp, TEMP: temp, RUNNER_ID: "probe-worker", RUNNER_DATA_DIR: data,
      RUNNER_TOKEN: "isolated-smoke-token", CONTROL_PLANE_URL: controlPlaneUrl, WOLLIPOG_TEST_PROVIDER_BIN: bin,
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}` } });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });

  await until(() => existsSync(blocked), "the main thread was never blocked during the version probe", child);
  await until(() => /"event":"provider_discovery_completed"/u.test(output) && agents.some((agent) => agent.driver === "codex-app-server"),
    "discovery never completed", child);
  const codex = agents.find((agent) => agent.driver === "codex-app-server");
  assert.equal(codex.version, VERSION, `a version read in time was discarded after the main thread stalled\n${output}`);
  assert.equal(codex.codexAppServer?.status, "supported", output);

  const delayed = diagnostics().find((entry) => entry.command === "codex" && entry.deliveryDelayMs >= 1_000);
  assert.ok(delayed, `no delayed delivery was reported by the probe worker\n${output}`);
  assert.equal(delayed.outcome, "completed");
  assert.ok(delayed.executionMs < 5_000, "execution time must exclude the stall");
  let hung;
  if (!windows) {
    await until(() => (hung = diagnostics().find((entry) => entry.command === "pi" && entry.outcome === "timed_out")),
      "a hung command was never reported as timed out", child);
    const pids = readFileSync(hungPid, "utf8").trim().split("\n").map(Number);
    assert.equal(alive(pids[0]), false, "a timed-out probe was left running");
  }
  assert.equal(output.includes('"discovery_probe_worker_failed"'), false, output);

  const exited = new Promise((done) => child.once("close", done));
  child.kill("SIGTERM");
  const code = await Promise.race([exited, pause(30_000, "late", { ref: false })]);
  assert.notEqual(code, "late", `the runner did not stop\n${output}`);
  if (!windows) {
    assert.equal(code, 0, output);
    for (const pid of readFileSync(hungPid, "utf8").trim().split("\n").map(Number)) assert.equal(alive(pid), false, "shutdown left a probe running");
  }
  console.log(JSON.stringify({ platform: process.platform, blockedMs: BLOCK_MS, version: codex.version, delayed, ...(hung ? { hung } : {}) }));
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((done) => child.once("close", done));
    child.kill("SIGKILL");
    await exited;
  }
  for (const peer of wss.clients) peer.terminate();
  await new Promise((done) => wss.close(done));
  await new Promise((done) => server.close(done));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
