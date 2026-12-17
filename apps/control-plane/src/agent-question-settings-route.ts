import type { FastifyInstance, FastifyRequest } from "fastify";
import { isAgentQuestionPreference } from "@wollipog/protocol";
import type { AuthPrincipal } from "./identity.js";
import type { ControlPlaneDb } from "./db.js";
import type { Hub } from "./hub.js";

/** Agent Questions (#5197): a signed-in user's own preference, modeled on Artifact Uploads. */
export function registerAgentQuestionSettingsRoutes(app: FastifyInstance, db: ControlPlaneDb, hub: Hub,
  requestPrincipal: (request: FastifyRequest) => AuthPrincipal | null): void {
  app.get("/api/agent-question-settings", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (principal?.kind !== "human") return reply.code(403).send({ error: "Agent question preferences require a signed-in user" });
    return reply.header("cache-control", "private, no-store").send({ preference: db.agentQuestionPreference(principal.userId) });
  });
  app.put("/api/agent-question-settings", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (principal?.kind !== "human") return reply.code(403).send({ error: "only an authenticated human may change agent question preferences" });
    const body = request.body as { preference?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
        !isAgentQuestionPreference(body.preference)) {
      return reply.code(400).send({ error: "invalid agent question preference" });
    }
    const preference = body.preference;
    db.setAgentQuestionPreference(principal.userId, preference);
    hub.syncAgentQuestions(principal.userId);
    return reply.header("cache-control", "private, no-store").send({ preference });
  });
}
