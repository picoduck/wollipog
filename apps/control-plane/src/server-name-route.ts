/**
 * Server Name (#5404): one short label per control plane, carried by the web app manifest so each
 * server installs as its own named app ("Wollipog — Studio", "Studio" on the home screen).
 *
 * `/manifest.webmanifest` is an explicit public route: browsers fetch the manifest without
 * credentials, so it cannot sit behind the device-auth gate, and the gate only covers `/api`,
 * `/ui` and the runner paths anyway. It shadows the static file of the same name, which stays the
 * source of every other field, so icons and colours still come from the build.
 *
 * The desktop build strips the manifest (§23.6: it means nothing inside the Tauri webview), but the
 * desktop app's control plane serves that same build to phones over HTTP. There the route falls
 * back to `BUILT_IN_WEB_APP_MANIFEST`, and the HTTP app shell gains the link (`web-dist.ts`), so a
 * phone paired with a desktop installation can install it too. The Tauri webview loads its own
 * bundled files and sees neither.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { PERSONAL_ORGANIZATION_ID, normalizeServerName, serverNameError, type ServerNameView } from "@wollipog/protocol";
import { ifNoneMatchMatches } from "./api-http-optimization.js";
import type { HumanPrincipal } from "./identity.js";
import { REVALIDATED_CACHE_CONTROL } from "./web-static.js";

export const MANIFEST_FILE = "manifest.webmanifest";
export const MANIFEST_CONTENT_TYPE = "application/manifest+json";

/**
 * `apps/web/public/manifest.webmanifest`, byte for byte, for a build that left it out. A test
 * compares the two, so a change to one that skips the other fails.
 */
export const BUILT_IN_WEB_APP_MANIFEST = `{
  "name": "Wollipog",
  "short_name": "Wollipog",
  "description": "Wollipog — a single pane of glass for coding agents across your machines.",
  "id": "/",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "background_color": "#0b1118",
  "theme_color": "#0b1118",
  "icons": [
    { "src": "/icons/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
    { "src": "/icons/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
    { "src": "/icons/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
  ]
}
`;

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

/** The build's manifest, or the built-in copy when the build has none (the desktop bundle). */
async function builtManifest(webDist: string): Promise<string> {
  try {
    return await readFile(join(webDist, MANIFEST_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return BUILT_IN_WEB_APP_MANIFEST;
    throw error;
  }
}

/** Serve the manifest from the built web app with this server's name in it. */
export function registerWebAppManifestRoute(app: FastifyInstance, webDist: string, store: ServerNameStore): void {
  app.get(`/${MANIFEST_FILE}`, async (req, reply) => {
    let built: string;
    try {
      built = await builtManifest(webDist);
    } catch (error) {
      // This route needs no sign-in, so a filesystem error (which names the bundle's absolute path)
      // goes to the log, never the response.
      req.log.error({ code: (error as NodeJS.ErrnoException).code }, "web app manifest could not be read");
      return reply.code(500).send({ error: "The web app manifest could not be read." });
    }
    const body = webAppManifest(built, store.serverName());
    const etag = weakEtag(body);
    // The same policy as every other stable-named file (web-static.ts): revalidated on each use,
    // so a renamed server reaches a browser the next time it checks.
    reply.header("cache-control", REVALIDATED_CACHE_CONTROL).header("etag", etag);
    if (ifNoneMatchMatches(req.headers["if-none-match"], etag)) return reply.code(304).send();
    return reply.type(MANIFEST_CONTENT_TYPE).send(body);
  });
}

/**
 * Read and change the Server Name. Every signed-in member can read it. It names the whole server,
 * so only an owner or admin of the server's own (personal) organization can change it, as the
 * global-resource gate requires for the server's other settings.
 */
export function registerServerNameRoutes(
  app: FastifyInstance,
  store: ServerNameStore,
  requestHuman: (req: FastifyRequest) => HumanPrincipal | null,
): void {
  const canConfigure = (human: HumanPrincipal | null) => human !== null &&
    (human.role === "owner" || human.role === "admin") && human.organizationId === PERSONAL_ORGANIZATION_ID;
  const view = (human: HumanPrincipal | null): ServerNameView => ({ serverName: store.serverName(), canConfigure: canConfigure(human) });

  app.get("/api/server-name", async (req, reply) => {
    const human = requestHuman(req);
    if (!human) return reply.code(403).send({ error: "The Server Name is shown to signed-in people." });
    return reply.header("cache-control", "private, no-store").send(view(human));
  });

  app.put("/api/server-name", async (req, reply) => {
    const human = requestHuman(req);
    if (!canConfigure(human)) return reply.code(403).send({ error: "Only an owner or admin of this server can change the Server Name." });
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
