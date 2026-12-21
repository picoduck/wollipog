import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { SERVER_NAME_MAX_LENGTH } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import type { HumanPrincipal } from "./identity.js";
import {
  MANIFEST_CONTENT_TYPE, MANIFEST_FILE, registerServerNameRoutes, registerWebAppManifestRoute, webAppManifest,
} from "./server-name-route.js";
import { REVALIDATED_CACHE_CONTROL, registerWebAppStatic } from "./web-static.js";

/** The manifest the web build ships, so the test sees every field a real install reads. */
const BUILT = readFileSync(new URL("../../web/public/manifest.webmanifest", import.meta.url), "utf8");

function human(db: ControlPlaneDb, role: HumanPrincipal["role"]): HumanPrincipal {
  const local = db.localIdentityContext();
  return { kind: "human", actorId: local.userId, userId: local.userId, userName: local.userName,
    organizationId: local.organizationId, organizationName: local.organizationName, role, deviceId: "d", localBootstrap: false };
}

function servingApp(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = mkdtempSync(join(tmpdir(), "wollipog-server-name-"));
  writeFileSync(join(root, MANIFEST_FILE), BUILT);
  const db = ControlPlaneDb.open(":memory:");
  let principal: HumanPrincipal | null = human(db, "owner");
  const app = Fastify();
  // The real static registration, so the explicit route is proven to win over its wildcard.
  registerWebAppStatic(app, root);
  registerWebAppManifestRoute(app, root, db);
  registerServerNameRoutes(app, db, () => principal);
  t.after(async () => { await app.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  return { app, db, root, as: (next: HumanPrincipal | null) => { principal = next; } };
}

test("an unnamed server serves the built manifest unchanged, revalidated like other stable files (#5404)", async (t) => {
  const { app } = servingApp(t);
  const response = await app.inject({ method: "GET", url: "/manifest.webmanifest" });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body, BUILT);
  assert.ok((response.headers["content-type"] as string).startsWith(MANIFEST_CONTENT_TYPE));
  assert.equal(response.headers["cache-control"], REVALIDATED_CACHE_CONTROL);
  assert.equal(response.headers["content-encoding"], undefined);
  const etag = response.headers.etag as string;
  assert.match(etag, /^W\/"/);
  const again = await app.inject({ method: "GET", url: "/manifest.webmanifest", headers: { "if-none-match": etag } });
  assert.equal(again.statusCode, 304);
  assert.equal(again.body, "");
});

test("an admin's name renames only name and short_name, and clearing it restores the built file", async (t) => {
  const { app, db } = servingApp(t);
  const before = (await app.inject({ method: "GET", url: "/manifest.webmanifest" })).headers.etag;

  const put = await app.inject({ method: "PUT", url: "/api/server-name", payload: { serverName: "  Studio  " } });
  assert.equal(put.statusCode, 200);
  assert.deepEqual(put.json(), { serverName: "Studio", canConfigure: true });
  assert.equal(db.serverName(), "Studio");

  const named = await app.inject({ method: "GET", url: "/manifest.webmanifest", headers: { "if-none-match": before as string } });
  assert.equal(named.statusCode, 200, "a renamed server is not answered from the old validator");
  const manifest = named.json() as Record<string, unknown>;
  assert.equal(manifest.short_name, "Studio");
  assert.equal(manifest.name, "Wollipog — Studio");
  const { name: _name, short_name: _short, ...rest } = manifest;
  const { name: _builtName, short_name: _builtShort, ...builtRest } = JSON.parse(BUILT) as Record<string, unknown>;
  assert.deepEqual(rest, builtRest, "id, start_url, scope, display, colours and icons are untouched");

  const cleared = await app.inject({ method: "PUT", url: "/api/server-name", payload: { serverName: null } });
  assert.deepEqual(cleared.json(), { serverName: null, canConfigure: true });
  assert.equal((await app.inject({ method: "GET", url: "/manifest.webmanifest" })).body, BUILT);
});

test("anyone signed in reads the name; only an owner or admin changes it; nobody else reads it", async (t) => {
  const { app, db, as } = servingApp(t);
  db.setServerName("Build-02");
  for (const role of ["owner", "admin"] as const) {
    as(human(db, role));
    assert.deepEqual((await app.inject({ method: "GET", url: "/api/server-name" })).json(), { serverName: "Build-02", canConfigure: true });
  }
  for (const role of ["operator", "viewer"] as const) {
    as(human(db, role));
    const read = await app.inject({ method: "GET", url: "/api/server-name" });
    assert.deepEqual(read.json(), { serverName: "Build-02", canConfigure: false });
    assert.match(read.headers["cache-control"] as string, /private, no-store/);
    const write = await app.inject({ method: "PUT", url: "/api/server-name", payload: { serverName: "Mine" } });
    assert.equal(write.statusCode, 403);
    assert.equal((await app.inject({ method: "PUT", url: "/api/server-name", payload: { serverName: null } })).statusCode, 403);
  }
  as(null);
  assert.equal((await app.inject({ method: "GET", url: "/api/server-name" })).statusCode, 403);
  assert.equal((await app.inject({ method: "PUT", url: "/api/server-name", payload: { serverName: "X" } })).statusCode, 403);
  assert.equal(db.serverName(), "Build-02");
  // The manifest itself stays public: browsers fetch it without credentials.
  assert.equal((await app.inject({ method: "GET", url: "/manifest.webmanifest" })).json().short_name, "Build-02");
});

test("empty, overlong and control-character names are refused with a sentence, and nothing changes", async (t) => {
  const { app, db } = servingApp(t);
  db.setServerName("Studio");
  const refused: unknown[] = [
    { serverName: "" }, { serverName: "   " }, { serverName: "x".repeat(SERVER_NAME_MAX_LENGTH + 1) },
    { serverName: "two\nlines" }, { serverName: "tab\there" }, { serverName: "‮oiduts" }, { serverName: "a⁦b" },
    { serverName: 7 }, { serverName: "Studio", extra: true }, {}, [], null,
  ];
  for (const payload of refused) {
    const response = await app.inject({ method: "PUT", url: "/api/server-name", payload: payload as object });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.ok((response.json() as { error: string }).error.length > 0);
  }
  assert.equal(db.serverName(), "Studio");
  // The limit counts characters, not UTF-16 units: thirty emoji fit.
  const emoji = "🦆".repeat(SERVER_NAME_MAX_LENGTH);
  assert.equal((await app.inject({ method: "PUT", url: "/api/server-name", payload: { serverName: emoji } })).statusCode, 200);
  assert.equal(db.serverName(), emoji);
});

test("the name survives a restart, and a broken built manifest is served as built", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-server-name-db-"));
  try {
    const path = join(root, "db.sqlite");
    let db = ControlPlaneDb.open(path);
    assert.equal(db.serverName(), null);
    db.setServerName("Studio"); db.close();
    db = ControlPlaneDb.open(path);
    assert.equal(db.serverName(), "Studio");
    db.setServerName(null);
    assert.equal(db.serverName(), null);
    db.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
  assert.equal(webAppManifest("not json", "Studio"), "not json");
  assert.equal(webAppManifest("[]", "Studio"), "[]");
});
