import { acknowledgementRepairFrame, exportClaudeRepairCheckpoint, previewClaudeAcknowledgementRepair, applyClaudeAcknowledgementRepair } from "./claude-cost-repair.js";
import { randomUUID } from "node:crypto";
import { applyClaudeReconciliation, previewClaudeReconciliation, correctionFrame, reconciliationRevision, exportClaudeReconciliations, previewClaudeReconciliationRecovery, applyClaudeReconciliationRecovery } from "./claude-cost-reconciliation.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ANTIGRAVITY_AGENT_ID,
  SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS,
  runnerSupportsProtocol,
  subscriptionUsageSourceNeedsRefresh,
  type AgentDefinition,
} from "@wollipog/protocol";
import { HourlyUsageUnavailableError, type ControlPlaneDb } from "./db.js";
import type { Hub } from "./hub.js";
import type { AuthPrincipal } from "./identity.js";
import { canAdministerIdentity } from "./identity.js";
import {
  SUBSCRIPTION_USAGE_STALE_AFTER_MS,
  antigravityUsageProbeable,
  claudeUsageProbeable,
  subscriptionUsageRefreshTimeoutMs,
} from "./subscription-usage.js";
import { parseUsageAggregationQuery, parseUsageRetentionInput } from "./usage-aggregation.js";
import type { UsageRateTableService } from "./usage-rate-table.js";

const SUPPORTED_USAGE_GRANULARITIES = ["hour", "day", "week"] as const;

export function registerUsageRoutes(
  app: FastifyInstance,
  db: ControlPlaneDb,
  requestPrincipal: (request: FastifyRequest) => AuthPrincipal | null,
  hub?: Pick<Hub, "requestFromRunner"> & Partial<Pick<Hub, "sendToRunner" | "sessionChangedById">>,
  pricing?: Pick<UsageRateTableService, "ensure" | "status">,
): void {
  app.get("/api/usage/claude-reconciliation/repair/export", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) return reply.code(403).send({ error: "organization owner or admin permission is required" });
    const { sessionId } = request.query as { sessionId?: unknown };
    if (typeof sessionId !== "string" || !db.canAccessSession(principal, sessionId)) return reply.code(404).send({ error: "accounting repair checkpoint is unavailable" });
    try { return exportClaudeRepairCheckpoint(db, principal, sessionId); }
    catch { return reply.code(409).send({ error: "accounting repair checkpoint is unavailable" }); }
  });
  app.post("/api/usage/claude-reconciliation/repair/preview", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) return reply.code(403).send({ error: "organization owner or admin permission is required" });
    try { return previewClaudeAcknowledgementRepair(db, principal, request.body); }
    catch { return reply.code(400).send({ error: "invalid or unavailable accounting repair evidence" }); }
  });
  app.post("/api/usage/claude-reconciliation/repair/apply", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) return reply.code(403).send({ error: "organization owner or admin permission is required" });
    const body = request.body as { evidence?: unknown; approved?: unknown; approvedDigest?: unknown } | undefined;
    if (!body || body.approved !== true || typeof body.approvedDigest !== "string" || Object.keys(body).some((key) => !["evidence", "approvedDigest", "approved"].includes(key))) return reply.code(400).send({ error: "explicit approval of an exact repair preview is required" });
    if (!hub?.sendToRunner) return reply.code(503).send({ error: "identity-aware cost synchronization is unavailable" });
    try {
      const result = applyClaudeAcknowledgementRepair(db, principal, body.evidence, body.approvedDigest);
      const session = db.getSession(result.sessionId)!;
      const frame = acknowledgementRepairFrame(db, session.id);
      let synchronized = false;
      try { synchronized = frame ? hub.sendToRunner(session.runnerId, frame) : false; } catch { /* Committed intent is retried on reconnect. */ }
      request.log.info({ event: "claude_cost_acknowledgement_repair_approved", entryPoint: "http", requestId: request.id, sessionId: session.id, digest: result.digest, applied: result.applied, synchronized, confirmed: result.confirmed });
      return { ...result, synchronized };
    } catch {
      request.log.warn({ event: "claude_cost_acknowledgement_repair_rejected", entryPoint: "http", requestId: request.id });
      return reply.code(409).send({ error: "repair is unavailable or changed; review a fresh preview" });
    }
  });
  // Accounting-only imports are explicit, human-admin scoped, bounded and preview-bound.
  // They never read a provider directory, prompt, transcript, credential, or current rate table.
  app.post("/api/usage/claude-reconciliation/preview", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) {
      return reply.code(403).send({ error: "organization owner or admin permission is required" });
    }
    try { return previewClaudeReconciliation(db, principal, request.body); }
    catch { return reply.code(400).send({ error: "invalid or unavailable accounting evidence" }); }
  });
  app.get("/api/usage/claude-reconciliation/audit", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) {
      return reply.code(403).send({ error: "organization owner or admin permission is required" });
    }
    const query = request.query as { sessionId?: unknown };
    if (typeof query.sessionId !== "string" || !db.canAccessSession(principal, query.sessionId)) {
      return reply.code(404).send({ error: "accounting audit is unavailable" });
    }
    return { reconciliations: db.raw().prepare(`SELECT r.digest, revision, delta_microusd AS deltaMicrousd, COALESCE(p.delta_remainder_picousd,0) AS deltaRemainderPicousd,
      actor_id AS actorId, source_sha256 AS sourceSha256, evidence_json AS evidenceJson,
      result_json AS resultJson, created_at AS createdAt FROM usage_cost_reconciliations r
      LEFT JOIN usage_cost_reconciliation_precision p ON p.digest=r.digest
      WHERE session_id=? AND organization_id=? ORDER BY revision DESC LIMIT 20`).all(query.sessionId, principal.organizationId),
      repairs: db.raw().prepare(`SELECT digest, actor_id AS actorId, source_sha256 AS sourceSha256,
        result_json AS resultJson, confirmed, created_at AS createdAt FROM usage_cost_reconciliation_repairs
        WHERE session_id=? AND organization_id=? ORDER BY rowid DESC LIMIT 20`).all(query.sessionId, principal.organizationId),
      recoveries: db.raw().prepare(`SELECT digest, actor_id AS actorId, source_sha256 AS sourceSha256,
        result_json AS resultJson, created_at AS createdAt FROM usage_cost_reconciliation_recoveries
        WHERE session_id=? AND organization_id=? ORDER BY created_at DESC LIMIT 20`).all(query.sessionId, principal.organizationId) };
  });
  app.post("/api/usage/claude-reconciliation/apply", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) {
      return reply.code(403).send({ error: "organization owner or admin permission is required" });
    }
    const body = request.body as { evidence?: unknown; approvedDigest?: unknown; approved?: unknown } | undefined;
    if (!body || body.approved !== true || typeof body.approvedDigest !== "string" ||
        Object.keys(body).some((key) => !["evidence", "approvedDigest", "approved"].includes(key))) {
      return reply.code(400).send({ error: "explicit approval of an exact reconciliation preview is required" });
    }
    if (!hub?.sendToRunner) return reply.code(503).send({ error: "revision-aware cost synchronization is unavailable" });
    let result: ReturnType<typeof applyClaudeReconciliation>;
    try { result = applyClaudeReconciliation(db, principal, body.evidence, body.approvedDigest); }
    catch { return reply.code(409).send({ error: "reconciliation is unavailable or changed; review a fresh preview" }); }
    return synchronizeCorrection(request, result, "claude_cost_reconciliation_applied");
  });

  function synchronizeCorrection(request: FastifyRequest, result: ReturnType<typeof applyClaudeReconciliation>, event: string) {
    const session = db.getSession(result.sessionId)!;
    let synchronized = false;
    try {
      synchronized = hub?.sendToRunner?.(session.runnerId, correctionFrame(db, session.id)) ?? false;
    } catch { /* Already committed; reconnect or exact retry resends the latest correction. */ }
    try { hub?.sessionChangedById?.(session.id); } catch { /* Publication cannot roll back accounting. */ }
    request.log.info({ event, entryPoint: "http", requestId: request.id, sessionId: session.id,
      revision: reconciliationRevision(db, session.id), applied: result.applied, synchronized });
    return { ...result, synchronized, costUsd: db.sessionCostUsd(session.id), revision: reconciliationRevision(db, session.id) };
  }

  app.get("/api/usage/claude-reconciliation/export", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) return reply.code(403).send({ error: "organization owner or admin permission is required" });
    const { sessionId } = request.query as { sessionId?: unknown };
    if (typeof sessionId !== "string" || !db.canAccessSession(principal, sessionId)) return reply.code(404).send({ error: "accounting export is unavailable" });
    try { return exportClaudeReconciliations(db, principal, sessionId); }
    catch { return reply.code(409).send({ error: "complete bounded accounting export is unavailable" }); }
  });
  app.post("/api/usage/claude-reconciliation/recovery/preview", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) return reply.code(403).send({ error: "organization owner or admin permission is required" });
    try { return previewClaudeReconciliationRecovery(db, principal, request.body); }
    catch { return reply.code(400).send({ error: "invalid or unavailable accounting recovery evidence" }); }
  });
  app.post("/api/usage/claude-reconciliation/recovery/apply", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) return reply.code(403).send({ error: "organization owner or admin permission is required" });
    const body = request.body as { evidence?: unknown; approvedDigest?: unknown; approved?: unknown } | undefined;
    if (!body || body.approved !== true || typeof body.approvedDigest !== "string" || Object.keys(body).some((key) => !["evidence", "approvedDigest", "approved"].includes(key))) {
      return reply.code(400).send({ error: "explicit approval of an exact recovery preview is required" });
    }
    if (!hub?.sendToRunner) return reply.code(503).send({ error: "revision-aware cost synchronization is unavailable" });
    let result: ReturnType<typeof applyClaudeReconciliationRecovery>;
    try { result = applyClaudeReconciliationRecovery(db, principal, body.evidence, body.approvedDigest); }
    catch {
      request.log.warn({ event: "claude_cost_reconciliation_recovery_rejected", entryPoint: "http", requestId: request.id });
      return reply.code(409).send({ error: "recovery is unavailable or changed; review a fresh preview" });
    }
    return synchronizeCorrection(request, result, "claude_cost_reconciliation_recovery_applied");
  });

  app.get("/api/usage", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human") {
      return reply.code(403).send({ error: "usage accounting is available to organization members only" });
    }
    const retention = db.getUsageRetentionPolicy(principal.organizationId);
    try {
      const query = parseUsageAggregationQuery((request.query ?? {}) as Record<string, unknown>, retention);
      const aggregation = db.queryUsageAggregation(principal, query);
      return {
        ...aggregation,
        supportedGranularities: SUPPORTED_USAGE_GRANULARITIES,
        ...(pricing ? { pricing: pricing.status() } : {}),
      };
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : "invalid usage query",
        ...(error instanceof HourlyUsageUnavailableError ? { code: error.code } : {}),
      });
    }
  });

  // Refetches the rate table ahead of its TTL so a model released since the last daily fetch is
  // priced from now on. Already-recorded buckets keep their provenance; nothing is re-priced.
  app.post("/api/usage/pricing/refresh", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human") {
      return reply.code(403).send({ error: "usage accounting is available to organization members only" });
    }
    if (!pricing) return reply.code(503).send({ error: "usage pricing is unavailable" });
    return { pricing: await pricing.ensure(true) };
  });

  app.get("/api/usage/subscriptions", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human") {
      return reply.code(403).send({ error: "subscription usage is available to organization members only" });
    }
    return db.subscriptionUsageForPrincipal(principal, Date.now(), SUBSCRIPTION_USAGE_STALE_AFTER_MS);
  });

  // Coalesce concurrent automatic stale-only refreshes per runner so multiple open tabs or clients
  // share one in-flight probe instead of multiplying runner subprocesses and provider API hits.
  const inFlightStaleRefreshes = new Map<string, Promise<void>>();

  app.post("/api/usage/subscriptions/refresh", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human") {
      return reply.code(403).send({ error: "subscription usage is available to organization members only" });
    }
    if (!hub) return reply.code(503).send({ error: "subscription usage refresh is unavailable" });
    const body = request.body as {
      runnerId?: unknown;
      providerAccountId?: unknown;
      sourceId?: unknown;
      staleOnly?: unknown;
    } | undefined;
    if (body?.staleOnly !== undefined && typeof body.staleOnly !== "boolean") {
      return reply.code(400).send({ error: "staleOnly must be a boolean" });
    }
    const staleOnly = body?.staleOnly === true;
    const targeted = body?.runnerId !== undefined || body?.providerAccountId !== undefined || body?.sourceId !== undefined;
    const targetedAccount = body?.providerAccountId !== undefined;
    const targetedSource = body?.sourceId !== undefined;
    if (targeted && (
      typeof body?.runnerId !== "string" ||
      (targetedAccount && targetedSource) ||
      (!targetedAccount && !targetedSource) ||
      (targetedAccount && (typeof body.providerAccountId !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(body.providerAccountId))) ||
      (targetedSource && (typeof body.sourceId !== "string" || !/^[a-f0-9]{32}$/.test(body.sourceId)))
    )) {
      return reply.code(400).send({ error: "runnerId and either providerAccountId or sourceId are required for an account refresh" });
    }
    // A Claude source reads its identity and then its usage, and an Antigravity source reads
    // `/usage` and then `/credits`, each bounded like one Codex probe.
    const CLAUDE_PROBE_BUDGETS = 2;
    const ANTIGRAVITY_PROBE_BUDGETS = 2;
    const now = Date.now();
    const visibleSources = targeted || staleOnly
      ? db.subscriptionUsageForPrincipal(principal, now, SUBSCRIPTION_USAGE_STALE_AFTER_MS).sources
      : [];
    let targetBudgets = 1;
    if (targeted) {
      const target = targetedAccount
        ? visibleSources.find((source) => source.runnerId === body!.runnerId &&
            source.providerAccountId === body!.providerAccountId)
        : visibleSources.find((source) => source.runnerId === body!.runnerId &&
            source.sourceId === body!.sourceId);
      if (!target) return reply.code(404).send({ error: "subscription account source not found" });
      if (staleOnly && !subscriptionUsageSourceNeedsRefresh(target, now, SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS, { targeted: true })) {
        return {
          ...db.subscriptionUsageForPrincipal(principal, Date.now(), SUBSCRIPTION_USAGE_STALE_AFTER_MS),
          refresh: { attempted: 0, failed: 0 },
        };
      }
      if (target.provider === "claude" && target.refreshable) targetBudgets = CLAUDE_PROBE_BUDGETS;
      else if (target.provider === "antigravity" && target.refreshable) targetBudgets = ANTIGRAVITY_PROBE_BUDGETS;
    }
    const allRunners = db.listRunnersForPrincipal(principal);
    const runnerById = new Map(allRunners.map((runner) => [runner.runnerId, runner]));
    const staleSourcesByRunner = new Map<string, typeof visibleSources>();
    if (staleOnly && !targeted) {
      for (const source of visibleSources) {
        const runner = runnerById.get(source.runnerId);
        // Unmapped legacy Claude installations have refreshable=false (no per-account button), but
        // v418+ runners can still probe them in a stale-only sweep when Claude lockdown is available.
        const unmappedProbeableClaude = source.provider === "claude" && !source.providerAccountId &&
          runner !== undefined &&
          runnerSupportsProtocol(runner.protocolVersion, "claudeSubscriptionUsageRefresh") &&
          runner.agents.some((agent) => agent.id === source.agentId && claudeUsageProbeable(agent));
        const candidate = unmappedProbeableClaude ? { ...source, refreshable: true } : source;
        if (!subscriptionUsageSourceNeedsRefresh(candidate, now, SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS)) continue;
        const list = staleSourcesByRunner.get(source.runnerId) ?? [];
        list.push(source);
        staleSourcesByRunner.set(source.runnerId, list);
      }
    }
    const runners = allRunners.filter((runner) =>
      runner.status === "online" &&
      (!targeted || runner.runnerId === body!.runnerId) &&
      (!staleOnly || targeted || staleSourcesByRunner.has(runner.runnerId)) &&
      runnerSupportsProtocol(runner.protocolVersion, "subscriptionUsage") &&
      (!targetedSource || runnerSupportsProtocol(runner.protocolVersion, "antigravitySubscriptionUsage")) &&
      (!runner.harnessSelections?.length ||
        runnerSupportsProtocol(runner.protocolVersion, "harnessSelectionBackgroundConsumers")) &&
      runner.agents.some((agent) =>
        agent.driver === "codex-app-server" ||
        agent.driver === "claude-code" ||
        (runnerSupportsProtocol(runner.protocolVersion, "antigravitySubscriptionUsage") &&
          agent.id === ANTIGRAVITY_AGENT_ID && (agent.driver ?? "acp") === "acp")));
    const budgetForSources = (sources: typeof visibleSources) => sources.reduce((sum, source) =>
      sum + (source.provider === "claude" ? CLAUDE_PROBE_BUDGETS : source.provider === "antigravity" ? ANTIGRAVITY_PROBE_BUDGETS : 1), 0);
    const results = await Promise.allSettled(runners.map(async (runner) => {
      const supportsAuto = runnerSupportsProtocol(runner.protocolVersion, "subscriptionUsageAutoRefresh");
      const coalesceKey = staleOnly
        ? `${runner.runnerId}:${targetedAccount ? `account:${body!.providerAccountId}` : targetedSource ? `source:${body!.sourceId}` : "*"}`
        : null;
      const existing = coalesceKey ? inFlightStaleRefreshes.get(coalesceKey) : undefined;
      if (existing) {
        await existing;
        return;
      }
      const run = (async () => {
        if (staleOnly && !targeted && !supportsAuto) {
          // Mixed-version compatibility: older runners predate `staleOnly`, so probe only the
          // stale/reset-elapsed sources sequentially using the existing targeted coordinates.
          const staleSources = staleSourcesByRunner.get(runner.runnerId) ?? [];
          let anyFailed = false;
          for (const source of staleSources) {
            const useAccount = Boolean(source.providerAccountId);
            const useSource = !useAccount && runnerSupportsProtocol(runner.protocolVersion, "antigravitySubscriptionUsage");
            if (!useAccount && !useSource) continue;
            const requestId = randomUUID();
            const result = await hub.requestFromRunner(
              runner.runnerId,
              requestId,
              {
                type: "refresh_subscription_usage",
                requestId,
                ...(useAccount ? { providerAccountId: source.providerAccountId! } : { sourceId: source.sourceId }),
              },
              subscriptionUsageRefreshTimeoutMs(budgetForSources([source])),
            );
            if (result.type !== "subscription_usage_refresh_result" || !result.ok) anyFailed = true;
          }
          if (anyFailed) throw new Error("runner could not refresh subscription usage");
          return;
        }
        // The runner reads its sources one after another: each gets its probe budgets.
        const probedSources = (provider: "codex" | "claude", readable: (agent: AgentDefinition) => boolean) => {
          const accounts = runner.providerAccounts?.filter((account) => account.provider === provider) ?? [];
          const driver = provider === "codex" ? "codex-app-server" : "claude-code";
          const agents = runner.agents.filter((agent) => agent.driver === driver);
          // The runner reads a Claude account only through an installation it can lock down.
          if (provider === "claude" && !agents.some(readable)) return 0;
          const unmappedLegacy = agents.filter((agent) => readable(agent) &&
            !accounts.some((account) =>
              (agent.context?.kind ?? "native") === "native" ||
              agent.defaultProviderAccountId === account.id)).length;
          return accounts.length + unmappedLegacy;
        };
        const antigravitySources = runnerSupportsProtocol(runner.protocolVersion, "antigravitySubscriptionUsage")
          ? runner.agents.filter(antigravityUsageProbeable).length
          : 0;
        const probeCount = staleOnly && !targeted
          ? budgetForSources(staleSourcesByRunner.get(runner.runnerId) ?? [])
          : probedSources("codex", () => true) +
            (runnerSupportsProtocol(runner.protocolVersion, "claudeSubscriptionUsageRefresh")
              ? CLAUDE_PROBE_BUDGETS * probedSources("claude", claudeUsageProbeable)
              : 0) +
            ANTIGRAVITY_PROBE_BUDGETS * antigravitySources;
        const requestId = randomUUID();
        const result = await hub.requestFromRunner(
          runner.runnerId,
          requestId,
          {
            type: "refresh_subscription_usage",
            requestId,
            ...(targetedAccount ? { providerAccountId: body!.providerAccountId as string } : {}),
            ...(targetedSource ? { sourceId: body!.sourceId as string } : {}),
            ...(staleOnly && supportsAuto
              ? { staleOnly: true, maxAgeMs: SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS }
              : {}),
          },
          subscriptionUsageRefreshTimeoutMs(
            targeted
              ? targetBudgets
              : probeCount,
          ),
        );
        if (result.type !== "subscription_usage_refresh_result" || !result.ok) {
          throw new Error("runner could not refresh subscription usage");
        }
      })();
      if (coalesceKey) {
        inFlightStaleRefreshes.set(coalesceKey, run);
        try {
          await run;
        } finally {
          if (inFlightStaleRefreshes.get(coalesceKey) === run) inFlightStaleRefreshes.delete(coalesceKey);
        }
      } else {
        await run;
      }
    }));
    const failed = results.filter((result) => result.status === "rejected").length;
    return {
      ...db.subscriptionUsageForPrincipal(principal, Date.now(), SUBSCRIPTION_USAGE_STALE_AFTER_MS),
      refresh: { attempted: runners.length, failed },
    };
  });

  // The organization's per-user daily allowance. Members can read it (it is what parks their
  // sessions); only owners and admins set it. `null` clears it.
  app.get("/api/usage/daily-budget", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human") {
      return reply.code(403).send({ error: "usage accounting is available to organization members only" });
    }
    return { dailyBudget: db.getUsageDailyBudget(principal.organizationId) };
  });

  app.put("/api/usage/daily-budget", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) {
      return reply.code(403).send({ error: "organization owner or admin permission is required" });
    }
    const body = (request.body ?? {}) as { perUserUsd?: unknown };
    const value = body.perUserUsd;
    const rounded = typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) / 100 : Number.NaN;
    if (value !== null && (!Number.isFinite(rounded) || rounded < 0.01 || rounded > 1_000_000)) {
      return reply.code(400).send({ error: "perUserUsd must be at least one cent, or null to clear" });
    }
    if (value !== null && db.hasUserOwnedActiveAgentTui(principal.organizationId)) {
      return reply.code(409).send({
        error: "Daily cost budgets cannot be enabled while a user-owned Agent TUI is running because provider TUI activity is not reported to Wollipog. Close every Agent TUI or leave the daily budget disabled.",
      });
    }
    return { dailyBudget: db.setUsageDailyBudget(principal.organizationId, value === null ? null : rounded, Date.now()) };
  });

  // Per-user spend windows. Owners and admins see every user with usage; a member sees only
  // their own row, which is also what the daily budget gates on.
  app.get("/api/usage/users", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human") {
      return reply.code(403).send({ error: "usage accounting is available to organization members only" });
    }
    const users = canAdministerIdentity(principal.role)
      ? db.listUserCostWindows(principal.organizationId)
      : [db.userCostWindows(principal.organizationId, principal.userId)];
    return { users };
  });

  app.put("/api/usage/retention", async (request, reply) => {
    const principal = requestPrincipal(request);
    if (!principal || principal.kind !== "human" || !canAdministerIdentity(principal.role)) {
      return reply.code(403).send({ error: "organization owner or admin permission is required" });
    }
    try {
      const input = parseUsageRetentionInput(request.body);
      return { retention: db.setUsageRetentionPolicy(principal.organizationId, input) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "invalid retention policy" });
    }
  });
}
