import { randomUUID } from "node:crypto";
import { isTerminal, managedWorktreeUnsupportedReason, runnerSupportsProtocol, type AutomationCreationRequest, type AutomationCreationSnapshot,
  type AutomationCreationResult, type AutomationSpec, type AutomationSchedule, type AutomationRunnerTarget, type SessionConfig,
  type WorkflowDecisionView } from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import type { AgentPrincipal, AuthPrincipal } from "./identity.js";
import type { Hub } from "./hub.js";
import { automationCapabilityError, pinAutomationSpec, validateAutomationSpec } from "./automations.js";
import { resolveExecutionTarget } from "./execution-targets.js";
import { nextCronFire } from "@wollipog/protocol/cron-schedule";
import { auditDigest, capabilityConfigError, claudeModelConfigForValidation, defaultPermissionModeForNewSession, resolveEffectiveModelEffort, type ServiceResult, type SessionsService } from "./sessions.js";
import { AUTOMATION_PROPOSAL_TTL_MS, AUTOMATION_APPROVAL_TTL_MS } from "./automation-creation-lifecycle.js";
import type { ScheduledCampaignRuntime } from "./scheduled-campaigns.js";

const fail = <T>(error: string, status = 409): ServiceResult<T> => ({ ok: false, status, error });
const ok = <T>(data: T, status = 200): ServiceResult<T> => ({ ok: true, status, data });
const identifier = (v: unknown, max: number): v is string => typeof v === "string" &&
  v.trim().length > 0 && v.length <= max && !v.includes("\0");

/** Shared server-side preparation for agent-requested and Assistant-proposed automations.
 * Validates the complete spec, pins installations, resolves exact Project placement, computes
 * effective target defaults without mutating overrides, and returns a drift-sensitive target digest. */
export function prepareAutomationCreationSpec(
  deps: { db: ControlPlaneDb; campaigns?: ScheduledCampaignRuntime },
  principal: AuthPrincipal,
  input: AutomationSpec,
  requesterId?: string,
  previous?: AutomationSchedule,
): ServiceResult<Pick<AutomationCreationSnapshot, "spec" | "targetDigest" | "effectiveTargets"> & { executionTargetDigest: string }> {
  const parsed = validateAutomationSpec(input, previous);
  if (!parsed.ok) return fail(parsed.error ?? "Invalid automation configuration", 400);
  const spec = pinAutomationSpec(deps.db, structuredClone(parsed.data!), previous);
  const states: unknown[] = requesterId
    ? [deps.db.sessionScope(requesterId)]
    : [principal.kind === "human" ? { ownerUserId: principal.userId, organizationId: principal.organizationId } : { kind: principal.kind }];
  // Keep execution-target state in a separate digest so pre-upgrade session workflow decisions
  // retain their existing targetDigest while still enforcing current target & worktree validation.
  const executionTargetStates: unknown[] = [];
  const effectiveTargets: AutomationCreationSnapshot["effectiveTargets"] = [];
  let inheritedConfig: SessionConfig | undefined;
  const placementIdentity = (location: NonNullable<ReturnType<ControlPlaneDb["projectLocation"]>>) => ({
    id: location.id, projectId: location.projectId, runnerId: location.runnerId, workspaceId: location.workspaceId,
    path: location.path, source: location.source,
  });
  const targets: AutomationRunnerTarget[] = [];
  const action = spec.action;
  if (action.kind === "prompt_session") {
    if (!deps.db.canAccessSession(principal, action.sessionId)) return fail("Target session is outside this session's audience", 404);
    const target = deps.db.getSession(action.sessionId);
    if (!target || target.archived || isTerminal(target.status) || !target.agentId || !target.workspaceId) return fail("Target session is unavailable");
    targets.push({ runnerId: target.runnerId, workspaceId: target.workspaceId, agentId: target.agentId });
    inheritedConfig = { model: target.model ?? undefined, effort: target.effort ?? undefined,
      permissionMode: target.permissionMode ?? undefined };
    states.push({ sessionId: target.id, scope: deps.db.sessionScope(target.id), model: target.model,
      effort: target.effort, permissionMode: target.permissionMode, worktreePath: target.worktreePath });
  } else {
    targets.push({ ...action.request, installationBindings: action.installationBindings });
    if (spec.runnerPolicy.kind === "alternate") targets.push(...spec.runnerPolicy.targets);
  }
  for (const target of targets) {
    if (!deps.db.canAccessRunner(principal, target.runnerId) ||
        !deps.db.canAccessWorkspace(principal, target.runnerId, target.workspaceId)) return fail("Automation target is outside this session's audience", 404);
    const runner = deps.db.getRunner(target.runnerId, { assumeOnline: true });
    const workspace = runner?.workspaces.find((w) => w.id === target.workspaceId);
    if (!runner || !workspace || !runnerSupportsProtocol(runner.protocolVersion, "automationCommandReceipts")) return fail("Automation target is unavailable or needs an update");
    if (action.kind !== "prompt_session" && target.projectId === undefined) {
      const locations = deps.db.projectLocationsForWorkspace(target.runnerId, target.workspaceId);
      if (locations.length > 1) return fail("Choose the exact Project Location for this automation target");
      const placement = { projectId: locations[0]?.projectId ?? null, projectLocationId: locations[0]?.id ?? null };
      Object.assign(target, placement);
      if (target === targets[0]) Object.assign(action.request, placement);
    }
    if (target.projectId) {
      const location = target.projectLocationId ? deps.db.projectLocation(target.projectLocationId) : null;
      if (!deps.db.canAccessProject(principal, target.projectId) || !location ||
          location.projectId !== target.projectId || location.runnerId !== target.runnerId || location.workspaceId !== target.workspaceId) {
        return fail("Automation Project Location no longer matches its target");
      }
      states.push(placementIdentity(location));
    }
    states.push({ runnerId: target.runnerId, workspace: { id: workspace.id, path: workspace.path }, scope: deps.db.workspaceScope(target.runnerId, target.workspaceId),
      locations: deps.db.projectLocationsForWorkspace(target.runnerId, target.workspaceId).map(placementIdentity) });
    {
      const key = "agent";
      const pin = target.installationBindings?.agent;
      const agentId = pin ? deps.db.resolveSavedHarnessInstallation(target.runnerId, pin) : target.agentId;
      const agent = runner.agents.find((a) => a.id === agentId && a.available);
      if (!agentId || !agent || !deps.db.getAgentLaunch(target.runnerId, agentId)) return fail("The selected agent installation is unavailable");
      if (action.kind === "create_session") {
        if (action.request.executionTargetId && !runnerSupportsProtocol(runner.protocolVersion, "executionTargets")) {
          return fail("Update this automation's machine before selecting an execution target");
        }
        // Runner offline status is transient for a recurring schedule (wait/alternate policies
        // handle offline runners), so `getRunner(..., { assumeOnline: true })` preserves each
        // target's last-reported availability while still rejecting broken/unavailable targets,
        // unknown IDs, strategy conflicts, and agent/worktree incompatibilities.
        const targetRunner = runner.status === "online" ? runner : { ...runner, status: "online" as const };
        const resolvedTarget = resolveExecutionTarget(
          targetRunner,
          deps.db.boxIdForRunner(target.runnerId) !== null,
          {
            executionTargetId: action.request.executionTargetId,
            useWorktree: action.request.useWorktree,
            agentId,
            agentContext: agent.context,
          },
        );
        if ("error" in resolvedTarget) return fail(resolvedTarget.error, 400);
        const managedWorktreeRefusal = resolvedTarget.useWorktree ? managedWorktreeUnsupportedReason({
          os: runner.os,
          isolationMode: runner.runtime?.executionIsolation?.mode,
          driver: agent.driver ?? "acp",
          agentId,
          agentName: agent.name,
          agentSource: agent.source,
          contextKind: agent.context?.kind,
          targetAdapter: resolvedTarget.target.adapter,
        }) : null;
        if (managedWorktreeRefusal) return fail(managedWorktreeRefusal, 409);
        const targetSelection = runner.targetHarnessSelections?.find((selection) =>
          selection.targetId === resolvedTarget.target.id && selection.agentId === agentId);
        const selectedInstallationId = targetSelection?.installationId;
        if (selectedInstallationId) {
          if (!runnerSupportsProtocol(runner.protocolVersion, "targetHarnessInstallations")) {
            return fail("Selected target harness installation requires a newer runner");
          }
          const candidate = resolvedTarget.target.harnessInstallations?.find((item) =>
            item.agentId === agentId && item.id === selectedInstallationId && item.available);
          if (!candidate || !targetSelection?.available) {
            return fail("Selected target harness installation is unavailable; choose another installation in Machine settings");
          }
        }
        if (target === targets[0]) action.request.useWorktree = resolvedTarget.useWorktree;
        executionTargetStates.push({
          executionTargetId: resolvedTarget.target.id,
          adapter: resolvedTarget.target.adapter,
          workspaceStrategy: resolvedTarget.target.workspaceStrategy,
          os: runner.os ?? null,
          isolationMode: runner.runtime?.executionIsolation?.mode ?? null,
          agentSource: agent.source ?? null,
          selectedInstallationId: selectedInstallationId ?? null,
        });
      }
      const config: SessionConfig = { ...inheritedConfig, ...action.request.config };
      const configError = capabilityConfigError(claudeModelConfigForValidation(config, agent.capabilities, agent.driver ?? "acp"), agent.capabilities);
      if (configError) return fail(configError);
      const model = resolveEffectiveModelEffort(config, agent.capabilities, agent.driver ?? "acp");
      if (model.error) return fail(model.error);
      Object.assign(config, model.value);
      config.permissionMode ??= defaultPermissionModeForNewSession(agent.driver ?? "acp", agent.capabilities);
      if (!config.permissionMode && agent.capabilities?.permissionModes?.includes("default")) config.permissionMode = "default";
      // Some providers have no named default (or expose no selectable modes). Preserve normal
      // runtime inheritance; explicit unsupported modes were already refused above.
      // Preview each role independently. Inheritance is not a persistent configuration override:
      // particularly, a prompt must not restore a target's former permission mode on every fire.
      effectiveTargets.push({ runnerId: target.runnerId, workspaceId: target.workspaceId, agentId, role: key, config });
      const launch = deps.db.getAgentLaunch(target.runnerId, agentId)!;
      states.push({ runnerId: target.runnerId, agentId, installationId: agent.installation?.id,
        driver: agent.driver, context: agent.context, supportsApprovals: agent.capabilities?.supportsApprovals, config,
        launchDigest: auditDigest({ command: launch.command, args: launch.args }) });
    }
  }
  const capabilityError = automationCapabilityError(deps.db, spec);
  if (capabilityError) return fail(capabilityError);
  if (spec.action.kind === "create_session" && spec.action.request.campaign) {
    const scope = requesterId ? deps.db.sessionScope(requesterId) : null;
    const ownerId = principal.kind === "human" ? principal.userId
      : (requesterId ? deps.db.sessionLauncherUserId(requesterId) : undefined) ?? (scope?.owner.kind === "user" ? scope.owner.userId : undefined);
    const error = deps.campaigns?.validate(spec, { kind: "human", id: ownerId }) ??
      (!deps.campaigns ? "Scheduled campaigns are unavailable on this server" : null);
    if (error) return fail(error);
  }
  const normalizedSpec = validateAutomationSpec(spec, previous);
  if (!normalizedSpec.ok) return fail(normalizedSpec.error ?? "Prepared automation configuration is invalid", 400);
  return ok({ spec, targetDigest: auditDigest(states)!, executionTargetDigest: auditDigest(executionTargetStates)!, effectiveTargets });
}

/** Session credentials propose, humans resolve, and only this service consumes the exact grant.
 * No provider/runner round trip occurs between revalidation and the local atomic commit. */
export class AutomationCreationService {
  constructor(private db: ControlPlaneDb, private sessions: SessionsService, private hub: Hub,
    private campaigns?: ScheduledCampaignRuntime) {}

  private requester(principal: AgentPrincipal, sessionId: string): string | null {
    if (principal.credentialSessionId !== sessionId || !this.db.canAccessSession(principal, sessionId)) return "session not found";
    const session = this.db.getSession(sessionId);
    if (!session || session.archived || isTerminal(session.status)) return "A live session is required to create an automation";
    if (!runnerSupportsProtocol(this.db.getRunner(session.runnerId)?.protocolVersion, "agentAutomationCreation")) {
      return "Update this session's machine before requesting automation creation";
    }
    return null;
  }

  /** All referenced targets must be in the requester's audience. Runtime admission still applies. */
  private prepare(principal: AuthPrincipal, input: AutomationSpec, requesterId: string): ServiceResult<Pick<AutomationCreationSnapshot, "spec" | "targetDigest" | "effectiveTargets">> {
    const result = prepareAutomationCreationSpec({ db: this.db, campaigns: this.campaigns }, principal, input, requesterId);
    if (!result.ok) return fail(result.error!, result.status);
    const { spec, targetDigest, effectiveTargets } = result.data!;
    return ok({ spec, targetDigest, effectiveTargets });
  }

  request(sessionId: string, input: AutomationCreationRequest, principal: AgentPrincipal, now = Date.now()): ServiceResult<WorkflowDecisionView> {
    const refused = this.requester(principal, sessionId);
    if (refused) return fail(refused, 403);
    this.sessions.expireAutomationCreationDecisions(now, sessionId);
    if (!identifier(input?.requestId, 256) || !identifier(input?.resourceKey, 512)) return fail("requestId and resourceKey are required", 400);
    const requestedSpecDigest = auditDigest(input.spec);
    const existing = this.db.workflowDecisionByRequestId(sessionId, input.requestId);
    if (existing) {
      const s = existing.resourceSnapshot;
      if (s.category !== "automation_creation" || s.requestedSpecDigest !== requestedSpecDigest || existing.resourceKey !== input.resourceKey) return fail("requestId was already used for different proposal content");
      return this.sessions.createWorkflowDecision(sessionId, { requestId: input.requestId, resourceKey: input.resourceKey,
        resourceSnapshot: existing.resourceSnapshot }, (id) => this.db.canAccessSession(principal, id), { trustedAutomationCreation: true });
    }
    const prepared = this.prepare(principal, input.spec, sessionId);
    if (!prepared.ok) return fail(prepared.error!, prepared.status);
    let nextFireAt: number;
    try { nextFireAt = nextCronFire(prepared.data!.spec.cron, prepared.data!.spec.timezone, now); }
    catch (error) { return fail((error as Error).message, 400); }
    const snapshot: AutomationCreationSnapshot = { category: "automation_creation", ...prepared.data!, nextFireAt,
      requestedSpecDigest: requestedSpecDigest!, expiresAt: now + AUTOMATION_PROPOSAL_TTL_MS };
    return this.sessions.createWorkflowDecision(sessionId, { requestId: input.requestId, resourceKey: input.resourceKey,
      resourceSnapshot: snapshot }, (id) => this.db.canAccessSession(principal, id), { trustedAutomationCreation: true });
  }

  get(sessionId: string, occurrenceId: string, principal: AgentPrincipal, now = Date.now()): ServiceResult<WorkflowDecisionView> {
    if (principal.credentialSessionId !== sessionId || !this.db.canAccessSession(principal, sessionId)) return fail("session not found", 404);
    this.sessions.expireAutomationCreationDecisions(now, sessionId);
    const decision = this.db.workflowDecisionByOccurrence(occurrenceId);
    return decision?.sessionId === sessionId && decision.category === "automation_creation" ? ok(decision) : fail("Automation proposal not found", 404);
  }

  // Keep the approver's inherited defaults out of the snapshot returned to the requesting agent.
  campaignPreview(occurrenceId: string, principal: AuthPrincipal | null) {
    if (principal?.kind !== "human") return null;
    const decision = this.db.workflowDecisionByOccurrence(occurrenceId);
    if (!decision || decision.status !== "pending" || decision.resourceSnapshot.category !== "automation_creation" ||
        !this.db.isSessionOwner(principal, decision.sessionId) || !this.db.canAccessSession(principal, decision.sessionId) ||
        !this.db.automationCreationHuman(principal.userId, principal.organizationId)) return null;
    return this.campaigns?.previewSpec(decision.resourceSnapshot.spec, principal) ?? null;
  }

  execute(sessionId: string, occurrenceId: string, digest: string, principal: AgentPrincipal, now = Date.now()): ServiceResult<WorkflowDecisionView> {
    const read = this.get(sessionId, occurrenceId, principal, now);
    if (!read.ok) return read;
    const decision = read.data!;
    if (decision.resourceDigest !== digest) return fail("Automation proposal digest does not match");
    if (decision.status === "consumed" && decision.automationCreationResult) return ok(decision);
    const snapshot = decision.resourceSnapshot;
    if (snapshot.category !== "automation_creation" || decision.status !== "approved" || decision.authority !== "human" ||
        !decision.resolvedAt || now >= snapshot.expiresAt || now >= decision.resolvedAt + AUTOMATION_APPROVAL_TTL_MS) return fail("Automation proposal needs current human approval");
    const refused = this.requester(principal, sessionId);
    if (refused) return fail(refused, 403);
    const scope = this.db.sessionScope(sessionId);
    const approver = this.db.automationCreationApprover(occurrenceId);
    const human = scope && approver ? this.db.automationCreationHuman(approver, scope.organizationId) : null;
    if (!scope || !approver || !human || !this.db.isSessionOwner(human, sessionId)) return fail("Automation approver no longer has the required session ownership and automation permissions");
    const prepared = this.prepare(human, snapshot.spec, sessionId);
    if (!prepared.ok) return fail(prepared.error!, prepared.status);
    if (prepared.data!.targetDigest !== snapshot.targetDigest || auditDigest(prepared.data!.spec) !== auditDigest(snapshot.spec)) return fail("Automation targets or effective settings changed; request fresh approval");
    const automationId = `auto_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const result: AutomationCreationResult = { automationId,
      navigationPath: `/automations/~${Buffer.from(automationId, "utf16le").toString("base64url")}`,
      spec: snapshot.spec, createdAt: now };
    let nextFireAt: number | null;
    try { nextFireAt = snapshot.spec.enabled ? nextCronFire(snapshot.spec.cron, snapshot.spec.timezone, now) : null; }
    catch (error) { return fail((error as Error).message, 400); }
    let saved: ReturnType<ControlPlaneDb["createAutomation"]>;
    try {
      saved = this.db.createAutomation({ automationId, spec: snapshot.spec, nextFireAt,
        actor: { kind: "human", id: approver }, now, approval: { occurrenceId, resourceDigest: digest, result } });
    } catch (error) {
      // A concurrent winner or interrupted acknowledgement is reconciled from the durable receipt.
      const latest = this.db.workflowDecisionByOccurrence(occurrenceId);
      if (latest?.status === "consumed" && latest.resourceDigest === digest && latest.automationCreationResult) return ok(latest);
      throw error;
    }
    if (!saved || saved.automationId !== automationId ||
        (Object.keys(snapshot.spec) as Array<keyof AutomationSpec>).some((key) => auditDigest(saved[key]) !== auditDigest(snapshot.spec[key]))) {
      throw new Error("Automation creation readback failed; inspect the durable receipt before retrying");
    }
    this.hub.sessionChangedById(sessionId);
    return ok(this.db.workflowDecisionByOccurrence(occurrenceId)!, 201);
  }
}
