import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as httpsServer } from "node:https";
import { request as httpRequest } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startControlPlaneProcess, type StartedControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { defaultLocalDeviceTokenPath, loadOrCreateLocalDeviceToken } from "./local-device-credential.js";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

export async function remoteAccessFixture(options: { webDist?: string } = {}) {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-https-integration-"));
  let backendPort = 0;
  const database = join(temp, "control-plane.db");
  const owner = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(database));
  const web = options.webDist ?? join(temp, "web");
  if (!options.webDist) {
    mkdirSync(web);
    writeFileSync(join(web, "index.html"), '<!doctype html><html><body><div id="root"></div></body></html>');
  }
  const key = join(temp, "key.pem"), cert = join(temp, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
  const sockets = new Set<Socket>();
  const probeTokens: string[] = [];
  let forwarded = 0;
  const proxy = httpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    if (req.headers.authorization) probeTokens.push(req.headers.authorization);
    const upstream = httpRequest({ hostname: "127.0.0.1", port: backendPort, path: req.url, method: req.method,
      headers: { ...req.headers, "x-forwarded-for": "192.0.2.10", "x-forwarded-proto": "https" } }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(res);
    });
    upstream.on("error", () => { res.writeHead(502); res.end(); }); req.pipe(upstream);
  });
  proxy.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  proxy.on("upgrade", (req, socket, head) => {
    forwarded++;
    const upstream = connect(backendPort, "127.0.0.1", () => {
      const headers = { ...req.headers, "x-forwarded-for": "192.0.2.10", "x-forwarded-proto": "https" };
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers).map(([key, value]) => `${key}: ${value}`).join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    upstream.on("error", () => socket.destroy()); socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const external = proxy.address(); assert.ok(external && typeof external === "object");
  const origin = `https://localhost:${external.port}`;
  let started: StartedControlPlaneProcess | null = null;
  let log = "";
  const stop = async () => {
    if (started) {
      await started.stop();
      log = started.logs();
    }
    started = null;
  };
  const close = async () => {
    await stop();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => proxy.close(() => done()));
    rmSync(temp, { recursive: true, force: true });
  };
  const launch = async (trust: boolean) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(WOLLIPOG_|CONTROL_PLANE_|RUNNER_)/u.test(key)) delete env[key];
    started = await startControlPlaneProcess({
      cwd: ROOT,
      env: { ...env, CONTROL_PLANE_DB: database, CONTROL_PLANE_USAGE_PRICING_URL: "off", WOLLIPOG_WEB_DIST: web,
        ...(trust ? { NODE_EXTRA_CA_CERTS: cert } : {}) },
      timeoutMs: 15_000,
      logLimit: 16_384,
    });
    backendPort = started.port;
  };
  const api = (path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) => fetch(`http://127.0.0.1:${backendPort}${path}`, {
    method, headers: { authorization: `Bearer ${owner}`, "content-type": "application/json", ...extra },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { root: temp, database, owner, origin, get base() { return `http://127.0.0.1:${backendPort}`; }, api, launch, stop, close,
    probeTokens, get forwarded() { return forwarded; }, log: () => started ? started.logs() : log };
}
