/**
 * Dynamic HTTP compression and principal-scoped conditional caching (`ETag` / `304 Not Modified`)
 * for control-plane `/api/*` JSON responses (#5193).
 *
 * Design invariants:
 * - Scoped strictly by Fastify's matched route pattern (`req.routeOptions?.url`, mirroring
 *   `http-auth.ts`): static assets under `/assets/` (which already ship precompressed `.br`/`.gz`
 *   sidecars via `web-static.ts`), stable root static files (`sw.js`, manifest, icons), the HTML
 *   app shell, and WebSocket routes (`/ui`, `/runner`) are never intercepted or double-compressed.
 * - Streaming (`Readable`) payloads and non-JSON media types (images, video, octet-stream, SSE)
 *   pass through untouched with no buffering.
 * - Conditional caching runs before compression so a `304 Not Modified` hit skips compression
 *   work completely.
 * - ETags are weak (`W/"..."`) SHA-256 digests keyed by the authenticated principal's full
 *   authorization scope (kind, actor/user/org/role/device or agent scope), route pattern, UI
 *   protocol header, and exact serialized JSON bytes, failing closed (omitting ETag) whenever no
 *   authenticated principal is attached. Weak validators remain valid across `br`/`gzip`/`identity`
 *   content codings per RFC 9110 §8.8.3.3.
 */

import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isApiRoute } from "./http-auth.js";
import type { AuthPrincipal } from "./identity.js";

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Minimum uncompressed byte length before dynamic compression activates (strictly over 1 KB). */
export const API_COMPRESSION_THRESHOLD_BYTES = 1024;
/** Dynamic Brotli quality balancing fast CPU with strong JSON compression (#5193). */
export const API_BROTLI_QUALITY = 4;
/** Dynamic gzip compression level balancing fast CPU with strong JSON compression (#5193). */
export const API_GZIP_LEVEL = 6;
/** Private revalidated cache policy for principal-scoped collection endpoints. */
export const API_CONDITIONAL_CACHE_CONTROL = "private, no-cache";

/** High-read JSON collection routes that emit principal-scoped weak ETags and serve `304`. */
export const API_CONDITIONAL_CACHE_ROUTES: ReadonlySet<string> = new Set([
  "/api/sessions",
  "/api/runners",
  "/api/projects",
  "/api/skills",
]);

export type SupportedCompressionEncoding = "br" | "gzip";
export type NegotiatedCompressionEncoding = SupportedCompressionEncoding | "identity" | "not-acceptable";

const SERVER_ENCODING_PREFERENCE: readonly (SupportedCompressionEncoding | "identity")[] = [
  "br",
  "gzip",
  "identity",
];
const VALID_QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u;
const JSON_MEDIA_TYPE = /^application\/(?:[a-z0-9.+-]+\+)?json$/u;

function headerToString(value: string | number | string[] | undefined): string {
  if (value === undefined) return "";
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}

/** True when a response `Content-Type` header is `application/json` or an `application/*+json` type. */
export function isJsonContentType(contentType: string | number | string[] | undefined): boolean {
  const raw = headerToString(contentType);
  if (!raw) return false;
  const mediaType = raw.split(";", 1)[0]!.trim().toLowerCase();
  return JSON_MEDIA_TYPE.test(mediaType);
}

/** True when a `Cache-Control` header forbids payload transformations (RFC 9111 §5.2.2.6). */
export function hasNoTransformDirective(cacheControl: string | number | string[] | undefined): boolean {
  const raw = headerToString(cacheControl);
  return raw.length > 0 && /(?:^|,)\s*no-transform(?:\s*,|$)/iu.test(raw);
}

function hasNoStoreDirective(cacheControl: string | number | string[] | undefined): boolean {
  const raw = headerToString(cacheControl);
  return raw.length > 0 && /(?:^|,)\s*no-store(?:\s*,|$)/iu.test(raw);
}

/**
 * Negotiate `br`, `gzip`, or `identity` from an HTTP `Accept-Encoding` header per RFC 9110 §12.5.3.
 * Returns `"identity"` when the header is absent, empty, or when `identity` has the highest
 * explicit quality (or serves as the RFC 9110 default fallback). Returns `"not-acceptable"` when
 * `br`, `gzip`, and `identity` are all explicitly rejected (e.g. `identity;q=0` or `*;q=0` without
 * an acceptable supported coding). Ties in quality weight prefer `br` > `gzip` > `identity`.
 */
export function negotiateCompressionEncoding(
  acceptEncoding: string | string[] | undefined,
): NegotiatedCompressionEncoding {
  const raw = headerToString(acceptEncoding).trim();
  if (!raw) return "identity";

  const explicit = new Map<string, number>();
  const rejected = new Set<string>();

  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(";");
    const coding = segments[0]!.trim().toLowerCase();
    if (!coding) continue;

    let q = 1;
    let valid = true;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]!.trim();
      if (!param) continue;
      const eq = param.indexOf("=");
      if (eq === -1) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      if (key !== "q") continue;
      const val = param.slice(eq + 1).trim();
      if (!VALID_QVALUE.test(val)) {
        valid = false;
        break;
      }
      q = Number(val);
    }
    if (!valid) continue;

    if (q === 0) {
      rejected.add(coding);
      explicit.set(coding, 0);
    } else if (!rejected.has(coding)) {
      const existing = explicit.get(coding);
      if (existing === undefined || q > existing) explicit.set(coding, q);
    }
  }

  const wildcardQ = rejected.has("*") ? 0 : (explicit.get("*") ?? 0);
  // RFC 9110 §12.5.3: `*` matches unlisted content codings (`br`/`gzip`); `identity` is not a
  // content coding and only competes on q-value when explicitly listed. When unlisted, `identity`
  // remains an implicit fallback unless excluded by `*;q=0`, so a positive wildcard never lets
  // implicit `identity` outrank an explicitly accepted coding such as `gzip;q=0.5`.
  const identityQ = rejected.has("identity") ? 0 : (explicit.get("identity") ?? 0);
  const identityAcceptable = rejected.has("identity")
    ? false
    : explicit.has("identity")
      ? identityQ > 0
      : !rejected.has("*");

  const qualityFor = (candidate: SupportedCompressionEncoding | "identity"): number => {
    if (candidate === "identity") return identityQ;
    if (rejected.has(candidate)) return 0;
    return explicit.has(candidate) ? explicit.get(candidate)! : wildcardQ;
  };

  let bestEncoding: SupportedCompressionEncoding | "identity" | null = null;
  let bestQ = 0;

  for (const candidate of SERVER_ENCODING_PREFERENCE) {
    const q = qualityFor(candidate);
    if (q > bestQ) {
      bestQ = q;
      bestEncoding = candidate;
    }
  }

  if (bestEncoding !== null) return bestEncoding;
  return identityAcceptable ? "identity" : "not-acceptable";
}

/**
 * Append header names to `Vary` without clobbering existing values (such as `@fastify/cors`'s
 * `Origin` or route-level `Authorization`) and without duplicating tokens case-insensitively.
 */
export function appendVaryHeader(reply: FastifyReply, ...tokens: string[]): void {
  const existingRaw = headerToString(reply.getHeader("vary"));
  const existing = existingRaw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (existing.includes("*")) return;

  const seen = new Set(existing.map((entry) => entry.toLowerCase()));
  let changed = false;
  for (const token of tokens) {
    const normalized = token.trim();
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    existing.push(normalized);
    changed = true;
  }
  if (changed) reply.header("vary", existing.join(", "));
}

/** Canonical scope string binding an ETag to one principal's authorization boundary. */
export function principalCacheScope(principal: AuthPrincipal): string {
  if (principal.kind === "human") {
    return JSON.stringify([
      "human",
      principal.actorId,
      principal.userId,
      principal.organizationId,
      principal.role,
      principal.deviceId ?? null,
    ]);
  }
  return JSON.stringify([
    "agent",
    principal.actorId,
    principal.organizationId,
    principal.credentialSessionId ?? null,
    Boolean(principal.orchestrator),
    principal.delegatedScope,
  ]);
}

/** Compute an opaque weak ETag (`W/"<32-hex>"`) bound to principal scope, route, protocol, and body. */
export function computePrincipalScopedWeakEtag(
  scope: string,
  routePath: string,
  uiProtocolHeader: string,
  payload: string | Uint8Array,
): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([scope, routePath, uiProtocolHeader]));
  hash.update("\0");
  hash.update(payload);
  return `W/"${hash.digest("hex").slice(0, 32)}"`;
}

function extractWeakOpaqueTag(rawTag: string): string | null {
  const trimmed = rawTag.trim();
  const opaque = trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
  if (opaque.length < 2 || !opaque.startsWith("\"") || !opaque.endsWith("\"")) return null;
  // RFC 9110 §8.8.3: opaque-tag cannot contain unescaped double-quotes inside its delimiters.
  if (opaque.indexOf("\"", 1) !== opaque.length - 1) return null;
  return opaque;
}

/**
 * Evaluate `If-None-Match` against `currentEtag` using RFC 9110 §13.1.2 / §8.8.3.2 weak comparison.
 * Parses comma-separated entity-tags while respecting quoted strings (never naive `.split(",")`).
 */
export function ifNoneMatchMatches(
  header: string | string[] | undefined,
  currentEtag: string,
): boolean {
  const raw = headerToString(header).trim();
  if (!raw) return false;
  if (raw === "*") return true;

  const targetOpaque = extractWeakOpaqueTag(currentEtag);
  if (!targetOpaque) return false;

  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && (raw[index] === "," || /\s/u.test(raw[index]!))) index += 1;
    if (index >= raw.length) break;

    const start = index;
    let inQuotes = false;
    while (index < raw.length) {
      const ch = raw[index]!;
      if (ch === "\"") {
        inQuotes = !inQuotes;
      } else if (ch === "," && !inQuotes) {
        break;
      }
      index += 1;
    }
    if (inQuotes) return false; // malformed unterminated entity-tag

    const candidateOpaque = extractWeakOpaqueTag(raw.slice(start, index));
    if (candidateOpaque !== null && candidateOpaque === targetOpaque) return true;
  }

  return false;
}

export interface ApiHttpOptimizationDeps {
  requestPrincipal(req: FastifyRequest): AuthPrincipal | null;
  /** Override compression threshold in tests; defaults to `API_COMPRESSION_THRESHOLD_BYTES` (1024). */
  thresholdBytes?: number;
}

/**
 * Register dynamic `/api/*` JSON compression and principal-scoped conditional caching (`ETag`/`304`)
 * on a Fastify instance.
 */
export function registerApiHttpOptimization(app: FastifyInstance, deps: ApiHttpOptimizationDeps): void {
  const thresholdBytes = deps.thresholdBytes ?? API_COMPRESSION_THRESHOLD_BYTES;

  app.addHook("onSend", async (req, reply, payload) => {
    const routePath = req.routeOptions?.url;
    if (!routePath || !isApiRoute(routePath)) return payload;
    if (typeof payload !== "string" && !(payload instanceof Uint8Array)) return payload;
    if (!isJsonContentType(reply.getHeader("content-type"))) return payload;

    const isSafeRead = req.method === "GET" || req.method === "HEAD";
    const byteLength = typeof payload === "string" ? Buffer.byteLength(payload) : payload.byteLength;
    const compressionEligible =
      reply.statusCode >= 200 &&
      reply.statusCode !== 204 &&
      reply.statusCode !== 304 &&
      reply.getHeader("content-encoding") === undefined &&
      !hasNoTransformDirective(reply.getHeader("cache-control")) &&
      byteLength > thresholdBytes;

    const negotiatedEncoding = compressionEligible
      ? negotiateCompressionEncoding(req.headers["accept-encoding"])
      : null;

    // 1. For eligible 2xx safe reads (`GET`/`HEAD`), reject `not-acceptable` BEFORE evaluating
    //    `If-None-Match` so preconditions are ignored when the unconditional request would fail
    //    with 406 (RFC 9110 §13.2.1). Non-JSON responses, streams, 204s, error responses, and
    //    committed mutations are never replaced with a synthetic 406 (RFC 9110 §15.5.7).
    if (isSafeRead &&
        reply.statusCode >= 200 &&
        reply.statusCode < 300 &&
        negotiatedEncoding === "not-acceptable") {
      appendVaryHeader(reply, "Accept-Encoding");
      reply.code(406);
      reply.removeHeader("content-encoding");
      reply.removeHeader("etag");
      reply.header("content-type", "application/json; charset=utf-8");
      const errorBody = JSON.stringify({ error: "not acceptable" });
      reply.header("content-length", Buffer.byteLength(errorBody));
      return req.method === "HEAD" ? "" : errorBody;
    }

    // 2. Principal-scoped weak ETag & `304 Not Modified` on high-read collection routes
    //    (runs before compression so warm 304 hits skip compression work completely).
    if (isSafeRead &&
        reply.statusCode === 200 &&
        API_CONDITIONAL_CACHE_ROUTES.has(routePath)) {
      const existingCacheControl = reply.getHeader("cache-control");
      if (!hasNoStoreDirective(existingCacheControl)) {
        if (existingCacheControl === undefined) {
          reply.header("cache-control", API_CONDITIONAL_CACHE_CONTROL);
        }
        appendVaryHeader(reply, "Authorization", "Accept-Encoding", "X-Wollipog-Ui-Protocol");

        const principal = deps.requestPrincipal(req);
        if (principal && reply.getHeader("etag") === undefined) {
          const uiProtocolHeader = headerToString(req.headers["x-wollipog-ui-protocol"]);
          const etag = computePrincipalScopedWeakEtag(
            principalCacheScope(principal),
            routePath,
            uiProtocolHeader,
            payload,
          );
          reply.header("etag", etag);
          if (ifNoneMatchMatches(req.headers["if-none-match"], etag)) {
            reply.code(304);
            reply.removeHeader("content-length");
            reply.removeHeader("content-encoding");
            reply.removeHeader("content-type");
            // Fastify's automatic HEAD route `onSend` hook expects a non-null payload string.
            return req.method === "HEAD" ? "" : null;
          }
        }
      }
    }

    // 3. Dynamic Brotli / gzip compression for eligible `/api/*` JSON responses over threshold.
    if (!compressionEligible) return payload;

    appendVaryHeader(reply, "Accept-Encoding");
    if (negotiatedEncoding !== "br" && negotiatedEncoding !== "gzip") return payload;

    const compressed = negotiatedEncoding === "br"
      ? await brotliCompressAsync(payload, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: API_BROTLI_QUALITY,
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: byteLength,
        },
      })
      : await gzipAsync(payload, { level: API_GZIP_LEVEL });

    reply.header("content-encoding", negotiatedEncoding);
    reply.header("content-length", compressed.byteLength);
    return compressed;
  });
}
