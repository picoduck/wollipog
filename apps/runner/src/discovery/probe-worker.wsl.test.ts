import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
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
  return { outcome, alive: async () => await inDistro("kill", "-0", pid) !== undefined };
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
