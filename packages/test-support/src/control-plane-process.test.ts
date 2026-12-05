import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  parseControlPlaneListeningPort,
  startControlPlaneProcess,
  stopControlPlaneProcess,
  waitForControlPlaneListeningPort,
} from "./control-plane-process.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

test("parseControlPlaneListeningPort accepts only post-settlement readiness logs with a valid bound port", () => {
  assert.equal(
    parseControlPlaneListeningPort(
      JSON.stringify({ level: 30, host: "127.0.0.1", port: 43123, msg: "control plane listening on http://127.0.0.1:43123" }),
    ),
    43123,
  );
  assert.equal(
    parseControlPlaneListeningPort(
      JSON.stringify({ level: 30, host: "::1", port: 51234, msg: "control plane listening on http://::1:51234" }),
    ),
    51234,
  );
  // Premature Fastify listen log before startup settlement must be ignored.
  assert.equal(
    parseControlPlaneListeningPort(
      JSON.stringify({ level: 30, port: 43123, msg: "Server listening at http://127.0.0.1:43123" }),
    ),
    null,
  );
  // Port 0 or missing structured port must be rejected.
  assert.equal(
    parseControlPlaneListeningPort(
      JSON.stringify({ level: 30, host: "127.0.0.1", port: 0, msg: "control plane listening on http://127.0.0.1:0" }),
    ),
    null,
  );
  assert.equal(
    parseControlPlaneListeningPort(
      JSON.stringify({ level: 30, msg: "control plane listening on http://127.0.0.1:43123" }),
    ),
    null,
  );
  assert.equal(parseControlPlaneListeningPort("non-json startup banner"), null);
  assert.equal(parseControlPlaneListeningPort("{broken json"), null);
});

test("waitForControlPlaneListeningPort reassembles chunked stdout lines and ignores unrelated noise", async (t) => {
  const script = [
    "process.stdout.write('warning noise\\n');",
    "process.stdout.write(JSON.stringify({ level: 30, msg: 'Server listening at http://127.0.0.1:44444' }) + '\\n');",
    "const ready = JSON.stringify({ level: 30, host: '127.0.0.1', port: 45678, msg: 'control plane listening on http://127.0.0.1:45678' }) + '\\n';",
    "process.stdout.write(ready.slice(0, 25));",
    "setTimeout(() => process.stdout.write(ready.slice(25)), 20);",
    "setTimeout(() => {}, 10_000);",
  ].join(" ");
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => stopControlPlaneProcess(child));

  const port = await waitForControlPlaneListeningPort(child, { verifyHealth: false, timeoutMs: 5_000 });
  assert.equal(port, 45678);
});

test("waitForControlPlaneListeningPort surfaces early exit diagnostics including stderr", async () => {
  const child = spawn(
    process.execPath,
    ["-e", "process.stderr.write('listen EADDRINUSE: address already in use 127.0.0.1:43959\\n'); process.exit(1);"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let logs = "";
  child.stdout?.on("data", (chunk) => { logs += String(chunk); });
  child.stderr?.on("data", (chunk) => { logs += String(chunk); });

  await assert.rejects(
    () => waitForControlPlaneListeningPort(child, { verifyHealth: false, timeoutMs: 5_000, getLogs: () => logs }),
    /control plane exited early \(1\)[\s\S]*EADDRINUSE/u,
  );
});

test("startControlPlaneProcess invokes onSpawn synchronously so teardown can stop an in-flight child", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-cp-spawn-hook-"));
  const entrypoint = join(dir, "never-ready.mjs");
  writeFileSync(entrypoint, "process.stdout.write('CHILD_ALIVE\\n'); setInterval(() => {}, 10_000);\n");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let spawned: ReturnType<typeof spawn> | undefined;
  let resolveAlive!: () => void;
  const childAlive = new Promise<void>((resolvePromise) => { resolveAlive = resolvePromise; });
  let stdout = "";
  const starting = startControlPlaneProcess({
    cwd: REPO_ROOT,
    entrypoint,
    verifyHealth: false,
    timeoutMs: 10_000,
    onSpawn: (child) => { spawned = child; },
    onStdout: (chunk) => {
      stdout += chunk;
      if (stdout.includes("CHILD_ALIVE\n")) resolveAlive();
    },
  });
  assert.ok(spawned, "onSpawn must fire synchronously before awaiting readiness");
  await Promise.race([childAlive, starting]);
  assert.equal(spawned.exitCode, null);
  assert.equal(spawned.signalCode, null);

  await stopControlPlaneProcess(spawned);
  await assert.rejects(() => starting, /control plane exited early/u);
  if (process.platform === "win32") {
    assert.ok(spawned.exitCode !== null || spawned.signalCode !== null);
  } else {
    assert.equal(spawned.signalCode, "SIGTERM");
  }
});

test("startControlPlaneProcess absorbs async spawn errors when onSpawn throws", async () => {
  const missingCwd = mkdtempSync(join(tmpdir(), "wollipog-cp-missing-cwd-"));
  rmdirSync(missingCwd);

  const startedAt = Date.now();
  await assert.rejects(
    () =>
      startControlPlaneProcess({
        cwd: missingCwd,
        verifyHealth: false,
        timeoutMs: 5_000,
        onSpawn: (child) => {
          assert.ok(child.pid, "expected spawned pid");
        },
      }),
    /expected spawned pid/u,
  );
  // Stop cleanup must not hang waiting on an unspawned child, and the async ENOENT event must
  // not crash the parent process on a subsequent tick.
  assert.ok(Date.now() - startedAt < 2_000, "failed spawn cleanup should return immediately");
  await delay(50);
});

test("stopControlPlaneProcess still escalates to SIGKILL if a non-exit child error fires during teardown", { skip: process.platform === "win32" }, async () => {
  const controller = new AbortController();
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('READY\\n'); setInterval(() => {}, 1000);"],
    { signal: controller.signal, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.on("error", () => {});
  try {
    await once(child.stdout!, "data");
    const stopping = stopControlPlaneProcess(child, 100);
    controller.abort();
    await stopping;
    assert.equal(child.signalCode, "SIGKILL");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
});
