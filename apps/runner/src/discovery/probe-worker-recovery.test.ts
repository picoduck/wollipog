import assert from "node:assert/strict";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { once } from "node:events";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { crashableProbeWorker, heldProbeWorker, probeWorkerAfter } from "../test-support/probe-worker.js";
import { createProbeWorker, DiscoveryProbeError, DiscoveryProbeHost } from "./probe-worker-client.js";
import type { ProbeReport } from "./probe-exec.js";
import { answerOf, lookupLost, wslDistrosFrom } from "./resolve.js";

// What becomes of a worker's probes and processes when it crashes, is stuck, or dies.
// See docs/discovery-probe-worker.md.
const windows = process.platform === "win32";
const posixOnly = { skip: windows && "POSIX process trees only", timeout: 60_000 };

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "wollipog-probe-recovery-"));
  const pidFile = join(directory, "pid");
  t.after(async () => {
    if (existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* it has ended, as it should */ }
    await delay(windows ? 500 : 0); // Windows keeps the directory of a process that is just ending.
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  return { directory, pidFile };
}

/** The children of a worker that is gone stay unreaped until the runner exits: a zombie has ended. */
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

/** The marker search of a host, which it also forgets once nothing carries the marker. */
const leftovers = (host: DiscoveryProbeHost) => (host as unknown as { leftovers: Set<string> }).leftovers.size;

const outcomeOf = (probe: ReturnType<DiscoveryProbeHost["run"]>) =>
  probe.then(({ report }) => report.outcome, (error: DiscoveryProbeError) => error.report.outcome);
/** It ignores SIGTERM, so on Linux and macOS ending it takes two seconds. */
const stubborn = (pidFile: string) => `process.on("SIGTERM", () => {});${hang(pidFile)}`;

/** The first worker can be made to crash. */
function crashableHost() {
  let first!: ReturnType<typeof crashableProbeWorker>;
  let workers = 0;
  let stderr = "";
  const lines: string[] = [];
  const host = new DiscoveryProbeHost((data) => {
    if (++workers > 1) return createProbeWorker(data);
    first = crashableProbeWorker(data, { stderr: true });
    first.worker.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    return first.worker;
  }, undefined, (line) => lines.push(line));
  return { host, lines, stderr: () => stderr, workers: () => workers, crash: () => first.crash(), exited: () => once(first.worker, "exit") };
}

test("a worker that crashes ends everything it launched itself, and exits", { timeout: 90_000 }, async (t) => {
  const { pidFile } = setup(t);
  const other = setup(t);
  const { host, lines, stderr, workers, crash, exited } = crashableHost();
  t.after(() => host.shutdown());
  const proofs: Promise<boolean>[] = [];
  const probe = (file: string, owned: boolean) => {
    const [name, input, options] = command(process.execPath, ["-e", stubborn(file)], owned, 30_000);
    return outcomeOf(host.run(name, input, { ...options, onProcess: (proof) => proofs.push(proof) }));
  };
  const probes = [probe(pidFile, true), probe(other.pidFile, false)];
  const pids = [await pidIn(pidFile), await pidIn(other.pidFile)];
  const gone = exited();
  crash();
  assert.deepEqual(await Promise.all(probes), ["worker_failed", "worker_failed"]);
  assert.deepEqual(await Promise.all(proofs), [false, false], "cleanup is no proof for one probe");
  assert.equal((await host.run(...command(process.execPath, ["-e", "console.log('ok')"], false, 30_000))).value.stdout.trim(), "ok", "discovery goes on");
  assert.equal(workers(), 2);
  await gone;
  assert.deepEqual(pids.map(alive), [false, false], "it exited only after its processes had ended");
  assert.equal(stderr().match(/uncaughtException/gu)?.length, 1, "it went on throwing, and that changed nothing");
  assert.match(stderr(), /uncaughtException in the discovery probe worker — TypeError/u);
  assert.doesNotMatch(stderr(), /someone/u);
  assert.doesNotMatch(lines.join("\n"), /unproven/u);
  assert.equal(await host.shutdown(), true, "nothing is left");
});

test("shutdown waits for the cleanup of a worker that has just crashed", { timeout: 60_000 }, async (t) => {
  const { pidFile } = setup(t);
  const { host, crash } = crashableHost();
  const lost = outcomeOf(host.run(...command(process.execPath, ["-e", stubborn(pidFile)], true, 30_000)));
  const pid = await pidIn(pidFile);
  crash();
  assert.equal(await lost, "worker_failed");
  assert.equal(await host.shutdown(), true);
  assert.equal(alive(pid), false);
});

test("a worker that dies without running any code leaves the lease held", { timeout: 60_000 }, async (t) => {
  const { pidFile } = setup(t);
  const other = setup(t);
  let worker: Worker | undefined;
  const lines: string[] = [];
  const host = new DiscoveryProbeHost((data) => worker = createProbeWorker(data), undefined, (line) => lines.push(line));
  const probes = [[pidFile, true], [other.pidFile, false]].map(([file, owned]) =>
    outcomeOf(host.run(...command(process.execPath, ["-e", stubborn(file as string)], owned as boolean, 30_000))));
  const pids = [await pidIn(pidFile), await pidIn(other.pidFile)];
  await worker!.terminate();
  assert.deepEqual(await Promise.all(probes), ["worker_failed", "worker_failed"]);
  await eventually(() => lines.some((line) => line.includes("cleanup_unproven")), "it was not reported");
  // Windows has no marker to find them by, and a process ID alone could be another program's by now.
  assert.deepEqual(pids.map(alive), [windows, windows]);
  assert.deepEqual(lines.filter((line) => line.includes("unproven")).map((line) => JSON.parse(line) as unknown),
    [{ event: "discovery_probe_cleanup_unproven", probes: 2 }]);
  assert.equal(await host.shutdown(), false);
});

for (const when of ["at once", "when its worker dies", "at shutdown"]) {
  test(`a helper that its worker could not end is ended ${when}, and the proof stays false`, posixOnly, async (t) => {
    const { directory, pidFile } = setup(t);
    const allow = join(directory, "allow");
    let worker!: Worker;
    const host = new DiscoveryProbeHost((data) => worker = probeWorkerAfter(`
      const kill = process.kill.bind(process);
      process.kill = (pid, signal) => signal === "SIGKILL" ? true : kill(pid, signal);`, data), undefined, () => {});
    t.after(() => host.shutdown());
    const kill = process.kill;
    if (when !== "at once") {
      process.kill = (pid, signal) => signal === "SIGKILL" && !existsSync(allow) ? true : kill.call(process, pid, signal);
      t.after(() => { process.kill = kill; });
    }
    const [name, input, options] = command(process.execPath, ["-e", `
      require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(stubborn(pidFile))}], { detached: true, stdio: "ignore" });
      setTimeout(() => {}, 60000);`], true, 2_000);
    let proof!: Promise<boolean>;
    const { value } = await host.run(name, input, { ...options, onProcess: (own) => { proof = own; } });
    assert.deepEqual([value.timedOut, value.provenProcessTreeExit, await proof], [true, false, false]);
    const pid = await pidIn(pidFile);
    if (when !== "at once") {
      await delay(5_000); // The main thread's first attempt fails as well.
      assert.equal(alive(pid), true);
      if (when === "at shutdown") {
        await worker.terminate();
        await delay(5_000); // Nor does the attempt at the worker's death succeed.
        assert.equal(alive(pid), true);
      }
      writeFileSync(allow, "");
      if (when === "at shutdown") assert.equal(await host.shutdown(), false, "an earlier failure keeps the lease");
      else await worker.terminate();
    }
    await ends(pid, "it was left running");
    await eventually(() => leftovers(host) === 0, "its marker was kept for good");
  });
}

for (const crashes of [true, false]) test(`${crashes ? "a crash" : "shutdown"} ends a lookup only through its own handle, and not once it has exited`, { timeout: 60_000 }, async (t) => {
  const { pidFile } = setup(t);
  const state = new Int32Array(new SharedArrayBuffer(8));
  // Counts every signal by number, to a process or a group, and every start of a program for that.
  const host = new DiscoveryProbeHost((data) => probeWorkerAfter(`
    const { ChildProcess } = require("node:child_process");
    const { spawn } = ChildProcess.prototype;
    const kill = process.kill.bind(process);
    process.kill = (pid, signal) => { if (signal !== 0) Atomics.add(workerData.state, 1, 1); return kill(pid, signal); };
    ChildProcess.prototype.spawn = function (options) {
      if (/kill/iu.test(options.file)) Atomics.add(workerData.state, 1, 1);
      return spawn.call(this, options);
    };
    setInterval(() => { if (Atomics.load(workerData.state, 0) !== 0) throw new Error(); }, 20);`, data, { state }), undefined, () => {});
  t.after(() => host.shutdown());
  // It exits at once, and what it started keeps its output open.
  const exited = outcomeOf(host.run(...command(process.execPath, ["-e", `
    require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "inherit", detached: true }).unref();
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`], false, 30_000)));
  const running = setup(t);
  const hangs = outcomeOf(host.run(...command(process.execPath, ["-e", hang(running.pidFile)], false, 30_000)));
  const pid = await pidIn(running.pidFile);
  await ends(await pidIn(pidFile), "the lookup went on");
  await delay(300); // The worker sees the exit too.
  const outcome = crashes ? "worker_failed" : "cancelled"; // Not "completed": its output may be incomplete.
  if (crashes) {
    Atomics.store(state, 0, 1);
    await exited;
  }
  const startedAt = performance.now();
  assert.equal(await host.shutdown(), true);
  assert.equal(Atomics.load(state, 1), 0, "something was signalled by number");
  assert.ok(performance.now() - startedAt < 8_000, "the open output held up the cleanup");
  assert.equal(alive(pid), false);
  assert.deepEqual([await exited, await hangs], [outcome, outcome]);
});

test("a worker that was given up still answers and makes room when its cleanup fails as a whole", { timeout: 60_000 }, async (t) => {
  const { pidFile } = setup(t);
  let held!: ReturnType<typeof heldProbeWorker>;
  const lines: string[] = [];
  const host = new DiscoveryProbeHost((data) => (held = heldProbeWorker(data, "Promise.allSettled = () => { throw new Error(); };")).worker,
    500, (line) => lines.push(line));
  assert.equal(await outcomeOf(host.run(...command(process.execPath, ["-e", hang(pidFile)], false, 5_000))), "worker_failed");
  const pid = await pidIn(pidFile);
  const exited = once(held.worker, "exit");
  held.release(); // The shutdown message is waiting.
  await exited;
  await ends(pid, "it was left running");
  await eventually(() => lines.some((line) => line.includes("cleanup_unproven")), "it was not reported");
  assert.equal((host as unknown as { lanes: Set<unknown> }).lanes.size, 0, "it still takes up room");
  assert.equal(await host.shutdown(), false);
});

test("once every worker is stuck, a probe is neither timed out nor taken for a missing command", { timeout: 90_000 }, async (t) => {
  const held: ReturnType<typeof heldProbeWorker>[] = [];
  const host = new DiscoveryProbeHost((data) => {
    const next = heldProbeWorker(data);
    held.push(next);
    return next.worker;
  }, 100, () => {});
  t.after(async () => { for (const { release } of held) release(); await host.shutdown(); });
  const lookup = (timeoutMs: number) => host.run(...command(process.execPath, ["-e", ""], false, timeoutMs));
  for (let workers = 1; workers <= 4; workers += 1) {
    assert.equal(await outcomeOf(lookup(3_000)), "worker_failed");
    assert.equal(held.length, workers);
  }
  const startedAt = performance.now();
  const refused = await lookup(20_000).then(() => assert.fail("it was answered"), (error: DiscoveryProbeError) => error.report);
  assert.equal(refused.outcome, "worker_failed");
  assert.equal(lookupLost({ code: 1, stdout: "", stderr: "", probe: refused }), true, "discovery says that it could not look");
  assert.ok(performance.now() - startedAt < 5_000, "it is answered at once");
  assert.equal(held.length, 4);
  // A worker whose launch returns ends what it launched and makes room again.
  const exited = once(held[0]!.worker, "exit");
  held[0]!.release();
  await exited;
  await eventually(() => { void outcomeOf(lookup(5_000)); return held.length === 5; }, "no worker could be started again");
});

function hostWithStuckLaunch(replyGraceMs?: number) {
  let first!: ReturnType<typeof heldProbeWorker>;
  let workers = 0;
  const lines: string[] = [];
  const host = new DiscoveryProbeHost((data) => ++workers === 1 ? (first = heldProbeWorker(data)).worker : createProbeWorker(data),
    replyGraceMs, (line) => lines.push(line));
  return { host, lines, workers: () => workers, release: () => first.release() };
}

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
  assert.equal(alive(pid), true, "only the stuck worker knows this process");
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
    const host = new DiscoveryProbeHost((data) => probeWorkerAfter(`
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
    worker = probeWorkerAfter(`parentPort.once("message", () => setTimeout(() => void Promise.reject(new TypeError("private /home/someone")), 300));`,
      data, {}, { stderr: true });
    worker.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    return worker;
  }, undefined, () => {});
  t.after(async () => { await host.shutdown(); await worker.terminate(); }); // Reading its output keeps it alive.
  const { value } = await host.run(...command(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], !windows, 2_000));
  assert.equal(value.timedOut, true, "a probe that was running still ends at its own deadline");
  assert.equal((await host.run(...command(process.execPath, ["-e", "console.log('ok')"], !windows, 30_000))).value.stdout.trim(), "ok");
  assert.equal(workers, 1);
  assert.match(stderr, /unhandledRejection in the discovery probe worker — TypeError/u);
  assert.doesNotMatch(stderr, /someone/u);
});

test("a lost lookup for WSL distributions keeps those that were found last", () => {
  let losses = 0;
  const answer = (outcome: ProbeReport["outcome"], code: number | null, stdout = "") => wslDistrosFrom(answerOf("wsl-list-test",
    { code: code ?? 1, stdout, stderr: "", probe: { outcome, exitCode: code, executionMs: 0, deliveryDelayMs: 0 } }, () => { losses += 1; }));
  assert.deepEqual(answer("worker_failed", 1), [], "nothing is known yet");
  assert.deepEqual(answer("completed", 0, "\uFEFFUbuntu 24\r\ndocker-desktop\r\nDebian\r\n"), ["Ubuntu 24", "Debian"]);
  assert.deepEqual(answer("worker_failed", 1), ["Ubuntu 24", "Debian"]);
  assert.deepEqual(answer("timed_out", null), ["Ubuntu 24", "Debian"]);
  assert.deepEqual(answer("completed", null), ["Ubuntu 24", "Debian"], "a signal ended it");
  assert.equal(losses, 4);
  assert.deepEqual(answer("completed", 0), []);
  assert.deepEqual(answer("worker_failed", 1), [], "an empty answer is an answer");
  assert.equal(lookupLost({ code: 1, stdout: "", stderr: "", errorCode: "ENOENT",
    probe: { outcome: "spawn_failed", exitCode: null, executionMs: 0, deliveryDelayMs: 0 } }), false, "a host without WSL answers too");
});
