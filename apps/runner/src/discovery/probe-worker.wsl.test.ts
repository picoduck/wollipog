import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { readPosixProcessNow } from "../posix-process-tree.js";
import { spawnAgent } from "../spawn.js";
import { ProbeLaunches } from "./probe-launches.js";
import { createProbeWorker, DiscoveryProbeError, DiscoveryProbeHost, type ProbeWorkerReply } from "./probe-worker-client.js";

// Platform Isolation runs this against a real distribution. On POSIX, two scripts stand in for the
// Windows programs, so the same cleanup is exercised with real processes on every platform.
const windows = process.platform === "win32";
const distro = process.env.WOLLIPOG_TEST_WSL_DISTRO ?? "fixture";
const nodeRuntime = windows ? process.env.WOLLIPOG_TEST_WSL_NODE : process.execPath;
const skip = !nodeRuntime && "needs WOLLIPOG_TEST_WSL_DISTRO and WOLLIPOG_TEST_WSL_NODE";

/** Returns a file that, while it exists, makes the stand-in refuse to send SIGKILL. */
function standInForWsl(t: TestContext): string | undefined {
  if (windows) return undefined;
  const directory = mkdtempSync(join(tmpdir(), "wollipog-fake-wsl-"));
  const broken = join(directory, "broken");
  // A real distribution inherits no Windows environment, so this must not pass on any marker.
  writeFileSync(join(directory, "wsl.exe"), `#!/bin/sh
while [ "$1" != "--exec" ]; do shift; done; shift
if [ "$2" = "-KILL" ] && [ -e "${broken}" ]; then echo "$2" >> "${broken}.refused"; exit 1; fi
exec env -i PATH="$PATH" "$@"
`, { mode: 0o755 });
  writeFileSync(join(directory, "taskkill"), '#!/bin/sh\nkill -KILL "$2"\n', { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${directory}${delimiter}${path}`;
  t.after(() => {
    process.env.PATH = path;
    rmSync(directory, { recursive: true, force: true });
  });
  return broken;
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

/** The real worker, but stuck for good as soon as it has created the relay process. */
function workerStuckAfterCreation(launchGate: Int32Array): Worker {
  const entry = fileURLToPath(new URL("./probe-worker.ts", import.meta.url));
  return new Worker(`
    const { ChildProcess } = require("node:child_process");
    const { spawn } = ChildProcess.prototype;
    ChildProcess.prototype.spawn = function (options) {
      spawn.call(this, options);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    require(${JSON.stringify(createRequire(import.meta.url).resolve("tsx/cjs"))});
    require(${JSON.stringify(entry)});`, { eval: true, execArgv: [], env: SHARE_ENV, workerData: { launchGate } });
}

interface Case {
  name: string;
  factory?: (launchGate: Int32Array) => Worker;
  /** The probe gives up on its provider after this long. */
  timeoutMs?: number;
  /** What the probe itself reports. */
  outcome?: string;
  lose(context: { host: DiscoveryProbeHost; gate: Int32Array; worker: Worker; relay: number; outcome: Promise<string> }): Promise<void>;
}
const stuckShutdown: Case["lose"] = async ({ host }) => {
  assert.equal(await host.shutdown(), false, "ending a lost probe is cleanup, not proof");
};

for (const { name, factory, timeoutMs = 60_000, outcome: expected = "worker_failed", lose } of [
  { name: "the worker dies", lose: async ({ worker }) => { await worker.terminate(); } },
  { name: "another launch is stuck at shutdown", lose: async (context) => {
    Atomics.or(context.gate, 0, 1); // Another probe's launch is in progress and never ends.
    await stuckShutdown(context);
  } },
  { name: "its own launch is stuck at shutdown", factory: workerStuckAfterCreation, lose: stuckShutdown },
  { name: "the worker dies after answering but before the kill", timeoutMs: windows ? 15_000 : 3_000, outcome: "timed_out",
    lose: async ({ worker, outcome }) => { await outcome; await worker.terminate(); } },
  { name: "only its relay has exited", outcome: "protocol_failed", lose: async ({ relay }) => { process.kill(relay, "SIGKILL"); } },
  { name: "its relay has exited and then the worker dies", outcome: "protocol_failed",
    lose: async ({ worker, relay, outcome }) => { process.kill(relay, "SIGKILL"); await outcome; await worker.terminate(); } },
] satisfies Case[] as Case[]) {
  test(`a WSL probe's process group is ended when ${name}`, { skip, timeout: 90_000 }, async (t) => {
    standInForWsl(t);
    const pidFile = `/tmp/wollipog-wsl-probe-${randomUUID()}.pid`;
    let gate!: Int32Array;
    let worker!: Worker;
    let relay!: number;
    const host = new DiscoveryProbeHost((data) => {
      gate = data.launchGate;
      worker = factory ? factory(gate) : createProbeWorker(data);
      worker.on("message", (message: ProbeWorkerReply) => { if (message.kind === "launched") relay = message.pid; });
      return worker;
    }, undefined, () => {});
    // It ignores SIGTERM, so only the SIGKILL two seconds later can end it. It holds none of the relay's
    // pipes, so on Linux too they close when the relay exits.
    const script = `for (const fd of [0, 1, 2]) require('fs').closeSync(fd); process.on('SIGTERM', () => {}); require('fs').writeFileSync('${pidFile}', String(process.pid)); setInterval(() => {}, 1000)`;
    const outcome = host.run("pi-rpc", { launch: { command: nodeRuntime!, args: ["-e", script, "--"] },
      context: { kind: "wsl", distro }, timeoutMs }, { timeoutMs, owned: false })
      .then(({ report }) => report.outcome, (error: DiscoveryProbeError) => error.report.outcome);
    const pid = await eventually(() => inDistro("cat", pidFile), "the provider never started");
    const running = async () => await inDistro("kill", "-0", pid) !== undefined;
    try {
      assert.equal(await running(), true);
      await lose({ host, gate, worker, relay, outcome });
      assert.equal(await outcome, expected);
      await eventually(async () => !await running(), "the provider outlived its lost worker");
    } finally {
      await inDistro("kill", "-KILL", pid);
      await inDistro("rm", "-f", pidFile);
    }
  });
}

test("a WSL launch whose relay is known to have exited still gets its one attempt", { skip, timeout: 60_000 }, async (t) => {
  standInForWsl(t);
  const pidFile = `/tmp/wollipog-wsl-probe-${randomUUID()}.pid`;
  const from = Date.now();
  const relay = spawnAgent({ command: "sh", args: ["-c", `exec <&- >&- 2>&-; trap "" TERM; echo $$ > ${pidFile}; while :; do sleep 1; done`],
    cwd: "/", context: { kind: "wsl", distro } });
  const to = Date.now();
  relay.stdin.on("error", () => {});
  const pid = await eventually(() => inDistro("cat", pidFile), "the group never started");
  try {
    const launches = new ProbeLaunches();
    launches.expect(1, randomUUID(), relay.wslReap);
    launches.receive({ kind: "launched", id: 1, pid: relay.pid!, from, to, identity: readPosixProcessNow(relay.pid!) });
    const exited = once(relay, "exit");
    process.kill(relay.pid!, "SIGKILL");
    await exited;
    launches.receive({ kind: "exited", id: 1 });
    assert.equal(launches.size, 1, "the exit of its root does not make a launch over");
    assert.notEqual(await inDistro("kill", "-0", pid), undefined);
    assert.equal(await launches.end(), true);
    assert.equal(launches.size, 0);
    await eventually(async () => await inDistro("kill", "-0", pid) === undefined, "its group was left running");
  } finally {
    await inDistro("kill", "-KILL", pid);
    await inDistro("rm", "-f", pidFile);
  }
});

// Its number can belong to another group by then. Only a stand-in can be made to fail. Not a skipped
// test: Platform Isolation allows none here.
if (!windows) for (const [first, next] of [
  ["worker", "the worker is lost"], ["worker", "the runner stops"], ["main thread", "it tries again"],
] as const) {
  test(`a WSL probe's process group that the ${first} could not end is not signalled when ${next}, and stays owned`, { timeout: 60_000 }, async (t) => {
    const broken = standInForWsl(t)!;
    writeFileSync(broken, "");
    const pidFile = `/tmp/wollipog-wsl-probe-${randomUUID()}.pid`;
    let worker!: Worker;
    const lines: string[] = [];
    const host = new DiscoveryProbeHost((data) => worker = createProbeWorker(data), undefined, (line) => lines.push(line), [500]);
    const script = `process.on('SIGTERM', () => {}); require('fs').writeFileSync('${pidFile}', String(process.pid)); setInterval(() => {}, 1000)`;
    const timeoutMs = first === "worker" ? 2_000 : 30_000;
    const outcome = host.run("pi-rpc", { launch: { command: nodeRuntime!, args: ["-e", script, "--"] },
      context: { kind: "wsl", distro }, timeoutMs }, { timeoutMs, owned: false })
      .then(({ report }) => report.outcome, (error: DiscoveryProbeError) => error.report.outcome);
    const pid = await eventually(() => inDistro("cat", pidFile), "the provider never started");
    try {
      if (first === "worker") {
        assert.equal(await outcome, "timed_out");
        await eventually(async () => existsSync(`${broken}.refused`), "the worker never tried to end the group");
        await delay(2_000); // It has reported that it could not.
      }
      if (next !== "the runner stops") {
        await worker.terminate();
        await outcome;
        await eventually(async () => lines.some((line) => line.includes("cleanup_unproven")), "the last attempt was not reported");
      }
      assert.equal(await host.shutdown(), false, "not proven gone");
      assert.equal(readFileSync(`${broken}.refused`, "utf8"), "-KILL\n", "signalled once");
    } finally {
      rmSync(broken, { force: true });
      await inDistro("kill", "-KILL", pid);
      await inDistro("rm", "-f", pidFile);
    }
  });
}

// At its deadline a command loses its relay, and only that. Losing the worker must not do less.
// Only on Windows: the stand-in is no separate relay.
if (windows) test("a WSL command's relay is ended when the worker dies", { skip, timeout: 90_000 }, async () => {
  const pidFile = `/tmp/wollipog-wsl-probe-${randomUUID()}.pid`;
  let worker!: Worker;
  let relay: number | undefined;
  const host = new DiscoveryProbeHost((data) => {
    worker = createProbeWorker(data);
    worker.on("message", (message: ProbeWorkerReply) => { if (message.kind === "launched") relay = message.pid; });
    return worker;
  }, undefined, () => {});
  const lost = assert.rejects(host.run("exec", { command: "wsl.exe", tracked: false, args: ["-d", distro, "--exec", nodeRuntime!, "-e",
    `require('fs').writeFileSync('${pidFile}', String(process.pid)); setInterval(() => {}, 1000)`],
  options: { timeoutMs: 60_000, maxBuffer: 1_024, env: { ...process.env } } }, { timeoutMs: 60_000, owned: false }),
  (error) => error instanceof DiscoveryProbeError && error.report.outcome === "worker_failed");
  const pid = await eventually(() => inDistro("cat", pidFile), "the command never started");
  assert.ok(relay, "the worker reported the relay");
  const running = () => { try { return process.kill(relay!, 0); } catch { return false; } };
  try {
    assert.equal(running(), true);
    await worker.terminate();
    await lost;
    await eventually(async () => !running(), "the relay outlived its lost worker");
  } finally {
    await inDistro("kill", "-KILL", pid);
    await inDistro("rm", "-f", pidFile);
  }
});
