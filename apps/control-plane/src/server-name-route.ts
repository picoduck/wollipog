/**
 * Server Name (#5404): one short label per control plane, carried by the web app manifest so each
 * server installs as its own named app ("Wollipog — Studio", "Studio" on the home screen).
 *
 * `/manifest.webmanifest` is an explicit public route: browsers fetch the manifest without
 * credentials, so it cannot sit behind the device-auth gate, and the gate only covers `/api`,
 * `/ui` and the runner paths anyway. It shadows the static file of the same name, which stays the
 * source of every other field, so icons and colours still come from the build.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { normalizeServerName, serverNameError, type ServerNameView } from "@wollipog/protocol";
import type { HumanPrincipal } from "./identity.js";
import { REVALIDATED_CACHE_CONTROL } from "./web-static.js";

export const MANIFEST_FILE = "manifest.webmanifest";
export const MANIFEST_CONTENT_TYPE = "application/manifest+json";

export interface ServerNameStore {
  serverName(): string | null;
  setServerName(name: string | null): void;
}

/**
 * The manifest a server with this name serves. Unset returns the built file byte for byte; a name
 * replaces only `name` and `short_name`. A file that is not a JSON object is returned unchanged
 * rather than replaced, so a broken build still shows its own manifest.
 */
export function webAppManifest(builtManifest: string, serverName: string | null): string {
  if (serverName === null) return builtManifest;
  let parsed: unknown;
  try { parsed = JSON.parse(builtManifest); } catch { return builtManifest; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return builtManifest;
  const base = parsed as Record<string, unknown>;
  const appName = typeof base.name === "string" && base.name ? base.name : "Wollipog";
  return `${JSON.stringify({ ...base, name: `${appName} — ${serverName}`, short_name: serverName }, null, 2)}\n`;
}

function weakEtag(body: string): string {
  return `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`;
}

/** Serve the manifest from the built web app with this server's name in it. */
export function registerWebAppManifestRoute(app: FastifyInstance, webDist: string, store: ServerNameStore): void {
  app.get(`/${MANIFEST_FILE}`, async (req, reply) => {
    let built: string;
    try {
      built = await readFile(join(webDist, MANIFEST_FILE), "utf8");
    } catch {
      return reply.code(404).send({ error: "manifest not found" });
    }
    const body = webAppManifest(built, store.serverName());
    const etag = weakEtag(body);
    // The same policy as every other stable-named file (web-static.ts): revalidated on each use,
    // so a renamed server reaches a browser the next time it checks.
    reply.header("cache-control", REVALIDATED_CACHE_CONTROL).header("etag", etag);
    const match = req.headers["if-none-match"];
    if (typeof match === "string" && match.split(",").some((tag) => tag.trim() === etag)) return reply.code(304).send();
    return reply.type(MANIFEST_CONTENT_TYPE).send(body);
  });
}

/** Read and change the Server Name. Anyone signed in can read it; an owner or admin can change it. */
export function registerServerNameRoutes(
  app: FastifyInstance,
  store: ServerNameStore,
  requestHuman: (req: FastifyRequest) => HumanPrincipal | null,
): void {
  const canConfigure = (human: HumanPrincipal | null) => human !== null && (human.role === "owner" || human.role === "admin");
  const view = (human: HumanPrincipal | null): ServerNameView => ({ serverName: store.serverName(), canConfigure: canConfigure(human) });

  app.get("/api/server-name", async (req, reply) => {
    const human = requestHuman(req);
    if (!human) return reply.code(403).send({ error: "The Server Name is shown to signed-in people." });
    return reply.header("cache-control", "private, no-store").send(view(human));
  });

  app.put("/api/server-name", async (req, reply) => {
    const human = requestHuman(req);
    if (!canConfigure(human)) return reply.code(403).send({ error: "Only an owner or admin can change the Server Name." });
    const body = req.body as { serverName?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
        !(body.serverName === null || typeof body.serverName === "string")) {
      return reply.code(400).send({ error: "Send { serverName: string | null }." });
    }
    if (body.serverName === null) {
      store.setServerName(null);
    } else {
      const error = serverNameError(body.serverName);
      if (error) return reply.code(400).send({ error });
      store.setServerName(normalizeServerName(body.serverName));
    }
    return reply.header("cache-control", "private, no-store").send(view(human));
  });
}
