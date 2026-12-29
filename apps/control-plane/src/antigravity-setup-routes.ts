import { hasHarnessWork } from "./box-lifecycle.js";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  runnerCapabilityRequirementError,
  runnerSupportsProtocol,
  validAntigravityOperationId,
  validAntigravitySetupView,
  type AntigravitySetupAction,
} from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import type { Hub } from "./hub.js";
import type { HumanPrincipal } from "./identity.js";

/** Google Antigravity setup on one Machine (protocol v403, Refs #4780).
 *
 * Only a person who can manage the Machine may check the runtime or run Google's sign-in: the
 * sign-in link and authorization code are bearer-like, so agent principals and the Assistant have
 * no route here. The authorization code passes through to the runner once and is never logged or
 * stored. Install (v404) is an explicit human action under the same Machine manage permission: the
 * runner installs or updates its managed copy from Google's verified release, never on its own. */
export function registerAntigravitySetupRoutes(
  app: FastifyInstance,
  db: ControlPlaneDb,
  hub: Hub,
  requestHuman: (req: FastifyRequest) => HumanPrincipal | null,
  updating = new Set<string>(),
): void {
  const command = async (
    req: FastifyRequest,
    reply: FastifyReply,
    action: AntigravitySetupAction,
    extra: { operationId?: string; code?: string; offerId?: string } = {},
  ) => {
    const id = (req.params as { id: string }).id;
    const principal = requestHuman(req);
    if (!principal || !db.canManageRunner(principal, id)) {
      return reply.code(403).send({ error: "Machine owner or organization admin permission is required" });
    }
    const runner = db.getRunner(id);
    if (!runner) return reply.code(404).send({ error: "runner not found" });
    if (!hub.isRunnerOnline(id)) return reply.code(409).send({ error: "runner is offline" });
    if (!runnerSupportsProtocol(runner.protocolVersion, "antigravitySetup")) {
      return reply.code(409).send(runnerCapabilityRequirementError(runner.protocolVersion, "antigravitySetup", "Google Antigravity setup"));
    }
    if (action === "install" && !runnerSupportsProtocol(runner.protocolVersion, "antigravityManagedInstall")) {
      return reply.code(409).send(runnerCapabilityRequirementError(runner.protocolVersion, "antigravityManagedInstall", "Google Antigravity managed install"));
    }
    if (action === "install") {
      if (updating.has(id)) return reply.code(409).send({ error: "A Machine update is in progress." });
      const managed = runner.antigravitySetup?.managedInstall;
      const offer = (req.body as { offerId?: unknown } | undefined)?.offerId;
      if (!managed?.available) return reply.code(409).send({ error: "Check Antigravity setup before installing." });
      if (managed?.active || offer !== undefined) {
        if (!runnerSupportsProtocol(runner.protocolVersion, "verifiedHarnessReleases") ||
            !managed?.active || managed.operation?.status === "running" ||
            typeof offer !== "string" || offer !== managed.latest?.offerId) {
          return reply.code(409).send({ error: "Check again on an updated runner before updating Antigravity." });
        }
        const boxId = db.boxIdForRunner(id);
        if (boxId && db.getBox(boxId)?.status !== "online") return reply.code(409).send({ error: "Machine is offline." });
        if (hasHarnessWork(db.listSessions({ includeArchived: true }), id)) {
          return reply.code(409).send({ error: "Wait for active work to finish, then retry." });
        }
        extra.offerId = offer;
      }
    }
    const requestId = `antigravity_setup_${randomUUID()}`;
    let result;
    if (action === "install") updating.add(id);
    try {
      result = await hub.requestFromRunner(id, requestId, {
        type: "antigravity_setup", requestId, runnerId: id, action, ...extra,
      });
    } catch (error) {
      return reply.code(504).send({ error: (error as Error).message });
    } finally {
      if (action === "install") updating.delete(id);
    }
    if (result.type !== "antigravity_setup_result") return reply.code(502).send({ error: "unexpected runner reply" });
    const setup = validAntigravitySetupView(result.setup) ? result.setup : undefined;
    if (setup) {
      try {
        db.updateRunnerAntigravitySetup(id, setup, Date.now());
        hub.runnerChanged(id);
      } catch {
        // The runner's own antigravity_setup_updated frame remains authoritative.
      }
    }
    // Authority may have changed while the runner answered: a Machine transfer, a demotion or a
    // revoked device. The reply can carry the bearer-like sign-in link, so the caller is resolved
    // again from its credential (not the principal captured above) before the reply leaves.
    const current = requestHuman(req);
    if (!current || current.userId !== principal.userId || !db.canManageRunner(current, id)) {
      return reply.code(403).send({ error: "Machine owner or organization admin permission is required" });
    }
    if (!result.ok) return reply.code(409).send({ error: result.error ?? "Google Antigravity setup could not continue." });
    return { setup };
  };

  app.post("/api/runners/:id/antigravity-setup/check", (req, reply) => command(req, reply, "check"));

  app.post("/api/runners/:id/antigravity-setup/sign-in", (req, reply) => command(req, reply, "start_sign_in"));

  // Install Google's latest release as the runner's managed copy, or update it (v404). The reply
  // confirms the install started; its progress and outcome arrive as setup updates.
  app.post("/api/runners/:id/antigravity-setup/install", (req, reply) => command(req, reply, "install"));

  app.post("/api/runners/:id/antigravity-setup/sign-in/:operationId/code", (req, reply) => {
    const { operationId } = req.params as { operationId: string };
    if (!validAntigravityOperationId(operationId)) return reply.code(400).send({ error: "operationId is invalid" });
    const code = (req.body as { code?: unknown } | undefined)?.code;
    if (typeof code !== "string" || !code.trim() || code.trim().length > 4_096 || /[\u0000\r\n]/u.test(code.trim())) {
      return reply.code(400).send({ error: "code must be a single line of 1 to 4096 characters" });
    }
    return command(req, reply, "submit_code", { operationId, code: code.trim() });
  });

  app.delete("/api/runners/:id/antigravity-setup/sign-in/:operationId", (req, reply) => {
    const { operationId } = req.params as { operationId: string };
    if (!validAntigravityOperationId(operationId)) return reply.code(400).send({ error: "operationId is invalid" });
    return command(req, reply, "cancel_sign_in", { operationId });
  });
}
