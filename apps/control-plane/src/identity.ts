import type { BackgroundJobStopActor, LocationSwitchStateView, OrganizationRole } from "@wollipog/protocol";
import { PERSONAL_ORGANIZATION_ID } from "@wollipog/protocol";
import type { ResourceScope } from "@wollipog/protocol";
import { matchWorkspaceId } from "./workspace-match.js";

export { PERSONAL_ORGANIZATION_ID } from "@wollipog/protocol";
export const LOCAL_OWNER_USER_ID = "usr_local_owner";
/** The bootstrap owner's name on every install until they choose one (#3001): a fixed word, so
 * nothing about the computer or its user reaches the other members. */
export const BOOTSTRAP_OWNER_NAME = "Owner";
/** The placeholder installs gave the bootstrap owner before #3001, renamed once at startup. */
export const LEGACY_BOOTSTRAP_OWNER_NAME = "Local owner";

export interface HumanPrincipal {
  kind: "human";
  actorId: string;
  userId: string;
  userName: string;
  organizationId: string;
  organizationName: string;
  role: OrganizationRole;
  deviceId: string | null;
  localBootstrap: boolean;
}

export interface AgentPrincipal {
  kind: "agent";
  actorId: string;
  /** Present only for the general runner-minted credential, which is confined to one session. */
  credentialSessionId?: string;
  /** Derived from the credential's persisted session, never from request data. */
  orchestrator?: boolean;
  userId?: undefined;
  organizationId: string;
  delegatedScope: ResourceScope;
  deviceId?: undefined;
  localBootstrap?: false;
}

export type AuthPrincipal = HumanPrincipal | AgentPrincipal;

/** Bounded runner-owned job/hold/decision coordinate, shared by owner and Assistant callers. */
export function validParentControlCoordinate(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

/** Preserve the authenticated principal when domain workflow records require a compact actor. */
export function workflowActorForPrincipal(
  principal: AuthPrincipal | null,
  fallbackUserId: string,
): { kind: "agent" | "human"; id: string } {
  return principal?.kind === "agent"
    ? { kind: "agent", id: principal.actorId }
    : { kind: "human", id: principal?.userId ?? fallbackUserId };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isMutationMethod(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

export function canOperate(role: OrganizationRole): boolean {
  return role !== "viewer";
}

export function canAdministerIdentity(role: OrganizationRole): boolean {
  return role === "owner" || role === "admin";
}

/** The one route that enqueues or merges a session's pull request (#604): Owner and Admin only. */
export const PULL_REQUEST_MERGE_ROUTE = "/api/sessions/:id/pull-request/merge";

/** These management APIs belong to the authenticated organization rather than only the personal
 * installation organization. Their handlers retain role and exact-resource owner checks. */
export function isOrganizationAdministrationRoute(routePath: string): boolean {
  return ["/api/identity", "/api/assistant-connections", "/api/runner-credentials", "/api/devices"]
    .some(path => routePath === path || routePath.startsWith(`${path}/`));
}

const PROMPT_SUGGESTION_SETTINGS_ROUTE = "/api/prompt-suggestion-settings";

/** Shared owner API global-resource ceiling. Assistant transports must not bypass it. */
export function humanGlobalResourceAuthorizationError(method: string, routePath: string, principal: HumanPrincipal): string | null {
  const memberScopedRoute = routePath === "/api/remote-access" || routePath === "/api/instance" || routePath === "/api/compatibility" ||
    routePath === "/api/identity" || routePath === "/api/runners" ||
    // Every member reads the Server Name (#5404); its handler limits changes to the personal
    // organization's owners and admins, as this gate does for other global resources.
    routePath === "/api/server-name" ||
    // Each person's own Prompt Suggestions choice (#5536); its handler addresses only that person.
    routePath === PROMPT_SUGGESTION_SETTINGS_ROUTE ||
    // Voice dictation: each person's own choices and key, and the shared key they may use. Its
    // handler limits changes to the organization's key to owners and admins.
    routePath === "/api/dictation" || routePath.startsWith("/api/dictation/") ||
    (routePath === "/api/session-naming" || routePath.startsWith("/api/session-naming/")) ||
    routePath === "/api/projects" || routePath.startsWith("/api/projects/") ||
    routePath === "/api/sessions" || routePath.startsWith("/api/sessions/") ||
    routePath === "/api/historical-evidence-access" || routePath === "/api/historical-evidence-access/:id" ||
    routePath === "/api/historical-evidence-settings/session/:id" ||
    routePath === "/api/search" || routePath === "/api/usage" || routePath === "/api/usage/retention" ||
    routePath === "/api/usage/daily-budget" || routePath === "/api/usage/users" ||
    routePath === "/api/usage/pricing/refresh" || routePath === "/api/usage/subscriptions" ||
    routePath === "/api/usage/subscriptions/refresh" ||
    routePath === "/api/push/vapid-public-key" || routePath === "/api/push/subscriptions" ||
    routePath === "/api/push/unsubscribe" ||
    routePath === "/api/artifacts/:artifactId/export" ||
    // Skills record per-resource ownership rows, so like /api/projects they are member-scoped
    // rather than personal-organization-global resources.
    routePath === "/api/skills" || routePath.startsWith("/api/skills/") ||
    routePath === "/api/skill-groups" || routePath.startsWith("/api/skill-groups/") ||
    routePath === "/api/skill-assignments" || routePath.startsWith("/api/skill-assignments/") ||
    routePath === "/api/runners/:id/skills" ||
    routePath === "/api/runners/:id/capacity" ||
    routePath === "/api/runners/:id/provider-logins" ||
    routePath === "/api/runners/:id/provider-logins/:operationId/code" ||
    routePath === "/api/runners/:id/provider-logins/:operationId/dismiss" ||
    routePath === "/api/runners/:id/provider-logins/:operationId" ||
    routePath === "/api/runners/:id/antigravity-setup/check" ||
    routePath === "/api/runners/:id/antigravity-setup/sign-in" ||
    routePath === "/api/runners/:id/antigravity-setup/install" ||
    routePath === "/api/runners/:id/antigravity-setup/sign-in/:operationId/code" ||
    routePath === "/api/runners/:id/antigravity-setup/sign-in/:operationId" ||
    routePath === "/api/runners/:id/skills/sync" ||
    routePath === "/api/runners/:id/skill-snapshots" ||
    routePath.startsWith("/api/skill-machine/") ||
    routePath.startsWith("/api/runners/:id/skill-drift/") || routePath.startsWith("/api/skill-drift/") ||
    routePath.startsWith("/api/runners/:id/orphaned-skill-copies/") || routePath.startsWith("/api/orphaned-skill-copies/") ||
    routePath === "/api/runners/:runnerId/host-action" ||
    routePath === "/api/runners/:runnerId/workspaces/:workspaceId/rename" ||
    routePath === "/api/runners/:runnerId/workspaces/:workspaceId/access-scope";
  const organizationAdminRoute = isOrganizationAdministrationRoute(routePath);
  const organizationAdmin = principal.role === "owner" || principal.role === "admin";
  if (!organizationAdmin && method === "POST" && routePath === "/api/projects/:id/locations/new") {
    return "organization owner or admin permission is required to register an arbitrary host path";
  }
  if (!organizationAdmin && !memberScopedRoute) {
    return "organization owner or admin permission is required for this global resource";
  }
  if (organizationAdmin && !memberScopedRoute && !organizationAdminRoute &&
      principal.organizationId !== PERSONAL_ORGANIZATION_ID) {
    return "this global resource belongs to the personal control-plane organization";
  }
  if (!organizationAdmin && routePath === "/api/sessions/adopt") {
    return "organization owner or admin permission is required to adopt unscoped provider sessions";
  }
  return null;
}

/**
 * Central organization-role gate for the API surface. Agent session credentials remain limited by
 * their existing exact route allowlist before they reach this function. Human viewers are read-only;
 * identity/team/device administration additionally requires owner/admin. Trusted loopback is
 * represented as the bootstrap owner, so the personal zero-setup deployment remains compatible.
 */
export function mutationAuthorizationError(
  method: string,
  routePath: string,
  principal: AuthPrincipal | null,
): string | null {
  if (!isMutationMethod(method) || !(routePath === "/api" || routePath.startsWith("/api/"))) return null;
  if (!principal) return "authentication required";
  if (principal.kind === "agent") return null;
  // Session reminders are private per-user Inbox metadata, not a mutation of the shared session.
  // The route separately requires a human principal and exact read access to the session.
  if (routePath === "/api/sessions/:id/reminder" || routePath === "/api/sessions/:id/result/acknowledge") {
    return null;
  }
  if (routePath === "/api/projects/:id/worktree-setup-notice/dismiss") {
    return null;
  }
  // Refreshing a work item's GitHub status only reads it (#2417 slice 8). The route separately
  // requires campaign read access and access to the runner that reads it.
  if (routePath === "/api/sessions/:id/campaign/work-items/:itemId/forge-refresh") {
    return null;
  }
  // Dismissing a built-in skill's recommendation hides it for the requesting user only.
  if (routePath === "/api/skills/:id/recommendation") {
    return null;
  }
  // Agent Harness defaults are private per-user preferences, not mutations of shared organization
  // resources. The route still requires an authenticated human and can only address that user.
  if (routePath === "/api/agent-harness-defaults" || routePath === "/api/orchestrator-settings" || routePath === "/api/review-settings" ||
      routePath === PROMPT_SUGGESTION_SETTINGS_ROUTE) {
    return null;
  }
  if (!canOperate(principal.role)) return "read-only members cannot mutate organization resources";
  // #604: enqueueing or merging lands code on the base branch with the runner's forge login, a step
  // above the commit and open-PR actions operators have.
  if (routePath === PULL_REQUEST_MERGE_ROUTE && !canAdministerIdentity(principal.role)) {
    return "merging requires an Admin or Owner role";
  }
  if (
    (routePath === "/api/identity" || routePath.startsWith("/api/identity/") ||
      routePath === "/api/devices" || routePath.startsWith("/api/devices/")) &&
    !canAdministerIdentity(principal.role)
  ) {
    return "organization owner or admin permission is required";
  }
  return null;
}

export function agentDelegationAuthorizationError(routePath: string, principal: AgentPrincipal): string | null {
  if (principal.orchestrator && routePath === "/api/governance/policies") return null;
  // The account selection route checks access to its runner itself, as `/api/runners` filters its list.
  const resourceRoute = routePath === "/api/compatibility" || routePath === "/api/runners" || routePath === "/api/sessions" ||
    routePath === "/api/runners/:id/provider-account-selection" || routePath.startsWith("/api/sessions/");
  if (resourceRoute || principal.delegatedScope.owner.kind === "organization") return null;
  return "the agent session is not delegated organization-wide access to this global resource";
}

/** General agent restore refusal; only a controlling Orchestrator's narrow dirty-cleanup recovery
 * can use plain unarchive. Combined Unarchive and Restart always refuses session credentials. */
export const AGENT_UNARCHIVE_ERROR = "session credentials may archive descendants, but cannot unarchive them";

/** Stopping one background job (#1780) belongs to the session owner and to the controlling
 * Orchestrator of the session's campaign: the Orchestrator session that is its direct parent. A
 * person must be named by the session's ownership scope (`humanOwnsSession`); an organization admin
 * who merely can see the session does not qualify. No other agent credential qualifies either,
 * including the session's own and a more distant ancestor's. */
export function backgroundJobStopAuthorizationError(
  principal: AuthPrincipal,
  target: { id: string; parentSessionId?: string | null },
  humanOwnsSession: boolean,
): string | null {
  if (principal.kind === "human") {
    return humanOwnsSession ? null : "only the session owner or its controlling Orchestrator may stop its background jobs";
  }
  if (principal.orchestrator === true && principal.credentialSessionId &&
      principal.credentialSessionId !== target.id && target.parentSessionId === principal.credentialSessionId) {
    return null;
  }
  return "only the session owner or its controlling Orchestrator may stop its background jobs";
}

/** The actor a background-job stop records: the person, or the Orchestrator session. */
export function backgroundJobStopActor(principal: AuthPrincipal, fallbackUserId: string): BackgroundJobStopActor {
  return principal.kind === "agent" && principal.credentialSessionId
    ? { kind: "orchestrator", sessionId: principal.credentialSessionId }
    : { kind: "user", userId: principal.userId ?? fallbackUserId };
}

export function agentCredentialSessionTargetError(
  routePath: string,
  principal: AgentPrincipal,
  targetSessionId: string,
  targetIsDescendant = false,
  canCleanUpTerminalReview?: () => boolean,
): string | null {
  const worktreeRoute = routePath === "/api/sessions/:id/worktrees" ||
    routePath === "/api/sessions/:id/worktrees/attach" ||
    routePath === "/api/sessions/:id/worktrees/select" ||
    routePath === "/api/sessions/:id/worktrees/discard";
  // All agent credentials are confined here, not only the optional orchestrator preset.
  // The caller computes ancestry from server-owned records; visibility is checked separately.
  const descendantMutation = routePath === "/api/sessions/:id/prompt" ||
    routePath === "/api/sessions/:id/steering" ||
    routePath === "/api/sessions/:id/steering/:submissionId" ||
    routePath === "/api/sessions/:id/steering/:submissionId/resolve" ||
    routePath === "/api/sessions/:id/stop" || routePath === "/api/sessions/:id/restart" ||
    routePath === "/api/sessions/:id/config" || routePath === "/api/sessions/:id/archive" ||
    routePath === "/api/sessions/:id/background-jobs/:jobId/stop" ||
    routePath === "/api/sessions/:id/queue-hold/release";
  // The config service permits a self-target only for maxChildSessions, so a live orchestrator can
  // raise its own delegation concurrency without gaining authority over its spend/tool ceilings.
  if (routePath === "/api/sessions/:id/config" &&
      principal.credentialSessionId === targetSessionId) return null;
  if (principal.orchestrator && worktreeRoute && principal.credentialSessionId === targetSessionId) {
    // The session's immutable execution policy decides whether a self-worktree is allowed.
    // Authentication only establishes that this credential belongs to the exact target row.
    return null;
  }
  if (descendantMutation || (principal.orchestrator && worktreeRoute)) {
    if (principal.credentialSessionId && targetSessionId !== principal.credentialSessionId &&
        (targetIsDescendant || (routePath === "/api/sessions/:id/stop" || routePath === "/api/sessions/:id/archive") &&
          canCleanUpTerminalReview?.())) return null;
    return "the session credential may manage only its descendants";
  }
  // Evidence is attributed to the session that produced it. A credential may attach only to its own
  // row — not to a descendant, and not to any other session it can merely see — so an artifact's
  // session is proof of who made it. Unlike the worktree routes this fails closed for a credential
  // that carries no session id at all.
  if (routePath === "/api/sessions/:id/campaign-command") {
    return principal.credentialSessionId === targetSessionId
      ? null
      : "the session credential may run commands only in its own worktree";
  }
  // Ref deletion acts on the caller's own worktrees only (#3316), never a descendant's.
  if (routePath === "/api/sessions/:id/worktrees/delete-refs" || routePath === "/api/sessions/:id/temporary-branches") {
    return principal.credentialSessionId === targetSessionId
      ? null
      : "the session credential may delete only its own session's refs";
  }
  if (routePath === "/api/sessions/:id/artifacts/screenshots" || routePath === "/api/sessions/:id/artifacts/videos") {
    return principal.credentialSessionId === targetSessionId
      ? null
      : "the session credential may attach artifacts only to its own session";
  }
  if (!worktreeRoute) return null;
  return principal.credentialSessionId && principal.credentialSessionId !== targetSessionId
    ? "the session credential may manage only its own session"
    : null;
}

/** Enforce immutable strict isolation after the exact target session has been loaded. Keeping this
 * decision server-side prevents a session from relaxing its own launch policy through MCP input. */
export function orchestratorSelfWorktreeAuthorizationError(
  principal: AuthPrincipal | null,
  targetSessionId: string,
  strictProjectIsolation: boolean,
): string | null {
  return principal?.kind === "agent" && principal.orchestrator === true &&
      principal.credentialSessionId === targetSessionId && strictProjectIsolation
    ? "Strict Project Isolation prevents this Orchestrator from managing its own worktrees; select a child session."
    : null;
}

/** Whether the session's own agent credential is switching its worktree, as opposed to a person,
 * a parent Orchestrator, or another session acting on it. Only that switch may continue on its own
 * after the relaunch it needs (#3810): anyone else's switch arrives with the next prompt anyway. */
export function worktreeRequestedBySession(principal: AuthPrincipal | null, targetSessionId: string): boolean {
  return principal?.kind === "agent" && !!principal.credentialSessionId &&
    principal.credentialSessionId === targetSessionId;
}

export function forkSnapshotIdentityError(
  source: {
    agentId: string | null;
    driver: string;
    workspaceId: string | null;
    executionWorkspacePath?: string | null;
  },
  fork: {
    agentId: string | null;
    driver: string;
    workspaceId: string | null;
    workspacePath?: string | null;
  },
): string | null {
  // workspaceId is control-plane-owned filing metadata and may have changed since the runner
  // launched the source. Prefer the runner-persisted launch path whenever it is available; only
  // legacy rows without that immutable execution identity fall back to the organizational id.
  const sameExecutionWorkspace = source.executionWorkspacePath
    ? fork.workspacePath != null &&
      matchWorkspaceId([{ id: "source", path: source.executionWorkspacePath }], fork.workspacePath) === "source" &&
      matchWorkspaceId([{ id: "fork", path: fork.workspacePath }], source.executionWorkspacePath) === "fork"
    : fork.workspaceId === source.workspaceId;
  return fork.agentId === source.agentId && fork.driver === source.driver && sameExecutionWorkspace
    ? null
    : "runner returned a fork with a different agent or workspace identity";
}

/** A fork that reports a Location switch in progress took its source's (#4138): an approval is the
 * session's its person approved it for, and a runner built before forks cleared it carries that
 * switch out in the fork. Such a fork is discarded rather than adopted. A failed switch is only
 * shown, never carried out, so it does not refuse the fork. */
export function forkInheritedLocationSwitchError(fork: { locationSwitch?: LocationSwitchStateView | null }): string | null {
  return fork.locationSwitch?.state === "pending"
    ? "runner returned a fork carrying its source's approved Location switch; update the runner, then fork again"
    : null;
}

export function forkProjectAssignment(
  source: {
    runnerId: string;
    workspaceId: string | null;
    projectId?: string | null;
  },
  activeLocation: {
    id: string;
    projectId: string;
    runnerId: string;
    workspaceId: string;
    availability: string;
  } | null,
  forkExecutionWorkspaceId: string | null,
): { projectId: string | null; projectLocationId: string | null } {
  if (!source.projectId) return { projectId: null, projectLocationId: null };
  const exactLocation =
    forkExecutionWorkspaceId === source.workspaceId &&
    activeLocation?.projectId === source.projectId &&
    activeLocation.availability !== "runner_removed" &&
    activeLocation.runnerId === source.runnerId &&
    activeLocation.workspaceId === source.workspaceId
      ? activeLocation
      : null;
  return {
    projectId: source.projectId,
    projectLocationId: exactLocation?.id ?? null,
  };
}

export function providerForkNeedsCleanup(forkCreatedOnRunner: boolean, timedOut: boolean): boolean {
  return forkCreatedOnRunner || timedOut;
}

export function providerForkCleanupTarget(
  requestedTargetSessionId: string,
  forkCreatedOnRunner: boolean,
  timedOut: boolean,
): string | null {
  return providerForkNeedsCleanup(forkCreatedOnRunner, timedOut) ? requestedTargetSessionId : null;
}

export function providerForkSnapshotIdError(targetSessionId: string, snapshotSessionId: string): string | null {
  return snapshotSessionId === targetSessionId ? null : "runner returned the wrong fork session";
}

export function boundedTargetId(params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const record = params as Record<string, unknown>;
  for (const key of [
    "shareId", "id", "sessionId", "runnerId", "resourceId", "workflowId", "policyId",
    "triggerId", "attemptId", "instanceId", "artifactId", "userId", "teamId",
  ] as const) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value.slice(0, 256);
  }
  return undefined;
}
