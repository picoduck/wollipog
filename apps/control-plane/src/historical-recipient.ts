import { createHash } from "node:crypto";
import {
  CAMPAIGN_EVIDENCE_PROVIDER_DISCLOSURE_REVISION, CAMPAIGN_EVIDENCE_RETENTION_DISCLOSURE,
  CAMPAIGN_SESSION_ARTIFACT_DISCLOSURE_REVISION, runnerSupportsProtocol, type SessionView,
} from "@wollipog/protocol";
import { claudeStableAliasFamily } from "./claude-model-aliases.js";
import type { ControlPlaneDb } from "./db.js";

export const historicalDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function recipient(db: ControlPlaneDb, session: Pick<SessionView, "runnerId" | "agentId" | "driver" | "model" | "resolvedModel" | "providerAccountId">) {
  const runner = db.getRunner(session.runnerId);
  const installation = runner?.agents.find(a => a.id === session.agentId);
  const driver = session.driver;
  if (runner?.status !== "online" || !runnerSupportsProtocol(runner.protocolVersion, "historicalEvidence") ||
      !installation || installation.driver !== driver || (installation.context && installation.context.kind !== "native") ||
      (driver !== "codex-app-server" && driver !== "claude-code")) return null;
  const selected = installation.capabilities?.models.find(candidate => candidate.id === session.model);
  const model = session.resolvedModel || session.model;
  if (!model || model === "default" || (driver === "claude-code" && claudeStableAliasFamily(model))) return null;
  if (!selected || (selected.providerResolvedModelId && selected.providerResolvedModelId !== model)) return null;
  return { runnerId: session.runnerId, agentId: installation.id, driver, model, selectedModel: session.model,
    accountDigest: historicalDigest(session.providerAccountId ?? null),
    providerRevision: CAMPAIGN_EVIDENCE_PROVIDER_DISCLOSURE_REVISION,
    retention: CAMPAIGN_EVIDENCE_RETENTION_DISCLOSURE,
    destinationRevision: CAMPAIGN_SESSION_ARTIFACT_DISCLOSURE_REVISION };
}

export type Recipient = NonNullable<ReturnType<typeof recipient>>;
