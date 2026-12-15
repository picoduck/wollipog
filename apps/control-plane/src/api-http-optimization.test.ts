import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import Fastify, { type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import {
  API_COMPRESSION_THRESHOLD_BYTES,
  API_CONDITIONAL_CACHE_CONTROL,
  appendVaryHeader,
  computePrincipalScopedWeakEtag,
  hasNoTransformDirective,
  ifNoneMatchMatches,
  isJsonContentType,
  negotiateCompressionEncoding,
  principalCacheScope,
  registerApiHttpOptimization,
} from "./api-http-optimization.js";
import { ControlPlaneDb } from "./db.js";
import { CORS_METHODS } from "./http-auth.js";
import type { AgentPrincipal, AuthPrincipal, HumanPrincipal } from "./identity.js";
import { makeSkillsSyncPusher, registerSkillRoutes, type SkillsHub } from "./skills-route.js";
import { registerWebAppStatic } from "./web-static.js";

const varyNames = (value: unknown): string[] =>
  String(value ?? "")
    .toLowerCase()
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

function makeHumanPrincipal(overrides: Partial<HumanPrincipal> = {}): HumanPrincipal {
  return {
    kind: "human",
    actorId: "usr_owner",
    userId: "usr_owner",
    userName: "Owner",
    organizationId: "org_personal",
    organizationName: "Personal",
    role: "owner",
    deviceId: "dev_1",
    localBootstrap: false,
    ...overrides,
  };
}

function makeAgentPrincipal(overrides: Partial<AgentPrincipal> = {}): AgentPrincipal {
  return {
    kind: "agent",
    actorId: "agent_sess_1",
    credentialSessionId: "sess_1",
    orchestrator: false,
    organizationId: "org_personal",
    delegatedScope: {
      organizationId: "org_personal",
      owner: { kind: "organization", organizationId: "org_personal" },
    },
    ...overrides,
  };
}

test("negotiateCompressionEncoding respects RFC 9110 quality weights, identity preference, and rejections", () => {
  assert.equal(negotiateCompressionEncoding(undefined), "identity");
  assert.equal(negotiateCompressionEncoding(""), "identity");
  assert.equal(negotiateCompressionEncoding("identity"), "identity");
  assert.equal(negotiateCompressionEncoding("deflate, zstd"), "identity");

  // Ties prefer Brotli > gzip > identity.
  assert.equal(negotiateCompressionEncoding("gzip, deflate, br, zstd"), "br");
  assert.equal(negotiateCompressionEncoding("BR, gzip"), "br");
  assert.equal(negotiateCompressionEncoding("gzip, deflate"), "gzip");
  assert.equal(negotiateCompressionEncoding("identity;q=0.5, gzip;q=0.5"), "gzip");

  // Explicit quality weights override tie-breaking order, including explicit identity preference.
  assert.equal(negotiateCompressionEncoding("br;q=0.5, gzip;q=0.9"), "gzip");
  assert.equal(negotiateCompressionEncoding("br; foo=bar; q=0.8, gzip; q=0.6"), "br");
  assert.equal(negotiateCompressionEncoding("identity;q=1, gzip;q=0.1"), "identity");
  assert.equal(negotiateCompressionEncoding("identity;q=0.8, br;q=0.5, gzip;q=0.7"), "identity");
  assert.equal(negotiateCompressionEncoding("gzip;q=0.1"), "gzip");
  // Positive wildcard does not promote implicit identity above an explicitly accepted coding.
  assert.equal(negotiateCompressionEncoding("br;q=0, gzip;q=0.5, *;q=1"), "gzip");
  assert.equal(negotiateCompressionEncoding("br;q=0, gzip;q=0.5, identity;q=0.8, *;q=1"), "identity");

  // Explicit q=0 rejections override wildcards; rejecting all available codings yields not-acceptable.
  assert.equal(negotiateCompressionEncoding("br;q=0, gzip"), "gzip");
  assert.equal(negotiateCompressionEncoding("br;q=0, *"), "gzip");
  assert.equal(negotiateCompressionEncoding("br;q=0, gzip;q=0, *"), "identity");
  assert.equal(negotiateCompressionEncoding("br;q=0, gzip;q=0"), "identity");
  assert.equal(negotiateCompressionEncoding("gzip;q=0, br;q=0, identity;q=0"), "not-acceptable");
  assert.equal(negotiateCompressionEncoding("identity;q=0"), "not-acceptable");
  assert.equal(negotiateCompressionEncoding("*;q=0"), "not-acceptable");
  assert.equal(negotiateCompressionEncoding("*;q=0, identity;q=1"), "identity");
  assert.equal(negotiateCompressionEncoding("*;q=0, gzip;q=0.5"), "gzip");
  assert.equal(negotiateCompressionEncoding("identity;q=0, gzip;q=0.5"), "gzip");
  assert.equal(negotiateCompressionEncoding("*"), "br");

  // Malformed q-values are ignored instead of silently defaulting to q=1.
  assert.equal(negotiateCompressionEncoding("br;q=invalid, gzip;q=0.5"), "gzip");
  assert.equal(negotiateCompressionEncoding("br;q=1.5"), "identity");
  assert.equal(negotiateCompressionEncoding("br;q=-0.1"), "identity");

  // Array header values are joined per RFC 9110.
  assert.equal(negotiateCompressionEncoding(["gzip;q=0.4", "br;q=0.8"]), "br");
});

test("ifNoneMatchMatches follows RFC 9110 weak comparison and quoted-string parsing", () => {
  const etag = 'W/"0123456789abcdef0123456789abcdef"';

  assert.equal(ifNoneMatchMatches(undefined, etag), false);
  assert.equal(ifNoneMatchMatches("", etag), false);
  assert.equal(ifNoneMatchMatches("*", etag), true);
  assert.equal(ifNoneMatchMatches(" * ", etag), true);
  assert.equal(ifNoneMatchMatches(etag, etag), true);
  // Weak comparison matches strong representation of the same opaque tag.
  assert.equal(ifNoneMatchMatches('"0123456789abcdef0123456789abcdef"', etag), true);
  // Weak indicator is case-sensitive ("W/" only, never "w/").
  assert.equal(ifNoneMatchMatches('w/"0123456789abcdef0123456789abcdef"', etag), false);
  // Comma-separated lists including commas inside quoted tags.
  assert.equal(ifNoneMatchMatches(`"a,b", ${etag}, "c"`, etag), true);
  assert.equal(ifNoneMatchMatches(['"first"', etag], etag), true);
  assert.equal(ifNoneMatchMatches('"other", W/"different"', etag), false);
  // Malformed tags fail closed.
  assert.equal(ifNoneMatchMatches('"unterminated', etag), false);
  assert.equal(ifNoneMatchMatches("0123456789abcdef0123456789abcdef", etag), false);
});

test("isJsonContentType and hasNoTransformDirective classify headers accurately", () => {
  assert.equal(isJsonContentType("application/json"), true);
  assert.equal(isJsonContentType("application/json; charset=utf-8"), true);
  assert.equal(isJsonContentType("application/problem+json; charset=utf-8"), true);
  assert.equal(isJsonContentType("text/event-stream"), false);
  assert.equal(isJsonContentType("text/html; charset=utf-8"), false);
  assert.equal(isJsonContentType("image/png"), false);
  assert.equal(isJsonContentType("application/octet-stream"), false);

  assert.equal(hasNoTransformDirective("private, no-transform"), true);
  assert.equal(hasNoTransformDirective("NO-TRANSFORM"), true);
  assert.equal(hasNoTransformDirective("private, no-cache"), false);
  assert.equal(hasNoTransformDirective(undefined), false);
});

test("compression negotiates br/gzip above 1 KB threshold and leaves <= 1 KB uncompressed", async (t) => {
  const app = Fastify();
  t.after(() => app.close());

  await app.register(cors, {
    origin: true,
    methods: [...CORS_METHODS],
    exposedHeaders: ["ETag"],
  });
  registerApiHttpOptimization(app, { requestPrincipal: () => makeHumanPrincipal() });

  // Exact 1024-byte JSON payload: `{"v":"<1016 chars>"}` => 8 + 1016 = 1024 bytes.
  const exactThreshold = JSON.stringify({ v: "a".repeat(API_COMPRESSION_THRESHOLD_BYTES - 8) });
  assert.equal(Buffer.byteLength(exactThreshold), API_COMPRESSION_THRESHOLD_BYTES);

  // Exact 1025-byte JSON payload: strictly over threshold.
  const overThreshold = JSON.stringify({ v: "a".repeat(API_COMPRESSION_THRESHOLD_BYTES - 7) });
  assert.equal(Buffer.byteLength(overThreshold), API_COMPRESSION_THRESHOLD_BYTES + 1);

  app.get("/api/at-threshold", async (_req, reply) => reply.type("application/json").send(exactThreshold));
  app.get("/api/over-threshold", async (_req, reply) => reply.type("application/json").send(overThreshold));
  app.get("/api/no-transform", async (_req, reply) =>
    reply.header("cache-control", "private, no-transform").type("application/json").send(overThreshold));
  app.get("/api/pre-encoded", async (_req, reply) => {
    const pre = gzipSync(overThreshold);
    return reply.header("content-encoding", "gzip").type("application/json").send(pre);
  });
  app.get("/api/stream", async (_req, reply) =>
    reply.type("application/json").send(Readable.from([Buffer.from(overThreshold)], { objectMode: false })));
  app.get("/api/sse", async (_req, reply) =>
    reply.type("text/event-stream").send(`data: ${overThreshold}\n\n`));
  app.get("/api/binary", async (_req, reply) =>
    reply.type("image/png").send(Buffer.alloc(2048, 0x42)));

  await app.ready();

  // At exact 1024 bytes: uncompressed.
  const atRes = await app.inject({
    method: "GET",
    url: "/api/at-threshold",
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(atRes.statusCode, 200);
  assert.equal(atRes.headers["content-encoding"], undefined);
  assert.equal(atRes.body, exactThreshold);

  // At 1025 bytes with br + gzip: negotiated to br, preserves CORS Vary: Origin alongside Accept-Encoding.
  const brRes = await app.inject({
    method: "GET",
    url: "/api/over-threshold",
    headers: { "accept-encoding": "gzip, deflate, br", origin: "http://localhost:5173" },
  });
  assert.equal(brRes.statusCode, 200);
  assert.equal(brRes.headers["content-encoding"], "br");
  assert.equal(Number(brRes.headers["content-length"]), brRes.rawPayload.byteLength);
  assert.ok(brRes.rawPayload.byteLength < Buffer.byteLength(overThreshold));
  assert.equal(brotliDecompressSync(brRes.rawPayload).toString("utf8"), overThreshold);
  assert.ok(varyNames(brRes.headers.vary).includes("accept-encoding"));
  assert.ok(varyNames(brRes.headers.vary).includes("origin"));

  // With gzip only: negotiated to gzip.
  const gzRes = await app.inject({
    method: "GET",
    url: "/api/over-threshold",
    headers: { "accept-encoding": "gzip, deflate" },
  });
  assert.equal(gzRes.statusCode, 200);
  assert.equal(gzRes.headers["content-encoding"], "gzip");
  assert.equal(Number(gzRes.headers["content-length"]), gzRes.rawPayload.byteLength);
  assert.equal(gunzipSync(gzRes.rawPayload).toString("utf8"), overThreshold);

  // Identity / omitted / explicitly preferred identity: uncompressed, still carries Vary: Accept-Encoding.
  for (const headers of [
    { "accept-encoding": "identity" },
    { "accept-encoding": "identity;q=1, gzip;q=0.1" },
    {},
  ]) {
    const idRes = await app.inject({ method: "GET", url: "/api/over-threshold", headers });
    assert.equal(idRes.statusCode, 200);
    assert.equal(idRes.headers["content-encoding"], undefined);
    assert.equal(idRes.body, overThreshold);
    assert.ok(varyNames(idRes.headers.vary).includes("accept-encoding"));
  }

  // Rejecting all available representations returns 406 Not Acceptable (both GET and HEAD).
  for (const acceptEncoding of ["gzip;q=0, br;q=0, identity;q=0", "*;q=0"]) {
    const notAcc = await app.inject({
      method: "GET",
      url: "/api/over-threshold",
      headers: { "accept-encoding": acceptEncoding },
    });
    assert.equal(notAcc.statusCode, 406);
    assert.equal(notAcc.headers["content-encoding"], undefined);
    assert.equal(notAcc.headers.etag, undefined);
    assert.ok(varyNames(notAcc.headers.vary).includes("accept-encoding"));
    assert.deepEqual(JSON.parse(notAcc.body), { error: "not acceptable" });

    const notAccHead = await app.inject({
      method: "HEAD",
      url: "/api/over-threshold",
      headers: { "accept-encoding": acceptEncoding },
    });
    assert.equal(notAccHead.statusCode, 406);
    assert.equal(notAccHead.rawPayload.byteLength, 0);
  }

  // Cache-Control: no-transform skips compression.
  const noTransformRes = await app.inject({
    method: "GET",
    url: "/api/no-transform",
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(noTransformRes.headers["content-encoding"], undefined);
  assert.equal(noTransformRes.body, overThreshold);

  // Already-encoded response is never double-compressed.
  const preRes = await app.inject({
    method: "GET",
    url: "/api/pre-encoded",
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(preRes.headers["content-encoding"], "gzip");
  assert.equal(gunzipSync(preRes.rawPayload).toString("utf8"), overThreshold);

  // Streaming Readable payload, SSE, and binary responses pass through untouched.
  const streamRes = await app.inject({
    method: "GET",
    url: "/api/stream",
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(streamRes.headers["content-encoding"], undefined);
  assert.equal(streamRes.body, overThreshold);

  const sseRes = await app.inject({
    method: "GET",
    url: "/api/sse",
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(sseRes.headers["content-encoding"], undefined);
  assert.equal(sseRes.body, `data: ${overThreshold}\n\n`);

  const binRes = await app.inject({
    method: "GET",
    url: "/api/binary",
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(binRes.headers["content-encoding"], undefined);
  assert.equal(binRes.rawPayload.byteLength, 2048);
});

test("precompressed static assets, root static files, app shell, and WebSockets are unaffected", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-compress-static-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const largeJs = `console.log(${JSON.stringify("x".repeat(4096))});`;
  const largeSw = `// ${"service-worker-".repeat(200)}\nself.addEventListener('install', () => {});`;
  const preBr = brotliCompressSync(largeJs);
  const preGz = gzipSync(largeJs);

  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "assets", "index-B0_CIkYt.js"), largeJs);
  writeFileSync(join(root, "assets", "index-B0_CIkYt.js.br"), preBr);
  writeFileSync(join(root, "assets", "index-B0_CIkYt.js.gz"), preGz);
  writeFileSync(join(root, "sw.js"), largeSw);

  const app = Fastify();
  t.after(() => app.close());

  registerWebAppStatic(app, root);
  registerApiHttpOptimization(app, { requestPrincipal: () => makeHumanPrincipal() });
  await app.register(async (instance) => {
    await instance.register(websocket);
    instance.get("/ui", { websocket: true }, (socket) => {
      socket.on("message", (msg) => socket.send(`echo:${msg.toString()}`));
    });
  });
  app.get("/", async (_req, reply) =>
    reply.type("text/html; charset=utf-8").send(`<html><body>${"hello ".repeat(400)}</body></html>`));

  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const wsUrl = `${address.replace(/^http/, "ws")}/ui`;

  // Precompressed .br sidecar bytes are served verbatim (no double compression).
  const assetBr = await app.inject({
    method: "GET",
    url: "/assets/index-B0_CIkYt.js",
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(assetBr.statusCode, 200);
  assert.equal(assetBr.headers["content-encoding"], "br");
  assert.deepEqual(assetBr.rawPayload, preBr);
  assert.equal(brotliDecompressSync(assetBr.rawPayload).toString("utf8"), largeJs);

  // Precompressed .gz sidecar bytes are served verbatim.
  const assetGz = await app.inject({
    method: "GET",
    url: "/assets/index-B0_CIkYt.js",
    headers: { "accept-encoding": "gzip" },
  });
  assert.equal(assetGz.statusCode, 200);
  assert.equal(assetGz.headers["content-encoding"], "gzip");
  assert.deepEqual(assetGz.rawPayload, preGz);

  // Root static file > 1 KB (sw.js) is untouched by dynamic API compression.
  const swRes = await app.inject({
    method: "GET",
    url: "/sw.js",
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(swRes.statusCode, 200);
  assert.equal(swRes.headers["content-encoding"], undefined);
  assert.equal(swRes.body, largeSw);

  // App shell HTML > 1 KB is untouched by dynamic API compression.
  const shellRes = await app.inject({
    method: "GET",
    url: "/",
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(shellRes.statusCode, 200);
  assert.equal(shellRes.headers["content-encoding"], undefined);

  // WebSocket upgrade and frame exchange continue working cleanly.
  const echoed = await new Promise<string>((resolvePromise, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => ws.send("ping"));
    ws.addEventListener("message", (event) => {
      resolvePromise(String(event.data));
      ws.close();
    });
    ws.addEventListener("error", (err) => reject(err));
  });
  assert.equal(echoed, "echo:ping");
});

test("ETag / 304 hits, mutation invalidation, and cross-principal isolation across all four collection routes", async (t) => {
  const db = ControlPlaneDb.open(":memory:");
  t.after(() => db.close());

  const now = Date.now();
  const owner = makeHumanPrincipal({
    actorId: db.localIdentityContext().userId,
    userId: db.localIdentityContext().userId,
    userName: db.localIdentityContext().userName,
    organizationId: db.localIdentityContext().organizationId,
    organizationName: db.localIdentityContext().organizationName,
    role: "owner",
  });
  const memberUserId = "usr_member_1";
  db.createIdentityMember({
    userId: memberUserId,
    displayName: "Member One",
    organizationId: owner.organizationId,
    role: "operator",
    now,
  });
  const member = makeHumanPrincipal({
    actorId: memberUserId,
    userId: memberUserId,
    userName: "Member One",
    organizationId: owner.organizationId,
    organizationName: owner.organizationName,
    role: "operator",
    deviceId: "dev_member",
  });
  const viewerSameUser = makeHumanPrincipal({
    ...member,
    role: "viewer",
  });
  const agent = makeAgentPrincipal({
    organizationId: owner.organizationId,
    delegatedScope: {
      organizationId: owner.organizationId,
      owner: { kind: "organization", organizationId: owner.organizationId },
    },
  });

  const principals = new Map<string, AuthPrincipal>([
    ["owner", owner],
    ["member", member],
    ["viewer", viewerSameUser],
    ["agent", agent],
  ]);
  const resolvePrincipal = (req: FastifyRequest): AuthPrincipal | null => {
    const token = String(req.headers["x-test-principal"] ?? "");
    return principals.get(token) ?? null;
  };

  const app = Fastify();
  t.after(() => app.close());
  registerApiHttpOptimization(app, { requestPrincipal: resolvePrincipal });

  app.get("/api/sessions", async (req, reply) => {
    const principal = resolvePrincipal(req);
    return reply.type("application/json").send(
      principal ? db.sessionListJsonForPrincipal(principal, false) : '{"sessions":[]}',
    );
  });
  app.get("/api/runners", async (req) => {
    const principal = resolvePrincipal(req);
    return { runners: principal ? db.listRunnersForPrincipal(principal) : [] };
  });
  app.get("/api/projects", async (req) => {
    const principal = resolvePrincipal(req);
    return { projects: principal ? db.listProjectsForPrincipal(principal, true) : [] };
  });
  const stubHub: SkillsHub = {
    isRunnerOnline: () => false,
    sendToRunner: () => false,
    requestFromRunner: async () => {
      throw new Error("runner offline");
    },
  };
  registerSkillRoutes(app, {
    db,
    hub: stubHub,
    requestHuman: (req) => {
      const p = resolvePrincipal(req);
      return p?.kind === "human" ? p : null;
    },
    requestPrincipal: resolvePrincipal,
    pushSkillsSync: makeSkillsSyncPusher({ db, hub: stubHub }),
  });

  await app.ready();

  const routes = ["/api/sessions", "/api/runners", "/api/projects", "/api/skills"] as const;

  // 1. Cross-principal isolation even on identical empty payloads, plus fail-closed when principal is missing.
  for (const url of routes) {
    const unauthed = await app.inject({ method: "GET", url });
    assert.equal(unauthed.statusCode, 200);
    assert.equal(unauthed.headers.etag, undefined, `${url} must fail closed and omit ETag without principal`);

    const ownerRes = await app.inject({ method: "GET", url, headers: { "x-test-principal": "owner" } });
    const memberRes = await app.inject({ method: "GET", url, headers: { "x-test-principal": "member" } });
    const viewerRes = await app.inject({ method: "GET", url, headers: { "x-test-principal": "viewer" } });
    const agentRes = await app.inject({ method: "GET", url, headers: { "x-test-principal": "agent" } });

    const ownerEtag = String(ownerRes.headers.etag);
    const memberEtag = String(memberRes.headers.etag);
    const viewerEtag = String(viewerRes.headers.etag);
    const agentEtag = String(agentRes.headers.etag);

    for (const res of [ownerRes, memberRes, viewerRes, agentRes]) {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers.etag), /^W\/"[0-9a-f]{32}"$/u, `${url} must emit weak hex ETag`);
      assert.equal(res.headers["cache-control"], API_CONDITIONAL_CACHE_CONTROL);
      const vary = varyNames(res.headers.vary);
      assert.ok(vary.includes("accept-encoding"), `${url} Vary must include Accept-Encoding`);
      assert.ok(vary.includes("authorization"), `${url} Vary must include Authorization`);
    }

    // All four principals get distinct ETags even on identical empty responses.
    assert.equal(new Set([ownerEtag, memberEtag, viewerEtag, agentEtag]).size, 4, `${url} ETags must be principal-scoped`);

    // Replaying Owner's ETag as Member or Agent never returns 304.
    const crossMember = await app.inject({
      method: "GET",
      url,
      headers: { "x-test-principal": "member", "if-none-match": ownerEtag },
    });
    assert.equal(crossMember.statusCode, 200, `${url} must not return 304 for member with owner's ETag`);
    assert.equal(crossMember.headers.etag, memberEtag);

    const crossAgent = await app.inject({
      method: "GET",
      url,
      headers: { "x-test-principal": "agent", "if-none-match": ownerEtag },
    });
    assert.equal(crossAgent.statusCode, 200, `${url} must not return 304 for agent with owner's ETag`);
    assert.equal(crossAgent.headers.etag, agentEtag);

    // Matching If-None-Match for same principal returns 304 for both GET and HEAD.
    const hitGet = await app.inject({
      method: "GET",
      url,
      headers: { "x-test-principal": "owner", "if-none-match": ownerEtag, "accept-encoding": "br, gzip" },
    });
    assert.equal(hitGet.statusCode, 304);
    assert.equal(hitGet.rawPayload.byteLength, 0);
    assert.equal(hitGet.headers.etag, ownerEtag);
    assert.equal(hitGet.headers["cache-control"], API_CONDITIONAL_CACHE_CONTROL);
    assert.equal(hitGet.headers["content-encoding"], undefined);
    assert.ok(varyNames(hitGet.headers.vary).includes("accept-encoding"));

    const hitHead = await app.inject({
      method: "HEAD",
      url,
      headers: { "x-test-principal": "owner", "if-none-match": ownerEtag },
    });
    assert.equal(hitHead.statusCode, 304);
    assert.equal(hitHead.rawPayload.byteLength, 0);
    assert.equal(hitHead.headers.etag, ownerEtag);

    // Changing X-Wollipog-Ui-Protocol header changes the ETag and never returns stale 304.
    const diffProto = await app.inject({
      method: "GET",
      url,
      headers: {
        "x-test-principal": "owner",
        "x-wollipog-ui-protocol": "274",
        "if-none-match": ownerEtag,
      },
    });
    assert.equal(diffProto.statusCode, 200);
    assert.notEqual(diffProto.headers.etag, ownerEtag);
  }

  // 2. Mutation invalidates ETag on every one of the four collection endpoints.
  const initialEtags = Object.fromEntries(
    await Promise.all(
      routes.map(async (url) => {
        const res = await app.inject({ method: "GET", url, headers: { "x-test-principal": "owner" } });
        return [url, String(res.headers.etag)] as const;
      }),
    ),
  ) as Record<(typeof routes)[number], string>;

  // Mutate runners -> /api/runners ETag changes.
  db.registerRunner({
    runnerId: "runner_1",
    hostname: "host-1",
    os: "linux",
    version: "0.39.0",
    agents: [],
    workspaces: [{ id: "ws_1", name: "wollipog", path: "/repos/wollipog" }],
  }, now + 1);
  const runnersAfter = await app.inject({
    method: "GET",
    url: "/api/runners",
    headers: { "x-test-principal": "owner", "if-none-match": initialEtags["/api/runners"] },
  });
  assert.equal(runnersAfter.statusCode, 200);
  assert.notEqual(runnersAfter.headers.etag, initialEtags["/api/runners"]);
  assert.equal(JSON.parse(runnersAfter.body).runners.length, 1);

  // Mutate sessions -> /api/sessions ETag changes.
  db.createSession({
    id: "s_1",
    runnerId: "runner_1",
    workspaceId: "ws_1",
    agentId: null,
    title: "Session One",
    titleSource: "user",
    useWorktree: false,
    driver: "acp",
    config: {},
    now: now + 2,
  });
  const sessionsAfter = await app.inject({
    method: "GET",
    url: "/api/sessions",
    headers: { "x-test-principal": "owner", "if-none-match": initialEtags["/api/sessions"] },
  });
  assert.equal(sessionsAfter.statusCode, 200);
  assert.notEqual(sessionsAfter.headers.etag, initialEtags["/api/sessions"]);
  assert.equal(JSON.parse(sessionsAfter.body).sessions.length, 1);

  // Mutate projects -> /api/projects ETag changes.
  db.createProject({ name: "Project One", now: now + 3 });
  const projectsAfter = await app.inject({
    method: "GET",
    url: "/api/projects",
    headers: { "x-test-principal": "owner", "if-none-match": initialEtags["/api/projects"] },
  });
  assert.equal(projectsAfter.statusCode, 200);
  assert.notEqual(projectsAfter.headers.etag, initialEtags["/api/projects"]);
  assert.ok(
    (JSON.parse(projectsAfter.body).projects as Array<{ name: string }>)
      .some((p) => p.name === "Project One"),
  );

  // Mutate skills -> /api/skills ETag changes.
  db.createSkill({
    name: "skill-one",
    description: "Skill One",
    files: [{ path: "SKILL.md", content: "# Skill One\n", encoding: "utf8" }],
    manifest: JSON.stringify([{ path: "SKILL.md", bytes: 12 }]),
    digest: "a".repeat(64),
    now: now + 4,
  });
  const skillsAfter = await app.inject({
    method: "GET",
    url: "/api/skills",
    headers: { "x-test-principal": "owner", "if-none-match": initialEtags["/api/skills"] },
  });
  assert.equal(skillsAfter.statusCode, 200);
  assert.notEqual(skillsAfter.headers.etag, initialEtags["/api/skills"]);
  assert.equal(JSON.parse(skillsAfter.body).skills.length, 1);
});

test("multi-session /api/sessions payload reduces wire bytes by >= 75% with br/gzip and serves < 1 KB 304", async (t) => {
  const db = ControlPlaneDb.open(":memory:");
  t.after(() => db.close());

  const now = Date.now();
  const owner = makeHumanPrincipal({
    actorId: db.localIdentityContext().userId,
    userId: db.localIdentityContext().userId,
    userName: db.localIdentityContext().userName,
    organizationId: db.localIdentityContext().organizationId,
    organizationName: db.localIdentityContext().organizationName,
    role: "owner",
  });

  db.registerRunner({
    runnerId: "runner_bench",
    hostname: "bench-host",
    os: "linux",
    version: "0.39.0",
    agents: [],
    workspaces: [{ id: "ws_bench", name: "wollipog", path: "/repos/wollipog" }],
  }, now);

  // Seed 250 representative sessions (~350-450 KB raw JSON) for fast deterministic CI verification.
  const sessionCount = 250;
  for (let i = 0; i < sessionCount; i += 1) {
    db.createSession({
      id: `s_${i.toString(16).padStart(12, "0")}`,
      runnerId: "runner_bench",
      workspaceId: "ws_bench",
      agentId: i % 2 === 0 ? "claude-code" : "codex",
      title: `Issue #${5000 + i}: Investigate control-plane JSON compression and conditional caching`,
      titleSource: "user",
      useWorktree: i % 3 === 0,
      driver: "acp",
      config: { model: i % 2 === 0 ? "claude-opus-4-6" : "gpt-5.4" },
      now: now + i,
    });
  }

  const app = Fastify();
  t.after(() => app.close());
  registerApiHttpOptimization(app, { requestPrincipal: () => owner });
  app.get("/api/sessions", async (_req, reply) =>
    reply.type("application/json").send(db.sessionListJsonForPrincipal(owner, false)));
  await app.ready();

  const rawRes = await app.inject({
    method: "GET",
    url: "/api/sessions",
    headers: { "accept-encoding": "identity" },
  });
  const brRes = await app.inject({
    method: "GET",
    url: "/api/sessions",
    headers: { "accept-encoding": "gzip, deflate, br" },
  });
  const gzRes = await app.inject({
    method: "GET",
    url: "/api/sessions",
    headers: { "accept-encoding": "gzip, deflate" },
  });

  assert.equal(rawRes.statusCode, 200);
  assert.equal(brRes.statusCode, 200);
  assert.equal(gzRes.statusCode, 200);
  assert.equal(brRes.headers["content-encoding"], "br");
  assert.equal(gzRes.headers["content-encoding"], "gzip");

  const rawBytes = rawRes.rawPayload.byteLength;
  const brBytes = brRes.rawPayload.byteLength;
  const gzBytes = gzRes.rawPayload.byteLength;

  assert.ok(rawBytes > 100_000, `expected representative payload > 100 KB, got ${rawBytes}`);
  const brReduction = 1 - brBytes / rawBytes;
  const gzReduction = 1 - gzBytes / rawBytes;
  assert.ok(brReduction >= 0.75, `expected Brotli reduction >= 75%, got ${(brReduction * 100).toFixed(1)}%`);
  assert.ok(gzReduction >= 0.75, `expected gzip reduction >= 75%, got ${(gzReduction * 100).toFixed(1)}%`);

  const decodedBr = JSON.parse(brotliDecompressSync(brRes.rawPayload).toString("utf8")) as { sessions: unknown[] };
  const decodedGz = JSON.parse(gunzipSync(gzRes.rawPayload).toString("utf8")) as { sessions: unknown[] };
  assert.equal(decodedBr.sessions.length, sessionCount);
  assert.equal(decodedGz.sessions.length, sessionCount);

  // Weak ETag is shared across br, gzip, and identity for the same principal representation.
  assert.equal(brRes.headers.etag, rawRes.headers.etag);
  assert.equal(gzRes.headers.etag, rawRes.headers.etag);

  // Warm conditional request returns 304 Not Modified with zero body bytes.
  const warmRes = await app.inject({
    method: "GET",
    url: "/api/sessions",
    headers: {
      "accept-encoding": "gzip, deflate, br",
      "if-none-match": String(brRes.headers.etag),
    },
  });
  assert.equal(warmRes.statusCode, 304);
  assert.equal(warmRes.rawPayload.byteLength, 0);
  assert.equal(warmRes.headers["content-encoding"], undefined);
  assert.equal(warmRes.headers.etag, brRes.headers.etag);

  // RFC 9110 §13.2.1: when Accept-Encoding rejects all available representations, both cold and
  // matching-ETag warm GET/HEAD requests return 406 rather than 304.
  for (const method of ["GET", "HEAD"] as const) {
    const coldRejected = await app.inject({
      method,
      url: "/api/sessions",
      headers: { "accept-encoding": "*;q=0" },
    });
    const warmRejected = await app.inject({
      method,
      url: "/api/sessions",
      headers: {
        "accept-encoding": "*;q=0",
        "if-none-match": String(brRes.headers.etag),
      },
    });
    assert.equal(coldRejected.statusCode, 406, `${method} cold *;q=0 must return 406`);
    assert.equal(warmRejected.statusCode, 406, `${method} warm *;q=0 must return 406 instead of 304`);
    assert.equal(warmRejected.headers.etag, undefined);
    assert.ok(varyNames(warmRejected.headers.vary).includes("accept-encoding"));
  }
});

test("non-JSON, bodyless 204, and committed mutations are never masked by 406 on Accept-Encoding: *;q=0", async (t) => {
  const db = ControlPlaneDb.open(":memory:");
  t.after(() => db.close());

  const identity = db.localIdentityContext();
  const owner = makeHumanPrincipal({
    actorId: identity.userId,
    userId: identity.userId,
    userName: identity.userName,
    organizationId: identity.organizationId,
    organizationName: identity.organizationName,
    role: "owner",
    deviceId: null,
    localBootstrap: false,
  });
  const hub: SkillsHub = {
    isRunnerOnline: () => false,
    sendToRunner: () => false,
    requestFromRunner: async () => {
      throw new Error("runner offline");
    },
  };
  const app = Fastify();
  t.after(() => app.close());

  registerApiHttpOptimization(app, { requestPrincipal: () => owner });
  registerSkillRoutes(app, {
    db,
    hub,
    requestPrincipal: () => owner,
    requestHuman: () => owner,
    pushSkillsSync: makeSkillsSyncPusher({ db, hub }),
  });
  app.get("/api/markdown", async (_req, reply) =>
    reply.type("text/markdown; charset=utf-8").send(`# Transcript\n\n${"line\n".repeat(400)}`));
  app.post("/api/ack", async (_req, reply) => reply.code(204).send());
  app.get("/api/large-error", async (_req, reply) =>
    reply.code(404).send({ error: "not found", details: "x".repeat(1500) }));
  await app.ready();

  // Non-JSON Markdown downloads and bodyless 204 acknowledgements stay untouched.
  const markdown = await app.inject({
    method: "GET",
    url: "/api/markdown",
    headers: { "accept-encoding": "*;q=0" },
  });
  assert.equal(markdown.statusCode, 200);
  assert.match(String(markdown.headers["content-type"]), /^text\/markdown/u);
  assert.equal(markdown.headers["content-encoding"], undefined);

  const ack = await app.inject({
    method: "POST",
    url: "/api/ack",
    headers: { "accept-encoding": "*;q=0" },
  });
  assert.equal(ack.statusCode, 204);

  // Error responses > 1 KB are not replaced by 406.
  const largeErr = await app.inject({
    method: "GET",
    url: "/api/large-error",
    headers: { "accept-encoding": "*;q=0" },
  });
  assert.equal(largeErr.statusCode, 404);

  // Committed mutations return their true 201 outcome uncompressed (RFC 9110 §15.5.7) instead of
  // masking a committed write behind a synthetic post-commit 406.
  const skillName = "mutation-no-406-mask";
  const created = await app.inject({
    method: "POST",
    url: "/api/skills",
    headers: { "accept-encoding": "*;q=0" },
    payload: {
      name: skillName,
      note: "x".repeat(1500),
      files: [{
        path: "SKILL.md",
        content: `---\nname: ${skillName}\ndescription: Ensure 406 never masks a committed mutation.\n---\nBody\n`,
        encoding: "utf8",
      }],
    },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.headers["content-encoding"], undefined);
  assert.ok(db.getSkillByName(skillName), "committed skill must match the 201 response");
});

test("appendVaryHeader merges tokens without overwriting existing values or duplicating", async (t) => {
  const app = Fastify();
  t.after(() => app.close());

  app.get("/merge", async (_req, reply) => {
    reply.header("vary", "Origin, Authorization");
    appendVaryHeader(reply, "authorization", "Accept-Encoding", "Accept-Encoding");
    return { ok: true };
  });
  app.get("/wildcard", async (_req, reply) => {
    reply.header("vary", "*");
    appendVaryHeader(reply, "Accept-Encoding");
    return { ok: true };
  });
  await app.ready();

  const merged = await app.inject({ method: "GET", url: "/merge" });
  assert.equal(merged.headers.vary, "Origin, Authorization, Accept-Encoding");

  const wildcard = await app.inject({ method: "GET", url: "/wildcard" });
  assert.equal(wildcard.headers.vary, "*");
});

test("computePrincipalScopedWeakEtag distinguishes principals and protocols deterministically", () => {
  const ownerScope = principalCacheScope(makeHumanPrincipal());
  const otherOrgScope = principalCacheScope(makeHumanPrincipal({ organizationId: "org_other" }));
  const agentScope = principalCacheScope(makeAgentPrincipal());

  const e1 = computePrincipalScopedWeakEtag(ownerScope, "/api/sessions", "300", '{"sessions":[]}');
  const e2 = computePrincipalScopedWeakEtag(otherOrgScope, "/api/sessions", "300", '{"sessions":[]}');
  const e3 = computePrincipalScopedWeakEtag(agentScope, "/api/sessions", "300", '{"sessions":[]}');
  const e4 = computePrincipalScopedWeakEtag(ownerScope, "/api/sessions", "274", '{"sessions":[]}');

  assert.equal(new Set([e1, e2, e3, e4]).size, 4);
});

test("index.ts registers registerApiHttpOptimization and exposes ETag in CORS", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /registerApiHttpOptimization\(app,\s*\{\s*requestPrincipal:/u);
  assert.match(source, /exposedHeaders:\s*\["ETag"\]/u);
});
