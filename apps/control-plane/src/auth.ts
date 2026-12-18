import { mediaReviewerApiRouteAllowed } from "./media-session-route-policy.js";
import { delegatedImageReviewerApiRouteAllowed } from "./delegated-image-reviews.js";
/**
 * Per-device bearer auth for the UI-facing surface (REST + /ui socket).
 *
 * Threat model: the control plane historically bound to loopback and relied on that plus a
 * localhost-only Origin gate. Binding beyond loopback (LAN, Tailscale) exposes every mutating
 * route, so every caller must present a device token. The local dashboard uses a protected
 * startup credential; other clients use tokens minted from an authenticated local dashboard.
 * /runner keeps its own registration token.
 *
 * Tokens are stored HASHED (sha256) — a leaked DB doesn't leak live credentials. The plaintext
 * is shown exactly once at pairing time.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { sessionRole, type SessionRole } from "@wollipog/protocol";

/** 256-bit URL-safe token; rides in an Authorization header or a WS `?token=` param. */
export function newDeviceToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function tokenMatchesHash(token: string, expectedHash: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(expectedHash)) return false;
  const actual = Buffer.from(hashToken(token), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Which requests must present a device token, given the CANONICAL route path (the Fastify
 * matched-route pattern, e.g. `/api/sessions/:id/stop`, NOT the raw request URL). Feeding the
 * raw URL here would be exploitable: Fastify routes `/%61pi/sessions` to the `/api/...` handler
 * after percent-decoding, but a raw-string `startsWith("/api/")` check would see `/%61pi/` and
 * skip auth. Always pass req.routeOptions.url (see index.ts).
 *
 * /runner authenticates with its own registration token; /healthz stays open (the desktop shell
 * probes it before any pairing exists). Everything else that matters is
 * /api/* and the /ui socket. Non-API paths (the static app shell, when served) must load BEFORE
 * a device can present a token — the pairing token travels in the URL fragment, never sent to
 * the server.
 */
export function requiresDeviceAuth(routePath: string): boolean {
  if (routePath === "/runner" || routePath === "/healthz") return false;
  return routePath === "/ui" || routePath === "/api" || routePath.startsWith("/api/");
}

/** The token from an `Authorization: Bearer <token>` header, or null. */
export function extractBearer(header: string | undefined | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(.+)$/i.exec(header);
  return m ? m[1]!.trim() : null;
}

/** Authenticate a runner-minted exact-session credential used by the general CLI/MCP surface. */
export function isAuthenticatedAgentControlClaim(input: {
  credentialValid: boolean;
  claimedSessionId: unknown;
  session: { id: string; status: string; permissionMode?: string | null; role?: SessionRole } | null | undefined;
  /** Computed from the online owning runner and its live Agent TUI registry, never request input. */
  hasLiveOrchestratorTui?: boolean;
  /** Computed from the server's in-flight worktree-create coordinator for an already-started
   * progress-aware poll on POST /api/sessions/:id/worktrees (#4904). Never authorizes starting
   * new work or reaching any other route while `idle`. */
  hasInFlightWorktreeCreatePoll?: boolean;
}): boolean {
  return input.credentialValid &&
    typeof input.claimedSessionId === "string" &&
    input.claimedSessionId.length > 0 &&
    input.claimedSessionId.length <= 256 &&
    input.session?.id === input.claimedSessionId &&
    (["starting", "running", "input_required"].includes(input.session.status) ||
      (input.session.status === "idle" &&
        ((sessionRole(input.session) === "orchestrator" && input.hasLiveOrchestratorTui === true) ||
          input.hasInFlightWorktreeCreatePoll === true)));
}

/** Authenticate one hook sidecar with a credential independently bound to its live Claude session. */
export function isAuthenticatedPolicyHookClaim(input: {
  credentialValid: boolean;
  claimedSessionId: unknown;
  session: { id: string; driver: string; status: string } | null | undefined;
}): boolean {
  return input.credentialValid &&
    typeof input.claimedSessionId === "string" &&
    input.claimedSessionId.length > 0 &&
    input.claimedSessionId.length <= 256 &&
    input.session?.id === input.claimedSessionId &&
    input.session.driver === "claude-code" &&
    ["idle", "starting", "running", "input_required"].includes(input.session.status);
}

export function isPolicyHookApiRouteAllowed(method: string, routePath: string): boolean {
  return method.toUpperCase() === "POST" && routePath === "/api/sessions/:id/policy-hook";
}

/**
 * Exact HTTP surface a purpose-bound agent credential may reach. It must never become a
 * device-equivalent credential. Match Fastify's canonical route pattern (not the raw URL) and
 * the HTTP method so a newly-added API is denied until it is deliberately added here.
 */
const AGENT_CONTROL_API_ROUTES = new Set([
  "POST /api/sessions/:id/historical-evidence/verify",
  "POST /api/sessions/:id/historical-evidence/image",
  "POST /api/sessions/:id/automation-proposals",
  "GET /api/sessions/:id/automation-proposals/:occurrenceId",
  "POST /api/sessions/:id/automation-proposals/:occurrenceId/execute",
  // A regular session's own Location switch (#4138). Orchestrator credentials never reach it, and
  // the service refuses child sessions.
  "POST /api/sessions/:id/location-switch-requests",
  "GET /api/sessions/:id/location-switch-requests/:occurrenceId",
  "POST /api/sessions/:id/location-switch-requests/:occurrenceId/execute",
  "GET /api/compatibility",
  "GET /api/runners",
  // What a launch would use and which accounts an agent may name (#4353); account references only.
  "GET /api/runners/:id/provider-account-selection",
  "GET /api/sessions",
  "GET /api/sessions/:id",
  "GET /api/sessions/:id/events",
  "POST /api/sessions",
  "POST /api/sessions/:id/config",
  "GET /api/sessions/:id/campaign/issue-scope",
  "POST /api/sessions/:id/campaign/issue-scope/proposals",
  "POST /api/sessions/:id/github-issue-closures",
  "POST /api/sessions/:id/github-issue-closures/:occurrenceId/execute",
  "POST /api/sessions/:id/workflow-decisions",
  "GET /api/sessions/:id/workflow-decisions/:occurrenceId",
  "GET /api/sessions/:id/workflow-decisions",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/consume",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/reconcile",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/execute",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/withdraw",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/retire",
  // A standalone session's own Owner Questions and generic Owner Approvals (#4894); the service
  // refuses campaign children and nested sessions.
  "POST /api/sessions/:id/owner-decisions",
  "POST /api/sessions/:id/prompt",
  "GET /api/sessions/:id/steering",
  "GET /api/sessions/:id/steering/:submissionId",
  "POST /api/sessions/:id/steering/:submissionId/resolve",
  "POST /api/sessions/:id/result/handoff",
  "POST /api/sessions/:id/stop",
  "POST /api/sessions/:id/restart",
  "POST /api/sessions/:id/archive",
  "POST /api/sessions/:id/worktrees",
  "POST /api/sessions/:id/worktrees/attach",
  "POST /api/sessions/:id/worktrees/select",
  "POST /api/sessions/:id/worktrees/discard",
  "POST /api/sessions/:id/temporary-branches",
  "GET /api/governance/policies",
  "PUT /api/governance/policies/:policyId",
  "DELETE /api/governance/policies/:policyId",
  "POST /api/sessions/:id/artifacts/screenshots",
  "POST /api/sessions/:id/artifacts/videos",
  // A session's own runner-mediated cross-model review (#3306); the routes refuse other sessions.
  "POST /api/sessions/:id/cross-model-reviews",
  "GET /api/sessions/:id/cross-model-reviews",
  "GET /api/sessions/:id/cross-model-reviews/:jobId",
  "GET /api/sessions/:id/cross-model-reviews/:jobId/artifacts",
  "POST /api/sessions/:id/cross-model-reviews/:jobId/cancel",
  // A session's own runner-managed ref deletion (#3316); the route refuses other sessions.
  "POST /api/sessions/:id/worktrees/delete-refs",
  "POST /api/sessions/:id/campaign-command",
  // A session's own review sessions (#3368); the routes refuse other sessions.
  "POST /api/sessions/:id/review-sessions",
  "GET /api/sessions/:id/review-sessions",
  "GET /api/sessions/:id/review-sessions/:reviewSessionId",
  "POST /api/sessions/:id/review-sessions/:reviewSessionId/cancel",
  // A session parking on its own enqueued pull request (#4071); the route refuses other sessions.
  "POST /api/sessions/:id/pull-request-watch",
  // A session's own wait_session and wait_pull_request progress (#1280); the route refuses other sessions.
  "POST /api/sessions/:id/waits",
]);

const ORCHESTRATOR_API_ROUTES = new Set([
  "POST /api/sessions/:id/temporary-branches",
  "POST /api/sessions/:id/historical-evidence/verify",
  "POST /api/sessions/:id/historical-evidence/image",
  "POST /api/sessions/:id/automation-proposals",
  "GET /api/sessions/:id/automation-proposals/:occurrenceId",
  "POST /api/sessions/:id/automation-proposals/:occurrenceId/execute",
  "POST /api/sessions/:id/result/handoff",
  "GET /api/compatibility", "GET /api/runners", "GET /api/runners/:id/provider-account-selection",
  "GET /api/sessions", "GET /api/sessions/:id",
  "GET /api/sessions/:id/events", "GET /api/governance/policies",
  "GET /api/sessions/:id/campaign/issue-scope",
  "POST /api/sessions/:id/campaign/issue-scope/proposals",
  "POST /api/sessions/:id/github-issue-closures",
  "POST /api/sessions/:id/github-issue-closures/:occurrenceId/execute",
  "POST /api/sessions/:id/workflow-decisions", "GET /api/sessions/:id/workflow-decisions/:occurrenceId",
  "GET /api/sessions/:id/workflow-decisions",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/consume",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/reconcile",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/execute",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/withdraw",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/retire",
  // A root's owner decisions and one-way handoffs to its owner (#4064, #4894).
  "POST /api/sessions/:id/owner-decisions",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/hand-to-owner",
  // A campaign root asks its owner to add a Project repository, then carries out the approval (#4117).
  "POST /api/sessions/:id/orchestrator-campaign/repository-additions",
  "GET /api/sessions/:id/orchestrator-campaign/repository-additions/:occurrenceId",
  "POST /api/sessions/:id/orchestrator-campaign/repository-additions/:occurrenceId/execute",
  "GET /api/sessions/:id/orchestrator-campaign",
  "POST /api/sessions/:id/orchestrator-campaign/follow-ups",
  "POST /api/sessions/:id/orchestrator-campaign/verify-child",
  "POST /api/sessions/:id/orchestrator-campaign/plan",
  "POST /api/sessions/:id/orchestrator-campaign/budget-allocations",
  "POST /api/sessions/:id/orchestrator-campaign/review-jobs",
  "GET /api/sessions/:id/orchestrator-campaign/review-jobs/:jobId",
  "GET /api/sessions/:id/orchestrator-campaign/review-jobs",
  "GET /api/sessions/:id/orchestrator-campaign/review-jobs/:jobId/report",
  "GET /api/sessions/:id/orchestrator-campaign/work-items",
  "GET /api/sessions/:id/orchestrator-campaign/work-items/:itemId",
  "POST /api/sessions/:id/orchestrator-campaign/work-items/:itemId",
  "POST /api/sessions/:id/orchestrator-campaign/work-items/:itemId/assign",
  "POST /api/sessions/:id/orchestrator-campaign/work-items/:itemId/delivery",
  "POST /api/sessions/:id/orchestrator-campaign/recommendations/:recommendationId/adjudicate",
  // Campaign Status reads; the routes limit an Orchestrator to its own campaign.
  "GET /api/sessions/:id/campaign/summary",
  "GET /api/sessions/:id/campaign/work-items",
  "GET /api/sessions/:id/campaign/work-items/:itemId",
  "GET /api/sessions/:id/campaign/recommendations",
  "GET /api/sessions/:id/campaign/decisions",
  "POST /api/sessions/:id/campaign/work-items/:itemId/forge-refresh",
  "POST /api/sessions","POST /api/sessions/:id/prompt", "POST /api/sessions/:id/stop",
  "GET /api/sessions/:id/steering", "GET /api/sessions/:id/steering/:submissionId",
  "POST /api/sessions/:id/steering/:submissionId/resolve",
  "POST /api/sessions/:id/restart", "POST /api/sessions/:id/config", "POST /api/sessions/:id/archive",
  "POST /api/sessions/:id/background-jobs/:jobId/stop", "POST /api/sessions/:id/queue-hold/release",
  "GET /api/sessions/:id/descendant-requests", "POST /api/sessions/:id/descendant-requests/resolve",
  "POST /api/sessions/:id/descendant-requests/review-ui-evidence",
  "POST /api/sessions/:id/descendant-requests/review-ui-evidence/acknowledge",
  // Delegated video review (#1321): Orchestrator credentials only. Reviewer credentials reach only
  // the media methods, and child or implementation credentials reach neither.
  "POST /api/sessions/:id/video-evidence-review/prepare",
  "POST /api/sessions/:id/video-evidence-review/provenance",
  // Delegated image review (#4074): the Orchestrator prepares and reads; only the reviewer's own
  // credential reaches the delivery and verdict routes.
  "POST /api/sessions/:id/descendant-requests/delegated-image-review",
  "POST /api/sessions/:id/descendant-requests/delegated-image-review/get",
  "POST /api/sessions/:id/worktrees", "POST /api/sessions/:id/worktrees/attach",
  "POST /api/sessions/:id/worktrees/select", "POST /api/sessions/:id/worktrees/discard",
  "POST /api/sessions/:id/worktrees/delete-refs",
]);

/** `role` is the credential session's current role; the legacy preset literal is accepted for it. */
export function isAgentControlApiRouteAllowed(method: string, routePath: string, role?: SessionRole | string | null, mediaPurpose = false,
  imageReviewer = false): boolean {
  if (mediaPurpose) return mediaReviewerApiRouteAllowed(method.toUpperCase(), routePath);
  if (imageReviewer) return delegatedImageReviewerApiRouteAllowed(method.toUpperCase(), routePath);
  // An Assistant thread's session acts only through its thread's audited Assistant connection
  // (#4663). Its runner provisions no agent-control credential; this refuses one regardless, so it
  // can never launch sessions outside the thread's grant and limits.
  if (role === "assistant") return false;
  if (role === "orchestrator") return ORCHESTRATOR_API_ROUTES.has(`${method.toUpperCase()} ${routePath}`);
  return AGENT_CONTROL_API_ROUTES.has(`${method.toUpperCase()} ${routePath}`);
}

/**
 * Proxy/client-IP headers whose presence means a request reached us through some fronting layer
 * (nginx, `tailscale serve`, cloudflared, a CDN). We trust NO proxy, so any of these means the
 * socket peer IP (`req.ip`) is the proxy's, not the client's — it can't be used as a loopback
 * signal. Broad on purpose: a missed header would let a fronted request present the local startup
 * credential. Direct connections carry none of these, so authenticated local bootstrap still works.
 */
export const PROXY_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "x-real-ip",
  "cf-connecting-ip",
  "true-client-ip",
  "x-client-ip",
] as const;

/**
 * A same-host reverse proxy forwarding to 127.0.0.1 makes every remote client look loopback to us.
 * Treat a request carrying any proxy header as untrusted for the local startup credential. The
 * request may still authenticate with an ordinary paired-device token.
 *
 * A bare `proxy_pass` that sets no forwarding header is indistinguishable from a direct local
 * client, so the local credential file must remain unreadable to proxy users and tenants.
 */
export function isTrustedLoopback(
  ip: string | undefined | null,
  headers: Record<string, unknown>,
  loopbackFn: (ip: string | undefined | null) => boolean,
): boolean {
  if (!loopbackFn(ip)) return false;
  return !PROXY_HEADERS.some((h) => headers[h]);
}

/** Update last_seen at most once a minute — auth runs on every request, and a busy dashboard
 * would otherwise turn each poll into a write. */
export function shouldTouchDevice(lastSeenAt: number | null, now: number): boolean {
  return lastSeenAt === null || now - lastSeenAt > 60_000;
}

/** The query portion of a URL (between `?` and any `#`), or "". */
function queryOf(url: string): string {
  const q = url.indexOf("?");
  if (q === -1) return "";
  const after = url.slice(q + 1);
  const h = after.indexOf("#");
  return h === -1 ? after : after.slice(0, h);
}

/**
 * Does a query-parameter KEY denote the device token? Compared AFTER percent-decoding and
 * case-insensitively, so detection matches what `/ui` auth actually accepts: that path reads the
 * token with `URLSearchParams`, which decodes keys — so `to%6ben=` authenticates as `token=`. A
 * raw-substring check would let such a spelling authenticate while escaping the leak guards.
 */
function isTokenKey(rawKey: string): boolean {
  let key = rawKey;
  try {
    key = decodeURIComponent(rawKey);
  } catch {
    /* malformed escape — compare the raw form */
  }
  return key.toLowerCase() === "token";
}

/** True if the URL carries a device-token query param in any spelling `URLSearchParams` accepts
 * (`token=`, `to%6ben=`, `TOKEN=`). The `/ui` socket authenticates from this param, so a shell
 * navigation or a log line must treat every such spelling as sensitive. */
export function carriesTokenParam(url: string): boolean {
  const q = queryOf(url);
  return q !== "" && q.split("&").some((pair) => isTokenKey(pair.split("=", 1)[0] ?? ""));
}

/**
 * Redact every device-token query value before a URL is logged. Matches keys the decode-aware way
 * (so `to%6ben=<secret>` is caught, not just literal `token=`), preserves the original key
 * spelling, and leaves any fragment untouched. Used by the request-log serializer AND the
 * not-found handler (whose default log emits the raw URL).
 */
export function redactTokenInUrl(url: string): string {
  const q = url.indexOf("?");
  if (q === -1) return url;
  const head = url.slice(0, q);
  const after = url.slice(q + 1);
  const h = after.indexOf("#");
  const query = h === -1 ? after : after.slice(0, h);
  const frag = h === -1 ? "" : after.slice(h);
  const redacted = query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      const key = eq === -1 ? pair : pair.slice(0, eq);
      return isTokenKey(key) ? `${key}=<redacted>` : pair;
    })
    .join("&");
  return `${head}?${redacted}${frag}`;
}
