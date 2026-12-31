import { posix, win32 } from "node:path";
import { scopePatternMatches } from "@wollipog/protocol/approval-policy";
export * from "@wollipog/protocol/approval-policy";

/**
 * Phase 8a/8b: the CP-side guardrail engine. Pure functions over a session's flattened guardrail
 * fields — no DB, no hub — so every decision is unit-testable directly.
 *
 * The CP still owns durable card selection and precedence. Protocol-v47 runners additionally
 * cancel at the first normalized threshold event and settle idle; pre-v47 runners retain the
 * original between-turn behavior.
 */

import {
  isTerminal,
  type GovernancePolicy,
  type GovernanceScope,
  type PendingApproval,
  type PolicyDecision,
  type PolicyRule,
  type SessionStatus,
} from "@wollipog/protocol";

/** The session state a policy evaluation reads. */
export interface PolicyInput {
  status: SessionStatus;
  costUsd: number;
  toolCallCount: number;
  /** Tokens are recorded but none of them could be priced, so `costUsd` says nothing (v105), or a
   * running Claude turn has live tokens without a rate (#3112). */
  unpriced?: boolean;
  /** The user's UTC-day ledger includes settled usage without a rate (#3235). */
  dailyUnpriced?: boolean;
  /** `costUsd` includes a running Claude turn's live rate-table estimate (#3112). */
  includesEstimate?: boolean;
}

/** The guardrail fields a session carries, as the rule builder reads them (v105 adds the soft
 * checkpoints, the unpriced acknowledgement, and the owner's daily allowance). */
export interface GuardrailFields {
  costBudgetUsd?: number | null;
  maxToolCalls?: number | null;
  costCheckpointsUsd?: number[] | null;
  costCheckpointApprovedUsd?: number | null;
  costUnpricedAcknowledged?: boolean;
  dailyBudget?: { budgetUsd: number; spentUsd: number; includesEstimate?: boolean; unpriced?: boolean } | null;
}

/** Shared audiences require a spawn approval by default. Individual owners and verified
 * human-created Orchestrators carry narrow built-in authorization for this operation; explicit
 * stored policies retain their higher priority and can still ask or deny. */
export function sessionSpawnSafetyPolicy(
  individualOwner = false,
  now = 0,
  humanCreatedOrchestrator = false,
): GovernancePolicy {
  return {
    policyId: humanCreatedOrchestrator
      ? "builtin:human-created-orchestrator-spawn-authorization"
      : "builtin:session-spawn-human-gate",
    name: humanCreatedOrchestrator
      ? "Authorize Human-Created Orchestrator Children"
      : "Review Agent-Created Sessions",
    effect: individualOwner || humanCreatedOrchestrator ? "allow" : "ask",
    priority: -1_000_000,
    enabled: true,
    builtin: true,
    scope: { toolName: "wollipog.create_session" },
    createdAt: now,
    updatedAt: now,
  };
}

/** The first of an issue's `labels` that an enabled Human Required issue label rule (#4103) names,
 * among rules whose selectors match where the campaign runs, or null. Labels compare
 * case-insensitively; built-in rules never carry labels. */
export function humanRequiredIssueLabel(policies: readonly GovernancePolicy[],
  where: Pick<GovernanceScope, "organizationId" | "runnerId" | "workspaceId" | "agentId">, labels: readonly string[]): string | null {
  for (const policy of policies) {
    const wanted = policy.conditions?.issueLabels;
    if (!wanted || !policy.enabled || policy.effect !== "ask" || policy.builtin || policy.conditions?.humanRequired !== true) continue;
    if ((["organizationId", "runnerId", "workspaceId", "agentId"] as const).some((key) =>
      policy.scope[key] !== undefined && !scopePatternMatches(where[key], policy.scope[key]!))) continue;
    const names = new Set(wanted.map((label) => label.trim().toLowerCase()));
    const hit = labels.find((label) => names.has(label.trim().toLowerCase()));
    if (hit !== undefined) return hit;
  }
  return null;
}

export function validateGovernancePolicy(policy: Omit<GovernancePolicy, "createdAt" | "updatedAt">): string | null {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return "policy must be an object";
  const topKeys = new Set([
    "policyId",
    "name",
    "effect",
    "priority",
    "enabled",
    "scope",
    "conditions",
    "askTimeout",
    "ownerUserId",
    "questionRule",
  ]);
  if (Object.keys(policy).some((key) => !topKeys.has(key))) return "policy contains unsupported fields";
  if (typeof policy.policyId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(policy.policyId) || policy.policyId.startsWith("builtin:")) {
    return "policyId must be a non-builtin identifier of at most 128 characters";
  }
  if (typeof policy.name !== "string" || !policy.name.trim() || policy.name.length > 160) return "name must be between 1 and 160 characters";
  const starterId = /^questions:(review|push|evidence):/.exec(policy.policyId);
  if (starterId && (policy.questionRule?.starterCategory !== starterId[1] ||
      policy.policyId !== `questions:${starterId[1]}:${policy.ownerUserId}`)) {
    return "starter policy identifiers are reserved for their category and owner";
  }
  if (!(["allow", "deny", "ask"] as unknown[]).includes(policy.effect)) return "effect must be allow, deny, or ask";
  if (!Number.isInteger(policy.priority) || policy.priority < -100_000 || policy.priority > 100_000) {
    return "priority must be an integer between -100000 and 100000";
  }
  if (typeof policy.enabled !== "boolean") return "stored policies must have a boolean enabled flag";
  if (policy.askTimeout !== undefined &&
      (!Number.isSafeInteger(policy.askTimeout) || policy.askTimeout < 1 || policy.askTimeout > 2_000_000)) {
    return "askTimeout must be an integer between 1 and 2000000 seconds";
  }
  if (policy.effect !== "ask" && policy.askTimeout !== undefined) {
    return "askTimeout is only valid for ask policies";
  }
  if (!policy.scope || typeof policy.scope !== "object" || Array.isArray(policy.scope)) return "scope must be an object";
  const scopeKeys = new Set(["organizationId", "runnerId", "workspaceId", "agentId", "toolName", "path", "network", "branch"]);
  if (Object.keys(policy.scope).some((key) => !scopeKeys.has(key))) return "scope contains unsupported fields";
  const scopeValues = Object.values(policy.scope);
  if ((!scopeValues.length && !policy.questionRule) || scopeValues.some((value) => typeof value !== "string" || !value || value.length > 1024)) {
    return "scope must contain at least one non-empty bounded selector";
  }
  const narrowingScope = [policy.scope.runnerId, policy.scope.workspaceId, policy.scope.agentId, policy.scope.toolName, policy.scope.path, policy.scope.network, policy.scope.branch];
  if (!policy.questionRule && policy.effect === "allow" && narrowingScope.every((value) => value === undefined)) {
    return "allow policies require a selector narrower than organization";
  }
  if (policy.scope.path) {
    const segments = policy.scope.path.replaceAll("\\", "/").split("/");
    if ((!posix.isAbsolute(policy.scope.path) && !win32.isAbsolute(policy.scope.path)) || segments.includes("..")) {
      return "path selectors must be absolute and cannot contain '..' segments";
    }
  }
  if (policy.scope.network && policy.scope.network !== "requested") {
    const network = policy.scope.network;
    const urlPattern = network.includes("://");
    if (/[?@#\s]/.test(network) || (!urlPattern && network.includes("/"))) {
      return "network selectors must be host patterns or credential-free URL patterns";
    }
  }
  if (policy.questionRule !== undefined) {
    const rule = policy.questionRule;
    if (!rule || typeof rule !== "object" || Array.isArray(rule) ||
        Object.keys(rule).some((key) => !["headerPattern", "questionPattern", "answer", "starterCategory"].includes(key))) return "invalid questionRule";
    if (rule.starterCategory !== undefined && !["review", "push", "evidence"].includes(rule.starterCategory)) return "invalid starter category";
    if (policy.effect !== "allow" || policy.askTimeout !== undefined || policy.conditions !== undefined) return "question rules require allow without conditions or askTimeout";
    if (typeof policy.ownerUserId !== "string" || !policy.ownerUserId || policy.ownerUserId.length > 128) return "question rules require ownerUserId";
    if (!rule.headerPattern && !rule.questionPattern) return "question rules require an explicit header or question pattern";
    for (const pattern of [rule.headerPattern, rule.questionPattern]) {
      if (pattern !== undefined && (typeof pattern !== "string" || !pattern.trim().replaceAll("*", "") || pattern.length > 512 || pattern.split("*").length > 9)) return "question patterns must contain literal text and at most eight wildcards";
    }
    if (Object.keys(policy.scope).some((key) => !["organizationId", "runnerId", "workspaceId", "agentId"].includes(key))) return "unsupported question scope";
    const answer = rule.answer;
    if (!answer || typeof answer !== "object" || Array.isArray(answer) || Object.keys(answer).length !== 1 ||
        !Object.keys(answer).every((key) => ["option", "text"].includes(key)) ||
        !Object.values(answer).every((value) => typeof value === "string" && value.length > 0 && value.length <= 4096)) return "question answer must configure one option or text";
  } else if (policy.ownerUserId !== undefined) return "ownerUserId requires a question rule";
  const c = policy.conditions;
  if (!c) return null;
  if (typeof c !== "object" || Array.isArray(c)) return "conditions must be an object";
  const conditionKeys = new Set(["statuses", "minCostUsd", "maxCostUsd", "minToolCalls", "maxToolCalls", "escalated", "humanRequired", "issueLabels"]);
  if (Object.keys(c).some((key) => !conditionKeys.has(key))) return "conditions contains unsupported fields";
  if (c.statuses !== undefined && (!Array.isArray(c.statuses) || !c.statuses.length || c.statuses.some((status) => !(["queued", "starting", "running", "input_required", "idle", "completed", "failed", "stopped"] as unknown[]).includes(status)))) {
    return "conditions.statuses contains an invalid session status";
  }
  for (const value of [c.minCostUsd, c.maxCostUsd, c.minToolCalls, c.maxToolCalls]) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) return "numeric conditions must be finite and non-negative";
  }
  if (c.minToolCalls !== undefined && !Number.isInteger(c.minToolCalls)) return "tool-call conditions must be integers";
  if (c.maxToolCalls !== undefined && !Number.isInteger(c.maxToolCalls)) return "tool-call conditions must be integers";
  if (c.minCostUsd !== undefined && c.maxCostUsd !== undefined && c.minCostUsd > c.maxCostUsd) return "minimum cost exceeds maximum cost";
  if (c.minToolCalls !== undefined && c.maxToolCalls !== undefined && c.minToolCalls > c.maxToolCalls) return "minimum tool calls exceeds maximum tool calls";
  if (c.escalated !== undefined && typeof c.escalated !== "boolean") return "conditions.escalated must be boolean";
  if (c.humanRequired !== undefined && (typeof c.humanRequired !== "boolean" || policy.effect !== "ask")) return "Human Required applies only to ask policies";
  if (c.issueLabels !== undefined) {
    if (!Array.isArray(c.issueLabels) || !c.issueLabels.length || c.issueLabels.length > 20 ||
        c.issueLabels.some((label) => typeof label !== "string" || !label.trim() || label.length > 100)) return "conditions.issueLabels must list 1 to 20 labels of at most 100 characters";
    if (c.humanRequired !== true) return "issue label conditions require a Human Required ask policy";
    // A label rule describes issues, not tool calls, so it may narrow only by where the campaign runs.
    if (Object.keys(c).some((key) => key !== "issueLabels" && key !== "humanRequired") ||
        Object.keys(policy.scope).some((key) => !["organizationId", "runnerId", "workspaceId", "agentId"].includes(key))) {
      return "issue label conditions combine only with Human Required and organization, machine, workspace or agent selectors";
    }
  }
  if (policy.effect === "allow" && c.escalated !== undefined) {
    return "allow policies cannot depend on runner-asserted escalation state";
  }
  return null;
}

/**
 * Build the rule list from a session's flattened guardrail fields. The fixed order here IS the
 * precedence order when several rules trip at once: the organization's daily allowance first (it
 * outranks anything the session set for itself), then the unpriced fail-closed check (a budget
 * that cannot see spend is no budget), then the next soft checkpoint, then the hard budget, then
 * the tool-call limit.
 */
export function rulesFromSession(s: GuardrailFields): PolicyRule[] {
  const rules: PolicyRule[] = [];
  if (s.dailyBudget && s.dailyBudget.budgetUsd > 0) {
    rules.push({ kind: "daily_budget", budgetUsd: s.dailyBudget.budgetUsd, spentUsd: s.dailyBudget.spentUsd,
      ...(s.dailyBudget.includesEstimate ? { includesEstimate: true } : {}) });
  }
  const hasBudget = s.costBudgetUsd != null && s.costBudgetUsd > 0;
  const checkpoints = (s.costCheckpointsUsd ?? []).filter((usd) => Number.isFinite(usd) && usd > 0).sort((a, b) => a - b);
  // The daily allowance also adds running turns' live estimates (#3196), so a live request it cannot
  // price fails closed too. The caller decides which unpriced usage each guardrail reads.
  if ((hasBudget || checkpoints.length > 0 || (s.dailyBudget && s.dailyBudget.budgetUsd > 0)) && !s.costUnpricedAcknowledged) {
    rules.push({ kind: "cost_unpriced" });
  }
  const approved = s.costCheckpointApprovedUsd ?? 0;
  // Only the next unapproved checkpoint is a rule: approving it advances `approved`, and the one
  // after it becomes the rule on the next evaluation.
  const next = checkpoints.find((usd) => usd > approved && (!hasBudget || usd < s.costBudgetUsd!));
  if (next != null) rules.push({ kind: "cost_checkpoint", checkpointUsd: next });
  if (hasBudget) rules.push({ kind: "cost_budget", budgetUsd: s.costBudgetUsd! });
  if (s.maxToolCalls != null && s.maxToolCalls > 0) rules.push({ kind: "max_tool_calls", maxCalls: s.maxToolCalls });
  return rules;
}

/** Validate and normalize a checkpoint list from user input: finite, positive, ascending, unique,
 * at most eight. Returns null when nothing usable remains. */
export function normalizeCostCheckpoints(input: unknown): number[] | null {
  if (!Array.isArray(input)) return null;
  const values = [...new Set(input
    .map((value) => (typeof value === "string" ? Number(value) : value))
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
    .map((value) => Math.round(value * 100) / 100)
    // Positivity is checked AFTER cent rounding: 0.001 would otherwise persist as a $0 checkpoint
    // that looks configured and never gates.
    .filter((value) => value >= 0.01))].sort((a, b) => a - b);
  return values.length > 0 ? values.slice(0, 8) : null;
}

/**
 * Cost-budget decision. Returns "ask" once accumulated cost reaches the budget, else "ok". No
 * budget (null/≤0) or an already-ended session ⇒ "ok".
 */
export function budgetDecision(
  costUsd: number,
  budgetUsd: number | null | undefined,
  status: SessionStatus,
): "ok" | "ask" {
  if (budgetUsd == null || budgetUsd <= 0) return "ok";
  if (isTerminal(status)) return "ok";
  return costUsd >= budgetUsd ? "ask" : "ok";
}

/** Evaluate every rule against the session state. Terminal sessions never ask (nothing to park). */
export function evaluatePolicies(input: PolicyInput, rules: PolicyRule[]): PolicyDecision[] {
  const estimate = input.includesEstimate ? ", including an estimate for the running turn" : "";
  return rules.map((rule) => {
    if (isTerminal(input.status)) return { rule, decision: "ok" };
    if (rule.kind === "cost_budget") {
      if (input.costUsd >= rule.budgetUsd) {
        return {
          rule,
          decision: "ask",
          title: `Cost budget reached — $${input.costUsd.toFixed(2)} of $${rule.budgetUsd.toFixed(2)}${estimate}. Continue?`,
        };
      }
      return { rule, decision: "ok" };
    }
    if (rule.kind === "cost_checkpoint") {
      if (input.costUsd >= rule.checkpointUsd) {
        return {
          rule,
          decision: "ask",
          title: `Cost checkpoint — $${input.costUsd.toFixed(2)} of $${rule.checkpointUsd.toFixed(2)}${estimate}. Continue?`,
        };
      }
      return { rule, decision: "ok" };
    }
    if (rule.kind === "cost_unpriced") {
      if (input.dailyUnpriced) {
        return {
          rule,
          decision: "ask",
          title: "Daily budget incomplete — some recorded usage has no rate. Continue this session with only priced spend counted?",
        };
      }
      if (input.unpriced) {
        return {
          rule,
          decision: "ask",
          title: "Usage cannot be priced — this model has no rate, so the cost budget cannot be enforced. Continue without it?",
        };
      }
      return { rule, decision: "ok" };
    }
    if (rule.kind === "daily_budget") {
      if (rule.spentUsd >= rule.budgetUsd) {
        return {
          rule,
          decision: "ask",
          title: `Daily budget reached — $${rule.spentUsd.toFixed(2)} of $${rule.budgetUsd.toFixed(2)} today across your sessions${
            rule.includesEstimate ? ", including an estimate for running turns" : ""}. New turns pause until the day rolls over or an owner or admin raises it.`,
        };
      }
      return { rule, decision: "ok" };
    }
    // max_tool_calls
    if (input.toolCallCount >= rule.maxCalls) {
      return {
        rule,
        decision: "ask",
        title: `Tool-call limit reached — ${input.toolCallCount} of ${rule.maxCalls} tool calls. Continue?`,
      };
    }
    return { rule, decision: "ok" };
  });
}

/**
 * The single ask that wins the (one) PendingApproval slot: first in rule order. Remaining asks are
 * SERIALIZED — approve-continue clears the raising rule and re-runs the gate, so the next tripped
 * rule parks immediately with its own card.
 */
export function firstAsk(decisions: PolicyDecision[]): PolicyDecision | null {
  return decisions.find((d) => d.decision === "ask") ?? null;
}

/** The approval card for an ask — same shape/options the shipped Phase 7 cost gate used. */
export function approvalForDecision(d: PolicyDecision, sessionId: string, now: number): PendingApproval {
  const prefix = d.rule.kind.replaceAll("_", "-");
  return {
    requestId: `${prefix}:${sessionId}:${now}`,
    kind: d.rule.kind,
    title: d.title ?? "Guardrail reached. Continue?",
    options: [
      // For daily_budget, Continue re-checks the allowance rather than overriding it: the card
      // clears only once the day rolled over or an owner or admin raised the budget.
      { optionId: "continue", name: d.rule.kind === "daily_budget" ? "Check Again" : "Continue", kind: "allow_once" },
      { optionId: "cancel", name: "Stop", kind: "reject_once" },
    ],
  };
}
