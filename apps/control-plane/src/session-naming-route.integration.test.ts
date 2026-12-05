/** Production-process coverage for session-naming route classification through the real auth gate. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startControlPlaneProcess, type StartedControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { hashToken } from "./auth.js";
import { ControlPlaneDb } from "./db.js";
import { defaultLocalDeviceTokenPath, loadOrCreateLocalDeviceToken } from "./local-device-credential.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const MEMBER_TOKEN = "session-naming-integration-member-token";
const FOREIGN_ADMIN_TOKEN = "session-naming-integration-foreign-admin-token";
const FOREIGN_ORGANIZATION_ID = "org_session_naming_integration_other";

function api(base: string, token: string, method: string): Promise<Response> {
  return fetch(`${base}/api/session-naming`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(method === "PUT" ? { "content-type": "application/json" } : {}),
    },
    ...(method === "PUT" ? { body: JSON.stringify({ mode: "prompt_text_only" }) } : {}),
  });
}

test("the real auth gate admits organization members and non-personal administrators", { timeout: 30_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-session-naming-route-"));
  const databasePath = join(temp, "control-plane.db");
  loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));

  const seed = ControlPlaneDb.open(databasePath);
  const identity = seed.localIdentityContext();
  seed.createIdentityMember({
    userId: "usr_session_naming_member",
    displayName: "Session Naming Member",
    organizationId: identity.organizationId,
    role: "operator",
    now: 1,
  });
  seed.createDevice({
    id: "dev_session_naming_member",
    name: "Session Naming Member Device",
    tokenHash: hashToken(MEMBER_TOKEN),
    userId: "usr_session_naming_member",
    organizationId: identity.organizationId,
    now: 2,
  });
  seed.close();

  const raw = new DatabaseSync(databasePath);
  raw.prepare(
    "INSERT INTO identity_organizations (organization_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
  ).run(FOREIGN_ORGANIZATION_ID, "Session Naming Integration Other Org", 3, 3);
  raw.close();

  const reseed = ControlPlaneDb.open(databasePath);
  reseed.createIdentityMember({
    userId: "usr_session_naming_foreign_admin",
    displayName: "Foreign Session Naming Admin",
    organizationId: FOREIGN_ORGANIZATION_ID,
    role: "admin",
    now: 4,
  });
  reseed.createDevice({
    id: "dev_session_naming_foreign_admin",
    name: "Foreign Session Naming Admin Device",
    tokenHash: hashToken(FOREIGN_ADMIN_TOKEN),
    userId: "usr_session_naming_foreign_admin",
    organizationId: FOREIGN_ORGANIZATION_ID,
    now: 5,
  });
  reseed.close();

  let cp: StartedControlPlaneProcess | undefined;
  t.after(async () => {
    await cp?.stop();
    rmSync(temp, { recursive: true, force: true });
  });
  cp = await startControlPlaneProcess({
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NO_COLOR: undefined,
      CONTROL_PLANE_DB: databasePath,
      WOLLIPOG_TITLE_MODEL_URL: "",
      WOLLIPOG_TITLE_MODEL: "",
      WOLLIPOG_TITLE_MODEL_API_KEY: "",
    },
    timeoutMs: 20_000,
  });

  const base = cp.origin;

  const memberRead = await api(base, MEMBER_TOKEN, "GET");
  assert.equal(memberRead.status, 200, "an ordinary organization member can read the settings");
  assert.equal((await memberRead.json() as { canManage: boolean }).canManage, false);
  assert.equal((await api(base, MEMBER_TOKEN, "PUT")).status, 403, "an ordinary member cannot update the setting");

  const foreignRead = await api(base, FOREIGN_ADMIN_TOKEN, "GET");
  assert.equal(foreignRead.status, 200, "a non-personal-organization admin can read its setting");
  assert.equal((await foreignRead.json() as { canManage: boolean }).canManage, true);
  const foreignWrite = await api(base, FOREIGN_ADMIN_TOKEN, "PUT");
  assert.equal(foreignWrite.status, 200, "a non-personal-organization admin can update its setting");
  assert.equal((await foreignWrite.json() as { source: string }).source, "organization");

  const memberCustom = await fetch(`${base}/api/session-naming/custom-model`, {
    method: "PUT",
    headers: { authorization: `Bearer ${MEMBER_TOKEN}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(memberCustom.status, 403, "an ordinary member cannot provision a runner-local key");
  const foreignCustom = await fetch(`${base}/api/session-naming/custom-model`, {
    method: "PUT",
    headers: { authorization: `Bearer ${FOREIGN_ADMIN_TOKEN}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(foreignCustom.status, 400, "a non-personal-organization admin reaches the scoped custom-model route");
});
