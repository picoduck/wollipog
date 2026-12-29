import type { ExecutionTargetRef, HostExecutionTargetRefusalReason, SessionLaunchSpec } from "@wollipog/protocol";
import type { RunnerExecutionIsolation } from "./config.js";
import type { ContainerTargetRegistry } from "./container-target.js";
import type { CloudTargetRegistry } from "./cloud-target.js";

export function hostExecutionTargetRefusal(
  target: ExecutionTargetRef | undefined,
  runnerId: string,
  useWorktree: boolean,
  isolation: RunnerExecutionIsolation,
): { reason: HostExecutionTargetRefusalReason; error: string } | null {
  if (!target) return null; // rolling compatibility with pre-v60 control planes
  const refuse = (reason: HostExecutionTargetRefusalReason, error: string) => ({ reason, error });
  const strategy = useWorktree ? "worktree" : "in_place";
  const expectedId = `runner:${encodeURIComponent(runnerId)}:host:${strategy}`;
  if (target.runnerId !== runnerId) return refuse("runner_mismatch", "execution target does not belong to this runner");
  // A container/cloud identity is not a foreign host identity. Identify its adapter first.
  if (target.adapter !== "host" || (target.kind !== "local" && target.kind !== "ssh")) {
    return refuse("unsupported_adapter", "execution target requires an unsupported adapter");
  }
  if (target.id !== expectedId) return refuse("runner_mismatch", "execution target does not belong to this runner");
  if (target.workspaceStrategy !== strategy) return refuse("workspace_mismatch", "execution target workspace strategy conflicts with the launch");
  if (target.boundaries.filesystem !== (useWorktree ? "worktree" : "host")) {
    return refuse("filesystem_mismatch", "execution target filesystem boundary conflicts with the launch");
  }
  if (target.boundaries.network !== isolation.network) return refuse("stale_network_policy", "execution target network boundary is stale");
  if (target.boundaries.secrets !== "runner_local" || target.boundaries.billing !== "agent_account") {
    return refuse("unsupported_host_boundaries", "execution target secret or billing boundary is unsupported for a host launch");
  }
  return null;
}

export function validateHostExecutionTarget(
  target: ExecutionTargetRef | undefined,
  runnerId: string,
  useWorktree: boolean,
  isolation: RunnerExecutionIsolation,
): string | null {
  return hostExecutionTargetRefusal(target, runnerId, useWorktree, isolation)?.error ?? null;
}

/** Names the conflict when a target that is valid for its own workspace strategy is paired with a
 * launch that will use the other one (#1353). Any other defect keeps its own refusal. */
function hostWorkspaceStrategyConflict(
  target: ExecutionTargetRef | undefined,
  runnerId: string,
  useWorktree: boolean,
  isolation: RunnerExecutionIsolation,
): string | null {
  const attestsWorktree = target?.workspaceStrategy === "worktree";
  if (!target || attestsWorktree === useWorktree ||
      hostExecutionTargetRefusal(target, runnerId, attestsWorktree, isolation)) return null;
  return useWorktree
    ? "execution target conflicts with the launch: it describes a session running in place on the host filesystem, " +
      "but this launch would run in a worktree. No agent was started and any worktree the session has was kept. " +
      "Restart the session to launch it in its worktree."
    : "execution target conflicts with the launch: it describes a session running in an isolated worktree, " +
      "but this launch would run in place on the host filesystem. No agent was started. " +
      "Restart the session, or start a new one with the workspace strategy you want.";
}

/** An in-place host placement in its worktree form, for a worktree selected after the launch it came
 * with was admitted. Every other field stays as sent, and any other target is returned unchanged. It
 * attests nothing by itself: validate it before launching on it. */
export function hostTargetInWorktree(target: ExecutionTargetRef): ExecutionTargetRef {
  if (target.adapter !== "host" || target.workspaceStrategy !== "in_place" ||
      target.id !== `runner:${encodeURIComponent(target.runnerId)}:host:in_place`) return target;
  return {
    ...target,
    id: `runner:${encodeURIComponent(target.runnerId)}:host:worktree`,
    workspaceStrategy: "worktree",
    boundaries: { ...target.boundaries, filesystem: "worktree" },
  };
}

/** The host placement recorded when a worktree launch falls back in a proven non-Git folder.
 * As with hostTargetInWorktree, callers must validate the result before launching. */
export function hostTargetInPlace(target: ExecutionTargetRef): ExecutionTargetRef {
  if (target.adapter !== "host" || target.workspaceStrategy !== "worktree" ||
      target.id !== `runner:${encodeURIComponent(target.runnerId)}:host:worktree`) return target;
  return {
    ...target,
    id: `runner:${encodeURIComponent(target.runnerId)}:host:in_place`,
    workspaceStrategy: "in_place",
    boundaries: { ...target.boundaries, filesystem: "host" },
  };
}

/** `effectiveUseWorktree` is the strategy the launch will actually use. It differs from
 * `spec.useWorktree` when the runner reattaches a worktree the session already has. */
export function executionTargetLaunchError(
  spec: Pick<SessionLaunchSpec, "executionTarget" | "executionHandoff" | "useWorktree" | "context" | "agentId" | "config" | "acpSessionContext">,
  runnerId: string,
  isolation: RunnerExecutionIsolation,
  containerTargets?: ContainerTargetRegistry,
  cloudTargets?: CloudTargetRegistry,
  effectiveUseWorktree: boolean = spec.useWorktree,
): string | null {
  if (spec.executionTarget?.adapter === "container") {
    if (!containerTargets) return "execution target requires an unsupported container adapter";
    if ((spec.acpSessionContext?.additionalDirectories?.length ?? 0) > 0 ||
        (spec.acpSessionContext?.mcpServers?.length ?? 0) > 0) {
      return "container targets do not permit ACP additional directories or MCP servers";
    }
    return containerTargets.validationError(
      spec.executionTarget,
      spec.useWorktree,
      spec.context ?? { kind: "native" },
      spec.agentId,
    );
  }
  if (spec.executionTarget?.adapter === "cloud") {
    if (!cloudTargets) return "execution target requires an unsupported cloud adapter";
    if ((spec.acpSessionContext?.additionalDirectories?.length ?? 0) > 0 ||
        (spec.acpSessionContext?.mcpServers?.length ?? 0) > 0) {
      return "cloud targets do not permit ACP additional directories or MCP servers";
    }
    return cloudTargets.validationError(
      spec.executionTarget,
      spec.useWorktree,
      spec.context ?? { kind: "native" },
      spec.agentId,
      spec.config,
    );
  }
  if (spec.executionHandoff) return "execution handoff is valid only for a cloud target";
  return hostWorkspaceStrategyConflict(spec.executionTarget, runnerId, effectiveUseWorktree, isolation) ??
    validateHostExecutionTarget(spec.executionTarget, runnerId, effectiveUseWorktree, isolation);
}
