import { PROTOCOL_VERSION } from "@wollipog/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { decideScopedBoxLifecycle } from "./box-lifecycle.js";
import type { BoxOrchestrator } from "./box-orchestrator.js";
import type { ControlPlaneDb } from "./db.js";
import { humanGlobalResourceAuthorizationError, type HumanPrincipal } from "./identity.js";
import { RUNNER_RELEASE_TAG } from "./release-version.js";

// Separate endpoint so a review against an older server can never trigger its
// unconditional update-runner action. No force option and no client-supplied binary.
const route = "/api/boxes/:id/reviewed-update";

export function registerReviewedRunnerUpdate(app: FastifyInstance, deps: {
  db: ControlPlaneDb;
  pendingInstallations: Set<string>;
  orchestrator: Pick<BoxOrchestrator, "prepareRunnerUpdate" | "startPreparedRunnerUpdate">;
  requestHuman(req: FastifyRequest): HumanPrincipal | null;
}) {
  const { db, orchestrator, pendingInstallations } = deps;
  app.post(route, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.action !== "review" && body.action !== "install") {
      return reply.code(400).send({ error: "Choose a runner update to review." });
    }
    const allowed = () => {
      const principal = deps.requestHuman(req);
      return principal && typeof body.runnerId === "string" &&
        !humanGlobalResourceAuthorizationError("POST", route, principal) &&
        db.canManageRunner(principal, body.runnerId) ? principal.userId : null;
    };
    const user = allowed();
    if (!user) return reply.code(403).send({ error: "Admin access is required." });
    const idle = () => {
      const box = db.getBox(id);
      if (!box || box.runnerId !== body.runnerId || box.status !== "online" || pendingInstallations.has(box.runnerId) ||
          box.deployedVersion !== body.from || db.boxHasPendingLegacyDataAdoption(id)) return false;
      const runner = db.getRunner(box.runnerId);
      return runner?.status === "online" && runner.version === body.version &&
        runner.protocolVersion != null && runner.protocolVersion <= PROTOCOL_VERSION &&
        runner.antigravitySetup?.managedInstall?.operation?.status !== "running" &&
        decideScopedBoxLifecycle(db.listSessions({ includeArchived: true }), box.runnerId, false, "update", () => false).ok;
    };
    const blocked = { error: "Finish active sessions and check the Machine connection and installed version." };
    if (!idle()) return reply.code(409).send(blocked);
    let prepared;
    try {
      prepared = await orchestrator.prepareRunnerUpdate(id);
    } catch {
      return reply.code(502).send({ error: "Could not verify the runner build. Check Connections." });
    }
    // Artifact resolution may download a release. Repeat every check before the
    // synchronous lifecycle admission, including resolving the current device again.
    if (allowed() !== user) return reply.code(403).send({ error: "Machine access changed." });
    if (!prepared || !idle()) return reply.code(409).send(blocked);
    if (prepared.status === "already_current") return { status: prepared.status };
    const target = { sha256: prepared.sha256, triple: prepared.triple, source: prepared.source, releaseTag: RUNNER_RELEASE_TAG };
    if (body.action === "review") return { status: "ready", target };
    const expected = body.target as Record<string, unknown> | undefined;
    if (!Object.entries(target).every(([key, value]) => expected?.[key] === value)) {
      return reply.code(409).send({ error: "The runner build changed. Review updates again." });
    }
    const runnerId = body.runnerId as string;
    pendingInstallations.add(runnerId);
    try {
      const status = await orchestrator.startPreparedRunnerUpdate(prepared);
      if (status !== "started") return reply.code(409).send({ error: "Could not start this deployment. Check Connections." });
      return { status, target };
    } finally {
      pendingInstallations.delete(runnerId);
    }
  });
}
