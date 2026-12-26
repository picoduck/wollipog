import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  supportsPacedVideoReviewPeer, humanRequiredRulesExist, campaignLaunchDisclosure,
  campaignScopeIssues, campaignScopeWithIssues, canonicalCampaignIssues,
  type CampaignLaunchInspectionResult, type CampaignIssueScope, type FullControlLaunchRequest, type PreparedCampaignLaunch,
} from "@wollipog/protocol";
import type { AuthPrincipal, HumanPrincipal } from "./identity.js";
import type { ControlPlaneDb } from "./db.js";
import type { Hub } from "./hub.js";
import { inspectCampaignWorkspace, projectLocationSurvey } from "./project-location-inspection.js";
import type { ServiceResult, SessionsService } from "./sessions.js";
import type { OrchestratorSettings } from "./orchestrator-settings.js";
import type { EvidenceAuthorityDisclosures } from "./evidence-authority.js";
import { resolveSessionCreationOwnership } from "./session-creation-route.js";
import { authorizeFullControl, campaignRepositoryLimits, carriedCampaignRepositories } from "./campaign-authority.js";
import { evaluateUiEvidenceReviewClient } from "./ui-evidence-review.js";
import { campaignLaunchDigest, campaignLaunchPreflight, derivedLaunchLimits, firstMessageLaunch, fullControlRootPlacementRefusal, launchSessionRequest,
  parseFullControlEnableRequest, parseFullControlLaunchRequest, type VideoLaunchCertification } from "./campaign-launch-admission.js";
import { executionTargetsForRunner } from "./execution-targets.js";

export interface FullControlLaunchDependencies {
  db: ControlPlaneDb; hub: Hub; sessions: SessionsService; settings: OrchestratorSettings;
  evidenceDisclosures?: EvidenceAuthorityDisclosures;
  videoCertification?: (runnerId: string) => VideoLaunchCertification | null;
  inspectionTimeoutMs?: number;
}

/** Human-only Full Control launch. Both owner surfaces use the same preparation and admission. */
export function registerFullControlLaunchRoutes(app: FastifyInstance, dependencies: FullControlLaunchDependencies & {
  requestPrincipal: (request: FastifyRequest) => AuthPrincipal | null;
}): void {
  const { db, requestPrincipal } = dependencies;
  for (const admit of [false, true]) app.post(admit ? "/api/full-control-campaigns" : "/api/full-control-campaigns/preflight", async (request, reply) => {
    const startedAt = performance.now();
    const principal = requestPrincipal(request);
    if (principal?.kind !== "human") return reply.code(403).send({ error: "authenticated Human launch authorization is required" });
    const body = parseFullControlLaunchRequest(request.body, admit);
    if (!body || body.requestId?.startsWith("assistant-aoc_")) {
      return reply.code(400).send({ error: admit
        ? "a workspace, a request identity and the exact preflight digest are required"
        : "a workspace is required" });
    }
    reply.header("cache-control", "private, no-store");
    if (admit) {
      // A committed identity answers before readiness is re-evaluated: HEAD, runner generation or
      // inspection availability may legitimately change after commit, and a lost response must
      // still recover the retained root without another inspection or provider start.
      const committed = db.humanCampaignLaunchIdentity(principal.userId, body.requestId!);
      if (committed) {
        const retained = committed.digest === body.preflightDigest && db.canAccessSession(principal, committed.sessionId)
          ? db.getSession(committed.sessionId) : null;
        return retained ? reply.code(200).send(retained)
          : reply.code(409).send({ error: "this request identity already admitted a different reviewed launch; use a new request identity" });
      }
    }
    const lifetime = new AbortController();
    const onClose = () => { if (!reply.raw.writableFinished) lifetime.abort(); };
    reply.raw.once("close", onClose);
    let prepared: Awaited<ReturnType<typeof prepareFullControlLaunch>>;
    try { prepared = await prepareFullControlLaunch(dependencies, principal, body, lifetime.signal); }
    finally { reply.raw.off("close", onClose); }
    if (lifetime.signal.aborted) {
      request.log.info({ event: "full_control_launch_preflight_cancelled", requestId: request.id,
        durationMs: Math.round(performance.now() - startedAt) }, "Full Control launch preflight cancelled by its caller");
      return reply;
    }
    if (!prepared.preflight) return reply.code(prepared.status).send({ error: prepared.error });
    const { preflight } = prepared;
    request.log.info({ event: "full_control_launch_preflight", requestId: request.id,
      entryPoint: admit ? "human_launch_admission" : "human_launch_preflight", ready: preflight.ready,
      missingCapabilities: preflight.capabilities.filter((item) => item.state === "unsupported").map((item) => item.id),
      humanRequired: preflight.capabilities.filter((item) => item.state === "human_required").map((item) => item.id),
      inspectionCancellation: preflight.inspectionCancellation,
      preflightDigest: preflight.digest, durationMs: Math.round(performance.now() - startedAt) }, "Full Control launch preflight evaluated");
    if (!admit) return { preflight };
    if (body.preflightDigest !== preflight.digest) return reply.code(409).send({ error: "launch preflight changed; refresh and review the exact proposal again", preflight });
    if (!preflight.ready) {
      return reply.code(409).send({ error: `Full Control launch is blocked: ${preflight.summary.blockers.map((item) => item.reason).join(" ")}`, preflight });
    }
    const created = prepared.launch(body.requestId!);
    request.log.info({ event: "full_control_launch_admission", requestId: request.id, ok: created.ok,
      sessionId: created.data?.id ?? created.errorDetails?.sessionId, preflightDigest: preflight.digest,
      durationMs: Math.round(performance.now() - startedAt) }, "Full Control launch admission evaluated");
    if (!created.ok || !created.data) {
      return reply.code(created.status).send({ error: created.error ?? "the campaign was not created", ...(created.errorDetails ? { details: created.errorDetails } : {}) });
    }
    return reply.code(created.status ?? 201).send(created.data);
  });

  registerFullControlEnableRoutes(app, dependencies);
}

/** Read-only preparation. The caller must authenticate the owner and verify their consent to
 * this exact preflight before calling launch. Call launch synchronously after that check. */
export async function prepareFullControlLaunch(dependencies: FullControlLaunchDependencies, principal: HumanPrincipal,
  input: FullControlLaunchRequest, signal: AbortSignal, deliverTaskAsPrompt = false) {
  const { db, hub, sessions, settings } = dependencies;
  const body = structuredClone(input);
  const currentRunner = () => db.listRunnersForPrincipal(principal).find((candidate) =>
    candidate.runnerId === body.runnerId && candidate.workspaces.some((workspace) => workspace.id === body.workspaceId));
  const runner = currentRunner();
  if (!runner) return { status: 404, error: "runner workspace not found" };
  // The person's Run On and Harness choices are forwarded to the root, never swapped for the host
  // default; one an Orchestrator can't run on is refused in words before anything is inspected.
  const placementRefusal = fullControlRootPlacementRefusal(body,
    runner.executionTargets ?? executionTargetsForRunner(runner, db.boxIdForRunner(runner.runnerId) !== null));
  if (placementRefusal) return { status: 409, error: `Full Control launch is blocked: ${placementRefusal}` };
  // The simple request names a workspace; resolve its exact Project Location so saved Project
  // defaults apply. Without one accessible Location the root is an explicit no-Project session.
  if (body.projectLocationId === undefined && body.projectId !== null) {
    const location = body.projectId === undefined ? db.findProjectLocation(body.runnerId, body.workspaceId)
      : db.findProjectLocationForProject(body.projectId, body.runnerId, body.workspaceId);
    const visible = location && db.canAccessProject(principal, location.projectId) ? location : null;
    if (body.projectId !== undefined && !visible) return { status: 404, error: "project location not found" };
    body.projectId = visible?.projectId ?? null;
    body.projectLocationId = visible?.id ?? null;
  }
  const sessionRequest = launchSessionRequest(body, runner);
  if (!sessionRequest) return { status: 409, error: "this runner has no available native Claude Code or Codex App Server installation for an Orchestrator" };
  const ownership = resolveSessionCreationOwnership(db, principal, sessionRequest);
  if (!ownership.ok) return { status: ownership.status, error: ownership.error };
  // Campaign allowance and controlled review are charged to the authorizing Human, so the root is
  // user-owned even inside an organization Project; creation verifies the Project contains it.
  const scope = { organizationId: principal.organizationId, owner: { kind: "user" as const, userId: principal.userId } };
  const creationContext = {
    defaultOwnerUserId: principal.userId,
    orchestratorDefaults: settings.view(principal),
    validateOrchestratorDefaults: (defaults: Parameters<OrchestratorSettings["compatibilityError"]>[1]) => settings.compatibilityError(principal, defaults),
  };
  const prepare = (): { plan?: PreparedCampaignLaunch; status: number; error?: string } => {
    let plan: PreparedCampaignLaunch | undefined;
    const prepared = sessions.createSession(ownership.body, undefined, scope, false, false, false, {
      ...creationContext, inspectLaunchPlan: (value) => { plan = value; },
    });
    return { plan, status: prepared.status, error: prepared.error };
  };
  const initial = prepare();
  if (!initial.plan) return { status: initial.status, error: initial.error ?? "launch preparation failed" };

  // Same source as ordinary session creation, after its authorization and assignment checks.
  const workspacePath = db.getWorkspacePath(initial.plan.runnerId, initial.plan.workspaceId);
  if (!workspacePath) return { status: 404, error: "project location path is unavailable" };

  // #4117: a v288 root's campaign covers every active Location of its Project. Each other Location
  // is inspected in its own path, in parallel with the launch Location and within its lifetime.
  const projectId = initial.plan.projectId ?? null;
  const launchLocationId = initial.plan.projectLocationId ?? null;
  const survey = projectLocationSurvey(db, hub, principal, { projectId, launchLocationId,
    rootProtocolVersion: runner.protocolVersion, timeoutMs: dependencies.inspectionTimeoutMs });
  let inspection: CampaignLaunchInspectionResult | undefined;
  let otherIssuesRead = false;
  const [launched] = await Promise.all([
    inspectCampaignWorkspace(hub, runner, initial.plan.workspaceId, [...(body.issueNumbers ?? [])].sort((a, b) => a - b),
      signal, dependencies.inspectionTimeoutMs, workspacePath),
    survey.inspect(signal),
  ]);
  inspection = launched;
  otherIssuesRead = await survey.readOtherIssues(canonicalCampaignIssues(body.otherIssues ?? []) ?? [], signal);
  if (signal.aborted) return { status: 409, error: "launch inspection was cancelled" };

  // Saved defaults, runner discovery and policy may change while the inspection is pending. The
  // preflight (and so the digest the Human reviewed) is computed from facts re-read after it,
  // and admission below creates the root synchronously from these same facts.
  const runnerNow = currentRunner();
  if (!runnerNow) return { status: 404, error: "runner workspace not found" };
  // Re-read the Human's defaults too: the saved campaign budget never enters campaign policy,
  // so a change to it is visible to the digest only through this fresh snapshot.
  creationContext.orchestratorDefaults = settings.view(principal);
  const current = prepare();
  if (!current.plan) return { status: current.status, error: current.error ?? "launch preparation failed" };
  const plan = current.plan;
  if (db.getWorkspacePath(plan.runnerId, plan.workspaceId) !== workspacePath || (plan.projectId ?? null) !== projectId ||
      (plan.projectLocationId ?? null) !== launchLocationId) {
    return { status: 409, error: "project location changed during inspection; refresh the preflight" };
  }
  const agent = runnerNow.agents.find((candidate) => candidate.id === plan.agentId);
  const { childHarness, childModel } = plan.policy.behavior;
  const policyIds = body.overrides?.delegatablePolicyIds ?? [];
  const { preflight, proposal, limitRefusal, boundaryRefusal } = campaignLaunchPreflight({
    request: body, plan, runner: runnerNow, inspection, organizationId: principal.organizationId, otherIssuesRead,
    projectLocations: survey.settled(),
    projectDefaults: plan.projectId ? db.projectChildSessionDefaults(plan.projectId) : null,
    accountingError: (costProtected) => db.campaignBudgetAccountingError(plan.driver, plan.config.model, costProtected),
    childCostAccountingError: () => {
      if (!childHarness) return null;
      // Managed workers with an automatic model can select a priced one at dispatch.
      if (!childModel && (childHarness.driver === "claude-code" || childHarness.driver === "codex-app-server")) return null;
      return db.campaignChildBudgetAccountingError({ ...childHarness, runnerId: plan.runnerId, executionTarget: undefined },
        { model: childModel ?? undefined }, true);
    },
    antigravityChildReview: repository =>
      sessions.antigravityChildPreflight(plan.policy.behavior, runnerNow, principal.userId, projectId, [repository], true),
    dailyLimit: db.getUsageDailyBudget(plan.scope.organizationId).perUserUsd !== null,
    invalidPolicyIds: policyIds.filter((id) => !sessions.governancePolicies().some((rule) =>
      rule.policyId === id && rule.enabled && rule.effect === "ask" && !rule.builtin && !rule.conditions?.humanRequired)),
    imageReview: evaluateUiEvidenceReviewClient(db.uiEvidenceReviewClient({ runnerId: plan.runnerId, agentId: plan.agentId,
      driver: plan.driver, model: plan.config.model ?? null }, "orchestrator")),
    humanRequiredRules: humanRequiredRulesExist(sessions.governancePolicies()),
    pacedVideoPeer: supportsPacedVideoReviewPeer(runnerNow.protocolVersion, agent?.capabilities?.pacedVideoReviewContract),
    disclosuresAvailable: dependencies.evidenceDisclosures !== undefined,
    videoCertification: dependencies.videoCertification?.(runnerNow.runnerId) ?? null,
    savedBudget: creationContext.orchestratorDefaults.defaults.campaignBudget ?? null,
  });
  return { preflight, limitRefusal, boundaryRefusal, launch(requestId: string): ServiceResult<import("@wollipog/protocol").SessionView> {
    if (!proposal) return { ok: false, status: 409, error: "the campaign preflight is blocked" };
    // The one explicit Human authorization mints scope and authority from the reviewed inspection.
    const now = Date.now();
    const launchScope: CampaignIssueScope = { repository: proposal.repository, issueNumbers: [...proposal.issueNumbers],
      revision: 1, authorizedByUserId: principal.userId, authorizedAt: now };
    const issueScope = proposal.otherIssues ? campaignScopeWithIssues(launchScope, [...campaignScopeIssues(launchScope), ...proposal.otherIssues]) : launchScope;
    const control = authorizeFullControl(principal, issueScope, proposal, 1, now);
    if (control?.mode !== "full_control") return { ok: false, status: 409, error: "the reviewed proposal is outside the Full Control schema" };
    const evidence = preflight.summary.evidence;
    return sessions.createSession(ownership.body, undefined, scope, false, false, false, {
      ...creationContext,
      humanCampaignLaunch: { principal, requestId, digest: preflight.digest, control, issueScope,
        // For the Assistant, the task is also the exact first message bound by owner confirmation.
        ...(deliverTaskAsPrompt && body.task !== undefined ? { initialPrompt: body.task } : {}),
        ...(preflight.summary.excludedLocations?.length ? { excludedLocations: preflight.summary.excludedLocations } : {}),
        // What the reviewed preflight disclosed, for Campaign Status after launch (#2940).
        launchDisclosure: campaignLaunchDisclosure(preflight, "launch", now),
        ...(firstMessageLaunch(body) ? { firstMessage: { derivedLimits: derivedLaunchLimits(body.overrides) } } : {}),
        ...(evidence.envelope && evidence.provider?.reviewer.model ? { evidenceAuthority: {
          destinationConfigurationId: evidence.destination.configurationId,
          destinationDisclosureRevision: evidence.destination.disclosureRevision,
          providers: [{ providerId: evidence.provider.providerId, disclosureRevision: evidence.provider.disclosureRevision,
            reviewers: [{ driver: evidence.provider.reviewer.driver as "claude-code" | "codex-app-server", modelId: evidence.provider.reviewer.model }] }],
        } } : {}) },
    });
  } };
}

/** Human-only enable on an existing live root campaign. The preflight reuses the launch
 * evaluation with the campaign's own Human-established scope in place of the inspection; enabling
 * recomputes it and requires the exact reviewed digest and policy revision before the existing
 * `setCampaignControl` operation runs. Revoke keeps using the ordinary control endpoint. */
function registerFullControlEnableRoutes(app: FastifyInstance, dependencies: Parameters<typeof registerFullControlLaunchRoutes>[1]): void {
  const { db, sessions, settings, requestPrincipal } = dependencies;
  for (const enable of [false, true]) app.post(enable ? "/api/sessions/:id/orchestrator-campaign/full-control"
    : "/api/sessions/:id/orchestrator-campaign/full-control/preflight", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (principal?.kind !== "human") return reply.code(403).send({ error: "authenticated Human authorization is required" });
    const id = (request.params as { id: string }).id;
    const body = parseFullControlEnableRequest(request.body ?? {}, enable);
    if (!body) return reply.code(400).send({ error: enable ? "the exact preflight digest and policy revision are required" : "invalid Full Control overrides" });
    const session = db.getSession(id);
    if (!session || !db.isSessionOwner(principal, id)) return reply.code(404).send({ error: "campaign not found" });
    const policy = session.orchestratorPolicy;
    if (!policy || session.parentSessionId || !session.workspaceId || !session.agentId) return reply.code(409).send({ error: "only a live root campaign can enable Full Control" });
    // A stopped campaign, including one revoked to Custom, restarts under Custom first (#2940).
    if (["completed", "failed", "stopped"].includes(session.status)) {
      return reply.code(409).send({ error: session.archived ? "only a live root campaign can enable Full Control"
        : "This campaign isn't running. Restart it, then enable Full Control." });
    }
    const runner = db.listRunnersForPrincipal(principal).find((candidate) => candidate.runnerId === session.runnerId);
    const scope = db.sessionScope(id);
    if (!runner || !scope) return reply.code(409).send({ error: "the campaign's runner or ownership is unavailable" });
    const limits = (sessionId: string) => {
      const view = db.getSession(sessionId);
      // A revoked allowance's personal ceilings include limits the person lowered since (#2940).
      const member = db.campaignBudgets.governingRoot(sessionId) ? db.campaignBudgets.userLimits(sessionId)
        : db.campaignBudgets.personalLimits(sessionId, { costBudgetUsd: view?.costBudgetUsd ?? null, maxToolCalls: view?.maxToolCalls ?? null });
      return member ?? { costBudgetUsd: view?.costBudgetUsd ?? null, maxToolCalls: view?.maxToolCalls ?? null };
    };
    const ceiling = (value: { costBudgetUsd: number | null; maxToolCalls: number | null }) => (value.costBudgetUsd ?? 0) > 0 || (value.maxToolCalls ?? 0) > 0;
    const rootLimits = limits(id);
    const plan: PreparedCampaignLaunch = { runnerId: session.runnerId, workspaceId: session.workspaceId,
      ...(session.projectId !== undefined ? { projectId: session.projectId } : {}),
      ...(session.projectLocationId !== undefined ? { projectLocationId: session.projectLocationId } : {}),
      agentId: session.agentId, driver: session.driver, ...(session.providerAccountId ? { providerAccountId: session.providerAccountId } : {}),
      config: { ...(session.resolvedModel ?? session.model ? { model: (session.resolvedModel ?? session.model)! } : {}),
        ...(session.effort ? { effort: session.effort } : {}), ...(session.permissionMode ? { permissionMode: session.permissionMode } : {}),
        ...(rootLimits.costBudgetUsd != null ? { costBudgetUsd: rootLimits.costBudgetUsd } : {}),
        ...(rootLimits.maxToolCalls != null ? { maxToolCalls: rootLimits.maxToolCalls } : {}) },
      useWorktree: session.useWorktree, executionTarget: (session.executionTarget ?? { adapter: "host" }) as PreparedCampaignLaunch["executionTarget"], policy, scope };
    const issueScope = policy.issueScope;
    // The issues a Custom campaign's first message names come only from the Decision Model's reading
    // of it (#4259): while that reading runs, nothing is derived, and enabling waits for it.
    if (!issueScope && sessions.campaignFirstMessageReadingPending(id)) {
      return reply.code(409).send({ error: "The Decision Model is still reading this campaign's first message for its issues. Try again in a moment." });
    }
    // A campaign with no issue scope yet gets the one a launch would derive: its repository and the
    // issues its first message names. With no message yet, the next one is the task.
    const derived = issueScope ? null : await sessions.campaignScopeFromFirstMessage(id);
    // #4117: enabling covers the Project's verified Locations exactly as a launch does. The
    // campaign's own Location is its scope's repository; every other one is inspected in its own
    // path, for as long as this request lives.
    const ownProjectId = session.projectId ?? null;
    const ownLocationId = session.projectLocationId ?? null;
    const survey = projectLocationSurvey(db, dependencies.hub, principal, { projectId: ownProjectId, launchLocationId: ownLocationId,
      rootProtocolVersion: runner.protocolVersion, timeoutMs: dependencies.inspectionTimeoutMs, onlyAddedBy: principal.userId });
    const lifetime = new AbortController();
    const onClose = () => { if (!reply.raw.writableFinished) lifetime.abort(); };
    reply.raw.once("close", onClose);
    try { await survey.inspect(lifetime.signal); } finally { reply.raw.off("close", onClose); }
    if (lifetime.signal.aborted) return reply;
    const settled = db.getSession(id);
    if ((settled?.projectId ?? null) !== ownProjectId || (settled?.projectLocationId ?? null) !== ownLocationId) {
      return reply.code(409).send({ error: "the campaign's Project Location changed during inspection; refresh the preflight" });
    }
    const surveyed = survey.settled();
    const agent = runner.agents.find((candidate) => candidate.id === session.agentId);
    const revision = session.parentControlPolicy?.revision ?? 0;
    const { preflight: evaluated, proposal } = campaignLaunchPreflight({
      request: { runnerId: session.runnerId, workspaceId: session.workspaceId, ...(derived?.firstMessage ? {} : { task: session.title }),
        overrides: body.overrides },
      plan, runner, organizationId: principal.organizationId,
      campaignScope: issueScope ? { repository: issueScope.repository, issueNumbers: issueScope.issueNumbers,
        authorizedByCaller: issueScope.authorizedByUserId === principal.userId }
        : { repository: derived?.repository ?? "", issueNumbers: derived?.issueNumbers ?? [], authorizedByCaller: true },
      projectLocations: surveyed && { ...surveyed, carried: carriedCampaignRepositories(settled!, issueScope?.repository ?? derived?.repository ?? ""),
        limits: campaignRepositoryLimits(settled!.orchestratorPolicy) },
      participantRefusal: (boundary) => sessions.campaignParticipantRefusal(id, issueScope?.repository ?? derived?.repository ?? "", boundary.repositories, boundary.excluded),
      participantCeiling: db.campaignDescendantIds(id).some((childId) => {
        const child = db.getSession(childId);
        return Boolean(child && !["completed", "failed", "stopped"].includes(child.status) && ceiling(limits(childId)));
      }),
      projectDefaults: session.projectId ? db.projectChildSessionDefaults(session.projectId) : null,
      accountingError: (costProtected) => db.campaignBudgetAccountingError(session.driver, plan.config.model, costProtected),
      antigravityChildReview: repository =>
        sessions.antigravityChildPreflight(plan.policy.behavior, runner, principal.userId, ownProjectId, [repository], true),
      dailyLimit: db.getUsageDailyBudget(scope.organizationId).perUserUsd !== null,
      invalidPolicyIds: (body.overrides?.delegatablePolicyIds ?? []).filter((policyId) => !sessions.governancePolicies().some((rule) =>
        rule.policyId === policyId && rule.enabled && rule.effect === "ask" && !rule.builtin && !rule.conditions?.humanRequired)),
      imageReview: evaluateUiEvidenceReviewClient(db.uiEvidenceReviewClient({ runnerId: session.runnerId, agentId: session.agentId,
        driver: session.driver, model: plan.config.model ?? null }, "orchestrator")),
      humanRequiredRules: humanRequiredRulesExist(sessions.governancePolicies()),
      pacedVideoPeer: supportsPacedVideoReviewPeer(runner.protocolVersion, agent?.capabilities?.pacedVideoReviewContract),
      disclosuresAvailable: dependencies.evidenceDisclosures !== undefined,
      videoCertification: dependencies.videoCertification?.(runner.runnerId) ?? null,
      savedBudget: settings.view(principal).defaults.campaignBudget ?? null,
    });
    // The reviewed digest also binds this campaign, its current policy revision and, once its owner
    // increased its limits, those limits.
    const ceilingRevision = db.campaignBudgets.view(id)?.ceilingRevision;
    const preflight = { ...evaluated, digest: campaignLaunchDigest({ launch: evaluated.digest, sessionId: id, revision,
      ...(ceilingRevision ? { ceilingRevision } : {}) }) };
    reply.header("cache-control", "private, no-store");
    request.log.info({ event: "full_control_enable_preflight", requestId: request.id, sessionId: id,
      entryPoint: enable ? "human_enable" : "human_enable_preflight", ready: preflight.ready,
      missingCapabilities: preflight.capabilities.filter((item) => item.state === "unsupported").map((item) => item.id),
      preflightDigest: preflight.digest }, "Full Control enable preflight evaluated");
    if (!enable) return { preflight, expectedRevision: revision };
    if (body.expectedRevision !== revision || body.preflightDigest !== preflight.digest) {
      return reply.code(409).send({ error: "the campaign or its preflight changed; refresh and review the exact proposal again", preflight, expectedRevision: revision });
    }
    if (!preflight.ready || !proposal) {
      return reply.code(409).send({ error: `Full Control cannot be enabled: ${preflight.summary.blockers.map((item) => item.reason).join(" ")}`, preflight, expectedRevision: revision });
    }
    const evidence = preflight.summary.evidence;
    const result = sessions.setCampaignControl(id, { mode: "full_control", objective: proposal.objective, operations: proposal.operations,
      delegatablePolicyIds: proposal.delegatablePolicyIds, issueAuthority: proposal.issueAuthority, budgetAuthority: proposal.budgetAuthority,
      ...(evidence.envelope && evidence.provider?.reviewer.model ? { evidenceAuthority: {
        destinationConfigurationId: evidence.destination.configurationId,
        destinationDisclosureRevision: evidence.destination.disclosureRevision,
        providers: [{ providerId: evidence.provider.providerId, disclosureRevision: evidence.provider.disclosureRevision,
          reviewers: [{ driver: evidence.provider.reviewer.driver as "claude-code" | "codex-app-server", modelId: evidence.provider.reviewer.model }] }],
      } } : {}) }, revision, principal, derived ?? undefined, derivedLaunchLimits(body.overrides),
      campaignLaunchDisclosure(preflight, "enable", Date.now()),
      proposal.repositories ? { repositories: proposal.repositories, excludedLocations: preflight.summary.excludedLocations ?? [],
        availableLocations: preflight.summary.availableLocations ?? [], pendingLocations: preflight.summary.pendingLocations ?? [] } : undefined, ceilingRevision);
    if (!result.ok || !result.data) return reply.code(result.status).send({ error: result.error ?? "Full Control was not enabled" });
    return result.data;
  });
}
