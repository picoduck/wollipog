import type { AgentDefinition, ProviderReadiness } from "@wollipog/protocol";
import { ProviderHomeLeaseError, type LeaseWorkerError } from "./provider-home-lease-worker-protocol.js";

/** Other work holds the HOME, so the refusal ends by itself once that work finishes. Every other code
 * needs a person, a grant, a restart or another account. */
export function providerHomeInUse(code: LeaseWorkerError): boolean {
  return code === "holder_alive" || code === "boundary_survivor" || code === "process_survivor" || code === "busy";
}

/** Why a row is unavailable when its HOME was not admitted. Only a lease refusal has a text that may leave the runner. */
export function blockedHomeReason(error: unknown, otherwise: string): string {
  return error instanceof ProviderHomeLeaseError ? `Provider HOME ownership blocked discovery. ${error.message}` : otherwise;
}

export function providerInstallationState(agent: AgentDefinition): ProviderReadiness["installation"] {
  const capability = agent.codexAppServer ?? agent.claudeCode;
  if (!capability) return "unknown";
  if (capability.failure?.retryable || ["probe_timeout", "probe_failed"].includes(capability.failure?.code ?? "")) return "unknown";
  // Codex answered without a version Wollipog can read, so nothing proves it incompatible.
  if (agent.codexAppServer?.failure?.code === "version_unverified" && !agent.codexAppServer.installedVersion) return "unknown";
  // unsupported_mode can be a missing host prerequisite (notably Windows Git Bash). An update
  // is not proved to fix that; retain the runner's actionable detail without guessing from prose.
  if (agent.claudeCode?.failure?.code === "unsupported_mode") return "unknown";
  if (capability.status === "unavailable") return "missing";
  if (capability.status === "unsupported") return "incompatible";
  return "compatible";
}

export function providerReadinessObservation(agent: AgentDefinition, authentication: ProviderReadiness["authentication"],
  error?: unknown, checkedAt = Date.now()): ProviderReadiness {
  let reason: ProviderReadiness["reason"] = authentication === "authenticated" ? "ready"
    : authentication === "unauthenticated" ? "sign_in_required" : "unknown";
  if (error instanceof ProviderHomeLeaseError) {
    if (providerHomeInUse(error.code)) reason = "in_use";
    else if (["profile_not_granted", "profile_changed", "profile_unsupported_control_plane"].includes(error.code)) reason = "restricted";
  }
  return { checkedAt, installation: providerInstallationState(agent), authentication, reason };
}

export function mergeInstallationAndAccountReadiness(installation: ProviderReadiness, account?: ProviderReadiness): ProviderReadiness {
  return account ? { ...account, installation: installation.installation,
    installationAdmission: installation.installationAdmission } : installation;
}
