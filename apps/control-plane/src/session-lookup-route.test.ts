import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import type { RunnerMetadata } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import type { HumanPrincipal } from "./identity.js";
import { registerSessionLookupRoute } from "./session-lookup-route.js";

const runner: RunnerMetadata = {
  runnerId: "lookup-runner",
  hostname: "host",
  os: "linux",
  version: "1",
  agents: [],
  workspaces: [{ id: "lookup-workspace", name: "Workspace", path: "/repo" }],
};

test("a session another person owns answers exactly as one that does not exist (#4240)", async (t) => {
  const db = ControlPlaneDb.open(":memory:");
  db.registerRunner(runner, 1, 55);
  const identity = db.localIdentityContext();
  const member = (userId: string): HumanPrincipal => {
    db.createIdentityMember({ userId, displayName: userId, organizationId: identity.organizationId, role: "operator", now: 1 });
    return {
      kind: "human", actorId: userId, userId, userName: userId, organizationId: identity.organizationId,
      organizationName: identity.organizationName, role: "operator", deviceId: null, localBootstrap: false,
    };
  };
  const principals: Record<string, HumanPrincipal> = { holder: member("holder"), other: member("other") };
  const hidden = "s_b6a07e5f41c9";
  db.createSession({
    id: hidden,
    runnerId: runner.runnerId,
    agentId: null,
    workspaceId: runner.workspaces[0]!.id,
    title: "Private work",
    useWorktree: false,
    driver: "acp",
    config: {},
    scope: { organizationId: identity.organizationId, owner: { kind: "user", userId: "holder" } },
    now: 2,
  });
  db.setSessionArchived(hidden, true, 3);
  const app = Fastify();
  registerSessionLookupRoute(app, { db, requestPrincipal: (req) => principals[String(req.headers["x-as"])] ?? null });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const read = async (as: string, id: string) => {
    const { statusCode, body, headers } = await app.inject({
      method: "GET", url: `/api/sessions/lookup/by-id?id=${id}`, headers: { "x-as": as },
    });
    return { statusCode, body, type: headers["content-type"], length: headers["content-length"] };
  };

  const found = await read("holder", hidden);
  assert.equal(found.statusCode, 200);
  assert.equal(JSON.parse(found.body).session.title, "Private work", "its owner reads the archived session");
  const notVisible = await read("other", hidden);
  assert.deepEqual(notVisible, await read("other", "s_ffffffffffff"), "same status, body and headers");
  assert.equal(notVisible.statusCode, 404);
  // The palette tells this answer from that of a server without the route by this exact body.
  assert.deepEqual(JSON.parse(notVisible.body), { error: "session not found" });
});

test("session lookup validates ids and fails closed outside the authorized scope", async (t) => {
  const db = ControlPlaneDb.open(":memory:");
  db.registerRunner(runner, 1, 55);
  db.createSession({
    id: "archived/session",
    runnerId: runner.runnerId,
    agentId: null,
    workspaceId: runner.workspaces[0]!.id,
    title: "Archived session",
    useWorktree: false,
    driver: "acp",
    config: {},
    now: 2,
  });
  db.setSessionArchived("archived/session", true, 3);

  const identity = db.localIdentityContext();
  const owner: HumanPrincipal = { kind: "human", actorId: identity.userId, ...identity };
  const foreign: HumanPrincipal = {
    ...owner,
    actorId: "foreign-user",
    userId: "foreign-user",
    organizationId: "foreign-org",
    organizationName: "Foreign",
    localBootstrap: false,
  };
  const app = Fastify();
  let overlays=0;
  registerSessionLookupRoute(app, {
    db,
    withQueue: (session) => {
      overlays++;
      return { ...session,activeTurnId: "live-turn",queueHeld: true,queued: [{ id: "queued",text: "Live Prompt" }] };
    },
    requestPrincipal: (req) => req.headers.authorization === "Bearer owner"
      ? owner
      : req.headers.authorization === "Bearer foreign" ? foreign : null,
  });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });

  for (const id of ["", "   ", "x".repeat(257)]) {
    const response = await app.inject({ method: "GET", url: `/api/sessions/lookup/by-id?id=${encodeURIComponent(id)}` });
    assert.equal(response.statusCode, 400);
  }
  assert.equal((await app.inject({
    method: "GET", url: "/api/sessions/lookup/by-id?id=archived%2Fsession",
  })).statusCode, 404);
  assert.equal((await app.inject({
    method: "GET", url: "/api/sessions/lookup/by-id?id=archived%2Fsession",
    headers: { authorization: "Bearer foreign" },
  })).statusCode, 404);
  assert.equal((await app.inject({
    method: "GET", url: "/api/sessions/lookup/by-id?id=missing",
    headers: { authorization: "Bearer owner" },
  })).statusCode, 404);

  const authorized = await app.inject({
    method: "GET", url: "/api/sessions/lookup/by-id?id=archived%2Fsession",
    headers: { authorization: "Bearer owner" },
  });
  assert.equal(authorized.statusCode, 200);
  assert.equal(authorized.json().session.id, "archived/session");
  assert.equal(authorized.json().session.archived, true);
  assert.equal(overlays,1,"the live overlay runs only after successful authorization");
  assert.equal(authorized.json().session.activeTurnId,"live-turn");
  assert.equal(authorized.json().session.queueHeld,true);
  assert.equal(authorized.json().session.queued[0].text,"Live Prompt");
});
