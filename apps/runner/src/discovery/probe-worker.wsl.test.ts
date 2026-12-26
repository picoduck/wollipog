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

async function eventually<T>(read: () => Promise<T | undefined>, message: string | (() => Promise<string>)): Promise<T> {
  for (const end = performance.now() + 30_000; ; await delay(100)) {
    const value = await read();
    if (value) return value;
    assert.ok(performance.now() < end, typeof message === "string" ? message : await message());
  }
}

/** A process in the distribution that this host starts, and that only an explicit kill ends. */
async function started(t: TestContext, host: DiscoveryProbeHost, probe: "group" | "command", timeoutMs: number,
  { watchdogMs = timeoutMs, groupName = "unnamed" }: { watchdogMs?: number; groupName?: string } = {}) {
  const pidFile = `/tmp/wollipog-wsl-probe-${randomUUID()}.pid`;
  // It ignores SIGTERM, so only the SIGKILL two seconds later can end it.
  const script = `/* ${groupName} */ process.on('SIGTERM', () => {}); require('fs').writeFileSync('${pidFile}', String(process.pid)); setInterval(() => {}, 1000)`;
  const running = probe === "group"
    ? host.run("pi-rpc", { launch: { command: nodeRuntime!, args: ["-e", script, "--"] }, context: { kind: "wsl", distro }, timeoutMs },
      { timeoutMs: watchdogMs, owned: false })
    : host.run("exec", { command: "wsl.exe", tracked: false, args: ["-d", distro, "--exec", nodeRuntime!, "-e", script],
      options: { timeoutMs, maxBuffer: 1_024, env: { ...process.env } } }, { timeoutMs: watchdogMs, owned: false });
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

// A watchdog starts on the host before the worker begins its own deadline. Scheduling can
// leave either deadline expired when the held launch returns. Exercise both orderings explicitly.
for (const deadlineExpired of [false, true]) {
  for (const holdReaper of windows ? [false] : [false, true]) {
    test(`a WSL probe whose cleanup cannot be started does not keep its worker from ending the others (${deadlineExpired ? "worker deadline expired" : "host watchdog first"})${holdReaper ? ", while its POSIX reaper is held" : ""}`, { skip, timeout: 120_000 }, async (t) => {
      standInForWsl(t);
      let held!: ReturnType<typeof heldProbeWorker>;
      const lines: string[] = [];
      let cleanupTrace = "";
      // Identify each relay by the named probe script it launches, never by cleanup order.
      const host = new DiscoveryProbeHost((data) => {
        held = heldProbeWorker(data, `
        const launch = ChildProcess.prototype.spawn;
        const groups = new Map();
        ChildProcess.prototype.spawn = function (options) {
          if (/taskkill/iu.test(options.file)) {
            const group = groups.get(Number(options.args[2]));
            console.error("taskkill " + group + " relay=" + options.args[2] + (group === "first" ? " ENOMEM" : ""));
            if (group === "first") throw new Error("spawn ENOMEM");
            // POSIX-only exit-observation fault: keep the relay shell as the stopped parent
            // of the second group. KILL still reaches that group, but waitpid cannot run yet.
            if (${holdReaper} && group === "second") {
              process.kill(Number(options.args[2]), "SIGSTOP");
              return launch.call(this, { ...options, file: "true", args: ["true"] });
            }
          }
          const result = launch.call(this, options);
          for (const name of ["first", "second", "last"]) {
            if (options.args.some(arg => arg.startsWith("/* " + name + " */"))) groups.set(this.pid, name);
          }
          return result;
        };`, 3, { stderr: true });
        held.worker.stderr!.on("data", (chunk) => { cleanupTrace += String(chunk); });
        return held.worker;
      }, 0, (line) => lines.push(line));
      const first = await started(t, host, "group", 90_000, { groupName: "first" });
      const second = await started(t, host, "group", 90_000, { groupName: "second" });
      const reaper = holdReaper ? await inDistro("ps", "-o", "ppid=", "-p", second.pid) : undefined;
      if (holdReaper) {
        assert.ok(reaper);
        t.after(async () => { await inDistro("kill", "-CONT", reaper!); });
      }
      const watchdogMs = windows ? 20_000 : 3_000;
      const last = await started(t, host, "group", deadlineExpired ? 1 : 90_000,
        { watchdogMs, groupName: "last" });
      const diagnostics = async () => JSON.stringify({ groups: await Promise.all(
        [first, second, last].map(async (group, i) => ({ name: ["first", "second", "last"][i], pid: group.pid,
          alive: await group.alive(), state: await inDistro("ps", "-o", "pid=,ppid=,pgid=,stat=", "-p", group.pid) ?? "gone or unavailable" }))),
        cleanupTrace });
      assert.deepEqual(await Promise.all([first.outcome, second.outcome, last.outcome]), ["worker_failed", "worker_failed", "worker_failed"]);
      const exited = once(held.worker, "exit");
      held.release(); // The shutdown message is waiting.
      await exited;
      if (reaper) {
        assert.match((await inDistro("ps", "-o", "stat=", "-p", second.pid)) ?? "", /^Z/u,
          await diagnostics());
      }
      if (reaper) assert.notEqual(await inDistro("kill", "-CONT", reaper), undefined);
      // A WSL KILL command completing proves signal delivery, not waitpid/reaping. The POSIX
      // stand-in can still expose the killed process through kill -0 after the worker exits.
      await Promise.all([second, last].map((group) =>
        eventually(async () => !await group.alive(), diagnostics)));
      assert.deepEqual([await second.alive(), await last.alive()], [false, false], await diagnostics());
      assert.equal(await first.alive(), true, await diagnostics());
      assert.equal(await host.shutdown(), false, "that is not called complete: " + await diagnostics());
      assert.match(cleanupTrace, /taskkill first relay=\d+ ENOMEM/u, await diagnostics());
      assert.match(lines.join("\n"), /unproven/u);
    });
  }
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
