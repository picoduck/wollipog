/**
 * Locating the built web app so the control plane can SERVE it (same-origin).
 *
 * Why same-origin matters: a phone reaches the control plane at `http://<host>:<port>`. If the
 * dashboard is served from that same origin, its REST + `/ui` calls need no CORS and a single
 * `http://<host>:<port>/#pair=<token>` link both loads the app and pairs the device. When the
 * bundle is absent (a release executable started without `wollipog-web.tar.gz`, or a source checkout
 * that never ran `pnpm --filter @wollipog/web build`), the API still works — only the browser-served
 * UI is unavailable.
 *
 * The Tauri desktop shell does NOT use this: it loads its own `frontendDist` from
 * `tauri.localhost` and talks to the sidecar's API over 127.0.0.1.
 */

import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { readCompatibleEnv, type LegacyEnvironmentWarning } from "./env-compat.js";

export interface WebDistEnvironment {
  [name: string]: string | undefined;
  WOLLIPOG_WEB_DIST?: string;
  MAM_WEB_DIST?: string;
}

/**
 * Is this process a PACKAGED control plane (the Node SEA sidecar) rather than a plain `node` /
 * `tsx` run of the source? Under `node`, `process.execPath` is the Node binary in a shared bin
 * directory — a `web/` folder beside it is nothing to do with us, and serving it would hand a
 * stale (or planted) page same-origin trust: it can try to read the browser's stored local-startup
 * or paired-device credential and then drive the authenticated REST API.
 */
export function isPackagedExec(execPath: string): boolean {
  // Split on BOTH separators, not node:path.basename — basename is host-OS-specific (POSIX
  // basename leaves a `\` path intact), and a robust classification of the executable name must
  // not depend on which OS is inspecting the path.
  const exe = (execPath.split(/[\\/]/).pop() ?? "").toLowerCase();
  return exe !== "node" && exe !== "node.exe";
}

/**
 * What an operator without a dashboard bundle should do. Shared by the startup log, the `GET /` 404
 * and `wollipog admin doctor` so they cannot drift. A release install has no checkout to build, so
 * the release archive leads and the source build is only the alternative.
 */
export const MISSING_WEB_BUNDLE_REMEDY =
  "set WOLLIPOG_WEB_DIST to the directory that directly contains the bundle's index.html (the web/ directory " +
  "extracted from the release's wollipog-web.tar.gz, or apps/web/dist after `pnpm --filter @wollipog/web build` " +
  "in a source checkout), or place that web/ directory beside the packaged executable; then restart the control plane";

/** A candidate bundle passed over because this process cannot read its `index.html`. */
export interface UnreadableWebBundle {
  dir: string;
  /** The file system's error code, or `NOT_A_FILE`. */
  code: string;
}

export interface WebDistResolution {
  /** The bundle to serve, or null when no candidate is usable. */
  dir: string | null;
  /** Unreadable candidates that come before `dir`, in lookup order; all of them when `dir` is null. */
  unreadable: UnreadableWebBundle[];
}

const NOT_A_FILE = "NOT_A_FILE";
const ACCESS_DENIED = new Set(["EACCES", "EPERM"]);

/**
 * Names a skipped bundle for the startup log and the local admin commands. It contains the path, so
 * it must never reach a response that needs no sign-in.
 */
export function skippedWebBundleMessage({ dir, code }: UnreadableWebBundle): string {
  const reason = ACCESS_DENIED.has(code) ? "permission denied" : code === NOT_A_FILE ? "it is not a regular file" : code;
  return `skipped the web bundle in ${dir}: its index.html cannot be read (${reason})`;
}

/**
 * What the operator should do to get a dashboard. An unreadable bundle needs its files fixed, not the
 * missing-bundle advice to set a variable that may already be set. The first one leads: it is the
 * one the lookup prefers, and fixing it is enough. Contains a path, like `skippedWebBundleMessage`.
 */
export function webBundleRemedy(unreadable: readonly UnreadableWebBundle[]): string {
  const first = unreadable[0];
  if (!first) return MISSING_WEB_BUNDLE_REMEDY;
  const fix = ACCESS_DENIED.has(first.code)
    ? `let the account that runs the control plane open ${first.dir} and read every file in it`
    : `replace the damaged web bundle in ${first.dir}`;
  return `${fix}, or set WOLLIPOG_WEB_DIST to a bundle that account can read; then restart the control plane`;
}

/** The `GET /` 404. Anyone who can reach the port sees it, so it never names a directory. */
export function webBundleNotServedError(unreadable: readonly UnreadableWebBundle[]): string {
  return unreadable.length === 0
    ? `no web bundle is served; ${MISSING_WEB_BUNDLE_REMEDY}`
    : "no web bundle is served; the control plane cannot read its web bundle. " +
      "The startup log and `wollipog admin doctor` name the directory to fix";
}

/** Cache the app shell only for immutable packaged assets, never a watched source build. */
export function shouldCacheWebIndex(execPath: string, lifecycleEvent?: string): boolean {
  return isPackagedExec(execPath) || lifecycleEvent !== "dev";
}

/**
 * Candidate directories for the built web app, most-specific first. Pure (no fs) so the
 * ordering is unit-testable:
 *  1. `$WOLLIPOG_WEB_DIST`    — explicit override (packaging, tests, unusual layouts)
 *  2. `<execDir>/web`         — next to a packaged single-executable control plane ONLY
 *  3. `<cwd>/apps/web/dist`   — repo root (`pnpm dev` from the monorepo root)
 *  4. `<cwd>/../web/dist`     — cwd is apps/control-plane (its own `pnpm dev`)
 */
export function webDistCandidates(
  env: WebDistEnvironment,
  cwd: string,
  execPath: string,
  warn?: LegacyEnvironmentWarning,
): string[] {
  const out: string[] = [];
  const override = readCompatibleEnv(env, "WOLLIPOG_WEB_DIST", "MAM_WEB_DIST", warn);
  // The static server accepts only an absolute root, so a relative override would stop startup.
  if (override) out.push(isAbsolute(override) ? override : resolve(cwd, override));
  if (isPackagedExec(execPath)) out.push(join(dirname(execPath), "web"));
  out.push(join(cwd, "apps", "web", "dist"));
  out.push(join(cwd, "..", "web", "dist"));
  // The override often names one of the default locations; trying it twice would report it twice.
  const paths = out.map((dir) => resolve(dir));
  return out.filter((_, index) => paths.indexOf(paths[index]!) === index);
}

/** The file system reads the lookup makes; injectable so tests need no real permissions. */
export interface WebDistFiles {
  exists(path: string): boolean;
  /** Null when the regular file at `path` can be read, else the code of the error that stops it. */
  readFailure(path: string): string | null;
}

/**
 * Reads one byte rather than testing the mode: ACLs, network mounts and mandatory access control can
 * all refuse a read that a permission test allows. Startup must not block on a FIFO or device: `stat`
 * rules out one already there, and the non-blocking open and `fstat` one swapped in afterwards.
 */
function readFailure(path: string): string | null {
  try {
    if (!statSync(path).isFile()) return NOT_A_FILE;
    // Windows has neither FIFOs in the file system nor this flag.
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      if (!fstatSync(fd).isFile()) return NOT_A_FILE;
      readSync(fd, Buffer.alloc(1));
    } finally {
      closeSync(fd);
    }
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "unknown error";
  }
}

const REAL_FILES: WebDistFiles = { exists: existsSync, readFailure };

/**
 * Does `dir` look like a source root rather than a BUILT bundle? `@fastify/static` publishes the
 * whole rooted directory, so `WOLLIPOG_WEB_DIST=apps/web` (an easy slip — the var says "web dist")
 * would expose `src/`, `package.json`, and configs. A built Vite bundle never contains either.
 */
function looksLikeSourceRoot(dir: string, files: WebDistFiles): boolean {
  return files.exists(join(dir, "package.json")) || files.exists(join(dir, "src"));
}

/**
 * The first candidate that holds a built bundle this process can read, plus the unreadable ones it
 * passed over. A candidate that is absent or is a source root is skipped silently.
 */
export function resolveWebDist(
  env: WebDistEnvironment = process.env,
  cwd: string = process.cwd(),
  execPath: string = process.execPath,
  files: WebDistFiles = REAL_FILES,
  warn: LegacyEnvironmentWarning = (message) => console.warn(`[control-plane] ${message}`),
): WebDistResolution {
  const unreadable: UnreadableWebBundle[] = [];
  const overridden = Boolean(readCompatibleEnv(env, "WOLLIPOG_WEB_DIST", "MAM_WEB_DIST"));
  for (const [index, dir] of webDistCandidates(env, cwd, execPath, warn).entries()) {
    const code = files.readFailure(join(dir, "index.html"));
    if (code === "ENOENT" || code === "ENOTDIR") continue;
    if (looksLikeSourceRoot(dir, files)) continue;
    if (code === null) return { dir, unreadable };
    // A default location behind a directory this process cannot enter (started from another user's
    // home, for example) may hold no bundle at all. Only the operator's own choice is reported then.
    const chosen = overridden && index === 0;
    if (chosen || files.exists(dir)) unreadable.push({ dir, code });
  }
  return { dir: null, unreadable };
}

/**
 * Mark the served index.html as CP-hosted. New web bundles read `window.__WOLLIPOG_SAME_ORIGIN__`
 * while bundles built before TODO-001 read the legacy marker. Emit both during the compatibility
 * window so a source checkout cannot strand a previously built, gitignored `apps/web/dist` bundle.
 * Either makes the app point its API/WS at `location.origin` instead of the 127.0.0.1:4317 default — which would be
 * the PHONE itself when the page is opened remotely. Injected at serve time rather than baked
 * into the bundle so the SAME build still works under Vite dev and inside the Tauri shell.
 */
/** Paths the app shell must never stand in for: the API and the two WebSocket channels. */
const RESERVED_PREFIXES = ["/api", "/hooks", "/ui", "/runner"];

/** Percent-decode a pathname; malformed escapes stay as-is rather than throwing. */
export function safeDecodePath(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/**
 * Canonical form of a request pathname for policy decisions: percent-decoded, backslashes
 * folded to `/`, duplicate slashes collapsed, `.` and `..` segments resolved, trailing slash
 * dropped. Every path-shape check below runs on this, so no alternate spelling of a path can
 * be classified differently from its canonical form — `//index.html`, `/./index.html`,
 * `/index.html/`, `/ui/`, and `/%75i/` all normalize to the thing they actually address.
 */
export function normalizeRequestPath(pathname: string): string {
  const decoded = safeDecodePath(pathname).replace(/\\/g, "/");
  const parts: string[] = [];
  for (const seg of decoded.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return `/${parts.join("/")}`;
}

/**
 * Is this a request for the app's entry document (in any spelling/case)? Such requests must be
 * answered by the marker-injecting handler, never served raw off disk: an unmarked shell makes
 * the web app fall back to `http://127.0.0.1:4317`, which on a phone is the phone itself.
 * `@fastify/static` is configured to refuse these paths so they fall through to the shell route.
 */
export function isIndexHtmlPath(pathname: string): boolean {
  return /^\/index\.html$/i.test(normalizeRequestPath(pathname));
}

/**
 * Should a route miss render the client-side app shell?
 *
 * Only GET/HEAD requests, on the CANONICAL path, that are neither reserved nor file-shaped:
 *  - A missing `/assets/index-abc.js` must 404 honestly rather than return HTML, which the
 *    browser would try to parse as JavaScript — turning a deploy slip into a baffling error.
 *  - Reserved paths are matched as PREFIXES. `/ui/` (trailing slash) misses the exact `/ui`
 *    socket route, so an exact-match check let `GET /ui/?token=<device token>` render the shell:
 *    the page never adopts or scrubs the token, stranding a reusable credential in history and
 *    referrers, and skipping the redacting 404 path.
 *  - Any spelling of the entry document IS a shell navigation, so it gets the marker.
 */
export function isSpaNavigation(method: string, pathname: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const p = normalizeRequestPath(pathname);
  for (const reserved of RESERVED_PREFIXES) {
    if (p === reserved || p.startsWith(`${reserved}/`)) return false;
  }
  if (isIndexHtmlPath(p)) return true;
  // Resource ids are opaque bounded strings and may legitimately end in `.txt`, `.json`, etc.
  // An exact marker-plus-one-segment detail route is navigation, even when the opaque id decodes
  // to an asset-looking name. Nested asset-looking misses still 404 instead of returning HTML.
  // The browser route codec uses a `~` marker plus alphabet-only UTF-16LE base64url, so normalization
  // cannot expose a slash or dot segment from inside the opaque id.
  if (/^\/(?:sessions|runs)\/~[A-Za-z0-9_-]+\/?$/.test(p)) return true;
  return !/\.[a-zA-Z0-9]+$/.test(p);
}

export function injectSameOriginMarker(html: string): string {
  const assignments = [
    html.includes("__WOLLIPOG_SAME_ORIGIN__") ? "" : "window.__WOLLIPOG_SAME_ORIGIN__=1;",
    html.includes("__MAM_SAME_ORIGIN__") ? "" : "window.__MAM_SAME_ORIGIN__=1;",
  ].join("");
  if (!assignments) return html; // idempotent once both compatibility markers are present
  const tag = `<script>${assignments}</script>`;
  const i = html.indexOf("</head>");
  return i === -1 ? tag + html : html.slice(0, i) + tag + html.slice(i);
}

/**
 * Link the manifest from a shell whose build stripped it (#5404). The desktop build removes the
 * link for its Tauri webview (§23.6), yet its control plane serves that same build to phones, which
 * need the manifest to install the app under the Server Name. Only the HTTP shell passes through
 * here, so the webview keeps the stripped file. A shell that already links a manifest is unchanged.
 */
export function injectManifestLink(html: string): string {
  if (/<link\b[^>]*\brel=["']?manifest\b/i.test(html)) return html;
  const tag = `<link rel="manifest" href="/manifest.webmanifest" />`;
  const i = html.indexOf("</head>");
  return i === -1 ? html : html.slice(0, i) + tag + html.slice(i);
}

/** Security headers for the browser app shell, including hashes for its intentional inline scripts. */
export function appShellSecurityHeaders(html: string): Record<string, string> {
  const hashes = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .filter((match) => !/\ssrc\s*=/i.test(match[0].slice(0, match[0].indexOf(">") + 1)))
    .map((match) => `'sha256-${createHash("sha256").update(match[1] ?? "").digest("base64")}'`);
  const scriptSrc = ["'self'", ...new Set(hashes)].join(" ");
  return {
    "Content-Security-Policy": `script-src ${scriptSrc}; img-src 'self' data: blob: https:; media-src 'self' blob: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
    "X-Content-Type-Options": "nosniff",
  };
}

/** Read the current marked shell, retaining the last complete copy across watched-build races. */
export function readWebIndexHtml(
  webDist: string,
  lastGood: string | null,
  read: (path: string, encoding: "utf8") => string = readFileSync,
): string | null {
  try {
    return injectManifestLink(injectSameOriginMarker(read(join(webDist, "index.html"), "utf8")));
  } catch {
    return lastGood;
  }
}
