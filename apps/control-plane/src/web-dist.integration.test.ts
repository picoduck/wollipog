import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { HostAdminDoctorView } from "@wollipog/protocol";
import { startControlPlaneProcess, type StartedControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { defaultLocalDeviceTokenPath, loadOrCreateLocalDeviceToken } from "./local-device-credential.js";

/** Neither `<cwd>/apps/web/dist` nor `<cwd>/../web/dist` exists from here, so a developer's local
 * web build cannot satisfy the lookup. */
const SOURCE_DIR = fileURLToPath(new URL(".", import.meta.url));

/** The message must work for a release install: a source build may be mentioned, never required. */
function assertReleaseRemedy(message: string | undefined, where: string): void {
  assert.ok(message, `${where} must explain the missing bundle`);
  assert.match(message, /\bWOLLIPOG_WEB_DIST\b/u, `${where} names the variable`);
  assert.match(message, /index\.html/u, `${where} says which directory the variable takes`);
  assert.match(message, /wollipog-web\.tar\.gz/u, `${where} offers the release bundle, not only a source build`);
}

test("a control plane without a usable bundle explains WOLLIPOG_WEB_DIST, and following it serves the dashboard", { timeout: 60_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-web-dist-"));
  const database = join(temp, "control-plane.db");
  const owner = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(database));
  // The release archive's layout: one top-level `web/` directory. It lives in this package's ignored
  // node_modules because Windows has no relative path to a temporary directory on another drive.
  const extracted = mkdtempSync(join(SOURCE_DIR, "..", "node_modules", ".web-dist-test-"));
  mkdirSync(join(extracted, "web"), { recursive: true });
  writeFileSync(join(extracted, "web", "index.html"), "<!doctype html><html><head></head><body>dashboard</body></html>");

  let cp: StartedControlPlaneProcess | undefined;
  t.after(async () => {
    await cp?.stop();
    rmSync(temp, { recursive: true, force: true });
    rmSync(extracted, { recursive: true, force: true });
  });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(WOLLIPOG_|MAM_|CONTROL_PLANE_|RUNNER_)/u.test(key)) delete env[key];
  const launch = (webDist: string) => startControlPlaneProcess({
    cwd: SOURCE_DIR,
    entrypoint: "index.ts",
    env: { ...env, CONTROL_PLANE_DB: database, CONTROL_PLANE_USAGE_PRICING_URL: "off", WOLLIPOG_WEB_DIST: webDist },
  });

  // An easy slip: the directory the archive was extracted into, not the `web/` directory inside it.
  cp = await launch(extracted);
  const logged = cp.logs().split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => (JSON.parse(line) as { msg?: string }).msg)
    .find((msg) => msg?.includes("serving the API only"));
  assertReleaseRemedy(logged, "the startup log");

  const root = await fetch(`${cp.origin}/`);
  assert.equal(root.status, 404);
  assertReleaseRemedy((await root.json() as { error?: string }).error, "GET /");

  const doctor = await (await fetch(`${cp.origin}/api/admin/doctor`, {
    headers: { authorization: `Bearer ${owner}` },
  })).json() as HostAdminDoctorView;
  const bundle = doctor.checks.find((check) => check.id === "dashboard-bundle");
  assert.equal(bundle?.status, "warn");
  assertReleaseRemedy(bundle?.remedy, "the doctor remedy");
  await cp.stop();

  // Relative on purpose: the static server refuses a relative root, which used to stop startup.
  const override = relative(SOURCE_DIR, join(extracted, "web"));
  assert.equal(isAbsolute(override), false);
  cp = await launch(override);
  const served = await fetch(`${cp.origin}/`);
  assert.equal(served.status, 200);
  assert.match(await served.text(), /dashboard/u);
  assert.doesNotMatch(cp.logs(), /serving the API only/u);
});
