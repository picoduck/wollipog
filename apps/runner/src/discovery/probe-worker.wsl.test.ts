import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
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

for (const [name, lose] of [
  ["a launch is stuck at shutdown", async (host: DiscoveryProbeHost, gate: Int32Array) => {
    Atomics.or(gate, 0, 1); // Another probe's launch is in progress and never ends.
    assert.equal(await host.shutdown(), false, "ending a lost probe is cleanup, not proof");
  }],
  ["the worker dies", async (_host: DiscoveryProbeHost, _gate: Int32Array, worker: Worker) => { await worker.terminate(); }],
] as const) {
  test(`a WSL probe's process group is ended when ${name}`, { skip, timeout: 90_000 }, async (t) => {
    standInForWsl(t);
    const pidFile = `/tmp/wollipog-wsl-probe-${randomUUID()}.pid`;
    let gate!: Int32Array;
    let worker!: Worker;
    const host = new DiscoveryProbeHost((data) => { gate = data.launchGate; return worker = createProbeWorker(data); }, undefined, () => {});
    const script = `require('fs').writeFileSync('${pidFile}', String(process.pid)); setInterval(() => {}, 1000)`;
    const outcome = host.run("pi-rpc", { launch: { command: nodeRuntime!, args: ["-e", script, "--"] },
      context: { kind: "wsl", distro }, timeoutMs: 60_000 }, { timeoutMs: 60_000, owned: false })
      .then(({ report }) => report.outcome, (error: DiscoveryProbeError) => error.report.outcome);
    const pid = await eventually(() => inDistro("cat", pidFile), "the provider never started");
    const running = async () => await inDistro("kill", "-0", pid) !== undefined;
    try {
      assert.equal(await running(), true);
      await lose(host, gate, worker);
      assert.equal(await outcome, "worker_failed");
      await eventually(async () => !await running(), "the provider outlived its lost worker");
    } finally {
      await inDistro("kill", "-KILL", pid);
      await inDistro("rm", "-f", pidFile);
    }
  });
}
