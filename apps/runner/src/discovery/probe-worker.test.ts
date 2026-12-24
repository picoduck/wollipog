import assert from "node:assert/strict";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { test, type TestContext } from "node:test";
import { WORKTREE_DESCENDANT_MARKER_ENV } from "../posix-process-tree.js";
import { PROVIDER_HOME_RUNNER_MARKER_ENV, providerHomeRunnerMarker } from "../provider-home-lease-evidence.js";
import { probePiRpc } from "./pi-rpc.js";
import { createProbeWorker, DiscoveryProbeError, DiscoveryProbeHost, probeCommandLabel, runIsolatedProbe } from "./probe-worker-client.js";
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

test("a command on the main thread that finishes in time survives the same stall, and a hung one does not", async () => {
  const pending = run(process.execPath, ["-e", "console.log('1.2.3')"], { timeoutMs: 1_000 });
  const hung = run(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { timeoutMs: 1_000 });
  blockMainThread(2_500);
  const result = await pending;
  assert.equal(result.timedOut, undefined);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), "1.2.3");
  const late = await hung;
  assert.equal(late.timedOut, true);
  assert.equal(late.code, 1);
});

for (const isolated of [true, false]) {
  test(`without a stall, a command that exits just after its deadline is late ${isolated ? "in the worker" : "on the main thread"}`, async () => {
    if (isolated) await warmWorker();
    // Counted from the process's own start, which a slow host cannot separate from the probe's.
    const result = await run(process.execPath, ["-e", "while (performance.now() < 1150);"], { timeoutMs: 1_000, isolated });
    assert.equal(result.timedOut, true);
  });
}

test("after a stall of the worker itself, exited commands complete and a running tree is timed out and ended", posixOnly, async (t) => {
  const directory = scratch(t);
  const entry = fileURLToPath(new URL("./probe-worker.ts", import.meta.url));
  // Two seconds after the first request, nothing runs in the worker for four seconds.
  const host = new DiscoveryProbeHost((workerData) => new Worker(`
    require("node:worker_threads").parentPort.once("message", () => setTimeout(() => {
      require("node:fs").writeFileSync(${JSON.stringify(join(directory, "stalled"))}, "");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
    }, 2000));
    require(${JSON.stringify(createRequire(import.meta.url).resolve("tsx/cjs"))});
    require(${JSON.stringify(entry)});`, { eval: true, execArgv: [], env: SHARE_ENV, workerData }), undefined, () => {});
  t.after(() => host.shutdown());
  const pids = join(directory, "pids.json");
  const probe = (script: string) => host.run("exec", { command: process.execPath, tracked: true, args: ["-e", script],
    options: { timeoutMs: 4_000, maxBuffer: 1_024, env: { ...process.env, PIDS: pids } } }, { timeoutMs: 4_000, owned: true });
  const exitAt = (ms: number) => `setTimeout(() => console.log(String(require("node:fs").existsSync(${JSON.stringify(join(directory, "stalled"))}))), ${ms})`;
  const [inTime, afterDeadline, hung] = await Promise.all([probe(exitAt(2_800)), probe(exitAt(4_300)), probe(HANGING_TREE)]);
  // The second is the documented limit: its exit cannot be told from the first one's.
  for (const { value, report } of [inTime, afterDeadline]) {
    assert.equal(value.stdout.trim(), "true", "it was still running when the stall began");
    assert.deepEqual([report.outcome, report.exitCode, value.timedOut], ["completed", 0, undefined]);
  }
  assert.deepEqual([hung.report.outcome, hung.value.timedOut], ["timed_out", true]);
  assert.equal(hung.value.provenProcessTreeExit, true);
  for (const pid of JSON.parse(readFileSync(pids, "utf8")) as number[]) assert.equal(alive(pid), false, "the hung tree was ended");
});

test("a command that ignores its termination still settles soon after its deadline", posixOnly, async (t) => {
  const pidFile = join(scratch(t), "pid");
  const startedAt = performance.now();
  const result = await Promise.race([
    run(process.execPath, ["-e", `process.on("SIGTERM", () => {});
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));setTimeout(() => {}, 15000)`], { timeoutMs: 1_000 }),
    delay(8_000, undefined, { ref: false }),
  ]);
  assert.equal(result?.timedOut, true, `not settled after ${Math.round(performance.now() - startedAt)} ms`);
  assert.equal(alive(Number(readFileSync(pidFile, "utf8"))), false);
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

test("a provider error that mentions a timeout is not a deadline", async (t) => {
  await warmWorker();
  const directory = scratch(t);
  const pi = (name: string, script: string) => {
    const file = join(directory, name);
    writeFileSync(file, script);
    return runIsolatedProbe("pi-rpc", {
      launch: { command: process.execPath, args: [file] }, context: { kind: "native" }, timeoutMs: 3_000,
    }, { timeoutMs: 3_000, owned: true });
  };
  const [answered, silent] = await Promise.all([
    pi("answers.cjs", `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, type } = JSON.parse(line);
      console.log(JSON.stringify({ type: "response", id, command: type, success: false, error: "upstream request timed out" }));
    });`),
    pi("hangs.cjs", "setInterval(() => {}, 1000)"),
  ]);
  assert.equal(answered.value.available, false);
  assert.equal(answered.report.outcome, "protocol_failed");
  assert.equal(answered.report.exitCode, null, "it answered rather than exited");
  assert.equal(silent.report.outcome, "timed_out");
});

test("a probe still queued when discovery stops is never launched", async (t) => {
  const launched = join(scratch(t), "launched");
  const host = new DiscoveryProbeHost();
  // Both messages wait in the new worker's queue, the probe first.
  const pending = host.run("exec", { command: process.execPath, tracked: false,
    args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(launched)}, "")`],
    options: { timeoutMs: 20_000, maxBuffer: 1_024, env: { ...process.env } } }, { timeoutMs: 20_000, owned: false });
  const stopped = host.shutdown();
  await assert.rejects(pending, (error) => error instanceof DiscoveryProbeError && error.report.outcome === "cancelled");
  assert.equal(await stopped, true);
  assert.equal(existsSync(launched), false);
});

for (const [name, tracked, script] of [
  ["a lookup ended by shutdown", false, ""],
  ["a provider command that exits cleanly when shutdown signals it", true, 'process.on("SIGTERM", () => process.exit(0));'],
] as const) {
  test(`${name} is cancelled, neither timed out nor completed`, { skip: tracked && posixOnly.skip }, async (t) => {
    const ready = join(scratch(t), "ready");
    const host = new DiscoveryProbeHost();
    const pending = host.run("exec", { command: process.execPath, tracked,
      args: ["-e", `${script}require("node:fs").writeFileSync(${JSON.stringify(ready)}, "");setTimeout(() => {}, 60000)`],
      options: { timeoutMs: 30_000, maxBuffer: 1_024, env: { ...process.env } } }, { timeoutMs: 30_000, owned: tracked });
    await eventually(() => existsSync(ready), "the probe never started");
    assert.equal(await host.shutdown(), true);
    const { value, report } = await pending;
    assert.equal(report.outcome, "cancelled");
    assert.equal(report.exitCode, null);
    assert.equal(value.errorCode, "ECANCELED");
    assert.equal(value.timedOut, undefined);
  });
}

/** The real worker, held just before it asks to launch, or inside the launch. `state` is what the
 * hold is doing (1: held, 2: released), then how many processes the worker created. */
function heldWorker(launchGate: Int32Array, state: Int32Array, where: "before" | "during"): Worker {
  const entry = fileURLToPath(new URL("./probe-worker.ts", import.meta.url));
  return new Worker(`
    const { parentPort, workerData: { state, where } } = require("node:worker_threads");
    const { ChildProcess } = require("node:child_process");
    const { spawn } = ChildProcess.prototype;
    ChildProcess.prototype.spawn = function (options) { Atomics.add(state, 1, 1); return spawn.call(this, options); };
    const hold = () => { Atomics.store(state, 0, 1); Atomics.wait(state, 0, 1, 10000); };
    // Registered first, so it is in place before the worker handles the same request.
    parentPort.once("message", () => {
      // Both ways to run a command, tracked and (on Windows) not, read the clock just before launching.
      if (where === "before") performance.now = () => { delete performance.now; hold(); return performance.now(); };
      else {
        const { compareExchange } = Atomics;
        Atomics.compareExchange = (...args) => { Atomics.compareExchange = compareExchange; const was = compareExchange(...args); hold(); return was; };
      }
    });
    require(${JSON.stringify(createRequire(import.meta.url).resolve("tsx/cjs"))});
    require(${JSON.stringify(entry)});`, { eval: true, execArgv: [], env: SHARE_ENV, workerData: { launchGate, state, where } });
}

for (const [name, tracked] of [["provider command", true], ["lookup", false]] as const) {
  const hold = (where: "before" | "during") => {
    const state = new Int32Array(new SharedArrayBuffer(8));
    const host = new DiscoveryProbeHost(({ launchGate }) => heldWorker(launchGate, state, where), undefined, () => {});
    const pending = host.run("exec", { command: process.execPath, tracked, args: ["-e", ""],
      options: { timeoutMs: 20_000, maxBuffer: 1_024, env: { ...process.env } } }, { timeoutMs: 20_000, owned: false });
    return { host, pending, state, held: () => eventually(() => Atomics.load(state, 0) === 1, "the worker never reached the launch"),
      release: () => { Atomics.store(state, 0, 2); Atomics.notify(state, 0); } };
  };

  test(`a ${name} the worker is about to launch does not start once shutdown has returned`, async () => {
    const { host, pending, state, held, release } = hold("before");
    await held();
    const startedAt = performance.now();
    const stopped = host.shutdown();
    assert.ok(performance.now() - startedAt < 500, "shutdown waits only for a launch that has begun");
    release();
    const { value, report } = await pending;
    assert.equal(await stopped, true);
    assert.equal(Atomics.load(state, 1), 0, "no process was created");
    assert.equal(value.errorCode, "ECANCELED");
    assert.deepEqual([report.outcome, report.executionMs], ["cancelled", 0]);
  });

  test(`a ${name} whose launch is stuck does not start once shutdown has returned`, async () => {
    const { host, pending, state, held, release } = hold("during");
    const failed = pending.then(({ report }) => report.outcome, (error: DiscoveryProbeError) => error.report.outcome);
    await held();
    const stopped = host.shutdown();
    release();
    const proven = await stopped;
    const outcome = await failed;
    assert.equal(Atomics.load(state, 1), 0, "no process was created");
    assert.equal(outcome, "worker_failed");
    assert.equal(proven, false, "an unfinished launch is no proof");
  });
}

test("an answer an interactive probe gives only because shutdown ended it is not a result", posixOnly, async (t) => {
  const directory = scratch(t);
  const ready = join(directory, "ready");
  const script = join(directory, "claude.cjs");
  writeFileSync(script, `
    let input = "";
    process.stdin.on("data", (chunk) => {
      input += chunk;
      if (input.includes("\\n")) require("node:fs").writeFileSync(${JSON.stringify(ready)}, "");
    });
    process.on("SIGTERM", () => {
      const { request_id } = JSON.parse(input);
      console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id,
        response: { models: [{ value: "default", displayName: "Default" }] } } }));
    });
    setTimeout(() => {}, 60000);`);
  const host = new DiscoveryProbeHost();
  const pending = host.run("claude-models", { agent: { id: "claude", name: "Claude", command: process.execPath, args: [script],
    env: {}, driver: "claude-code" } }, { timeoutMs: 30_000, owned: true });
  const rejected = assert.rejects(pending, (error) => error instanceof DiscoveryProbeError && error.report.outcome === "cancelled");
  await eventually(() => existsSync(ready), "the probe never asked");
  assert.equal(await host.shutdown(), true);
  await rejected;
});

test("a lookup does not outlive a worker that died", posixOnly, async (t) => {
  const pidFile = join(scratch(t), "pid");
  let worker: Worker | undefined;
  const host = new DiscoveryProbeHost((data) => worker = createProbeWorker(data), undefined, () => {});
  const pending = host.run("exec", { command: process.execPath, tracked: false,
    args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));setTimeout(() => {}, 60000)`],
    options: { timeoutMs: 30_000, maxBuffer: 1_024, env: { ...process.env } } }, { timeoutMs: 30_000, owned: false });
  const rejected = assert.rejects(pending, (error) => error instanceof DiscoveryProbeError && error.report.outcome === "worker_failed");
  await eventually(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", "the lookup never started");
  await worker!.terminate();
  await rejected;
  await eventually(() => !alive(Number(readFileSync(pidFile, "utf8"))), "the lookup was left running");
});

/** Starts another runner process whose worker runs an interactive provider with a helper, and a plain
 * command. Each of the three appends to its own file for as long as it runs. */
async function runnerWithProbes(t: TestContext) {
  const directory = scratch(t);
  const file = (name: string) => JSON.stringify(join(directory, name));
  const beat = (name: string) => `setInterval(() => require("node:fs").appendFileSync(${file(name)}, "."), 100);`;
  const provider = `${beat("provider")} require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(beat("helper"))}], { stdio: "ignore" });`;
  const names = ["provider", "helper", "command"];
  const sizes = () => names.map((name) => statSync(join(directory, name), { throwIfNoEntry: false })?.size ?? 0);
  const runner = spawn(process.execPath, ["--import", "tsx", "-e", `
    const load = (path) => import(path);
    Promise.all([load(${JSON.stringify(new URL("./probe-worker-client.ts", import.meta.url).href)}),
      load(${JSON.stringify(new URL("../spawn.ts", import.meta.url).href)})]).then(async ([client, { waitForPendingKills }]) => {
      let worker;
      const host = new client.DiscoveryProbeHost((data) => worker = client.createProbeWorker(data));
      const lost = [
        host.run("pi-rpc", { launch: { command: process.execPath, args: ["-e", ${JSON.stringify(provider)}, "--"] },
          context: { kind: "native" }, timeoutMs: 60000 }, { timeoutMs: 60000, owned: false }),
        host.run("exec", { command: process.execPath, tracked: false, args: ["-e", ${JSON.stringify(beat("command"))}],
          options: { timeoutMs: 60000, maxBuffer: 1024, env: { ...process.env } } }, { timeoutMs: 60000, owned: false }),
      ].map((probe) => probe.catch(() => {}));
      process.stdin.once("data", async () => {
        await worker.terminate();
        await Promise.all(lost);
        console.log("ended " + await waitForPendingKills(25000));
      });
    });`], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(runner, "exit");
  t.after(async () => { runner.kill("SIGKILL"); await exited; });
  for (const end = performance.now() + 45_000; !sizes().every((size) => size > 0); await delay(50)) {
    assert.ok(performance.now() < end, `not everything started: ${sizes().join()}`);
  }
  const stopped = async (message: string) => {
    let before = sizes();
    for (const end = performance.now() + 15_000; ; before = sizes()) {
      await delay(1_000);
      if (sizes().join() === before.join()) return;
      assert.ok(performance.now() < end, message);
    }
  };
  return { runner, exited, stopped };
}

test("everything a lost worker launched is ended while the runner lives on", { timeout: 90_000 }, async (t) => {
  const { runner, exited, stopped } = await runnerWithProbes(t);
  runner.stdin.write("lose the worker\n");
  const [answer] = await Promise.race([once(runner.stdout, "data"), exited.then(() => assert.fail("the runner stopped early"))]);
  assert.match(String(answer), /^ended true/u, "the main thread knows that everything ended");
  await stopped("something a lost worker launched is still running");
  assert.equal(runner.exitCode ?? runner.signalCode, null);
});

// A launch that the worker was stuck in has not been reported. The Windows Job around an interactive
// probe, and the one Node puts its own children in, still end it with the runner.
test("nothing a probe worker launched outlives the runner on Windows", { skip: process.platform !== "win32" && "Windows Jobs only", timeout: 90_000 }, async (t) => {
  const { runner, exited, stopped } = await runnerWithProbes(t);
  runner.kill("SIGKILL");
  await exited;
  await stopped("something outlived the runner");
});
