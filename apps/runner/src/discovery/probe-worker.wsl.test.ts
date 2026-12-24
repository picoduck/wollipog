import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { createProbeWorker, DiscoveryProbeError, DiscoveryProbeHost } from "./probe-worker-client.js";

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
  lose(context: { host: DiscoveryProbeHost; gate: Int32Array; worker: Worker; outcome: Promise<string> }): Promise<void>;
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
] satisfies Case[] as Case[]) {
  test(`a WSL probe's process group is ended when ${name}`, { skip, timeout: 90_000 }, async (t) => {
    standInForWsl(t);
    const pidFile = `/tmp/wollipog-wsl-probe-${randomUUID()}.pid`;
    let gate!: Int32Array;
    let worker!: Worker;
    const host = new DiscoveryProbeHost((data) => {
      gate = data.launchGate;
      return worker = factory ? factory(gate) : createProbeWorker(data);
    }, undefined, () => {});
    // It ignores SIGTERM, so only the SIGKILL two seconds later can end it.
    const script = `process.on('SIGTERM', () => {}); require('fs').writeFileSync('${pidFile}', String(process.pid)); setInterval(() => {}, 1000)`;
    const outcome = host.run("pi-rpc", { launch: { command: nodeRuntime!, args: ["-e", script, "--"] },
      context: { kind: "wsl", distro }, timeoutMs }, { timeoutMs, owned: false })
      .then(({ report }) => report.outcome, (error: DiscoveryProbeError) => error.report.outcome);
    const pid = await eventually(() => inDistro("cat", pidFile), "the provider never started");
    const running = async () => await inDistro("kill", "-0", pid) !== undefined;
    try {
      assert.equal(await running(), true);
      await lose({ host, gate, worker, outcome });
      assert.equal(await outcome, expected);
      await eventually(async () => !await running(), "the provider outlived its lost worker");
    } finally {
      await inDistro("kill", "-KILL", pid);
      await inDistro("rm", "-f", pidFile);
    }
  });
}
