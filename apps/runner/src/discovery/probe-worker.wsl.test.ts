import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { crashableProbeWorker, heldProbeWorker } from "../test-support/probe-worker.js";
import { DiscoveryProbeError, DiscoveryProbeHost } from "./probe-worker-client.js";

// Platform Isolation runs this against a real distribution. On POSIX, two scripts stand in for the
// Windows programs, so the same cleanup is exercised with real processes on every platform.
const windows = process.platform === "win32";
const distro = process.env.WOLLIPOG_TEST_WSL_DISTRO ?? "fixture";
const nodeRuntime = windows ? process.env.WOLLIPOG_TEST_WSL_NODE : process.execPath;
const skip = !nodeRuntime && "needs WOLLIPOG_TEST_WSL_DISTRO and WOLLIPOG_TEST_WSL_NODE";

function standInForWsl(t: TestContext): void {
  if (windows) return;
  const directory = mkdtempSync(join(tmpdir(), "wollipog-fake-wsl-"));
  // A real distribution inherits no Windows environment, so this must not pass on any marker.
  writeFileSync(join(directory, "wsl.exe"), `#!/bin/sh
while [ "$1" != "--exec" ]; do shift; done; shift
exec env -i PATH="$PATH" "$@"
`, { mode: 0o755 });
  writeFileSync(join(directory, "taskkill"), '#!/bin/sh\nkill -KILL "$2"\n', { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${directory}${delimiter}${path}`;
  t.after(() => {
    process.env.PATH = path;
    rmSync(directory, { recursive: true, force: true });
  });
}

function inDistro(...args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => execFile("wsl.exe", ["-d", distro, "--exec", ...args], { timeout: 20_000, windowsHide: true },
    (error, stdout) => resolve(error ? undefined : String(stdout).trim())));
}

async function eventually<T>(read: () => Promise<T | undefined>, message: string): Promise<T> {
  for (const end = performance.now() + 30_000; ; await delay(100)) {
    const value = await read();
    if (value) return value;
    assert.ok(performance.now() < end, message);
  }
}

/** A process in the distribution that this host starts, and that only an explicit kill ends. */
async function started(t: TestContext, host: DiscoveryProbeHost, probe: "group" | "command", timeoutMs: number) {
  const pidFile = `/tmp/wollipog-wsl-probe-${randomUUID()}.pid`;
  // It ignores SIGTERM, so only the SIGKILL two seconds later can end it.
  const script = `process.on('SIGTERM', () => {}); require('fs').writeFileSync('${pidFile}', String(process.pid)); setInterval(() => {}, 1000)`;
  const running = probe === "group"
    ? host.run("pi-rpc", { launch: { command: nodeRuntime!, args: ["-e", script, "--"] }, context: { kind: "wsl", distro }, timeoutMs },
      { timeoutMs, owned: false })
    : host.run("exec", { command: "wsl.exe", tracked: false, args: ["-d", distro, "--exec", nodeRuntime!, "-e", script],
      options: { timeoutMs, maxBuffer: 1_024, env: { ...process.env } } }, { timeoutMs, owned: false });
  const outcome = running.then(({ report }) => report.outcome, (error: DiscoveryProbeError) => error.report.outcome);
  const pid = await eventually(() => inDistro("cat", pidFile), "the process never started");
  t.after(async () => {
    await inDistro("kill", "-KILL", pid);
    await inDistro("rm", "-f", pidFile);
  });
  return { pid, outcome, alive: async () => await inDistro("kill", "-0", pid) !== undefined };
}

test("a WSL probe's process group is ended by its worker when that crashes", { skip, timeout: 90_000 }, async (t) => {
  standInForWsl(t);
  let crash!: () => void;
  const host = new DiscoveryProbeHost((data) => {
    const crashable = crashableProbeWorker(data);
    crash = crashable.crash;
    return crashable.worker;
  }, undefined, () => {});
  const { outcome, alive } = await started(t, host, "group", 60_000);
  assert.equal(await alive(), true);
  crash();
  assert.equal(await outcome, "worker_failed");
  assert.equal(await host.shutdown(), true);
  await eventually(async () => !await alive(), "the group outlived its worker");
});

test("a WSL probe's process group is ended by its worker when its launch returns after that was given up", { skip, timeout: 90_000 }, async (t) => {
  standInForWsl(t);
  let release!: () => void;
  const host = new DiscoveryProbeHost((data) => {
    const held = heldProbeWorker(data);
    release = held.release;
    return held.worker;
  }, 0, () => {});
  const { outcome, alive } = await started(t, host, "group", windows ? 20_000 : 3_000);
  assert.equal(await outcome, "worker_failed");
  assert.equal(await alive(), true, "only the stuck worker can end it");
  release();
  await eventually(async () => !await alive(), "the group was left running");
  assert.equal(await host.shutdown(), true);
});

for (const busy of [false, true]) {
  test(`a WSL probe's process group is ended when shutdown begins before its worker could say that it goes on${busy ? ", and the main thread is busy" : ""}`, { skip, timeout: 90_000 }, async (t) => {
    standInForWsl(t);
    let release!: () => void;
    let gate!: Int32Array;
    const host = new DiscoveryProbeHost((data) => {
      const held = heldProbeWorker(data);
      release = held.release;
      gate = data.launchGate;
      return held.worker;
    }, 0, () => {});
    const { outcome, alive } = await started(t, host, "group", windows ? 20_000 : 3_000);
    assert.equal(await outcome, "worker_failed");
    release();
    // Nothing the worker says is read while this thread is busy.
    for (const end = performance.now() + 10_000; (Atomics.load(gate, 0) & 1) !== 0; ) assert.ok(performance.now() < end, "the launch never returned");
    const stopped = host.shutdown();
    // Longer than the worker is given. What it said by then still counts.
    for (const end = performance.now() + (busy ? 1_500 : 0); performance.now() < end;);
    assert.equal(await stopped, true);
    assert.equal(await alive(), false, "the group was left running");
  });
}

for (const holdReaper of windows ? [false] : [false, true]) {
  test(`a WSL probe whose cleanup cannot be started does not keep its worker from ending the others${holdReaper ? ", while its POSIX reaper is held" : ""}`, { skip, timeout: 120_000 }, async (t) => {
    standInForWsl(t);
    let held!: ReturnType<typeof heldProbeWorker>;
    const lines: string[] = [];
    // The held probe is late when its launch returns, and ends its own group first. The next one to be
    // ended is the first in the worker's list. `spawn` throws like this when there is no memory.
    const host = new DiscoveryProbeHost((data) => (held = heldProbeWorker(data, `
      const launch = ChildProcess.prototype.spawn;
      let cleanups = 0;
      ChildProcess.prototype.spawn = function (options) {
        if (/taskkill/iu.test(options.file) && ++cleanups === 2) throw new Error("spawn ENOMEM");
        // POSIX-only exit-observation fault: keep the relay shell as the stopped parent
        // of the second group. KILL still reaches that group, but waitpid cannot run yet.
        if (${holdReaper} && /taskkill/iu.test(options.file) && cleanups === 3) {
          process.kill(Number(options.args[2]), "SIGSTOP");
          return launch.call(this, { ...options, file: "true", args: ["true"] });
        }
        return launch.call(this, options);
      };`, 3)).worker, 0, (line) => lines.push(line));
    const first = await started(t, host, "group", 90_000);
    const second = await started(t, host, "group", 90_000);
    const reaper = holdReaper ? await inDistro("ps", "-o", "ppid=", "-p", second.pid) : undefined;
    if (holdReaper) {
      assert.ok(reaper);
      t.after(async () => { await inDistro("kill", "-CONT", reaper!); });
    }
    const last = await started(t, host, "group", windows ? 20_000 : 3_000);
    assert.deepEqual(await Promise.all([first.outcome, second.outcome, last.outcome]), ["worker_failed", "worker_failed", "worker_failed"]);
    const exited = once(held.worker, "exit");
    held.release(); // The shutdown message is waiting.
    await exited;
    if (reaper) {
      assert.match((await inDistro("ps", "-o", "stat=", "-p", second.pid)) ?? "", /^Z/u,
        "the second group must have received KILL and be waiting for its reaper");
    }
    if (reaper) assert.notEqual(await inDistro("kill", "-CONT", reaper), undefined);
    // A WSL KILL command completing proves signal delivery, not waitpid/reaping. The POSIX
    // stand-in can still expose the killed process through kill -0 after the worker exits.
    await Promise.all([second, last].map((group) =>
      eventually(async () => !await group.alive(), "the other groups were left running")));
    assert.deepEqual([await second.alive(), await last.alive()], [false, false], "the other groups were left running");
    assert.equal(await first.alive(), true, "this test did not make its cleanup fail");
    assert.equal(await host.shutdown(), false, "that is not called complete");
    assert.match(lines.join("\n"), /unproven/u);
  });
}

// At its deadline a command loses its relay, and only that. A crash must not do less.
test("a WSL command's relay is ended by its worker when that crashes", { skip, timeout: 90_000 }, async (t) => {
  standInForWsl(t);
  let crashable!: ReturnType<typeof crashableProbeWorker>;
  const host = new DiscoveryProbeHost((data) => (crashable = crashableProbeWorker(data)).worker, undefined, () => {});
  const { outcome } = await started(t, host, "command", 60_000);
  const relay = crashable.launched();
  assert.ok(relay > 0);
  assert.equal(process.kill(relay, 0), true);
  crashable.crash();
  assert.equal(await outcome, "worker_failed");
  assert.equal(await host.shutdown(), true);
  assert.throws(() => process.kill(relay, 0), { code: "ESRCH" });
});
