import { posix, win32 } from "node:path";
import { createHash } from "node:crypto";
import type { GovernancePolicy, GovernancePolicyEffect, GovernanceScope, PolicyHookEvaluationRequest, SessionStatus } from "./index.js";

export interface ApprovalPolicyInput {
  scope: GovernanceScope;
  status: SessionStatus;
  costUsd: number;
  toolCallCount: number;
  escalated: boolean;
}

export interface ApprovalPolicyDecision {
  effect: GovernancePolicyEffect;
  policy: GovernancePolicy | null;
  matchedPolicyIds: string[];
}

export interface HookApprovalPolicyDecision extends Omit<ApprovalPolicyDecision, "effect"> {
  effect: GovernancePolicyEffect | "defer";
}

export type ParsedPolicyHookRequest =
  | { ok: true; value: PolicyHookEvaluationRequest }
  | { ok: false; error: string };

/** Validate the content-minimized hook envelope before it can influence policy selectors. */
export function parsePolicyHookRequest(input: unknown): ParsedPolicyHookRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "policy hook request must be an object" };
  }
  const raw = input as Record<string, unknown>;
  const keys = new Set([
    "hookEventName",
    "providerSessionId",
    "permissionMode",
    "toolUseId",
    "context",
    "transportRecoveredFrom",
    "approvalRequestId",
  ]);
  if (Object.keys(raw).some((key) => !keys.has(key))) {
    return { ok: false, error: "policy hook request contains unsupported fields" };
  }
  if (!["PreToolUse", "PostToolUse", "UserPromptSubmit"].includes(String(raw.hookEventName))) {
    return { ok: false, error: "policy hook event is unsupported" };
  }
  if (typeof raw.providerSessionId !== "string" || !raw.providerSessionId || raw.providerSessionId.length > 256) {
    return { ok: false, error: "providerSessionId must be a bounded non-empty string" };
  }
  for (const [key, limit] of [
    ["permissionMode", 64],
    ["toolUseId", 512],
    ["approvalRequestId", 128],
  ] as const) {
    const value = raw[key];
    if (value !== undefined && (typeof value !== "string" || !value || value.length > limit)) {
      return { ok: false, error: `${key} must be a bounded non-empty string` };
    }
  }
  if (raw.transportRecoveredFrom !== undefined &&
      (!Number.isSafeInteger(raw.transportRecoveredFrom) || (raw.transportRecoveredFrom as number) < 0)) {
    return { ok: false, error: "transportRecoveredFrom must be a non-negative safe integer" };
  }
  let context: PolicyHookEvaluationRequest["context"];
  if (raw.context !== undefined) {
    if (!raw.context || typeof raw.context !== "object" || Array.isArray(raw.context)) {
      return { ok: false, error: "policy hook context must be an object" };
    }
    const source = raw.context as Record<string, unknown>;
    const contextKeys = new Set(["toolName", "path", "network", "branch"]);
    if (Object.keys(source).some((key) => !contextKeys.has(key))) {
      return { ok: false, error: "policy hook context contains unsupported fields" };
    }
    context = {};
    for (const key of contextKeys) {
      const value = source[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0")) {
        return { ok: false, error: `policy hook context ${key} is invalid` };
      }
      context[key as keyof typeof context] = value;
    }
  }
  return {
    ok: true,
    value: {
      hookEventName: raw.hookEventName as PolicyHookEvaluationRequest["hookEventName"],
      providerSessionId: raw.providerSessionId,
      ...(typeof raw.permissionMode === "string" ? { permissionMode: raw.permissionMode } : {}),
      ...(typeof raw.toolUseId === "string" ? { toolUseId: raw.toolUseId } : {}),
      ...(typeof raw.approvalRequestId === "string"
        ? { approvalRequestId: raw.approvalRequestId }
        : {}),
      ...(context ? { context } : {}),
      ...(typeof raw.transportRecoveredFrom === "number"
        ? { transportRecoveredFrom: raw.transportRecoveredFrom }
        : {}),
    },
  };
}

const EFFECT_ORDER: Record<GovernancePolicyEffect, number> = { deny: 3, ask: 2, allow: 1 };

/** Highest priority wins; at equal priority fail closed (deny > ask > allow), then stable id. */
export function evaluateApprovalPolicies(
  input: ApprovalPolicyInput,
  policies: GovernancePolicy[],
): ApprovalPolicyDecision {
  const matched = policies
    .filter((policy) => !policy.questionRule && policy.enabled && policyMatches(policy, input))
    .sort((a, b) => b.priority - a.priority || EFFECT_ORDER[b.effect] - EFFECT_ORDER[a.effect] || a.policyId.localeCompare(b.policyId));
  return {
    effect: matched[0]?.effect ?? "ask",
    policy: matched[0] ?? null,
    matchedPolicyIds: matched.map((policy) => policy.policyId),
  };
}

/** No matching manager policy must preserve the provider's own permission system. A matched ask
 * remains explicit for Phase 4 to pause and resolve. */
export function evaluateHookApprovalPolicies(
  input: ApprovalPolicyInput,
  policies: GovernancePolicy[],
): HookApprovalPolicyDecision {
  const decision = evaluateApprovalPolicies(input, policies);
  return decision.policy ? decision : { ...decision, effect: "defer" };
}

export function policyMatches(policy: GovernancePolicy, input: ApprovalPolicyInput): boolean {
  const selectors = policy.scope;
  for (const key of ["organizationId", "runnerId", "workspaceId", "agentId", "toolName", "path", "network", "branch"] as const) {
    const pattern = selectors[key];
    if (pattern === undefined) continue;
    const matches = key === "path"
      ? pathPatternMatches(input.scope.path, pattern)
      : key === "network"
        ? networkPatternMatches(input.scope.network, pattern)
        : scopePatternMatches(input.scope[key], pattern);
    if (!matches) return false;
  }
  const c = policy.conditions;
  if (!c) return true;
  // An issue label rule (#4103) describes issues a campaign may add, never a tool request.
  if (c.issueLabels !== undefined) return false;
  if (c.statuses?.length && !c.statuses.includes(input.status)) return false;
  if (c.minCostUsd !== undefined && input.costUsd < c.minCostUsd) return false;
  if (c.maxCostUsd !== undefined && input.costUsd > c.maxCostUsd) return false;
  if (c.minToolCalls !== undefined && input.toolCallCount < c.minToolCalls) return false;
  if (c.maxToolCalls !== undefined && input.toolCallCount > c.maxToolCalls) return false;
  if (c.escalated !== undefined && input.escalated !== c.escalated) return false;
  return true;
}

/** Exact matching unless the selector contains `*`; missing input never matches a populated rule. */
export function scopePatternMatches(value: string | undefined, pattern: string): boolean {
  if (value === undefined) return false;
  if (!pattern.includes("*")) return value === pattern;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "u").test(value);
}

function wildcardRegex(pattern: string, star: string): RegExp {
  const placeholder = "\u0000";
  const escaped = pattern
    .replace(/\*\*/g, placeholder)
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, star)
    .replaceAll(placeholder, ".*");
  return new RegExp(`^${escaped}$`, "u");
}

function windowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\") || value.includes("\\");
}

function normalizedPath(value: string): string | null {
  if (!value || value.includes("\0")) return null;
  const windows = windowsPath(value);
  const normalized = (windows ? win32.normalize(value) : posix.normalize(value)).replaceAll("\\", "/");
  return windows ? normalized.toLowerCase() : normalized;
}

/** Path wildcards are segment-aware: `*` cannot cross `/`; `**` is explicit recursion. */
export function pathPatternMatches(value: string | undefined, pattern: string): boolean {
  if (value === undefined) return false;
  const normalizedValue = normalizedPath(value);
  const normalizedPattern = normalizedPath(pattern);
  if (!normalizedValue || !normalizedPattern) return false;
  return wildcardRegex(normalizedPattern, "[^/]*").test(normalizedValue);
}

function hostPatternMatches(host: string, pattern: string): boolean {
  return wildcardRegex(pattern.toLowerCase(), "[^.:/]*").test(host.toLowerCase());
}

/** URL selectors match parsed scheme/host/path components, so userinfo cannot spoof the host. A
 * host-only selector (for example `*.example.com`) matches only the parsed hostname/port. */
export function networkPatternMatches(value: string | undefined, pattern: string): boolean {
  if (value === undefined) return false;
  if (value === "requested" || pattern === "requested") return value === pattern;
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    // Host-only provider context remains useful, but never treat a slash/userinfo-bearing string
    // as a host because `api.example.com@evil.com/x` would become ambiguous.
    if (/[/@\s]/.test(value)) return false;
  }
  if (url?.username || url?.password) return false;
  if (!pattern.includes("://")) {
    const host = url ? url.host : value;
    return hostPatternMatches(host, pattern);
  }
  if (!url || /[?#@\s]/.test(pattern)) return false;
  const split = pattern.match(/^([^:]+):\/\/([^/]+)(\/.*)?$/);
  if (!split) return false;
  const [, schemePattern, hostPattern, pathPattern = "/"] = split;
  return scopePatternMatches(url.protocol.slice(0, -1), schemePattern!)
    && hostPatternMatches(url.host, hostPattern!)
    && pathPatternMatches(url.pathname, pathPattern);
}

export function policyHookFingerprint(request: PolicyHookEvaluationRequest): string {
  return createHash("sha256").update(JSON.stringify({
    hookEventName: request.hookEventName,
    providerSessionId: request.providerSessionId,
    permissionMode: request.permissionMode ?? null,
    toolUseId: request.toolUseId ?? null,
    context: request.context ?? null,
  })).digest("hex");
}

export function policyHookRequestId(sessionId: string, request: PolicyHookEvaluationRequest): string {
  return `hook_${createHash("sha256").update(JSON.stringify([
    sessionId,
    request.providerSessionId,
    request.toolUseId,
  ])).digest("base64url").slice(0, 32)}`;
}
