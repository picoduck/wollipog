import {
  CONTROL_PLANE_SERVICE,
  PROTOCOL_VERSION,
  type RunnerControlPlaneAttestation,
} from "@wollipog/protocol";
import type { FastifyInstance } from "fastify";
import { extractBearer, hashToken } from "./auth.js";
import type { ControlPlaneDb } from "./db.js";
import { normalizeRunnerCredentialId } from "./runner-credentials.js";

const ATTESTATION_HEADERS = {
  "cache-control": "private, no-store",
  pragma: "no-cache",
  vary: "Authorization",
} as const;

/** Runner-token authenticated identity probe. It deliberately lives outside /api, whose device
 * gate serves human clients, and performs no credential activation or last-used mutation. */
export function registerRunnerAttestationRoute(
  app: FastifyInstance,
  deps: Pick<ControlPlaneDb, "instanceId" | "verifyRunnerCredentialForAttestation"> &
    Partial<Pick<ControlPlaneDb, "removedSshCredential">>,
  now: () => number = Date.now,
): void {
  app.get("/runner/attestation/:runnerId", async (req, reply) => {
    const runnerId = normalizeRunnerCredentialId((req.params as { runnerId?: unknown }).runnerId);
    const bearer = extractBearer(req.headers.authorization);
    if (!runnerId || !bearer || !deps.verifyRunnerCredentialForAttestation(runnerId, hashToken(bearer), now())) {
      if (runnerId && bearer && deps.removedSshCredential?.(runnerId, hashToken(bearer))) {
        return reply.code(410).headers(ATTESTATION_HEADERS).send({ error: "SSH machine removed" });
      }
      return reply.code(401).headers(ATTESTATION_HEADERS).send({ error: "runner credential is invalid" });
    }
    const priorHash = req.headers["x-wollipog-prior-runner-credential-sha256"];
    const priorCredentialValid = typeof priorHash === "string" && /^[a-f0-9]{64}$/u.test(priorHash)
      ? deps.verifyRunnerCredentialForAttestation(runnerId, priorHash, now())
      : false;
    return reply.headers(ATTESTATION_HEADERS).send({
      service: CONTROL_PLANE_SERVICE,
      instanceId: deps.instanceId(),
      protocolVersion: PROTOCOL_VERSION,
      ...(typeof priorHash === "string" ? { priorCredentialValid } : {}),
    } satisfies RunnerControlPlaneAttestation);
  });
}
