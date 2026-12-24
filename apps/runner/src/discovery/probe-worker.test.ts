import assert from "node:assert/strict";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { test, type TestContext } from "node:test";
import { WORKTREE_DESCENDANT_MARKER_ENV } from "../posix-process-tree.js";
import { PROVIDER_HOME_RUNNER_MARKER_ENV, providerHomeRunnerMarker } from "../provider-home-lease-evidence.js";
import { probePiRpc } from "./pi-rpc.js";
import { DiscoveryProbeError, DiscoveryProbeHost, probeCommandLabel } from "./probe-worker-client.js";
import { run } from "./resolve.js";

const posixOnly = { skip: process.platform === "win32" && "POSIX process trees only" };

/** Exactly what a busy runner does to its own discovery: nothing on this thread runs meanwhile. */
function blockMainThread(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Start the worker first, so that a test measures its probe and not the worker's own startup. */
async function warmWorker(): Promise<void> {
  assert.equal((await run(process.execPath, ["-e", ""], { timeoutMs: 30_000, trackDescendants: true })).code, 0);
}

function scratch(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "wollipog-probe-worker-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** A crashed worker's children stay unreaped until the runner exits: a zombie has ended. */
function alive(pid: number): boolean {
  return /^[^Z\s]/u.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout);
}

async function eventually(condition: () => boolean, message: string): Promise<void> {
  for (const deadline = performance.now() + 10_000; !condition(); await delay(20)) {
    assert.ok(performance.now() < deadline, message);
  }
}

/** A program that hangs, ignores SIGTERM, and leaves a helper outside its process group. */
const HANGING_TREE = `
  const { spawn } = require("node:child_process");
  const { writeFileSync } = require("node:fs");
  process.on("SIGTERM", () => {});
  const helper = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setTimeout(()=>{},60000)"], { detached: true, stdio: "ignore" });
  writeFileSync(process.env.PIDS, JSON.stringify([process.pid, helper.pid]));
  setTimeout(() => {}, 60000);`;

// The first two tests assert the plain result first, so they fail on the unfixed code for the real reason.
test("a probe that finishes in time succeeds although the main loop was blocked past its deadline", async () => {
  await warmWorker();
  const pending = run(process.execPath, ["-e", "console.log('1.2.3')"], { timeoutMs: 2_000, trackDescendants: true });
  blockMainThread(4_000);
  const result = await pending;
  assert.equal(result.timedOut, undefined, "a delayed main loop is not a timeout");
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), "1.2.3");
  assert.equal(result.probe?.outcome, "completed");
  assert.ok(result.probe.executionMs < 2_000, "execution time excludes the main loop's delay");
  assert.ok(result.probe.deliveryDelayMs > 0, "the delay is reported separately");
});

test("an interactive Pi probe answers although the main loop was blocked past its deadline", async () => {
  await warmWorker();
  const fixture = fileURLToPath(new URL("../drivers/fixtures/fake-pi-rpc.mjs", import.meta.url));
  const pending = probePiRpc({ command: process.execPath, args: [fixture] }, { kind: "native" }, { cwd: process.cwd(), timeoutMs: 3_000 });
  blockMainThread(5_000);
  const result = await pending;
  assert.equal(result.available, true, result.unavailableReason);
  assert.equal(result.authStatus, "authenticated");
});

test("a deadline is enforced on time while the main loop is blocked", async () => {
  await warmWorker();
  const pending = run(process.execPath, ["-e", "setTimeout(() => console.log('late'), 60000)"], { timeoutMs: 400, trackDescendants: true });
  blockMainThread(3_000);
  const result = await pending;
  assert.equal(result.timedOut, true);
  assert.equal(result.stdout, "");
  assert.equal(result.probe?.outcome, "timed_out");
  assert.equal(result.probe.exitCode, null);
  assert.ok(result.probe.executionMs < 2_500, `terminated after ${result.probe.executionMs} ms`);
});

test("a hung probe's whole process tree is ended and proven gone", posixOnly, async (t) => {
  const pids = join(scratch(t), "pids.json");
  let proof: Promise<boolean> | undefined;
  const result = await run(process.execPath, ["-e", HANGING_TREE], {
    timeoutMs: 1_500, trackDescendants: true, env: { PIDS: pids }, onProcess: (value) => { proof = value; } });
  assert.equal(result.probe?.outcome, "timed_out");
  assert.equal(result.provenProcessTreeExit, true);
  assert.equal(await proof, true, "the provider-HOME lease learns the same proof");
  const [root, helper] = JSON.parse(readFileSync(pids, "utf8")) as [number, number];
  assert.equal(alive(root), false);
  assert.equal(alive(helper), false, "a detached helper cannot outlive its probe");
});

test("spawn failure and a failing exit status are different outcomes", async () => {
  const missing = await run(join(tmpdir(), "wollipog-no-such-command"), ["--version"], { timeoutMs: 5_000, trackDescendants: true });
  assert.equal(missing.errorCode, "ENOENT");
  assert.equal(missing.probe?.outcome, "spawn_failed");
  const failing = await run(process.execPath, ["-e", "process.exit(7)"], { timeoutMs: 5_000, trackDescendants: true });
  assert.equal(failing.code, 7);
  assert.equal(failing.errorCode, undefined);
  assert.deepEqual([failing.probe?.outcome, failing.probe?.exitCode], ["completed", 7]);
});

test("a probe launched by the worker carries this runner's ownership marker", posixOnly, async () => {
  const marker = providerHomeRunnerMarker();
  const result = await run(process.execPath, ["-p", `process.env.${PROVIDER_HOME_RUNNER_MARKER_ENV}`], {
    timeoutMs: 5_000, trackDescendants: true });
  assert.equal(result.stdout.trim(), marker);
});

const EXEC = { command: process.execPath, args: ["-e", ""], tracked: true, options: { timeoutMs: 1_000, maxBuffer: 1_024, env: {} } };

test("a crashed worker is a typed failure, never a proof, and its processes are swept", posixOnly, async (t) => {
  const pidFile = join(scratch(t), "pid");
  let workers = 0;
  const lines: string[] = [];
  const host = new DiscoveryProbeHost(() => {
    workers += 1;
    return new Worker(`
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      require("node:worker_threads").parentPort.on("message", ({ runtime }) => {
        const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setTimeout(()=>{},60000)"], {
          detached: true, stdio: "ignore", env: { ${WORKTREE_DESCENDANT_MARKER_ENV}: runtime.descendantMarker } });
        writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        throw new Error("synthetic crash with a private /home/someone path");
      });`, { eval: true, execArgv: [] });
  }, undefined, (line) => lines.push(line));
  const probe = () => {
    let proof: Promise<boolean> | undefined;
    const result = host.run("exec", EXEC, { timeoutMs: 1_000, owned: true, command: "codex", onProcess: (value) => { proof = value; } });
    return { result, proof: () => proof };
  };
  const first = probe();
  await assert.rejects(first.result, (error) => error instanceof DiscoveryProbeError && error.report.outcome === "worker_failed");
  assert.equal(await first.proof(), false);
  const pid = Number(readFileSync(pidFile, "utf8"));
  await eventually(() => !alive(pid), "the crashed worker's process was left running");
  assert.doesNotMatch(lines.join("\n"), /someone|\/home/u, "a crash message is not logged");
  await assert.rejects(probe().result, DiscoveryProbeError);
  assert.equal(workers, 2, "the next probe gets a new worker");
  await eventually(() => !alive(Number(readFileSync(pidFile, "utf8"))), "the second process was left running");
});

const replyingWorker = (delayMs: number) => new Worker(`
  const { parentPort } = require("node:worker_threads");
  parentPort.on("message", ({ id }) => setTimeout(() => parentPort.postMessage({ kind: "settled", id, proven: true,
    value: { code: 0, stdout: "", stderr: "" }, sentAt: process.hrtime.bigint(),
    report: { outcome: "completed", exitCode: 0, executionMs: 1, deliveryDelayMs: 0 } }), ${delayMs}));`,
{ eval: true, execArgv: [] });

test("the watchdog replaces a worker that stops answering, but never discards a reply already waiting", async () => {
  const lines: string[] = [];
  const host = (delayMs: number) => new DiscoveryProbeHost(() => replyingWorker(delayMs), 1_000, (line) => lines.push(line));
  const options = { timeoutMs: 1_000, owned: false };
  await assert.rejects(host(60_000).run("exec", EXEC, options), (error) =>
    error instanceof DiscoveryProbeError && error.report.outcome === "worker_failed");
  assert.match(lines.join("\n"), /discovery_probe_worker_failed.*stopped answering/u);

  lines.length = 0;
  const pending = host(50).run("exec", EXEC, options);
  blockMainThread(3_500);
  const { report } = await pending;
  assert.equal(report.outcome, "completed");
  assert.ok(report.deliveryDelayMs >= 1_000);
  assert.deepEqual(JSON.parse(lines.join("\n")), { event: "discovery_probe", probe: "exec", ...report },
    "a notable delivery delay is reported even though the probe succeeded");
});

test("diagnostics name the harness and outcome, never the command line, environment or output", async (t) => {
  const secret = "synthetic-secret";
  const directory = scratch(t);
  const lines: string[] = [];
  t.mock.method(console, "error", (...values: unknown[]) => { lines.push(values.join(" ")); });
  await run(process.execPath, ["-e", `console.error("${secret}");process.exit(3)`, join(directory, "codex"), `--token=${secret}`], {
    timeoutMs: 5_000, trackDescendants: true, env: { TOKEN: secret } });
  const reported = lines.filter((line) => line.includes('"discovery_probe"'));
  assert.equal(reported.length, 1);
  assert.equal(lines.some((line) => line.includes(secret) || line.includes(directory)), false);
  assert.deepEqual(Object.keys(JSON.parse(reported[0]!.replace("[runner] ", "")) as object).sort(),
    ["command", "deliveryDelayMs", "event", "executionMs", "exitCode", "outcome", "probe"]);
  assert.match(reported[0]!, /"command":"codex","outcome":"completed","exitCode":3/u);
  assert.equal(probeCommandLabel("/home/someone/private-wrapper", ["--account", "person@example.com"]), "other");
  assert.equal(probeCommandLabel("C:\\Users\\someone\\npm\\claude.cmd", []), "claude");
});
