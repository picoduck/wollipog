import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startControlPlaneProcess, type StartedControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { defaultLocalDeviceTokenPath, loadOrCreateLocalDeviceToken } from "./local-device-credential.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

test("control plane binds an OS-assigned ephemeral port when CONTROL_PLANE_PORT=0 and reports it across startup and routes", { timeout: 30_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-ephemeral-port-"));
  const database = join(temp, "control-plane.db");
  const ownerToken = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(database));

  // Deterministically occupy a loopback port to simulate another process winning the reserve-close
  // race window before the control-plane child binds.
  const blocker = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", resolvePromise);
  });
  const blockerAddress = blocker.address();
  assert.ok(blockerAddress && typeof blockerAddress === "object");
  const occupiedPort = blockerAddress.port;
  let cp: StartedControlPlaneProcess | undefined;
  t.after(async () => {
    await cp?.stop();
    await new Promise<void>((resolvePromise) => blocker.close(() => resolvePromise()));
    rmSync(temp, { recursive: true, force: true });
  });

  // Explicit CONTROL_PLANE_PORT pointing at an occupied port must still fail closed with EADDRINUSE.
  let occupiedLogs = "";
  const explicit = spawn(process.execPath, ["--import", "tsx", "apps/control-plane/src/index.ts"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CONTROL_PLANE_HOST: "127.0.0.1",
      CONTROL_PLANE_PORT: String(occupiedPort),
      CONTROL_PLANE_DB: join(temp, "occupied.db"),
      CONTROL_PLANE_USAGE_PRICING_URL: "off",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  explicit.stdout?.on("data", (chunk) => { occupiedLogs += String(chunk); });
  explicit.stderr?.on("data", (chunk) => { occupiedLogs += String(chunk); });
  const explicitExit = await new Promise<number | null>((resolvePromise, reject) => {
    explicit.once("error", reject);
    explicit.once("close", resolvePromise);
  });
  assert.notEqual(explicitExit, 0, occupiedLogs);
  assert.match(occupiedLogs, /EADDRINUSE/u);

  // Ephemeral startup (CONTROL_PLANE_PORT=0) never depends on a pre-reserved port, even when an
  // ambient CONTROL_PLANE_PORT in the environment points at the occupied port.
  cp = await startControlPlaneProcess({
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CONTROL_PLANE_PORT: String(occupiedPort),
      CONTROL_PLANE_DB: database,
      CONTROL_PLANE_USAGE_PRICING_URL: "off",
    },
    timeoutMs: 12_000,
  });

  assert.ok(cp.port > 0 && cp.port <= 65_535);
  assert.notEqual(cp.port, occupiedPort);

  const authHeaders = { authorization: `Bearer ${ownerToken}` };
  const onboardingResponse = await fetch(`${cp.origin}/api/onboarding`, { headers: authHeaders });
  assert.equal(onboardingResponse.status, 200);
  const onboarding = await onboardingResponse.json() as { port: number; runnerWsUrl: string };
  assert.equal(onboarding.port, cp.port);
  assert.equal(onboarding.runnerWsUrl, `ws://127.0.0.1:${cp.port}/runner`);

  const hostStatusResponse = await fetch(`${cp.origin}/api/admin/status`, { headers: authHeaders });
  assert.equal(hostStatusResponse.status, 200);
  const hostStatus = await hostStatusResponse.json() as { bind: { port: number } };
  assert.equal(hostStatus.bind.port, cp.port);

  const deviceResponse = await fetch(`${cp.origin}/api/devices`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({ name: "Ephemeral Port Test Device" }),
  });
  assert.equal(deviceResponse.status, 201);
  const device = await deviceResponse.json() as { pairing: { port: number } };
  assert.equal(device.pairing.port, cp.port);
});

test("control plane rejects malformed CONTROL_PLANE_PORT values before opening its database", { timeout: 30_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-invalid-port-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  for (const invalidPort of ["", "not-a-port", "-1", "70000"]) {
    let stderr = "";
    const dbPath = join(temp, `invalid-${invalidPort || "empty"}.db`);
    const child = spawn(process.execPath, ["--import", "tsx", "apps/control-plane/src/index.ts"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CONTROL_PLANE_HOST: "127.0.0.1",
        CONTROL_PLANE_PORT: invalidPort,
        CONTROL_PLANE_DB: dbPath,
        CONTROL_PLANE_USAGE_PRICING_URL: "off",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    const exitCode = await new Promise<number | null>((resolvePromise, reject) => {
      child.once("error", reject);
      child.once("close", resolvePromise);
    });
    assert.notEqual(exitCode, 0, `expected failure for CONTROL_PLANE_PORT=${JSON.stringify(invalidPort)}`);
    assert.match(stderr, /invalid CONTROL_PLANE_PORT/u);
    assert.equal(existsSync(dbPath), false, `database should not be created for CONTROL_PLANE_PORT=${JSON.stringify(invalidPort)}`);
  }
});
