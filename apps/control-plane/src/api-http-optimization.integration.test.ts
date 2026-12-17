import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { startControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { WOLLIPOG_AGENT_ACTOR_SESSION_HEADER } from "@wollipog/protocol";
import { hashToken } from "./auth.js";
import { ControlPlaneDb } from "./db.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

interface RawHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawRequest(
  baseUrl: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawHttpResponse> {
  const target = new URL(path, baseUrl);
  return new Promise((resolvePromise, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

test("live control-plane server compresses /api/sessions and serves principal-scoped 304s across collection routes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-api-http-opt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, "control-plane.db");

  const ownerToken = "owner-http-opt-token";
  const operatorToken = "operator-http-opt-token";
  const agentToken = "agent-http-opt-token";

  const db = ControlPlaneDb.open(database);
  try {
    const now = Date.now();
    const identity = db.localIdentityContext();
    const operatorUserId = "usr_operator_http_opt";

    db.registerRunner({
      runnerId: "runner_live",
      hostname: "live-host",
      os: "linux",
      version: "0.39.0",
      agents: [],
      workspaces: [{ id: "ws_live", name: "wollipog", path: "/repos/wollipog" }],
    }, now);
    db.createIdentityMember({
      userId: operatorUserId,
      displayName: "Operator Live",
      organizationId: identity.organizationId,
      role: "operator",
      now: now + 1,
    });
    db.createDevice({
      id: "dev_owner_live",
      name: "Owner Live Device",
      tokenHash: hashToken(ownerToken),
      now: now + 2,
    });
    db.createDevice({
      id: "dev_operator_live",
      name: "Operator Live Device",
      tokenHash: hashToken(operatorToken),
      userId: operatorUserId,
      organizationId: identity.organizationId,
      now: now + 3,
    });

    for (let i = 0; i < 40; i += 1) {
      db.createSession({
        id: `s_live_${i}`,
        runnerId: "runner_live",
        workspaceId: "ws_live",
        agentId: "claude-code",
        title: `Live compression and caching verification session #${i}`,
        titleSource: "user",
        useWorktree: false,
        driver: "acp",
        config: {},
        now: now + 10 + i,
      });
    }
    assert.equal(
      db.setAgentControlCredential("s_live_0", "runner_live", hashToken(agentToken), now + 100),
      true,
    );
  } finally {
    db.close();
  }

  const started = await startControlPlaneProcess({
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CONTROL_PLANE_DB: database,
      CONTROL_PLANE_TOKEN: "api-http-opt-runner-token",
      CONTROL_PLANE_USAGE_PRICING_URL: "off",
    },
    timeoutMs: 20_000,
  });
  t.after(() => started.stop());

  // Put s_live_0 into an active running state with a live control credential after cold-start
  // recovery so the agent bearer token + session header authenticates genuinely against the server.
  const liveDb = ControlPlaneDb.attach(database);
  try {
    const liveNow = Date.now();
    liveDb.updateSessionStatus("s_live_0", "running", liveNow);
    assert.equal(
      liveDb.setAgentControlCredential("s_live_0", "runner_live", hashToken(agentToken), liveNow),
      true,
    );
  } finally {
    liveDb.close();
  }

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const agentAuth = () => ({
    authorization: `Bearer ${agentToken}`,
    [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: "s_live_0",
  });

  // 1. Live /api/sessions compression (Brotli, gzip, identity) + CORS exposed ETag.
  const rawSessions = await rawRequest(started.origin, "/api/sessions", {
    headers: { ...auth(ownerToken), "accept-encoding": "identity", origin: "http://localhost:5173" },
  });
  assert.equal(rawSessions.statusCode, 200);
  assert.equal(rawSessions.headers["content-encoding"], undefined);
  assert.match(String(rawSessions.headers.etag), /^W\/"[0-9a-f]{32}"$/u);
  assert.equal(rawSessions.headers["cache-control"], "private, no-cache");
  assert.match(String(rawSessions.headers["access-control-expose-headers"] ?? ""), /\bETag\b/i);

  const brSessions = await rawRequest(started.origin, "/api/sessions", {
    headers: { ...auth(ownerToken), "accept-encoding": "gzip, deflate, br" },
  });
  assert.equal(brSessions.statusCode, 200);
  assert.equal(brSessions.headers["content-encoding"], "br");
  assert.ok(brSessions.body.byteLength < rawSessions.body.byteLength * 0.25);
  assert.equal(JSON.parse(brotliDecompressSync(brSessions.body).toString("utf8")).sessions.length, 40);

  const gzSessions = await rawRequest(started.origin, "/api/sessions", {
    headers: { ...auth(ownerToken), "accept-encoding": "gzip" },
  });
  assert.equal(gzSessions.statusCode, 200);
  assert.equal(gzSessions.headers["content-encoding"], "gzip");
  assert.ok(gzSessions.body.byteLength < rawSessions.body.byteLength * 0.25);
  assert.equal(JSON.parse(gunzipSync(gzSessions.body).toString("utf8")).sessions.length, 40);

  // 2. Warm 304 Not Modified on /api/sessions, /api/runners, /api/projects, /api/skills + cross-principal isolation.
  for (const path of ["/api/sessions", "/api/runners", "/api/projects", "/api/skills"]) {
    const first = await rawRequest(started.origin, path, {
      headers: { ...auth(ownerToken), "accept-encoding": "br, gzip" },
    });
    assert.equal(first.statusCode, 200);
    const ownerEtag = String(first.headers.etag);
    assert.match(ownerEtag, /^W\/"[0-9a-f]{32}"$/u);

    const warm = await rawRequest(started.origin, path, {
      headers: { ...auth(ownerToken), "accept-encoding": "br, gzip", "if-none-match": ownerEtag },
    });
    assert.equal(warm.statusCode, 304);
    assert.equal(warm.body.byteLength, 0);
    assert.equal(warm.headers["content-encoding"], undefined);
    assert.equal(warm.headers.etag, ownerEtag);

    // Operator cannot get a 304 by presenting Owner's ETag.
    const operatorRes = await rawRequest(started.origin, path, {
      headers: { ...auth(operatorToken), "if-none-match": ownerEtag },
    });
    assert.equal(operatorRes.statusCode, 200);
    assert.notEqual(operatorRes.headers.etag, ownerEtag);

    // Authenticated agent (permitted on /api/sessions and /api/runners) never receives 304 for
    // Owner's ETag, gets its own distinct weak ETag, and receives 304 for its own ETag.
    if (path === "/api/sessions" || path === "/api/runners") {
      const agentWithOwnerEtag = await rawRequest(started.origin, path, {
        headers: { ...agentAuth(), "if-none-match": ownerEtag },
      });
      assert.equal(agentWithOwnerEtag.statusCode, 200, `${path} must authenticate the agent and reject Owner's ETag`);
      const agentEtag = String(agentWithOwnerEtag.headers.etag);
      assert.match(agentEtag, /^W\/"[0-9a-f]{32}"$/u);
      assert.notEqual(agentEtag, ownerEtag);

      const agentWarm = await rawRequest(started.origin, path, {
        headers: { ...agentAuth(), "if-none-match": agentEtag },
      });
      assert.equal(agentWarm.statusCode, 304, `${path} must return 304 for the agent's own ETag`);
      assert.equal(agentWarm.body.byteLength, 0);
      assert.equal(agentWarm.headers.etag, agentEtag);
    }
  }

  // 3. Live HTTP mutation invalidates /api/projects ETag immediately.
  const projectsBefore = await rawRequest(started.origin, "/api/projects", {
    headers: auth(ownerToken),
  });
  const projectsEtagBefore = String(projectsBefore.headers.etag);

  const createdProject = await rawRequest(started.origin, "/api/projects", {
    method: "POST",
    headers: { ...auth(ownerToken), "content-type": "application/json" },
    body: JSON.stringify({ name: "Live Created Project" }),
  });
  assert.equal(createdProject.statusCode, 201);

  const projectsAfter = await rawRequest(started.origin, "/api/projects", {
    headers: { ...auth(ownerToken), "if-none-match": projectsEtagBefore },
  });
  assert.equal(projectsAfter.statusCode, 200);
  assert.notEqual(projectsAfter.headers.etag, projectsEtagBefore);
  const projectsBeforeList = (JSON.parse(projectsBefore.body.toString("utf8")) as { projects: Array<{ name: string }> }).projects;
  const projectsAfterList = (JSON.parse(projectsAfter.body.toString("utf8")) as { projects: Array<{ name: string }> }).projects;
  assert.equal(projectsAfterList.length, projectsBeforeList.length + 1);
  assert.ok(projectsAfterList.some((p) => p.name === "Live Created Project"));

  // 4. Live HTTP mutation invalidates /api/skills ETag immediately.
  const skillsBefore = await rawRequest(started.origin, "/api/skills", {
    headers: auth(ownerToken),
  });
  const skillsEtagBefore = String(skillsBefore.headers.etag);

  const createdSkill = await rawRequest(started.origin, "/api/skills", {
    method: "POST",
    headers: { ...auth(ownerToken), "content-type": "application/json" },
    body: JSON.stringify({
      name: "live-cache-skill",
      files: [{
        path: "SKILL.md",
        content: "---\nname: live-cache-skill\ndescription: Live cache invalidation check.\n---\nBody\n",
        encoding: "utf8",
      }],
    }),
  });
  assert.equal(createdSkill.statusCode, 201);

  const skillsAfter = await rawRequest(started.origin, "/api/skills", {
    headers: { ...auth(ownerToken), "if-none-match": skillsEtagBefore },
  });
  assert.equal(skillsAfter.statusCode, 200);
  assert.notEqual(skillsAfter.headers.etag, skillsEtagBefore);
  assert.ok(
    (JSON.parse(skillsAfter.body.toString("utf8")).skills as Array<{ name: string }>)
      .some((s) => s.name === "live-cache-skill"),
  );

  // 5. Auth gate (401) still runs before Accept-Encoding 406 rejection on unauthenticated callers.
  const unauthedNotAcc = await rawRequest(started.origin, "/api/sessions", {
    headers: { "accept-encoding": "*;q=0" },
  });
  assert.equal(unauthedNotAcc.statusCode, 401);
});
