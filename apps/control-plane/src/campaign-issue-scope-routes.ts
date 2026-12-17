import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ControlPlaneDb } from "./db.js";
import type { AuthPrincipal } from "./identity.js";
import type { SessionsService } from "./sessions.js";
import { resolvedCampaignLaunchRepository } from "./campaign-authority.js";
import { CONFLICTING_LAUNCH_REPOSITORIES_SCOPE_ERROR, scopeView } from "./campaign-issue-scope.js";
import { failureBody } from "./capability-refusal.js";
import { OwnerManagement } from "./owner-management.js";

export function registerCampaignIssueScopeRoutes(app: FastifyInstance, deps: {
  db: ControlPlaneDb; svc: SessionsService; requestPrincipal(req: FastifyRequest): AuthPrincipal | null;
}): OwnerManagement<AuthPrincipal> {
  const { db, svc, requestPrincipal } = deps;
  // A runner-floor refusal keeps its versions beside the sentence (#3254).
  const respond = (reply: { code(n:number): {send(value:unknown):unknown} }, result: Parameters<typeof failureBody>[0] & {ok:boolean;status:number;data?:unknown}) =>
    reply.code(result.status).send(result.ok ? result.data : failureBody(result));
const management = new OwnerManagement<AuthPrincipal>();
management.define("GET", "/api/sessions/:id/campaign/issue-scope", async (req, reply) => {
  const { id } = req.params as { id: string };
  const principal = req.principal;
  const canAccess = (sessionId: string) => db.canAccessSession(principal, sessionId) && (!req.access || req.access.session(sessionId));
  if (!principal || !canAccess(id)) return reply.code(404).send({ error: "session not found" });
  const rootId = db.campaignRootForMember(id);
  if (!rootId || !canAccess(rootId) || principal.kind === "agent" &&
      (!principal.orchestrator || db.resolvedCampaignSessionId(principal.credentialSessionId ?? "") !== rootId)) return reply.code(403).send({ error: "campaign scope requires access to its Orchestrator" });
  const root = db.getSession(rootId)!;
  if (principal.kind !== "agent" && (!db.canAccessRunner(principal, root.runnerId) || req.access && !req.access.runner(root.runnerId))) {
    const boundRepository = resolvedCampaignLaunchRepository(root);
    if (boundRepository === null) return reply.code(409).send({ error: CONFLICTING_LAUNCH_REPOSITORIES_SCOPE_ERROR });
    return reply.send(scopeView(db, root, boundRepository));
  }
  const epicRaw = (req.query as { epic?: string }).epic;
  const epic = epicRaw === undefined ? undefined : /^[1-9][0-9]*$/u.test(epicRaw) ? Number(epicRaw) : Number.NaN;
  const repository = (req.query as { repository?: string }).repository;
  await req.recheck?.();
  const result = await svc.campaignIssueScope(id, epic, canAccess, true, repository);
  await req.recheck?.();
  if (result.ok && result.data) result.data.canPropose = principal.kind !== "agent" && principal.role !== "viewer" && db.isSessionOwner(principal, rootId);
  return respond(reply, result);
});
management.registerHttp(app, requestPrincipal, {status: 404, error: "session not found"});

app.post("/api/sessions/:id/campaign/issue-scope/proposals", async (req, reply) => {
  const { id } = req.params as { id: string };
  const principal = requestPrincipal(req);
  if (!principal || !db.canAccessSession(principal, id)) return reply.code(404).send({ error: "session not found" });
  if (principal.kind === "agent" ? principal.credentialSessionId !== id || !principal.orchestrator : principal.role === "viewer" || !db.isSessionOwner(principal, id) || !db.canAccessRunner(principal, db.getSession(id)!.runnerId)) {
    return reply.code(403).send({ error: "only the campaign owner or its root Orchestrator may propose a scope change" });
  }
  // A Custom root's first-message proposal (#4282) takes the seed's propose-then-check route.
  const seeded = principal.kind === "agent" ? await svc.proposeCampaignSeedScope(id, req.body as import("@wollipog/protocol").CampaignIssueScopeRequest) : null;
  if (seeded) return respond(reply, seeded);
  return respond(reply, await svc.proposeCampaignIssueScope(id, req.body as import("@wollipog/protocol").CampaignIssueScopeRequest,
    (sessionId) => db.canAccessSession(principal, sessionId), principal.kind === "human" ? principal : undefined));
});


  return management;
}
