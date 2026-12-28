import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PromptSuggestionSettingsView } from "@wollipog/protocol";
import type { AuthPrincipal } from "./identity.js";
import type { ControlPlaneDb } from "./db.js";
import type { Hub } from "./hub.js";

/** Prompt Suggestions (#5536): a signed-in user's own switch, modeled on Agent Questions. */
export function registerPromptSuggestionSettingsRoutes(app: FastifyInstance, db: ControlPlaneDb, hub: Hub,
  requestPrincipal: (request: FastifyRequest) => AuthPrincipal | null): void {
  app.get("/api/prompt-suggestion-settings", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (principal?.kind !== "human") return reply.code(403).send({ error: "Prompt suggestion settings require a signed-in user" });
    const view: PromptSuggestionSettingsView = { enabled: db.promptSuggestionsEnabled(principal.userId) };
    return reply.header("cache-control", "private, no-store").send(view);
  });
  app.put("/api/prompt-suggestion-settings", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (principal?.kind !== "human") return reply.code(403).send({ error: "only an authenticated human may change prompt suggestion settings" });
    const body = request.body as { enabled?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
        typeof body.enabled !== "boolean") {
      return reply.code(400).send({ error: "invalid prompt suggestion setting" });
    }
    const view: PromptSuggestionSettingsView = { enabled: body.enabled };
    db.setPromptSuggestionsEnabled(principal.userId, view.enabled);
    hub.syncPromptSuggestions(principal.userId);
    return reply.header("cache-control", "private, no-store").send(view);
  });
}
