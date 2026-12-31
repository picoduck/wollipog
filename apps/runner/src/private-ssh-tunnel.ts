import { once } from "node:events";
import { lstatSync } from "node:fs";
import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import {
  WOLLIPOG_AGENT_ACTOR_SESSION_HEADER, WOLLIPOG_POLICY_HOOK_SESSION_HEADER,
  WOLLIPOG_POLICY_HOOK_POLL_CAPABILITY_HEADER,
} from "@wollipog/protocol";
import { AGENT_CONTROL_API_ROUTES, ORCHESTRATOR_API_ROUTES, privateTunnelDirectory } from "@wollipog/protocol/ssh-tunnel";

export const TUNNEL_UNREACHABLE = "The control plane is unreachable through the SSH tunnel.";
export const PRIVATE_TUNNEL_RETRY_MS = 1_000;

// Reuse the control plane's canonical route lists. This filter grants no authority: the
// control plane still authenticates the bearer and enforces the exact session, role and scope.
const routes = [...new Set([
  ...AGENT_CONTROL_API_ROUTES, ...ORCHESTRATOR_API_ROUTES,
  "POST /api/sessions/:id/policy-hook", "POST /assistant/mcp",
  ...["frame", "frames", "acknowledge", "acknowledge-frames", "verdict"].map(action =>
    "POST /api/sessions/:id/video-evidence-review/" + action),
  ...["image", "acknowledge", "verdict"].map(action => "POST /api/sessions/:id/delegated-image-review/" + action),
])].map(pattern => pattern.split("/"));

function allowed(req: IncomingMessage, boxId: string): boolean {
  if (!/^Bearer \S+$/iu.test(req.headers.authorization ?? "")) return false;
  const path = req.url!.split("?", 1)[0]!;
  if (!path.startsWith("/")) return false;
  if (req.method === "GET" && path === "/runner/attestation/" + boxId) return true;
  if (req.method === "GET" && path.startsWith("/runner/" + boxId + "/sessions/")) {
    const parts = path.split("/");
    return parts.length === 7 && parts[5] === "artifacts" && isId(parts[4]!) && isId(parts[6]!);
  }
  if (path !== "/assistant/mcp" && !(path.endsWith("/policy-hook")
    ? req.headers[WOLLIPOG_POLICY_HOOK_SESSION_HEADER] : req.headers[WOLLIPOG_AGENT_ACTOR_SESSION_HEADER])) return false;
  const parts = (req.method + " " + path).split("/");
  return routes.some(pattern => pattern.length === parts.length &&
    pattern.every((part, i) => part.startsWith(":") ? isId(parts[i]!) : parts[i] === part));
}

function isId(part: string): boolean {
  // Accept encoded identifiers (e.g. a custom policy id containing a colon) but no
  // structural characters, dot segments or double escapes.
  try {
    const value = decodeURIComponent(part);
    return value !== "." && value !== ".." && value.length > 0 && !/[\x00-\x1f\x7f/\\?#%]/u.test(value);
  } catch { return false; }
}

function forwardHeaders(req: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const key of ["authorization", "content-type", "content-length", "accept", "origin",
    "x-wollipog-prior-runner-credential-sha256", WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
    WOLLIPOG_POLICY_HOOK_SESSION_HEADER, WOLLIPOG_POLICY_HOOK_POLL_CAPABILITY_HEADER]) {
    if (req.headers[key] !== undefined) headers[key] = req.headers[key];
  }
  return headers;
}

/** Only /tmp, one managed directory and one socket can occur. lstat all three on each use.
 * The sticky parent and private child prevent another uid from exchanging a checked name. */
function socketIdentity(dir: string, uid: number): string | null {
  const parent = lstatSync("/tmp");
  if (!parent.isDirectory() || !(parent.uid === 0 && (parent.mode & 0o7777) === 0o1777 ||
      parent.uid === uid && (parent.mode & 0o022) === 0)) throw new Error("Unsafe SSH socket parent");
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  if (!folder) return null;
  if (!folder.isDirectory() || folder.uid !== uid || (folder.mode & 0o7777) !== 0o700) {
    throw new Error("Unsafe private SSH socket directory");
  }
  const file = lstatSync(dir + "/control", { bigint: true, throwIfNoEntry: false });
  if (!file) return null;
  if (!file.isSocket() || file.uid !== BigInt(uid) || ![0o600, 0o700].includes(Number(file.mode & 0o7777n))) {
    throw new Error("Unsafe private SSH socket");
  }
  return `${file.dev}:${file.ino}:${file.ctimeNs}`;
}

/** One stable URL per runner process. A replacement listener invalidates all outstanding
 * channels, including an otherwise healthy old WebSocket. Never pool or retry HTTP requests. */
export async function startPrivateSshTunnel(boxId: string) {
  if (process.platform !== "linux") throw new Error("A private SSH tunnel requires a Linux runner");
  const uid = process.getuid!();
  const dir = privateTunnelDirectory(boxId, uid);
  const socketPath = dir + "/control";
  let identity = socketIdentity(dir, uid);
  let probe: Promise<boolean> | undefined;
  const pending = new Set<() => void>();
  function current() {
    let next: string | null;
    try { next = socketIdentity(dir, uid); } catch { next = null; }
    if (next !== identity) {
      identity = next;
      probe = undefined;
      for (const cancel of pending) cancel();
    }
    return next;
  }

  // A silent partition can leave the Unix listener accepting connections. Only probe
  // BEFORE dispatch. During uploads and reconciliation a separate ping can queue behind
  // healthy traffic. Once sent, rely on channel closure, listener replacement and the
  // caller's own deadline (some waits last hours).
  function reachable(): Promise<boolean> {
    if (!current()) return Promise.resolve(false);
    if (probe) return probe;
    const result = new Promise<boolean>(resolve => {
      const ping = request({ socketPath, path: "/healthz", agent: false, signal: AbortSignal.timeout(2_750) }, response => {
        response.resume();
        resolve(response.statusCode === 200);
      });
      ping.on("error", () => resolve(false));
      ping.end();
    }).finally(() => { if (probe === result) probe = undefined; });
    return probe = result;
  }

  type LocalHook = (sessionId: string, token: string, unreachable: boolean) => ((body: unknown) => unknown) | undefined;
  let localHook: LocalHook | undefined;
  let managed = (_sessionId: string) => false;
  const server = createServer((req, res) => {
    const refuse = (code: number, error: string) => {
      if (res.headersSent) res.destroy();
      else res.writeHead(code, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ error }));
    };
    if (!allowed(req, boxId)) return refuse(403, "Route or credential not accepted by the SSH tunnel.");
    const id = req.headers[WOLLIPOG_POLICY_HOOK_SESSION_HEADER];
    const hook = typeof id === "string" && id.length <= 256 && managed(id) &&
      req.method === "POST" && req.url === "/api/sessions/" + encodeURIComponent(id) + "/policy-hook";
    const checkLocal = (unreachable: boolean) => {
      const evaluate = hook && localHook?.(id, req.headers.authorization!.slice(7), unreachable);
      if (evaluate) {
        void (async () => {
          let body = "";
          req.setEncoding("utf8");
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 128 * 1024) throw new Error("Oversized policy request");
          }
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(evaluate(JSON.parse(body))));
        })().catch(() => {
          if (!res.headersSent) res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ decision: "deny", reason: "Cannot complete disconnected policy check." }));
        });
        return true;
      }
      return false;
    };
    if (checkLocal(!current())) return;
    if (!current()) return refuse(503, TUNNEL_UNREACHABLE);
    let upstream: ReturnType<typeof request> | undefined;
    // A hook has a shorter deadline than ordinary tunnel traffic. Limit only the
    // pre-dispatch probe, never re-evaluate a POST the control plane may have received.
    let probeDeadline: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (!pending.delete(cancel)) return false;
      clearTimeout(probeDeadline);
      upstream?.destroy();
      return true;
    };
    const cancel = () => {
      if (!finish()) return;
      if (!upstream && checkLocal(true)) return;
      refuse(503, upstream && req.method !== "GET"
        ? TUNNEL_UNREACHABLE + " The request may have been applied. Check its result before retrying."
        : TUNNEL_UNREACHABLE);
    };
    pending.add(cancel);
    res.once("close", finish);
    const send = (ok: boolean) => {
      if (!ok || !current()) return cancel();
      if (!pending.has(cancel)) return;
      clearTimeout(probeDeadline);
      upstream = request({ socketPath, path: req.url, method: req.method, agent: false, headers: forwardHeaders(req) }, response => {
        response.on("error", cancel);
        res.writeHead(response.statusCode!, response.headers);
        response.pipe(res);
      });
      upstream.on("error", cancel);
      req.pipe(upstream);
    };
    if (hook) probeDeadline = setTimeout(cancel, 900);
    void reachable().then(send);
  });

  server.on("upgrade", (req, client, head) => {
    const key = req.headers["sec-websocket-key"];
    if (req.method !== "GET" || req.url !== "/runner" || req.headers.upgrade?.toLowerCase() !== "websocket" ||
        !key || req.headers.origin || !current()) return client.destroy();
    const handshake = request({ socketPath, path: "/runner", agent: false, headers: {
      connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": key, "sec-websocket-version": "13",
    } });
    const cancel = () => { client.destroy(); handshake.destroy(); };
    const timeout = setTimeout(cancel, 2_000);
    pending.add(cancel);
    client.on("error", cancel);
    client.once("close", () => {
      clearTimeout(timeout);
      pending.delete(cancel);
      handshake.destroy();
    });
    handshake.on("error", cancel);
    handshake.on("response", cancel);
    handshake.on("upgrade", (response, remote, first) => {
      clearTimeout(timeout);
      remote.on("error", cancel);
      remote.once("close", () => client.destroy());
      client.once("close", () => remote.destroy());
      if (client.destroyed || response.statusCode !== 101) return remote.destroy();
      client.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        "Sec-WebSocket-Accept: " + response.headers["sec-websocket-accept"] + "\r\n\r\n");
      if (first.length) client.write(first);
      if (head.length) remote.write(head);
      client.pipe(remote).pipe(client);
    });
    handshake.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Private SSH tunnel failed to bind");
  const timer = setInterval(() => { if (pending.size) current(); }, 250);
  return {
    controlPlaneUrl: `ws://127.0.0.1:${address.port}/runner`,
    setPolicyHook(handler: LocalHook, enabled: (sessionId: string) => boolean) {
      localHook = handler;
      managed = enabled;
    },
    close() {
      clearInterval(timer);
      for (const cancel of pending) cancel();
      server.close();
      server.closeAllConnections();
    },
  };
}
