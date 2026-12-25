import assert from "node:assert/strict";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { listEnvironmentMarkedProcessIds, listPosixProcesses, readPosixProcessNow, WORKTREE_DESCENDANT_MARKER_ENV } from "../posix-process-tree.js";
import { ProbeLaunches } from "./probe-launches.js";
import { createProbeWorker, DiscoveryProbeError, DiscoveryProbeHost, type ProbeWorkerData } from "./probe-worker-client.js";

// Who still ends a launch once its worker cannot. docs/discovery-probe-worker.md has the whole matrix.
const windows = process.platform === "win32";
const posixOnly = { skip: windows && "POSIX process trees only", timeout: 60_000 };

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "wollipog-probe-launches-"));
  const pidFile = join(directory, "pid");
  t.after(async () => {
    if (existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* it has ended, as it should */ }
    await delay(windows ? 500 : 0); // Windows keeps the directory of a process that is just ending.
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  return { directory, pidFile };
}

/** A worker's children stay unreaped until the runner exits once it is gone: a zombie has ended. */
function alive(pid: number): boolean {
  if (windows) try { return process.kill(pid, 0); } catch { return false; }
  return /^[^Z\s]/u.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout);
}

async function eventually<T>(read: () => T | undefined | false, message: string, withinMs = 30_000): Promise<T> {
  for (const end = performance.now() + withinMs; ; await delay(25)) {
    const value = read();
    if (value) return value;
    assert.ok(performance.now() < end, message);
  }
}
const pidIn = (file: string) => eventually(() => existsSync(file) && Number(readFileSync(file, "utf8")), "the process never started");
const ends = (pid: number, message: string) => eventually(() => !alive(pid), message);

const hang = (pidFile: string) => `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));setTimeout(() => {}, 60000);`;
const command = (file: string, args: string[], tracked: boolean, timeoutMs: number) => [
  "exec", { command: file, args, tracked, options: { timeoutMs, maxBuffer: 1_024, env: { ...process.env } } }, { timeoutMs, owned: tracked },
] as const;

/** The real worker after `code`, which can change what it depends on. */
function workerAfter(code: string, { launchGate }: ProbeWorkerData, data: object = {}, options: { stderr?: boolean } = {}): Worker {
  return new Worker(`
    const { workerData, parentPort } = require("node:worker_threads");
    ${code}
    require(${JSON.stringify(createRequire(import.meta.url).resolve("tsx/cjs"))});
    require(${JSON.stringify(fileURLToPath(new URL("./probe-worker.ts", import.meta.url)))});`,
  { eval: true, execArgv: [], env: SHARE_ENV, workerData: { launchGate, ...data }, ...options });
}

/** Loses its worker while a probe runs. */
function losableHost() {
  let worker: Worker | undefined;
  const host = new DiscoveryProbeHost((data) => worker = createProbeWorker(data), undefined, () => {});
  return { host, lose: () => worker!.terminate() };
}

for (const tracked of [false, true]) {
  test(`a ${tracked ? "provider command" : "lookup"} that hides its marker does not outlive a worker that died`, posixOnly, async (t) => {
    const { pidFile } = setup(t);
    const { host, lose } = losableHost();
    const lost = assert.rejects(host.run(...command("/usr/bin/env", ["-i", process.execPath, "-e", hang(pidFile)], tracked, 30_000)), DiscoveryProbeError);
    const pid = await pidIn(pidFile);
    await lose();
    await lost;
    await ends(pid, "it was left running");
    // Nobody reaps it once its worker is gone, so the system still knows its PID.
    assert.equal(await host.shutdown(), true, "it is proven gone");
  });
}

// What discovery itself runs to find a command. macOS can hide the environment of its own programs.
test("a lookup in the system shell does not outlive a worker that died", posixOnly, async (t) => {
  const { pidFile } = setup(t);
  const { host, lose } = losableHost();
  const lost = assert.rejects(host.run(...command("/bin/sh", ["-c", `echo $$ > "${pidFile}.new"; mv "${pidFile}.new" "${pidFile}"; while :; do /bin/sleep 1; done`],
    false, 30_000)), DiscoveryProbeError);
  const pid = await pidIn(pidFile);
  const marked = await listEnvironmentMarkedProcessIds(await listPosixProcesses(), WORKTREE_DESCENDANT_MARKER_ENV);
  t.diagnostic(`its marker is ${[...marked.values()].some((pids) => pids.has(pid)) ? "visible" : "hidden"} on ${process.platform}`);
  await lose();
  await lost;
  await ends(pid, "it was left running");
});

test("a helper that hid its marker and lost its parent does not outlive a worker that had seen it", posixOnly, async (t) => {
  const { directory, pidFile } = setup(t);
  const helper = join(directory, "helper.cjs");
  const parentGone = join(directory, "gone");
  writeFileSync(helper, hang(pidFile));
  const parent = `require("node:child_process").spawn(process.execPath, [${JSON.stringify(helper)}], { detached: true, stdio: "ignore", env: {} });
    setTimeout(() => process.exit(0), 3000);`;
  const { host, lose } = losableHost();
  const lost = assert.rejects(host.run(...command(process.execPath, ["-e", `
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(parent)}], { stdio: "ignore" })
      .on("exit", () => require("node:fs").writeFileSync(${JSON.stringify(parentGone)}, ""));
    setTimeout(() => {}, 60000);`], true, 30_000)), DiscoveryProbeError);
  const pid = await pidIn(pidFile);
  await eventually(() => existsSync(parentGone), "the helper's parent never exited");
  await delay(1_500); // One more look by the worker, which must not forget the helper.
  await lose();
  await lost;
  await ends(pid, "it was left running");
});

/** The worker's SIGKILL has no effect until the file exists. */
const POWERLESS = `
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => signal === "SIGKILL" && !require("node:fs").existsSync(workerData.allow) ? true : kill(pid, signal);`;

for (const how of ["the worker is lost", "the runner stops"]) {
  test(`a helper the worker could not end is tried again when ${how}`, posixOnly, async (t) => {
    const { directory, pidFile } = setup(t);
    const allow = join(directory, "allow");
    let worker!: Worker;
    const host = new DiscoveryProbeHost((data) => worker = workerAfter(POWERLESS, data, { allow }), undefined, () => {});
    const helper = `process.on("SIGTERM", () => {});${hang(pidFile)}`;
    const { value } = await host.run(...command(process.execPath, ["-e", `
      require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { detached: true, stdio: "ignore" });
      setTimeout(() => {}, 60000);`], true, 2_000));
    assert.deepEqual([value.timedOut, value.provenProcessTreeExit], [true, false], "answered, but not proven gone");
    const pid = await pidIn(pidFile);
    assert.equal(alive(pid), true);
    writeFileSync(allow, "");
    if (how === "the worker is lost") await worker.terminate();
    else assert.equal(await host.shutdown(), false, "an earlier failure still keeps the lease");
    await ends(pid, "it was left running");
  });
}

test("a tree does not outlive a worker that died while ending it", posixOnly, async (t) => {
  const { pidFile } = setup(t);
  const { host, lose } = losableHost();
  const ending = `${pidFile}.ending`;
  // It has had its SIGTERM, and would get SIGKILL two seconds later.
  const lost = assert.rejects(host.run(...command(process.execPath, ["-e", `
    process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(ending)}, ""));${hang(pidFile)}`], true, 2_000)), DiscoveryProbeError);
  const pid = await pidIn(pidFile);
  await eventually(() => existsSync(ending), "the worker never began");
  await lose();
  await lost;
  assert.equal(alive(pid), true);
  await ends(pid, "it was left running");
});

for (const recovers of [true, false]) {
  test(`a process the main thread cannot end either is ${recovers ? "tried again" : "never called gone"}`, posixOnly, async (t) => {
    const { pidFile } = setup(t);
    let worker!: Worker;
    const lines: string[] = [];
    const host = new DiscoveryProbeHost((data) => worker = createProbeWorker(data), undefined, (line) => lines.push(line), [500]);
    const lost = assert.rejects(host.run(...command(process.execPath, ["-e", `process.on("SIGTERM", () => {});${hang(pidFile)}`], false, 30_000)), DiscoveryProbeError);
    const pid = await pidIn(pidFile);
    const kill = process.kill;
    let refused = 0;
    process.kill = (target, signal) => target === pid && signal === "SIGKILL" ? (refused += 1, true) : kill.call(process, target, signal);
    t.after(() => { process.kill = kill; });
    const unproven = () => lines.filter((line) => line.includes("cleanup_unproven")).map((line) => JSON.parse(line) as unknown);
    await worker.terminate();
    await lost;
    await eventually(() => refused > 0, "the main thread never tried");
    if (recovers) {
      await delay(3_000); // One attempt goes on sending SIGKILL for two seconds.
      process.kill = kill;
      await ends(pid, "it was not tried again");
      assert.equal(await host.shutdown(), true, "nothing is left");
      assert.deepEqual(unproven(), []);
    } else {
      await eventually(() => unproven().length === 1, "the last attempt was not reported");
      assert.equal(alive(pid), true);
      assert.equal(await host.shutdown(), false, "a process that is still running keeps the lease");
      assert.deepEqual(unproven(), Array(2).fill({ event: "discovery_probe_cleanup_unproven", launches: 1 }));
    }
  });
}

/** The first launch is held once its process exists, before the worker can report it. Only that one: on
 * macOS the worker also starts `ps` this way. */
const HOLD_LAUNCHES = `
  const { ChildProcess } = require("node:child_process");
  const { spawn } = ChildProcess.prototype;
  ChildProcess.prototype.spawn = function (options) {
    const result = spawn.call(this, options);
    if (Atomics.compareExchange(workerData.state, 0, 0, 1) === 0) Atomics.wait(workerData.state, 0, 1, 40000);
    return result;
  };`;

function hostWithStuckLaunch(replyGraceMs?: number) {
  const state = new Int32Array(new SharedArrayBuffer(4));
  let workers = 0;
  const lines: string[] = [];
  const host = new DiscoveryProbeHost((data) => ++workers === 1 ? workerAfter(HOLD_LAUNCHES, data, { state }) : createProbeWorker(data),
    replyGraceMs, (line) => lines.push(line));
  return { host, lines, workers: () => workers, release: () => { Atomics.store(state, 0, 2); Atomics.notify(state, 0); } };
}
const outcomeOf = (probe: ReturnType<DiscoveryProbeHost["run"]>) =>
  probe.then(({ report }) => report.outcome, (error: DiscoveryProbeError) => error.report.outcome);

test("a command that finished in time is not a timeout, however long its launch was held up", { timeout: 90_000 }, async (t) => {
  const { directory } = setup(t);
  const done = join(directory, "done");
  const { host, workers, release } = hostWithStuckLaunch();
  t.after(() => host.shutdown());
  const once = (text: string) => command(process.execPath, ["-e", `require("node:fs").appendFileSync(${JSON.stringify(done)}, "${text}");console.log("${text}")`], !windows, 3_000);
  const first = host.run(...once("a"));
  const behind = host.run(...once("b"));
  await eventually(() => existsSync(done), "the command never ran");
  await delay(4_000); // Both deadlines pass before the launch returns.
  release();
  assert.deepEqual([await first, await behind].map(({ value, report }) => [report.outcome, value.stdout.trim()]), [["completed", "a"], ["completed", "b"]]);
  assert.equal(readFileSync(done, "utf8"), "ab", "each ran once");
  assert.equal(workers(), 1);
});

test("a launch that returns after its worker was given up is ended, and nothing is started again", { timeout: 90_000 }, async (t) => {
  const { directory, pidFile } = setup(t);
  const never = join(directory, "never");
  const { host, lines, release } = hostWithStuckLaunch(1_000);
  t.after(() => host.shutdown());
  const proofs: Promise<boolean>[] = [];
  const probe = (file: string, timeoutMs: number) => {
    const [name, input, options] = command(process.execPath, ["-e", hang(file)], false, timeoutMs);
    return outcomeOf(host.run(name, input, { ...options, onProcess: (proof) => proofs.push(proof) }));
  };
  const stuck = probe(pidFile, 1_000);
  const behind = probe(never, 30_000);
  const pid = await pidIn(pidFile);
  assert.deepEqual([await stuck, await behind], ["worker_failed", "worker_failed"], "neither is called a timeout");
  assert.deepEqual(await Promise.all(proofs), [false, false]);
  assert.equal((await host.run(...command(process.execPath, ["-e", "console.log('ok')"], false, 30_000))).value.stdout.trim(), "ok", "discovery goes on");
  assert.equal(alive(pid), true, "nobody knows this process yet");
  assert.doesNotMatch(lines.join("\n"), /unproven/u);
  release();
  await ends(pid, "it was left running after its launch had returned");
  assert.equal(await host.shutdown(), true, "and is proven gone");
  assert.equal(existsSync(never), false);
});

test("a stuck launch does not hold up shutdown, and is not called gone", { timeout: 60_000 }, async (t) => {
  const { pidFile } = setup(t);
  const { host, release } = hostWithStuckLaunch();
  t.after(release);
  const lost = outcomeOf(host.run(...command(process.execPath, ["-e", hang(pidFile)], false, 1_000)));
  await pidIn(pidFile);
  const startedAt = performance.now();
  assert.equal(await host.shutdown(), false);
  assert.ok(performance.now() - startedAt < 9_000);
  assert.equal(await lost, "worker_failed");
});

for (const givenUp of [false, true]) {
  test(`shutdown ends what a launch that the system never finishes has created${givenUp ? ", also when its worker was given up before" : ""}`, posixOnly, async (t) => {
    const { directory, pidFile } = setup(t);
    const fifo = join(directory, "fifo");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    // Unlike a wait in JavaScript, opening a FIFO that nobody writes to cannot be interrupted.
    const host = new DiscoveryProbeHost((data) => workerAfter(`
      const { ChildProcess } = require("node:child_process");
      const { spawn } = ChildProcess.prototype;
      ChildProcess.prototype.spawn = function (options) {
        const result = spawn.call(this, options);
        require("node:fs").openSync(workerData.fifo, "r");
        return result;
      };`, data, { fifo }), givenUp ? 500 : undefined, () => {});
    const lost = outcomeOf(host.run(...command(process.execPath, ["-e", hang(pidFile)], true, givenUp ? 1_500 : 30_000)));
    try {
      const pid = await pidIn(pidFile);
      if (givenUp) assert.equal(await lost, "worker_failed");
      assert.equal(alive(pid), true);
      const startedAt = performance.now();
      assert.equal(await host.shutdown(), false, "the launch could still create something");
      assert.ok(performance.now() - startedAt < 9_000);
      assert.equal(alive(pid), false, "it was left running");
      assert.equal(await lost, "worker_failed");
    } finally { closeSync(openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK)); } // Lets the worker end.
  });
}

test("a stray rejection in the worker ends neither the worker nor its probes", { timeout: 60_000 }, async (t) => {
  let workers = 0;
  let stderr = "";
  let worker!: Worker;
  const host = new DiscoveryProbeHost((data) => {
    workers += 1;
    worker = workerAfter(`parentPort.once("message", () => setTimeout(() => void Promise.reject(new TypeError("private /home/someone")), 300));`,
      data, {}, { stderr: true });
    worker.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    return worker;
  }, undefined, () => {});
  t.after(async () => { await host.shutdown(); await worker.terminate(); }); // Reading its output keeps it alive.
  const { value } = await host.run(...command(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], !windows, 2_000));
  assert.equal(value.timedOut, true, "a probe that was running still ends at its own deadline");
  assert.equal((await host.run(...command(process.execPath, ["-e", "console.log('ok')"], !windows, 30_000))).value.stdout.trim(), "ok");
  assert.equal(workers, 1);
  assert.match(stderr, /unhandledRejection in the discovery probe worker \(continuing\) — TypeError/u);
  assert.doesNotMatch(stderr, /someone/u);
});

test("a record goes away only when its launch is reported over or proven gone", { timeout: 60_000 }, async () => {
  const launches = new ProbeLaunches();
  const launched = (id: number) => ({ kind: "launched", id, pid: 4_242, from: 1, to: 2 }) as const;
  launches.expect(1, randomUUID());
  launches.receive({ kind: "over", id: 1 });
  launches.receive(launched(1));
  assert.equal(launches.size, 0, "a report that comes after the end does not bring the record back");
  launches.expect(2, randomUUID());
  launches.expect(3, randomUUID());
  assert.equal(await launches.end({ launching: 2 }), false, "the worker died while it launched this one, and nobody saw the process");
  assert.equal(launches.size, 1, "the other one was never launched");
  assert.equal(await launches.end({ launching: 2 }), false, "trying again proves no more");
  launches.receive({ kind: "over", id: 2 });
  assert.equal(launches.size, 0, "the worker's last word also counts after it was given up");
});

test("a process is ended only if its start is the one that was recorded", { timeout: 60_000 }, async (t) => {
  const from = Date.now();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const to = Date.now();
  const exited = once(child, "exit");
  t.after(() => { child.kill("SIGKILL"); });
  const pid = child.pid!;
  const launches = new ProbeLaunches();
  const report = (offset: number, identity = readPosixProcessNow(pid)) => {
    launches.expect(1, randomUUID());
    launches.receive({ kind: "launched", id: 1, pid, from: from + offset, to: to + offset, ...(identity ? { identity } : {}) });
  };
  const own = readPosixProcessNow(pid);
  assert.equal(own === undefined, windows);
  if (own) {
    // One tick, or on macOS one second, later than the launch that had this PID before.
    const before = process.platform === "linux" ? String(Number(own.startedAt) - 1)
      : new Date(Date.parse(own.startedAt) - 1_000).toString().slice(0, 24);
    report(0, { ...own, startedAt: before });
    assert.equal(await launches.end(), true, "a PID that another process has now is a launch that has ended");
    // The worker was lost before it could read the start.
    launches.expect(1, randomUUID());
    launches.receive({ kind: "launched", id: 1, pid, from, to });
    assert.equal(await launches.end(), false, "not proven gone");
  } else {
    for (const offset of [-60_000, 60_000]) {
      report(offset);
      assert.equal(await launches.end(), false, "not proven gone");
    }
    report(0);
    launches.receive({ kind: "exited", id: 1 });
    assert.equal(launches.size, 1);
    assert.equal(await launches.end(), true, "its root has exited, so whatever has the PID now is another process");
  }
  assert.equal(child.exitCode ?? child.signalCode, null, "left alone");
  report(0);
  assert.equal(await launches.end(), true);
  await exited;
  assert.equal(launches.size, 0);
  if (own) {
    report(0, own);
    assert.equal(await launches.end(), true, "a PID that nobody has is a launch that has ended");
  }
});
