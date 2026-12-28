import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { runnerSupportsProtocol, type SessionPromptOutline, type SessionPromptReply } from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import type { AuthPrincipal } from "./identity.js";

/** The newest prompts one outline names. The longest session seen so far holds fewer than 800. */
export const PROMPT_OUTLINE_LIMIT = 2_000;

export interface PromptOutlineDependencies {
  db: Pick<ControlPlaneDb, "canAccessSession" | "getSession" | "getRunnerHistoryState" | "getRunner" |
    "listPromptOutline" | "promptReplyPreview">;
  hydrateHistory: (id: string) => Promise<void>;
  requestPrincipal: (req: FastifyRequest) => AuthPrincipal | null;
}

/** The transcript minimap's reads (#8): which messages the person typed, and one turn's reply. Both
 * return clipped text only, never images, tool output or automatic prompts. */
export function registerPromptOutlineRoutes(app: FastifyInstance, deps: PromptOutlineDependencies): void {
  const { db } = deps;
  /** The session's current epoch, or null once a refusal has been sent. */
  const currentEpoch = (req: FastifyRequest, reply: FastifyReply, id: string, eventEpoch: number): number | null => {
    const principal = deps.requestPrincipal(req);
    const state = principal && db.canAccessSession(principal, id) ? db.getRunnerHistoryState(id) : undefined;
    if (!state) {
      void reply.code(404).send({ error: "session not found" });
      return null;
    }
    if (!Number.isSafeInteger(eventEpoch) || eventEpoch < 0) {
      void reply.code(400).send({ error: "eventEpoch must be a non-negative integer" });
      return null;
    }
    if (state.eventEpoch !== eventEpoch) {
      void reply.code(409).send({ error: "session event history was replaced", code: "stale_event_epoch",
        eventEpoch: state.eventEpoch });
      return null;
    }
    return state.eventEpoch;
  };
  const epochOf = (req: FastifyRequest) => Number((req.query as { eventEpoch?: string }).eventEpoch);

  app.get("/api/sessions/:id/prompt-outline", async (req, reply) => {
    reply.header("cache-control", "private, no-store");
    const { id } = req.params as { id: string };
    if (currentEpoch(req, reply, id, epochOf(req)) === null) return reply;
    // Join the deduplicated hydration, so a cold cache's prefix is never shown as the whole session.
    await deps.hydrateHistory(id);
    const eventEpoch = currentEpoch(req, reply, id, epochOf(req));
    if (eventEpoch === null) return reply;
    const state = db.getRunnerHistoryState(id)!;
    const runnerId = db.getSession(id)?.runnerId;
    const indexed = runnerId !== undefined &&
      runnerSupportsProtocol(db.getRunner(runnerId)?.protocolVersion, "indexedHistory");
    return { ...db.listPromptOutline(id, PROMPT_OUTLINE_LIMIT), eventEpoch,
      cacheComplete: indexed ? state.complete : state.hydratedSeq >= state.tailSeq } satisfies SessionPromptOutline;
  });

  app.get("/api/sessions/:id/prompt-outline/:seq", async (req, reply) => {
    reply.header("cache-control", "private, no-store");
    const { id, seq: rawSeq } = req.params as { id: string; seq: string };
    const eventEpoch = currentEpoch(req, reply, id, epochOf(req));
    if (eventEpoch === null) return reply;
    const seq = Number(rawSeq);
    if (!Number.isSafeInteger(seq) || seq < 1) return reply.code(400).send({ error: "seq must be a positive integer" });
    const text = db.promptReplyPreview(id, seq);
    if (text === undefined) return reply.code(404).send({ error: "message not found" });
    return { seq, eventEpoch, reply: text } satisfies SessionPromptReply;
  });
}
