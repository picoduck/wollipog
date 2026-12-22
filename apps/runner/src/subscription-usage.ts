import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type {
  AgentContext,
  AgentDefinition,
  AgentDriverKind,
  HarnessInstallationChoice,
  ProviderAccountDefinition,
  SubscriptionUsageBucket,
  SubscriptionUsageProvider,
  SubscriptionUsageSnapshot,
  SubscriptionUsageSpendControl,
} from "@wollipog/protocol";
import {
  ANTIGRAVITY_AGENT_ID,
  SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS,
  antigravityCliVersionSupportsUsage,
  runnerSupportsProtocol,
  subscriptionUsageBucketResetElapsed,
} from "@wollipog/protocol";
import { JsonRpcPeer } from "./jsonrpc.js";
import { killTree, spawnAgent, type AgentProcess, type SpawnIsolation } from "./spawn.js";
import type { DriverSubscriptionUsageUpdate } from "./drivers/driver.js";
import { agentForProviderAccount, providerForDriver } from "./provider-accounts.js";
import { harnessChoiceFor, selectedHarnessAgent } from "./harness-selection.js";
import { launchTargetStillMatches } from "./discovery/resolve.js";
import { claudeStatusIdentity, codexCredentialIdentity } from "./provider-login.js";
import { providerHomeLeaseEnv, providerHomeLeaseTarget } from "./provider-home-lease.js";
import { providerHomeDigest } from "./provider-home-lease-worker-protocol.js";
import { antigravityCredentialContext, type AntigravityCredentialContext } from "./antigravity-setup.js";
import { probeAntigravitySubscriptionUsage } from "./antigravity-subscription-usage.js";

type JsonRecord = Record<string, unknown>;

export const SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS = 8_000;
export const SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS = 15_000;
export const SUBSCRIPTION_USAGE_AUTO_BACKOFF_INITIAL_MS = 5 * 60_000;
export const SUBSCRIPTION_USAGE_AUTO_BACKOFF_MAX_MS = 30 * 60_000;
export const SUBSCRIPTION_USAGE_POST_TURN_DEBOUNCE_MS = 3_000;
export const SUBSCRIPTION_USAGE_POST_TURN_COOLDOWN_MS = 60_000;
/** Maximum number of distinct provider-HOME lanes probed concurrently during a refresh sweep. */
export const MAX_CONCURRENT_SUBSCRIPTION_PROBES = 16;

export interface SubscriptionUsageRefreshOptions {
  /** Probe only sources that are stale or have an elapsed bucket reset, respecting failure backoff. */
  staleOnly?: boolean;
  /** Soft freshness ceiling in ms for staleOnly refreshes. */
  maxAgeMs?: number;
  /** Optional caller deadline budget in ms (defaults to `SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS` for
   * targeted single-source Codex refreshes so queued/slow operations stay within the RPC timeout). */
  timeoutMs?: number;
}
const MAX_PROVIDER_BUCKETS = 64;
const MAX_WINDOW_DURATION_MINUTES = 2 * 365 * 24 * 60;
const MAX_RESET_AHEAD_MS = 2 * 365 * 24 * 60 * 60_000;
const MAX_ACCOUNT_LABEL_LENGTH = 160;
const MAX_AUTH_STATUS_OUTPUT = 64 * 1024;

function record(value: unknown): JsonRecord | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function stringValue(value: unknown, max = 160): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().replace(/[\u0000-\u001f\u007f]+/g, " ");
  return normalized ? normalized.slice(0, max) : undefined;
}

function accountLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= MAX_ACCOUNT_LABEL_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(normalized)
    ? normalized
    : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function percent(value: unknown): number | undefined {
  const parsed = finite(value);
  return parsed === undefined ? undefined : Math.max(0, Math.min(100, parsed));
}

/** Anthropic reports `utilization` as the fraction of a window consumed, not a percentage: 0.42
 * means 42% used. Values above 1 are legitimate when usage runs past a window's cap, so the scale
 * follows the field name and never the magnitude. Percent-named fields are already 0..100. */
function utilizationPercent(value: unknown): number | undefined {
  const parsed = finite(value);
  if (parsed === undefined) return undefined;
  // Round to hundredths of a percent: scaling by 100 in binary floating point leaves noise
  // (0.07 becomes 7.000000000000001) that would churn the event-dedupe signature for free.
  return Math.max(0, Math.min(100, Math.round(parsed * 10_000) / 100));
}

function epochMilliseconds(value: unknown): number | undefined {
  const parsed = finite(value);
  if (parsed === undefined || parsed <= 0) return undefined;
  return parsed < 10_000_000_000 ? Math.round(parsed * 1_000) : Math.round(parsed);
}

function boundedDurationMinutes(value: unknown): number | undefined {
  const parsed = finite(value);
  return parsed !== undefined && parsed >= 1 && parsed <= MAX_WINDOW_DURATION_MINUTES
    ? parsed
    : undefined;
}

function boundedResetAt(value: unknown, observedAt: number): number | undefined {
  const parsed = epochMilliseconds(value);
  return parsed !== undefined && parsed <= observedAt + MAX_RESET_AHEAD_MS ? parsed : undefined;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = stringValue(record(error)?.message, 300);
  return message ?? String(error);
}

function contextKey(context: AgentContext | undefined): string {
  return context?.kind === "wsl" ? `wsl:${context.distro}` : "native";
}

export function subscriptionUsageSourceId(
  runnerId: string,
  agentId: string,
  provider: SubscriptionUsageProvider,
  context: AgentContext | undefined,
  providerAccountId?: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify(providerAccountId
      ? { runnerId, provider, providerAccountId }
      : { runnerId, agentId, provider, context: contextKey(context) }))
    .digest("hex")
    .slice(0, 32);
}

/** A one-way fingerprint of a provider identity (`claudeStatusIdentity`, `codexCredentialIdentity`),
 * alike on every machine signed in to one subscription. Every part must be known: an organization
 * alone can be several members' seats, and an email alone can span organizations, so an incomplete
 * identity is not evidence of sameness and yields no fingerprint. */
export function subscriptionIdentityFingerprint(identity: string | undefined): string | undefined {
  if (!identity) return undefined;
  const parts = JSON.parse(identity) as unknown[];
  if (!Array.isArray(parts) || parts.some((part) => typeof part !== "string" || !part)) return undefined;
  return createHash("sha256").update(`wollipog-subscription-identity:v1\0${identity}`).digest("hex");
}

function titleWords(value: string): string {
  return value
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function subscriptionUsageBucketLabel(id: string): string {
  const known: Record<string, string> = {
    five_hour: "Five-Hour Window",
    seven_day: "Weekly — All Models",
    seven_day_opus: "Weekly — Opus",
    seven_day_sonnet: "Weekly — Sonnet",
    seven_day_fable: "Weekly — Fable",
    seven_day_overage_included: "Weekly — Extra Usage",
    overage: "Extra Usage",
  };
  return known[id] ?? titleWords(id);
}

function durationLabel(minutes: number | undefined, fallback: string): string {
  if (minutes === undefined) return fallback;
  if (minutes % (7 * 24 * 60) === 0) {
    const weeks = minutes / (7 * 24 * 60);
    return weeks === 1 ? "Weekly" : `${weeks}-Week Window`;
  }
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60);
    return days === 1 ? "Daily" : `${days}-Day Window`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "Hourly" : `${hours}-Hour Window`;
  }
  return `${minutes}-Minute Window`;
}

function codexWindow(
  limitId: string,
  limitLabel: string,
  lane: "primary" | "secondary",
  input: unknown,
  observedAt: number,
): SubscriptionUsageBucket | null {
  const window = record(input);
  if (!window) return null;
  const usedPercent = percent(window.usedPercent ?? window.used_percentage);
  const windowDurationMinutes = boundedDurationMinutes(
    window.windowDurationMins ?? window.window_duration_mins,
  );
  const resetsAt = boundedResetAt(window.resetsAt ?? window.resets_at, observedAt);
  if (usedPercent === undefined && windowDurationMinutes === undefined && resetsAt === undefined) return null;
  const laneLabel = durationLabel(windowDurationMinutes, lane === "primary" ? "Primary Window" : "Secondary Window");
  return {
    id: `${limitId}:${lane}`,
    label: stringValue(limitLabel === laneLabel ? limitLabel : `${limitLabel} — ${laneLabel}`, 160)!,
    ...(usedPercent === undefined ? {} : {
      usedPercent,
      remainingPercent: Math.max(0, 100 - usedPercent),
      status: usedPercent >= 100 ? "exhausted" as const : usedPercent >= 80 ? "warning" as const : "available" as const,
    }),
    ...(windowDurationMinutes === undefined ? {} : { windowDurationMinutes }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

function codexLimitId(input: unknown, fallbackId: string): string {
  const snapshot = record(input);
  return stringValue(snapshot?.limitId ?? snapshot?.limit_id, 86) ??
    stringValue(fallbackId, 86) ?? "codex";
}

function compareStableText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareCodexLimitEntries(
  [leftFallbackId, leftValue]: [string, unknown],
  [rightFallbackId, rightValue]: [string, unknown],
): number {
  const leftId = codexLimitId(leftValue, leftFallbackId);
  const rightId = codexLimitId(rightValue, rightFallbackId);
  const priority = Number(rightId === "codex") - Number(leftId === "codex");
  return priority || compareStableText(leftId, rightId) || compareStableText(leftFallbackId, rightFallbackId);
}

function codexBucketLimitId(id: string): string {
  const laneSeparator = id.lastIndexOf(":");
  return laneSeparator < 0 ? id : id.slice(0, laneSeparator);
}

function compareCodexBuckets(left: SubscriptionUsageBucket, right: SubscriptionUsageBucket): number {
  const leftLimitId = codexBucketLimitId(left.id);
  const rightLimitId = codexBucketLimitId(right.id);
  const priority = Number(rightLimitId === "codex") - Number(leftLimitId === "codex");
  const leftDuration = left.windowDurationMinutes ?? Number.POSITIVE_INFINITY;
  const rightDuration = right.windowDurationMinutes ?? Number.POSITIVE_INFINITY;
  return priority || compareStableText(leftLimitId, rightLimitId) ||
    leftDuration - rightDuration || compareStableText(left.id, right.id);
}

function normalizeCodexSnapshot(
  input: unknown,
  fallbackId: string,
  observedAt: number,
): {
  buckets: SubscriptionUsageBucket[];
  plan?: string;
  credits?: SubscriptionUsageSnapshot["credits"];
  spendControl?: SubscriptionUsageSpendControl;
} | null {
  const snapshot = record(input);
  if (!snapshot) return null;
  // Bucket ids append `:secondary`; keep the provider segment within the control-plane's
  // exact 96-character bound and sanitize map keys just like explicit ids.
  const limitId = codexLimitId(snapshot, fallbackId);
  const limitLabel = stringValue(snapshot.limitName ?? snapshot.limit_name, 120) ??
    subscriptionUsageBucketLabel(limitId);
  const buckets = [
    codexWindow(limitId, limitLabel, "primary", snapshot.primary, observedAt),
    codexWindow(limitId, limitLabel, "secondary", snapshot.secondary, observedAt),
  ].filter((bucket): bucket is SubscriptionUsageBucket => bucket !== null)
    .sort(compareCodexBuckets);
  const creditsRecord = record(snapshot.credits);
  const balance = creditsRecord ? stringValue(creditsRecord.balance, 80) : undefined;
  const credits = creditsRecord ? {
    ...(typeof creditsRecord.hasCredits === "boolean" ? { hasCredits: creditsRecord.hasCredits } : {}),
    ...(typeof creditsRecord.unlimited === "boolean" ? { unlimited: creditsRecord.unlimited } : {}),
    ...(balance === undefined ? {} : { balance }),
  } : undefined;
  const spend = record(snapshot.individualLimit ?? snapshot.individual_limit);
  const spendControl = spend ? {
    id: limitId,
    label: `${limitLabel} Spend Control`,
    ...(stringValue(spend.limit, 80) ? { limit: stringValue(spend.limit, 80)! } : {}),
    ...(stringValue(spend.used, 80) ? { used: stringValue(spend.used, 80)! } : {}),
    ...(percent(spend.remainingPercent ?? spend.remaining_percent) === undefined
      ? {}
      : { remainingPercent: percent(spend.remainingPercent ?? spend.remaining_percent)! }),
    ...(boundedResetAt(spend.resetsAt ?? spend.resets_at, observedAt) === undefined
      ? {}
      : { resetsAt: boundedResetAt(spend.resetsAt ?? spend.resets_at, observedAt)! }),
    ...(typeof snapshot.spendControlReached === "boolean"
      ? { reached: snapshot.spendControlReached }
      : typeof snapshot.spend_control_reached === "boolean"
        ? { reached: snapshot.spend_control_reached }
        : {}),
  } : undefined;
  return {
    buckets,
    ...(stringValue(snapshot.planType ?? snapshot.plan_type, 80)
      ? { plan: stringValue(snapshot.planType ?? snapshot.plan_type, 80)! }
      : {}),
    ...(credits && Object.keys(credits).length > 0 ? { credits } : {}),
    ...(spendControl ? { spendControl } : {}),
  };
}

export function normalizeCodexRateLimits(
  payload: unknown,
  base: Pick<SubscriptionUsageSnapshot, "sourceId" | "runnerId" | "agentId" | "providerAccountId">,
  fetchedAt: number,
): SubscriptionUsageSnapshot | null {
  const root = record(payload);
  if (!root) return null;
  const byId = record(root.rateLimitsByLimitId ?? root.rate_limits_by_limit_id);
  const snapshots: Array<[string, unknown]> = byId && Object.keys(byId).length > 0
    ? Object.entries(byId)
    : [["codex", root.rateLimits ?? root.rate_limits ?? root]];
  const buckets: SubscriptionUsageBucket[] = [];
  const spendControls: SubscriptionUsageSpendControl[] = [];
  let plan: string | undefined;
  let credits: SubscriptionUsageSnapshot["credits"];
  for (const [fallbackId, value] of snapshots.sort(compareCodexLimitEntries).slice(0, MAX_PROVIDER_BUCKETS)) {
    const normalized = normalizeCodexSnapshot(value, fallbackId, fetchedAt);
    if (!normalized) continue;
    buckets.push(...normalized.buckets);
    plan ??= normalized.plan;
    credits ??= normalized.credits;
    if (normalized.spendControl) spendControls.push(normalized.spendControl);
  }
  if (buckets.length === 0 && !plan && !credits && spendControls.length === 0) return null;
  return {
    ...base,
    provider: "codex",
    state: "available",
    fetchedAt,
    buckets: buckets.slice(0, MAX_PROVIDER_BUCKETS),
    ...(plan ? { plan } : {}),
    ...(credits ? { credits } : {}),
    ...(spendControls.length > 0 ? { spendControls: spendControls.slice(0, MAX_PROVIDER_BUCKETS) } : {}),
  };
}

/** The length of a Claude allowance window its id names: the five-hour window and the weekly ones. */
function claudeWindowDurationMinutes(id: string): number | undefined {
  if (id === "five_hour") return 5 * 60;
  if (id === "seven_day" || id.startsWith("seven_day_")) return 7 * 24 * 60;
  return undefined;
}

function claudeWindow(id: string, input: unknown, observedAt: number): SubscriptionUsageBucket | null {
  const window = record(input);
  if (!window) return null;
  const usedPercent = percent(window.used_percentage ?? window.usedPercent) ??
    utilizationPercent(window.utilization);
  const resetsAt = boundedResetAt(window.resets_at ?? window.resetsAt, observedAt);
  const duration = boundedDurationMinutes(window.window_duration_minutes ?? window.windowDurationMinutes);
  const rawStatus = stringValue(window.status, 40);
  if (usedPercent === undefined && resetsAt === undefined && duration === undefined && !rawStatus) return null;
  const status = rawStatus === "rejected" || rawStatus === "exhausted"
    ? "exhausted" as const
    : rawStatus === "allowed_warning" || (usedPercent !== undefined && usedPercent >= 80)
      ? "warning" as const
      : "available" as const;
  const safeId = stringValue(id, 96);
  if (!safeId) return null;
  // Claude does not report a window's length, but its id names it. With the reset time, the length
  // places the window's start, which is what lets a pace warning say when the window would run out.
  const windowDurationMinutes = duration ?? claudeWindowDurationMinutes(safeId);
  return {
    id: safeId,
    label: subscriptionUsageBucketLabel(safeId),
    ...(usedPercent === undefined ? {} : {
      usedPercent,
      remainingPercent: Math.max(0, 100 - usedPercent),
    }),
    ...(windowDurationMinutes === undefined ? {} : { windowDurationMinutes }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
    status,
  };
}

export function normalizeClaudeRateLimits(
  payload: unknown,
  base: Pick<SubscriptionUsageSnapshot, "sourceId" | "runnerId" | "agentId" | "providerAccountId">,
  fetchedAt: number,
): SubscriptionUsageSnapshot | null {
  const root = record(payload);
  if (!root) return null;
  const buckets: SubscriptionUsageBucket[] = [];
  const info = record(root.rate_limit_info ?? root.rateLimitInfo);
  if (info) {
    // `unifiedWindows` is where Claude Code actually reports per-window utilization: one entry per
    // allowance window (five-hour, weekly, overage-included weekly), each carrying the fraction
    // consumed and a reset time. It is tracked on every observation, unlike the top-level
    // status/utilization pair, which only describes whichever window is currently limiting.
    const limitingId = stringValue(info.rateLimitType ?? info.rate_limit_type, 96);
    const unified = record(info.unifiedWindows ?? info.unified_windows);
    const unifiedIds = new Set<string>();
    for (const [rawId, value] of Object.entries(unified ?? {}).slice(0, MAX_PROVIDER_BUCKETS)) {
      const window = record(value);
      if (!window) continue;
      // Compare sanitized ids. `limitingId` is already bounded, and `claudeWindow` bounds the raw
      // key the same way, so comparing the raw key would silently miss any id past the bound —
      // suppressing the top-level bucket while never folding its status into the window.
      const id = stringValue(rawId, 96);
      // Distinct raw keys can bound to the same id. The first one read owns it: letting a later
      // key overwrite would fuse two windows, and both would match a bounded `limitingId`.
      if (id !== undefined && unifiedIds.has(id)) continue;
      // A unified window carries no status of its own; the limiting window's status is the
      // top-level one, so fold it in rather than reporting that window as plainly available.
      const isLimiting = id !== undefined && id === limitingId;
      const bucket = claudeWindow(rawId, isLimiting ? { ...window, status: info.status } : window, fetchedAt);
      if (!bucket) continue;
      unifiedIds.add(bucket.id);
      buckets.push(bucket);
    }
    // Fold the top-level pair into the window it names. Emitting it separately would stand a
    // second, percentage-less card beside the real one whenever a sparse status/reset event
    // arrives for a window `unifiedWindows` already describes.
    if (!limitingId || !unifiedIds.has(limitingId)) {
      const bucket = claudeWindow(limitingId ?? "subscription", info, fetchedAt);
      if (bucket) buckets.push(bucket);
    }
  }
  if (buckets.length === 0) return null;
  // The fallback bucket above can still land on an id a unified window already used — a payload
  // naming no `rateLimitType` while carrying a `subscription` window does exactly that.
  const deduped = new Map<string, SubscriptionUsageBucket>();
  // Records inside one payload are equally current, so this is a plain field merge: ordering
  // rules belong only to sparse notifications arriving across events.
  for (const bucket of buckets) deduped.set(bucket.id, mergeBucket(deduped.get(bucket.id), bucket));
  return {
    ...base,
    provider: "claude",
    state: "available",
    fetchedAt,
    // Unified windows are already bounded, but the fallback bucket can put the total one over.
    // The control plane rejects a snapshot above this many buckets and drops the whole update.
    buckets: [...deduped.values()].slice(0, MAX_PROVIDER_BUCKETS),
  };
}

/** Plan windows Claude Code's `get_usage` reply names: the five-hour and weekly windows, and the
 * weekly ones scoped to a model. Its other keys are server meters with codenames, never windows. */
const CLAUDE_USAGE_WINDOW = /^(five_hour|seven_day|seven_day_[a-z0-9_]+)$/;
const CLAUDE_USAGE_NOT_WINDOWS = new Set(["seven_day_breakdown"]);

function claudeUsageLabel(id: string, modelName?: string): string {
  const known = subscriptionUsageBucketLabel(id);
  if (known !== titleWords(id)) return known;
  if (modelName) return `Weekly — ${modelName}`;
  return id.startsWith("seven_day_") ? `Weekly — ${titleWords(id.slice("seven_day_".length))}` : known;
}

/** The nearest whole second, as session events report a reset: a window's reset must compare equal
 * across the two, or the merge would take the event for an earlier window and drop it. The reply's
 * reset lands either side of the boundary by a fraction of a second, so it rounds rather than
 * truncates. */
function isoResetAt(value: unknown, observedAt: number): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > observedAt + MAX_RESET_AHEAD_MS) return undefined;
  return Math.round(parsed / 1_000) * 1_000;
}

function claudeUsageWindow(
  id: string,
  input: JsonRecord,
  observedAt: number,
  modelName?: string,
): SubscriptionUsageBucket | null {
  const usedPercent = percent(input.utilization);
  const resetsAt = isoResetAt(input.resets_at, observedAt);
  if (usedPercent === undefined && resetsAt === undefined) return null;
  return {
    id,
    label: stringValue(claudeUsageLabel(id, modelName), 160)!,
    ...(usedPercent === undefined ? {} : {
      usedPercent,
      remainingPercent: Math.max(0, 100 - usedPercent),
      status: usedPercent >= 100 ? "exhausted" as const : usedPercent >= 80 ? "warning" as const : "available" as const,
    }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

function minorUnits(amount: unknown, currency: unknown, decimals: number): string | undefined {
  const value = finite(amount);
  if (value === undefined) return undefined;
  const major = value / 10 ** decimals;
  if (typeof currency === "string" && /^[A-Z]{3}$/.test(currency)) {
    return new Intl.NumberFormat("en-US", {
      style: "currency", currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals,
    }).format(major);
  }
  return major.toFixed(decimals);
}

/** Extra usage as the spend control Codex already uses. Off means no spend can be drawn on it. */
function claudeExtraUsage(input: unknown): SubscriptionUsageSpendControl | null {
  const extra = record(input);
  if (!extra || extra.is_enabled !== true) return null;
  const places = finite(extra.decimal_places);
  const decimals = places !== undefined && Number.isInteger(places) && places >= 0 && places <= 4 ? places : 2;
  const used = minorUnits(extra.used_credits, extra.currency, decimals);
  const limit = minorUnits(extra.monthly_limit, extra.currency, decimals);
  const usedPercent = percent(extra.utilization);
  return {
    id: "extra_usage",
    label: "Extra Usage",
    ...(used ? { used } : {}),
    ...(limit ? { limit } : {}),
    ...(usedPercent === undefined ? {} : { remainingPercent: Math.round((100 - usedPercent) * 100) / 100 }),
    ...(typeof extra.spend_limit_reached === "boolean" ? { reached: extra.spend_limit_reached } : {}),
  };
}

export interface ClaudeUsageReading {
  state: "available" | "not_applicable";
  plan?: string;
  buckets: SubscriptionUsageBucket[];
  /** Windows the reply names with no reading: the provider holds nothing for them now. */
  cleared: string[];
  spendControls: SubscriptionUsageSpendControl[];
}

/** Claude Code's `get_usage` reply, which it marks experimental, as the windows its sessions report.
 * Anything unrecognized is skipped; null means the reply carried no plan readings at all. */
export function normalizeClaudeUsageReply(reply: unknown, observedAt: number): ClaudeUsageReading | null {
  const root = record(reply);
  if (!root) return null;
  const plan = stringValue(root.subscription_type, 80);
  if (root.rate_limits_available === false) {
    return { state: "not_applicable", ...(plan ? { plan } : {}), buckets: [], cleared: [], spendControls: [] };
  }
  const limits = record(root.rate_limits);
  if (!limits) return null;
  const buckets: SubscriptionUsageBucket[] = [];
  const cleared: string[] = [];
  const named = new Set<string>();
  const add = (id: string, value: unknown, modelName?: string) => {
    if (named.has(id) || buckets.length >= MAX_PROVIDER_BUCKETS) return;
    named.add(id);
    const window = record(value);
    const bucket = window ? claudeUsageWindow(id, window, observedAt, modelName) : null;
    if (bucket) buckets.push(bucket);
    else if (value === null || (window && window.utilization == null && window.resets_at == null)) cleared.push(id);
  };
  for (const [key, value] of Object.entries(limits)) {
    if (!CLAUDE_USAGE_WINDOW.test(key) || CLAUDE_USAGE_NOT_WINDOWS.has(key)) continue;
    const window = record(value);
    // A non-window object under a window-shaped key carries neither field; leave it alone.
    if (window && !("utilization" in window) && !("resets_at" in window)) continue;
    add(key, value);
  }
  if (Array.isArray(limits.model_scoped)) {
    for (const entry of limits.model_scoped) {
      const scoped = record(entry);
      const name = stringValue(scoped?.display_name, 60);
      const slug = name?.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      if (scoped && name && slug) add(`seven_day_${slug}`, scoped, name);
    }
  }
  const extra = claudeExtraUsage(limits.extra_usage);
  return { state: "available", ...(plan ? { plan } : {}), buckets, cleared, spendControls: extra ? [extra] : [] };
}

/** Dates each percentage this update reports. A window it leaves out, or reports without a
 * percentage, then keeps its earlier time through the merge, because `fetchedAt` moves on regardless
 * and would make a retained reading look current. Applied after the event signature is taken, since
 * a receipt time would make every repeated event look new. */
function withReadingTimes(snapshot: SubscriptionUsageSnapshot): SubscriptionUsageSnapshot {
  return {
    ...snapshot,
    buckets: snapshot.buckets.map((bucket) =>
      bucket.usedPercent === undefined && bucket.remainingPercent === undefined
        ? bucket
        : { ...bucket, observedAt: snapshot.fetchedAt }),
  };
}

/** True when a source has usable allowance numbers, as opposed to reset times alone. */
export function hasSubscriptionUtilization(snapshot: SubscriptionUsageSnapshot): boolean {
  return snapshot.buckets.some((bucket) =>
    bucket.usedPercent !== undefined || bucket.remainingPercent !== undefined);
}

/** Field-level merge with no ordering judgement. Records inside one provider payload, and every
 * field of an authoritative probe result, are current by construction. */
function mergeBucket(
  prior: SubscriptionUsageBucket | undefined,
  update: SubscriptionUsageBucket,
): SubscriptionUsageBucket {
  return prior ? { ...prior, ...update } : update;
}

/** Merge for sparse provider notifications, which can arrive out of order: concurrent sessions on
 * one source report independently, and `fetchedAt` is receipt time, not event time. A window's
 * reset time only ever moves forward, so an update for an earlier window is older data and never
 * applies. Within one window (an identical reset time) a lower reading is ambiguous: a late event
 * from a concurrent session looks exactly like a provider quota reset, which lowers usage without
 * moving the reset time (#3482). Hold the first lower reading in `pending` and keep the prior
 * window; a second consecutive lower reading confirms the decrease, while any reading at or above
 * the prior one discards it. This never applies to an authoritative read, which is current
 * whatever it says. */
function mergeObservedBucket(
  prior: SubscriptionUsageBucket | undefined,
  update: SubscriptionUsageBucket,
  pending: Map<string, SubscriptionUsageBucket>,
): SubscriptionUsageBucket {
  if (!prior) {
    pending.delete(update.id);
    return update;
  }
  if (prior.resetsAt !== undefined && update.resetsAt !== undefined) {
    if (update.resetsAt < prior.resetsAt) return prior;
    if (update.resetsAt === prior.resetsAt &&
        prior.usedPercent !== undefined && update.usedPercent !== undefined &&
        update.usedPercent < prior.usedPercent) {
      if (pending.get(update.id)?.resetsAt === update.resetsAt) {
        pending.delete(update.id);
        return { ...prior, ...update };
      }
      pending.set(update.id, update);
      return prior;
    }
  }
  // A status- or reset-only event says nothing about the held reading, so only a reported
  // utilization settles it.
  if (update.usedPercent !== undefined) pending.delete(update.id);
  return { ...prior, ...update };
}

/** Hold the snapshot inside the control plane's bucket bound, which it enforces by rejecting the
 * whole update. Buckets the update did not report are dropped first: retaining an old bucket at the
 * cost of a currently reported window is how a source loses the windows the user actually needs.
 * This helper is Claude-only. Codex buckets are sorted deterministically before using a direct
 * capped slice, so account-wide limits retain priority over model-specific limits. */
function boundBuckets(ordered: SubscriptionUsageBucket[], reported: Set<string>): SubscriptionUsageBucket[] {
  if (ordered.length <= MAX_PROVIDER_BUCKETS) return ordered;
  const excess = ordered.length - MAX_PROVIDER_BUCKETS;
  const dropped = new Set<string>();
  for (let index = ordered.length - 1; index >= 0 && dropped.size < excess; index -= 1) {
    const candidate = ordered[index];
    if (candidate && !reported.has(candidate.id)) dropped.add(candidate.id);
  }
  return ordered.filter((bucket) => !dropped.has(bucket.id)).slice(0, MAX_PROVIDER_BUCKETS);
}

function mergeSnapshot(
  prior: SubscriptionUsageSnapshot | undefined,
  update: SubscriptionUsageSnapshot,
  /** Only Claude notifications carry the per-window semantics needed for freshness-aware merging.
   * Codex probes and push updates use a plain field merge, then sort buckets deterministically
   * before truncation so sparse updates cannot change their presentation priority. */
  mergeMode: "claude-notification" | "plain",
  /** Lower same-window readings awaiting confirmation, by bucket id. Claude notifications only. */
  pendingDecreases = new Map<string, SubscriptionUsageBucket>(),
): SubscriptionUsageSnapshot {
  if (!prior || prior.provider !== update.provider) return update;
  // Sparse notifications can be delayed behind a manual read. Never let an older provider
  // observation replace fields from a newer authoritative snapshot.
  if (update.fetchedAt < prior.fetchedAt) return prior;
  const merge = mergeMode === "claude-notification"
    ? (bucket: SubscriptionUsageBucket | undefined, next: SubscriptionUsageBucket) =>
      mergeObservedBucket(bucket, next, pendingDecreases)
    : mergeBucket;
  const buckets = new Map(prior.buckets.map((bucket) => [bucket.id, bucket]));
  for (const bucket of update.buckets) buckets.set(bucket.id, merge(buckets.get(bucket.id), bucket));
  const orderedBuckets = [...buckets.values()];
  if (update.provider === "codex") orderedBuckets.sort(compareCodexBuckets);
  const spendControls = new Map((prior.spendControls ?? []).map((item) => [item.id, item]));
  for (const item of update.spendControls ?? []) {
    spendControls.set(item.id, { ...spendControls.get(item.id), ...item });
  }
  const { detail: _priorDetail, ...priorWithoutDetail } = prior;
  return {
    ...priorWithoutDetail,
    ...update,
    buckets: mergeMode === "claude-notification"
      ? boundBuckets(orderedBuckets, new Set(update.buckets.map((bucket) => bucket.id)))
      : orderedBuckets.slice(0, MAX_PROVIDER_BUCKETS),
    ...(update.credits || prior.credits ? { credits: { ...prior.credits, ...update.credits } } : {}),
    ...(spendControls.size > 0 ? { spendControls: [...spendControls.values()] } : {}),
  };
}

export interface CodexSubscriptionProbeResult {
  state: "available" | "unavailable" | "unauthenticated" | "not_applicable";
  detail?: string;
  plan?: string;
  accountLabel?: string;
  rateLimits?: unknown;
}

export interface SubscriptionUsageProbeAuthorization {
  cwd: string;
  isolation?: SpawnIsolation;
  /** Optional physical provider HOME covered by this authorization's lease when reported. */
  home?: string;
  /** Optional one-way digest of the physical provider HOME locked by this authorization's lease. */
  homeDigest?: string;
  /** Called once the probe is over, with every process it started (none when it returned early).
   * Releases the probe's provider-HOME reference only if each process tree is proven gone. */
  settle?(children: readonly AgentProcess[]): Promise<void>;
}

interface CodexProbeDeps {
  spawn: typeof spawnAgent;
  kill: typeof killTree;
  now: () => number;
  onSpawn?: (child: AgentProcess) => void;
  onFinish?: (child: AgentProcess) => void;
}

export async function probeCodexSubscriptionUsage(
  agent: AgentDefinition,
  env: Record<string, string>,
  timeoutMs = SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS,
  dependencies: Partial<CodexProbeDeps> = {},
  authorization?: SubscriptionUsageProbeAuthorization,
): Promise<CodexSubscriptionProbeResult> {
  const deps: CodexProbeDeps = {
    spawn: dependencies.spawn ?? spawnAgent,
    kill: dependencies.kill ?? killTree,
    now: dependencies.now ?? Date.now,
    ...(dependencies.onSpawn ? { onSpawn: dependencies.onSpawn } : {}),
    ...(dependencies.onFinish ? { onFinish: dependencies.onFinish } : {}),
  };
  let child: AgentProcess | null = null;
  let peer: JsonRpcPeer | null = null;
  try {
    child = deps.spawn({
      command: agent.command,
      args: [...agent.args, "app-server"],
      cwd: authorization?.cwd ?? process.cwd(),
      env,
      context: agent.context,
      scrubInheritedEnv: ["OPENAI_API_KEY"],
      isolation: authorization?.isolation,
    });
    deps.onSpawn?.(child);
    child.stderr.resume();
    peer = new JsonRpcPeer(child.stdin, child.stdout);
    child.on("close", () => peer?.dispose("codex app-server usage probe exited"));
    child.on("error", (error) => peer?.dispose(`codex app-server usage probe failed: ${errorText(error)}`));
    const deadlineAt = deps.now() + timeoutMs;
    await peer.requestWithDeadline("initialize", {
      clientInfo: { name: "wollipog-subscription-usage", version: "1" },
    }, deadlineAt);
    peer.notify("initialized", {});
    const account = await peer.requestWithDeadline<JsonRecord>(
      "account/read",
      { refreshToken: false },
      deadlineAt,
    );
    const accountValue = record(account?.account);
    if (!accountValue) {
      return {
        state: "unauthenticated",
        detail: "Codex is not signed in to a subscription account on this runner.",
      };
    }
    const type = stringValue(accountValue.type, 40);
    if (type !== "chatgpt") {
      return {
        state: "not_applicable",
        detail: type === "apiKey"
          ? "Codex is using API-key billing; subscription allowances do not apply."
          : "This Codex authentication mode does not report subscription allowances.",
      };
    }
    const rateLimits = await peer.requestWithDeadline(
      "account/rateLimits/read",
      undefined,
      deadlineAt,
    );
    return {
      state: "available",
      ...(stringValue(accountValue.planType, 80) ? { plan: stringValue(accountValue.planType, 80)! } : {}),
      ...(accountLabel(accountValue.email) ? { accountLabel: accountLabel(accountValue.email)! } : {}),
      rateLimits,
    };
  } finally {
    peer?.dispose("codex app-server usage probe complete");
    if (child) {
      try { child.stdin.end(); } catch { /* ignore already-closed stdin */ }
      deps.kill(child);
      deps.onFinish?.(child);
    }
  }
}

/** Only a first-party claude.ai sign-in draws on a subscription: API, Bedrock and Vertex billing
 * can report an email too, but they share no allowance. */
function claudeSubscriptionIdentity(stdout: string): string | undefined {
  const status = JSON.parse(stdout) as Record<string, unknown>;
  if (status?.loggedIn !== true || status.authMethod !== "claude.ai") return undefined;
  if (status.apiProvider !== undefined && status.apiProvider !== "firstParty") return undefined;
  return claudeStatusIdentity(stdout);
}

/** Reads the account behind a Claude source from `claude auth status`, under the probe's own
 * authorization. Rejects when the status cannot be read, which proves nothing about the sign-in. */
export async function probeClaudeSubscriptionIdentity(
  agent: AgentDefinition,
  env: Record<string, string>,
  authorization: SubscriptionUsageProbeAuthorization,
  dependencies: Partial<Pick<CodexProbeDeps, "spawn" | "kill" | "onSpawn" | "onFinish">> = {},
  timeoutMs = SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS,
): Promise<string | undefined> {
  const kill = dependencies.kill ?? killTree;
  const child = (dependencies.spawn ?? spawnAgent)({
    command: agent.command,
    args: [...agent.args, "auth", "status"],
    cwd: authorization.cwd,
    env,
    context: agent.context,
    isolation: authorization.isolation,
  });
  dependencies.onSpawn?.(child);
  let timer: NodeJS.Timeout | undefined;
  try {
    child.stderr.resume();
    // A status command that already closed its input fails this end with EPIPE. That is no read
    // error, since the status it prints decides, and unheard it would crash the runner.
    child.stdin.on("error", () => {});
    child.stdin.end();
    const stdout = await new Promise<string>((resolve, reject) => {
      let output = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        output += chunk;
        if (output.length > MAX_AUTH_STATUS_OUTPUT) reject(new Error("claude auth status output is too large"));
      });
      // Claude can print its structured status before a non-zero exit, so the payload decides.
      child.on("close", () => resolve(output));
      child.on("error", reject);
      timer = setTimeout(() => reject(new Error("claude auth status timed out")), timeoutMs);
    });
    return claudeSubscriptionIdentity(stdout);
  } finally {
    clearTimeout(timer);
    kill(child);
    dependencies.onFinish?.(child);
  }
}

/** Reads the account behind a Codex source from its ChatGPT credential file. No file means no
 * ChatGPT sign-in here; a WSL home is not a host path, so that source reports no identity. Only
 * `codexCredentialIdentity`'s claims are read, and no token is retained. */
export async function readCodexSubscriptionIdentity(
  agent: AgentDefinition,
  env: Record<string, string>,
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<string | undefined> {
  if (agent.context?.kind === "wsl") return undefined;
  const home = env.CODEX_HOME ?? join(env.HOME ?? homedir(), ".codex");
  let content: string;
  try {
    content = await read(join(home, "auth.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return codexCredentialIdentity(content);
}

/** Claude Code with nothing of the user's loaded: no settings, hooks, plugins, MCP servers, tools,
 * slash commands or saved session. Discovery reports `sessionNaming` only when every flag exists. */
export const CLAUDE_USAGE_PROBE_ARGS: readonly string[] = [
  "-p",
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  "--verbose",
  "--setting-sources", "",
  "--safe-mode",
  "--strict-mcp-config",
  "--mcp-config", '{"mcpServers":{}}',
  "--tools", "",
  "--disable-slash-commands",
  "--no-session-persistence",
  "--no-chrome",
];
const MAX_USAGE_PROBE_OUTPUT = 1024 * 1024;

/** The installed Claude Code predates `get_usage`; its sessions still report usage. */
export class ClaudeUsageUnsupportedError extends Error {
  constructor() {
    super("This Claude Code version does not answer get_usage.");
  }
}

class SubscriptionRefreshTimeoutError extends Error {
  constructor(message = "subscription usage refresh timed out") {
    super(message);
  }
}

/** Asks a locked-down Claude Code for its plan usage with the `get_usage` control request, which it
 * answers from claude.ai itself. No user message is sent, so no turn can start, and Wollipog never
 * reads the credentials. Resolves to the reply body; the process is always reaped. */
export async function probeClaudeSubscriptionUsage(
  agent: AgentDefinition,
  env: Record<string, string>,
  authorization: SubscriptionUsageProbeAuthorization,
  dependencies: Partial<Pick<CodexProbeDeps, "spawn" | "kill" | "onSpawn" | "onFinish">> = {},
  timeoutMs = SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS,
): Promise<unknown> {
  const kill = dependencies.kill ?? killTree;
  const child = (dependencies.spawn ?? spawnAgent)({
    command: agent.command,
    args: [...agent.args, ...CLAUDE_USAGE_PROBE_ARGS],
    cwd: authorization.cwd,
    env,
    context: agent.context,
    isolation: authorization.isolation,
  });
  dependencies.onSpawn?.(child);
  const requestId = `wollipog-usage-${randomUUID()}`;
  let timer: NodeJS.Timeout | undefined;
  try {
    child.stderr.resume();
    return await new Promise<unknown>((resolvePromise, reject) => {
      let buffer = "";
      let total = 0;
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        total += chunk.length;
        if (total > MAX_USAGE_PROBE_OUTPUT) {
          reject(new Error("claude get_usage output is too large"));
          return;
        }
        buffer += chunk;
        for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          let message: JsonRecord | null;
          try {
            message = record(JSON.parse(line));
          } catch {
            continue;
          }
          const response = record(message?.response);
          if (message?.type !== "control_response" || response?.request_id !== requestId) continue;
          if (response.subtype === "success") resolvePromise(response.response ?? {});
          else {
            const error = stringValue(response.error, 300) ?? "get_usage failed";
            reject(/unsupported control request/i.test(error) ? new ClaudeUsageUnsupportedError() : new Error(error));
          }
        }
      });
      child.on("close", () => reject(new Error("Claude Code exited before answering get_usage")));
      child.on("error", reject);
      // A Claude Code that closed its input fails the request's write with EPIPE on stdin itself,
      // which the process's own error event never carries; unheard it would crash the runner.
      child.stdin.on("error", reject);
      timer = setTimeout(() => reject(new Error("claude get_usage timed out")), timeoutMs);
      child.stdin.write(`${JSON.stringify({
        type: "control_request",
        request_id: requestId,
        request: { subtype: "get_usage", skip_behaviors: true },
      })}\n`);
    });
  } finally {
    clearTimeout(timer);
    try { child.stdin.end(); } catch { /* ignore already-closed stdin */ }
    kill(child);
    dependencies.onFinish?.(child);
  }
}

export interface SubscriptionIdentityRequest {
  agent: AgentDefinition;
  provider: SubscriptionUsageProvider;
  env: Record<string, string>;
  /** Takes the provider HOME's probe authorization, which the manager settles after the read. */
  authorize: () => Promise<SubscriptionUsageProbeAuthorization>;
  processes: Pick<CodexProbeDeps, "kill" | "onSpawn" | "onFinish">;
}

/** Resolves to a source's raw provider identity, or to nothing when it provably has none. Rejects
 * when the read failed, which keeps the identity already known. */
export async function readSubscriptionIdentity(request: SubscriptionIdentityRequest): Promise<string | undefined> {
  if (request.provider === "codex") {
    return request.env.OPENAI_API_KEY ? undefined : readCodexSubscriptionIdentity(request.agent, request.env);
  }
  if (request.provider === "antigravity") return undefined;
  return probeClaudeSubscriptionIdentity(request.agent, request.env, await request.authorize(), request.processes);
}

interface SubscriptionSource {
  agent: AgentDefinition;
  provider: SubscriptionUsageProvider;
  sourceId: string;
  accountLabel?: string;
  providerAccountId?: string;
  authStatus?: ProviderAccountDefinition["authStatus"];
  unsupportedDetail?: string;
}

export interface SubscriptionUsageManagerOptions {
  runnerId: string;
  agents: () => AgentDefinition[];
  /** A pre-v176 control plane cannot supply authoritative choices, so background sources wait. */
  selectionReady?: () => boolean;
  installationChoices?: () => readonly HarnessInstallationChoice[];
  providerAccounts?: () => ProviderAccountDefinition[];
  /** Production resolves the runner-local credential home against agent execution contexts. The
   * secret-free account passed here never exposes that path to snapshots or the control plane. */
  resolveProviderAccountAgent?: (
    account: ProviderAccountDefinition,
    supportedDrivers: AgentDriverKind[],
    agents: AgentDefinition[],
  ) => AgentDefinition | undefined;
  resolveEnv: (agentId: string, driver: AgentDefinition["driver"], context: AgentContext, providerAccountId?: string) => Record<string, string>;
  /** Discovery probes the context-default Claude credential scope. Configured sources that select
   * another credential scope must not inherit that probe's account label. */
  usesDiscoveredClaudeAccount?: (agent: AgentDefinition) => boolean;
  authorizeProbe?: (
    agent: AgentDefinition,
    env: Record<string, string>,
    sourceId: string,
  ) => SubscriptionUsageProbeAuthorization | Promise<SubscriptionUsageProbeAuthorization>;
  publish: (snapshot: SubscriptionUsageSnapshot) => void;
  log?: (message: string) => void;
  now?: () => number;
  probeCodex?: typeof probeCodexSubscriptionUsage;
  killProbe?: typeof killTree;
  onTargetChanged?: () => void;
  /** Learns which subscription a source draws on. Without it, sources report no identity. */
  resolveSubscriptionIdentity?: (request: SubscriptionIdentityRequest) => Promise<string | undefined>;
  probeClaude?: typeof probeClaudeSubscriptionUsage;
  /** Whether a refresh may also read Claude usage. An older control plane's refresh deadline counts
   * only Codex sources, so Claude reads would run it out. Defaults to true. */
  claudeRefreshEnabled?: () => boolean;
  /** Whether the negotiated control plane accepts Google Antigravity subscription snapshots (v413). */
  antigravityEnabled?: () => boolean;
  /** Subscription plan tier observed from Antigravity's ACP `session/new` access check. */
  antigravityPlanTier?: () => string | undefined;
  /** Non-pinning view of the currently committed Antigravity launch target (used to detect target
   * transitions and discard superseded probes). */
  antigravityLaunchTarget?: () => { command: string; version?: string; targetIdentity?: string } | null;
  /** Acquires the verified Antigravity launch target (managed generation or PATH copy + context),
   * pinned until the probe releases it. Falls back to the agent command + default context in tests. */
  acquireAntigravityLaunch?: () => {
    command: string;
    version?: string;
    targetIdentity?: string;
    managed?: boolean;
    context: AntigravityCredentialContext;
    release: () => void;
  } | null;
  /** Runner process environment inherited by native probe spawns (defaults to `process.env`). */
  runnerEnvironment?: NodeJS.ProcessEnv;
  /** Called when an Antigravity executable's on-disk identity changed since setup verified it. */
  onAntigravityTargetChanged?: () => void;
  /** Called when an Antigravity usage probe observes that the shared Google sign-in expired. */
  onAntigravityUnauthenticated?: () => void;
  probeAntigravity?: typeof probeAntigravitySubscriptionUsage;
  /** Override debounce delay for post-turn probes of non-streaming providers (tests). */
  postTurnDebounceMs?: number;
  /** Override cooldown between post-turn probes of non-streaming providers (tests). */
  postTurnCooldownMs?: number;
}

export class SubscriptionUsageManager {
  private readonly snapshots = new Map<string, SubscriptionUsageSnapshot>();
  private readonly lastProbeAt = new Map<string, number>();
  private readonly autoBackoff = new Map<string, { consecutiveFailures: number; retryAfter: number }>();
  private readonly postTurnTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sourceGeneration = new Map<string, number>();
  private readonly lastAntigravityTarget = new Map<string, string>();
  private readonly activeAntigravityProbes = new Map<string, {
    selectionGeneration: number;
    sourceGeneration: number;
    promise: Promise<void>;
  }>();
  private readonly lastEvent = new Map<string, {
    signature: string;
    observedAt: number;
    /** This event put a lower same-window reading on hold, so its repeat confirms it. */
    heldDecrease: boolean;
  }>();
  /** Per source, the lower same-window Claude readings held until a second event confirms them. */
  private readonly pendingDecreases = new Map<string, Map<string, SubscriptionUsageBucket>>();
  /** Sources whose provider has answered at least once. Separates a source that has simply never
   * run from one whose provider reports no allowances, which read identically before. */
  private readonly responded = new Set<string>();
  private readonly activeProbeChildren = new Set<AgentProcess>();
  /** Per source, the fingerprint of its provider identity. Stamped onto what leaves this manager,
   * never onto stored snapshots, so no merge or replacement path can carry a stale one. */
  private readonly identities = new Map<string, string>();
  private readonly lastIdentityReadAt = new Map<string, number>();
  private readonly lastIdentityVerifiedAt = new Map<string, number>();
  private readonly lastIdentityLaneKey = new Map<string, string>();
  /** Per Antigravity source, the exact managed/pinned target fingerprint that has already returned
   * a verified zero-turn `/usage` reading so parallel `/credits` never runs on an unverified binary. */
  private readonly verifiedAntigravityUsageTarget = new Map<string, string>();
  /** Manager-wide per-canonical-provider-HOME serialization tail so overlapping refresh requests
   * (e.g. an in-flight staleOnly sweep and a manual Refresh All) never probe two sources sharing
   * the same mutable provider HOME concurrently. */
  private readonly activeHomeLanes = new Map<string, Promise<void>>();
  private identityRefresh: Promise<void> = Promise.resolve();
  private readonly activeSourceProbes = new Map<string, {
    selectionGeneration: number;
    sourceGeneration: number;
    completedForGen: boolean;
    promise: Promise<void>;
  }>();
  private refreshPromise: Promise<SubscriptionUsageSnapshot[]> | null = null;
  private staleRefreshPromise: Promise<SubscriptionUsageSnapshot[]> | null = null;
  private staleRefreshState: { probed: Map<string, number>; selectionGeneration: number } | null = null;
  private shuttingDown = false;
  private selectionGeneration = 0;

  constructor(private readonly options: SubscriptionUsageManagerOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Selection updates invalidate in-flight results and stop probes of the old executable. */
  selectionChanged(): SubscriptionUsageSnapshot[] {
    this.selectionGeneration++;
    for (const child of this.activeProbeChildren) (this.options.killProbe ?? killTree)(child);
    this.lastProbeAt.clear();
    this.autoBackoff.clear();
    for (const timer of this.postTurnTimers.values()) clearTimeout(timer);
    this.postTurnTimers.clear();
    this.lastEvent.clear();
    this.pendingDecreases.clear();
    this.responded.clear();
    this.lastIdentityReadAt.clear();
    this.lastIdentityVerifiedAt.clear();
    this.lastIdentityLaneKey.clear();
    this.verifiedAntigravityUsageTarget.clear();
    return this.syncSources();
  }

  private clearIdentityCache(sourceId: string): void {
    this.lastIdentityReadAt.delete(sourceId);
    this.lastIdentityVerifiedAt.delete(sourceId);
    this.lastIdentityLaneKey.delete(sourceId);
  }

  private tryProviderHomeLaneKey(source: SubscriptionSource): string | undefined {
    try {
      return this.providerHomeLaneKey(source);
    } catch {
      return undefined;
    }
  }

  private stamped(snapshot: SubscriptionUsageSnapshot): SubscriptionUsageSnapshot {
    const identity = this.identities.get(snapshot.sourceId);
    return identity ? { ...snapshot, subscriptionIdentity: identity } : snapshot;
  }

  private publish(snapshot: SubscriptionUsageSnapshot): void {
    this.options.publish(this.stamped(snapshot));
  }

  /** Reads each matching source's identity in turn and publishes what changed. */
  refreshIdentities(matches: (source: SubscriptionSource) => boolean = () => true): Promise<void> {
    this.identityRefresh = this.identityRefresh.then(async () => {
      if (this.shuttingDown || !this.options.resolveSubscriptionIdentity) return;
      this.syncSources();
      const selectionGeneration = this.selectionGeneration;
      for (const source of this.sources().filter(matches)) {
        await this.refreshIdentity(source, selectionGeneration);
      }
    }).catch((error) => this.options.log?.(`subscription identity refresh failed: ${errorText(error)}`));
    return this.identityRefresh;
  }

  /** A source whose usage a refresh reads: every Codex source, a Claude source whose installation
   * can be locked down to answer `get_usage` alone, and a ready Antigravity source whose CLI
   * version supports native print-mode `/usage`. */
  private probed(source: SubscriptionSource): boolean {
    if (source.provider === "codex") return true;
    if (source.provider === "antigravity") {
      return (this.options.antigravityEnabled?.() ?? true) && !source.unsupportedDetail &&
        source.agent.available === true && antigravityCliVersionSupportsUsage(source.agent.version);
    }
    const claude = source.agent.claudeCode;
    return (this.options.claudeRefreshEnabled?.() ?? true) && !source.unsupportedDetail &&
      claude?.streamJsonInput === true && claude.controlProtocol === true && claude.sessionNaming === true;
  }

  /** A probed source reads its identity first, inside its refresh. A Claude source that is not probed
   * learns it beside the refresh instead: its status command must not spend the control plane's
   * deadline, which counts only probed sources. */
  private startClaudeIdentityRefresh(providerAccountId?: string): void {
    void this.refreshIdentities((source) => source.provider === "claude" && !this.probed(source) &&
      (providerAccountId === undefined || source.providerAccountId === providerAccountId));
  }

  private async raceWithDeadline<T>(
    promise: Promise<T>,
    deadlineAt: number | undefined,
  ): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
    if (deadlineAt === undefined) {
      return { timedOut: false, value: await promise };
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return { timedOut: true };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.then((value) => ({ timedOut: false as const, value })),
        new Promise<{ timedOut: true }>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout({ timedOut: true }), remainingMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async refreshIdentity(
    source: SubscriptionSource,
    selectionGeneration: number,
    force = false,
    expectedLaneKey?: string,
  ): Promise<{ verified: boolean; failed: boolean; targetChanged: boolean; laneChanged: boolean; identity?: string }> {
    const resolve = this.options.resolveSubscriptionIdentity;
    if (!resolve || this.shuttingDown || selectionGeneration !== this.selectionGeneration) {
      return { verified: false, failed: false, targetChanged: false, laneChanged: false, identity: this.identities.get(source.sourceId) };
    }
    const initial = this.initialSnapshot(source);
    const state = initial.state;
    if (source.agent.available !== true || state === "unsupported" || state === "unauthenticated" || state === "not_applicable") {
      this.applyIdentity(source, undefined);
      this.clearIdentityCache(source.sourceId);
      return { verified: false, failed: false, targetChanged: false, laneChanged: false };
    }
    if (source.provider === "claude" && this.launchTargetChanged(source, initial)) {
      return { verified: false, failed: false, targetChanged: true, laneChanged: false, identity: this.identities.get(source.sourceId) };
    }
    const currentLaneKey = this.tryProviderHomeLaneKey(source);
    if (expectedLaneKey && currentLaneKey !== undefined && currentLaneKey !== expectedLaneKey) {
      this.clearIdentityCache(source.sourceId);
      return { verified: false, failed: false, targetChanged: false, laneChanged: true, identity: this.identities.get(source.sourceId) };
    }
    const now = this.now();
    if (!force &&
        currentLaneKey !== undefined &&
        this.lastIdentityLaneKey.get(source.sourceId) === currentLaneKey &&
        now - (this.lastIdentityReadAt.get(source.sourceId) ?? -Infinity) < SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS) {
      const identity = this.identities.get(source.sourceId);
      const verified = Boolean(identity) &&
        now - (this.lastIdentityVerifiedAt.get(source.sourceId) ?? -Infinity) < SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS;
      return { verified, failed: false, targetChanged: false, laneChanged: false, identity };
    }
    this.lastIdentityReadAt.set(source.sourceId, now);
    if (currentLaneKey !== undefined) this.lastIdentityLaneKey.set(source.sourceId, currentLaneKey);
    else this.lastIdentityLaneKey.delete(source.sourceId);
    const kill = this.options.killProbe ?? killTree;
    let authorization: SubscriptionUsageProbeAuthorization | undefined;
    const children: AgentProcess[] = [];
    const isCurrent = () => !this.shuttingDown && selectionGeneration === this.selectionGeneration &&
      this.isCurrentSource(source);
    try {
      const context = source.agent.context ?? { kind: "native" as const };
      const rawEnv = this.options.resolveEnv(
        source.agent.id,
        source.agent.driver,
        context,
        source.providerAccountId,
      );
      const baseEnv = source.provider === "codex" && context.kind === "native"
        ? providerHomeLeaseEnv({ context, env: rawEnv }, this.options.runnerEnvironment ?? process.env)
        : rawEnv;
      const env = this.pinProviderHomeEnv(source, baseEnv);
      if (expectedLaneKey && this.providerHomeLaneKey(source) !== expectedLaneKey) {
        this.clearIdentityCache(source.sourceId);
        return { verified: false, failed: false, targetChanged: false, laneChanged: true, identity: this.identities.get(source.sourceId) };
      }
      const boundLaneKey = expectedLaneKey ?? currentLaneKey;
      const identity = await resolve({
        agent: source.agent,
        provider: source.provider,
        env,
        authorize: async () => {
          authorization = await this.options.authorizeProbe?.(source.agent, env, source.sourceId);
          if (!authorization) throw new Error("subscription usage probe authorization is unavailable");
          // The wait can outlast the selection, and the caller starts the harness as soon as this
          // returns. Refusing here keeps the old one from running; `finally` releases the grant.
          if (!isCurrent()) throw new Error("subscription identity read was superseded");
          // Re-check the discovered executable identity after waiting on authorization so an
          // in-place binary replacement during the wait never runs `claude auth status` (#5346).
          if (source.provider === "claude" && this.launchTargetChanged(source, this.initialSnapshot(source))) {
            throw new Error("subscription identity executable changed");
          }
          // Re-verify both the grant's bound HOME (when reported) and the live symlink so neither
          // a symlink repoint nor an A -> B -> A rollback can run under another HOME's lease (#5346).
          if ((boundLaneKey && this.authorizationLaneMismatch(source, env, authorization, boundLaneKey)) ||
              (expectedLaneKey && this.providerHomeLaneKey(source) !== expectedLaneKey)) {
            throw new Error("subscription identity home lane changed");
          }
          return authorization;
        },
        processes: {
          kill,
          onSpawn: (child) => {
            children.push(child);
            this.activeProbeChildren.add(child);
            if (this.shuttingDown) kill(child);
          },
          onFinish: (child) => this.activeProbeChildren.delete(child),
        },
      });
      if (!isCurrent()) {
        return { verified: false, failed: false, targetChanged: false, laneChanged: false, identity: this.identities.get(source.sourceId) };
      }
      if (expectedLaneKey && this.providerHomeLaneKey(source) !== expectedLaneKey) {
        this.clearIdentityCache(source.sourceId);
        return { verified: false, failed: false, targetChanged: false, laneChanged: true, identity: this.identities.get(source.sourceId) };
      }
      const fingerprint = subscriptionIdentityFingerprint(identity);
      this.applyIdentity(source, fingerprint);
      if (fingerprint) this.lastIdentityVerifiedAt.set(source.sourceId, now);
      else this.lastIdentityVerifiedAt.delete(source.sourceId);
      return { verified: Boolean(fingerprint), failed: false, targetChanged: false, laneChanged: false, identity: fingerprint };
    } catch (error) {
      this.lastIdentityVerifiedAt.delete(source.sourceId);
      const targetChanged = error instanceof Error && error.message === "subscription identity executable changed";
      const laneChanged = error instanceof Error && error.message === "subscription identity home lane changed";
      if (targetChanged || laneChanged) this.clearIdentityCache(source.sourceId);
      if (isCurrent() && !targetChanged && !laneChanged) {
        this.options.log?.(`subscription identity read failed for ${source.agent.id}: ${errorText(error)}`);
      }
      return { verified: false, failed: !targetChanged && !laneChanged, targetChanged, laneChanged, identity: this.identities.get(source.sourceId) };
    } finally {
      try {
        await authorization?.settle?.(children);
      } catch (error) {
        this.options.log?.(`subscription identity probe ownership settlement failed: ${errorText(error)}`);
      }
    }
  }

  private applyIdentity(source: SubscriptionSource, identity: string | undefined): void {
    const prior = this.identities.get(source.sourceId);
    if (prior === identity) return;
    if (identity) this.identities.set(source.sourceId, identity);
    else this.identities.delete(source.sourceId);
    // The windows on record belong to the identity just lost. Clearing them now, not only when the
    // next one arrives, is what stops a later sign-in from inheriting them across a gap with none.
    if (prior) {
      this.pendingDecreases.delete(source.sourceId);
      this.lastEvent.delete(source.sourceId);
      this.lastProbeAt.delete(source.sourceId);
      this.autoBackoff.delete(source.sourceId);
      this.snapshots.set(source.sourceId, this.initialSnapshot(source));
    }
    const snapshot = this.snapshots.get(source.sourceId);
    if (snapshot) this.publish(snapshot);
  }

  private isCurrentSource(source: SubscriptionSource): boolean {
    return this.sources().some((current) => current.sourceId === source.sourceId &&
      current.agent.id === source.agent.id && !current.unsupportedDetail);
  }

  private sources(): SubscriptionSource[] {
    if (this.options.selectionReady && !this.options.selectionReady()) return [];
    const result: SubscriptionSource[] = [];
    const seen = new Set<string>();
    const missingContexts = new Set<string>();
    const accountContexts = new Set<string>();
    const agents = this.options.agents();
    const choices = this.options.installationChoices?.() ?? [];
    const accounts = this.options.providerAccounts?.() ?? [];
    for (const account of accounts) {
      const supportedDrivers: AgentDriverKind[] = account.provider === "codex"
        ? ["codex-app-server"] : ["claude-code"];
      const resolved = this.options.resolveProviderAccountAgent
        ? this.options.resolveProviderAccountAgent(account, supportedDrivers, agents)
        : agentForProviderAccount(agents, account, supportedDrivers);
      const providerAgents = agents.filter((candidate) =>
        providerForDriver(candidate.driver ?? "acp") === account.provider &&
        supportedDrivers.includes(candidate.driver ?? "acp"));
      const fallback = resolved ??
        providerAgents.find((candidate) => candidate.defaultProviderAccountId === account.id) ??
        providerAgents.find((candidate) => (candidate.context?.kind ?? "native") === "native") ??
        providerAgents[0];
      const choice = fallback && harnessChoiceFor(choices, account.provider, fallback.context);
      const accountCompatibleAgents = [
        ...providerAgents.filter((candidate) => candidate.defaultProviderAccountId === account.id),
        ...providerAgents.filter((candidate) => !candidate.defaultProviderAccountId),
      ];
      const selected = fallback && choice
        ? accountCompatibleAgents.includes(fallback) && fallback.installation?.id === choice.installationId
          ? fallback
          : selectedHarnessAgent(accountCompatibleAgents, fallback.driver ?? "acp", fallback.context ?? { kind: "native" }, choices)
        : fallback;
      const agent = selected ?? fallback;
      if (!agent) continue;
      if (resolved) accountContexts.add(`${account.provider}\0${contextKey(agent.context)}`);
      const sourceId = subscriptionUsageSourceId(
        this.options.runnerId,
        agent.id,
        account.provider,
        agent.context,
        account.id,
      );
      result.push({
        agent,
        provider: account.provider,
        sourceId,
        providerAccountId: account.id,
        accountLabel: account.label,
        authStatus: account.authStatus,
        ...(choice && !selected
          ? { unsupportedDetail: "The selected harness installation is unavailable in this provider account's execution context." }
          : !resolved && this.options.resolveProviderAccountAgent
            ? { unsupportedDetail: "This provider account's credential home is not available in a compatible provider execution context on this runner." }
            : {}),
      });
    }
    for (const agent of agents) {
      if (agent.id === ANTIGRAVITY_AGENT_ID && (agent.driver ?? "acp") === "acp") {
        if (!(this.options.antigravityEnabled?.() ?? true)) continue;
        const sourceId = subscriptionUsageSourceId(
          this.options.runnerId,
          agent.id,
          "antigravity",
          agent.context,
        );
        if (seen.has(sourceId)) continue;
        seen.add(sourceId);
        result.push({
          agent,
          provider: "antigravity",
          sourceId,
          ...(agent.authStatus === "unauthenticated" ? { authStatus: "unauthenticated" as const } : {}),
        });
        continue;
      }
      const provider = providerForDriver(agent.driver ?? "acp");
      if (!provider || agent.driver === "codex") continue;
      const sourceContext = `${provider}\0${contextKey(agent.context)}`;
      const mappedToAccount = accountContexts.has(sourceContext);
      if (mappedToAccount) continue;
      const choice = harnessChoiceFor(choices, provider, agent.context);
      const missingSelection = Boolean(choice && agent.installation?.id !== choice.installationId);
      if (missingSelection) {
        // Keep one explicit unsupported card only when rediscovery lost the chosen executable.
        if (selectedHarnessAgent(agents, agent.driver ?? "acp", agent.context ?? { kind: "native" }, choices) ||
            missingContexts.has(sourceContext)) continue;
        missingContexts.add(sourceContext);
      }
      const sourceId = subscriptionUsageSourceId(
        this.options.runnerId,
        agent.id,
        provider,
        agent.context,
      );
      if (seen.has(sourceId)) continue;
      seen.add(sourceId);
      const claudeAccountLabel = provider === "claude" &&
        (this.options.usesDiscoveredClaudeAccount?.(agent) ?? true) &&
        agent.claudeCode?.auth.billingSource === "subscription"
        ? accountLabel((agent.claudeCode?.auth as { accountLabel?: unknown } | undefined)?.accountLabel)
        : undefined;
      result.push({
        agent,
        provider,
        sourceId,
        ...(claudeAccountLabel ? { accountLabel: claudeAccountLabel } : {}),
        ...(missingSelection
          ? { unsupportedDetail: "The selected harness installation is unavailable in this execution context." }
          : {}),
      });
    }
    return result;
  }

  private initialSnapshot(source: SubscriptionSource): SubscriptionUsageSnapshot {
    const { agent, provider, sourceId } = source;
    const discoveryClaude = provider === "claude" && source.providerAccountId === undefined
      ? agent.claudeCode
      : undefined;
    const base = {
      sourceId,
      runnerId: this.options.runnerId,
      agentId: agent.id,
      provider,
      fetchedAt: this.now(),
      buckets: [],
      ...(source.accountLabel ? { accountLabel: source.accountLabel } : {}),
      ...(source.providerAccountId ? { providerAccountId: source.providerAccountId } : {}),
    };
    if (source.unsupportedDetail) {
      return { ...base, state: "unsupported", detail: source.unsupportedDetail };
    }
    if (provider === "antigravity") {
      if (source.authStatus === "unauthenticated" || agent.authStatus === "unauthenticated") {
        return { ...base, state: "unauthenticated", detail: `${agent.name} is not signed in.` };
      }
      if (agent.available !== true) {
        return {
          ...base,
          state: "unavailable",
          detail: agent.unavailableReason ?? `${agent.name} is not available on this runner.`,
        };
      }
      if (!antigravityCliVersionSupportsUsage(agent.version)) {
        return {
          ...base,
          state: "unsupported",
          detail: "This Google Antigravity version does not report subscription usage. Update Google Antigravity to view quotas.",
        };
      }
      const plan = this.options.antigravityPlanTier?.();
      return {
        ...base,
        state: "unavailable",
        detail: "Google Antigravity subscription usage has not been fetched yet.",
        ...(plan ? { plan } : {}),
      };
    }
    if (agent.available !== true) {
      return { ...base, state: "unavailable", detail: `${agent.name} is not available on this runner.` };
    }
    if (source.authStatus === "unauthenticated" ||
        (source.providerAccountId === undefined && agent.authStatus === "unauthenticated") ||
        discoveryClaude?.status === "unauthenticated") {
      return { ...base, state: "unauthenticated", detail: `${agent.name} is not signed in.` };
    }
    if (provider === "codex" && agent.codexAppServer?.status !== "supported") {
      return {
        ...base,
        state: "unsupported",
        detail: "This Codex version does not expose the supported App Server rate-limit contract.",
      };
    }
    if (provider === "claude") {
      const auth = discoveryClaude?.auth;
      if (agent.claudeCode?.status === "unsupported") {
        return {
          ...base,
          state: "unsupported",
          detail: "This Claude Code version does not expose structured subscription usage.",
        };
      }
      if (auth && auth.billingSource !== "subscription" && auth.billingSource !== "unknown") {
        return {
          ...base,
          state: "not_applicable",
          detail: "Claude Code is not using Claude.ai subscription billing for this source.",
          ...(auth.subscriptionType ? { plan: auth.subscriptionType } : {}),
        };
      }
      return {
        ...base,
        state: "unavailable",
        detail: this.responded.has(sourceId)
          ? "Claude Code answered without reporting subscription allowances. Only Claude.ai " +
            "subscription sessions carry them; API-key, Bedrock, and Vertex sessions never do."
          : "Claude subscription usage is available after the first provider response in a session.",
        ...(auth?.subscriptionType ? { plan: auth.subscriptionType } : {}),
      };
    }
    return {
      ...base,
      state: "unavailable",
      detail: "Codex subscription usage has not been fetched yet.",
    };
  }

  private bumpSourceGeneration(sourceId: string): void {
    this.sourceGeneration.set(sourceId, (this.sourceGeneration.get(sourceId) ?? 0) + 1);
  }

  private antigravityTargetKey(source: SubscriptionSource): string {
    const launchable = this.options.antigravityLaunchTarget?.();
    return [
      source.agent.available === true ? "ready" : "unavailable",
      source.agent.command,
      source.agent.version ?? "",
      launchable?.command ?? "",
      launchable?.version ?? "",
      launchable?.targetIdentity ?? "",
    ].join("\0");
  }

  private syncAndListSources(): SubscriptionSource[] {
    const sources = this.sources();
    const live = new Set(sources.map((source) => source.sourceId));
    for (const sourceId of this.snapshots.keys()) {
      if (!live.has(sourceId)) {
        this.snapshots.delete(sourceId);
        this.pendingDecreases.delete(sourceId);
        this.identities.delete(sourceId);
        this.clearIdentityCache(sourceId);
        this.lastAntigravityTarget.delete(sourceId);
        this.verifiedAntigravityUsageTarget.delete(sourceId);
        this.bumpSourceGeneration(sourceId);
      }
    }
    for (const source of sources) {
      const initial = this.initialSnapshot(source);
      const prior = this.snapshots.get(source.sourceId);
      // Claude discovery owns its source label. Codex labels arrive only from an authoritative
      // refresh, so comparing them here would mistake every populated Codex snapshot for a switch.
      const accountChanged = source.provider === "claude" && Boolean(prior) &&
        source.accountLabel !== prior?.accountLabel;
      let antigravityTargetChanged = false;
      if (source.provider === "antigravity") {
        const nextTarget = this.antigravityTargetKey(source);
        const priorTarget = this.lastAntigravityTarget.get(source.sourceId);
        if (priorTarget !== undefined && priorTarget !== nextTarget) {
          antigravityTargetChanged = true;
        }
        this.lastAntigravityTarget.set(source.sourceId, nextTarget);
      }
      const recovered = source.provider === "antigravity" &&
        (prior?.state === "unauthenticated" || prior?.state === "unsupported") &&
        initial.state === "unavailable";
      const forced = source.unsupportedDetail != null || prior?.agentId !== source.agent.id ||
        recovered ||
        initial.state === "unsupported" ||
        initial.state === "unauthenticated" ||
        initial.state === "not_applicable";
      if (forced || antigravityTargetChanged) {
        this.lastProbeAt.delete(source.sourceId);
        this.verifiedAntigravityUsageTarget.delete(source.sourceId);
      }
      if (forced || accountChanged || antigravityTargetChanged) {
        this.pendingDecreases.delete(source.sourceId);
        this.bumpSourceGeneration(source.sourceId);
      }
      if (forced || !prior || accountChanged) {
        this.snapshots.set(source.sourceId, initial);
      } else if (source.provider === "antigravity" && source.agent.available !== true && initial.state === "unavailable") {
        // A failed setup check must surface its unavailable state and detail immediately while
        // preserving last-known quota windows and their original reading timestamp.
        this.snapshots.set(source.sourceId, prior.buckets.length > 0
          ? {
              ...prior,
              agentId: source.agent.id,
              state: "unavailable",
              detail: initial.detail,
            }
          : initial);
      } else {
        this.snapshots.set(source.sourceId, {
          ...prior,
          agentId: source.agent.id,
        });
      }
    }
    return sources;
  }

  syncSources(): SubscriptionUsageSnapshot[] {
    this.syncAndListSources();
    return this.inventory();
  }

  inventory(): SubscriptionUsageSnapshot[] {
    return [...this.snapshots.values()].map((snapshot) => this.stamped(snapshot)).sort((left, right) =>
      left.provider.localeCompare(right.provider) || left.agentId.localeCompare(right.agentId));
  }

  observe(
    agentId: string,
    driver: AgentDefinition["driver"],
    context: AgentContext,
    update: DriverSubscriptionUsageUpdate,
    providerAccountId?: string,
  ): SubscriptionUsageSnapshot | null {
    const sources = this.syncAndListSources();
    const provider = driver === "codex-app-server" ? "codex" : driver === "claude-code" ? "claude" : null;
    if (!provider || provider !== update.provider) return null;
    const sourceId = subscriptionUsageSourceId(this.options.runnerId, agentId, provider, context, providerAccountId);
    const source = sources.find((candidate) => candidate.sourceId === sourceId &&
      (providerAccountId !== undefined || (!candidate.unsupportedDetail && candidate.agent.id === agentId)));
    if (!source) return null;
    if (update.kind === "response_observed") return source.unsupportedDetail
      ? null : this.observeProviderResponse(source);
    // Account events come from live sessions, including sessions started before a choice changed.
    // Keep the canonical source agent for persistence, but return an event from an unsupported
    // source to its session so automatic account switching can still use the rate-limit window.
    const base = {
      sourceId,
      runnerId: this.options.runnerId,
      agentId: source.agent.id,
      ...(source.providerAccountId ? { providerAccountId: source.providerAccountId } : {}),
    };
    const normalized = provider === "codex"
      ? normalizeCodexRateLimits(update.payload, base, this.now())
      : normalizeClaudeRateLimits(update.payload, base, this.now());
    if (!normalized) return null;
    if (source.unsupportedDetail) return normalized;
    const prior = this.snapshots.get(sourceId);
    if (prior && normalized.fetchedAt < prior.fetchedAt) return prior;
    const { fetchedAt: _fetchedAt, ...eventShape } = normalized;
    const signature = JSON.stringify(eventShape);
    const event = this.lastEvent.get(sourceId);
    // A repeat of the event that held a decrease is exactly the confirmation that decrease waits
    // for, so only that repeat skips the dedupe.
    if (event?.signature === signature && !event.heldDecrease &&
        normalized.fetchedAt - event.observedAt < SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS) {
      return prior ?? null;
    }
    let pendingDecreases = this.pendingDecreases.get(sourceId);
    if (!pendingDecreases) {
      pendingDecreases = new Map();
      this.pendingDecreases.set(sourceId, pendingDecreases);
    }
    const heldBefore = new Map(pendingDecreases);
    const explained = this.explainMissingUtilization(mergeSnapshot(
      prior,
      withReadingTimes(normalized),
      provider === "claude" ? "claude-notification" : "plain",
      pendingDecreases,
    ));
    const heldDecrease = [...pendingDecreases].some(([id, bucket]) => heldBefore.get(id) !== bucket);
    this.lastEvent.set(sourceId, { signature, observedAt: normalized.fetchedAt, heldDecrease });
    if (explained === prior) return prior;
    this.clearAutoBackoff(sourceId);
    this.snapshots.set(sourceId, explained);
    this.publish(explained);
    return explained;
  }

  /** A Claude source reporting allowance windows without percentages is not a source waiting on
   * its first response. Describe only what the provider actually sent: a status-only event carries
   * no reset time either, and the cause can be the installed version or the account's responses. */
  private explainMissingUtilization(snapshot: SubscriptionUsageSnapshot): SubscriptionUsageSnapshot {
    if (snapshot.provider !== "claude" || snapshot.state !== "available") return snapshot;
    if (hasSubscriptionUtilization(snapshot)) return snapshot;
    return {
      ...snapshot,
      detail: "Claude Code reported allowance windows for this source without utilization " +
        "percentages. Older Claude Code versions report window status and reset times only; " +
        "update Claude Code if this persists.",
    };
  }

  /** The provider answered for this source. Only the pre-first-response wording is now wrong, so
   * real provider data — including a source already reporting allowances — is never disturbed. */
  private observeProviderResponse(source: SubscriptionSource): SubscriptionUsageSnapshot | null {
    const { sourceId } = source;
    const prior = this.snapshots.get(sourceId);
    if (!this.responded.has(sourceId)) this.responded.add(sourceId);
    if (!prior || prior.state !== "unavailable" || prior.buckets.length > 0) return prior ?? null;
    const updated = this.initialSnapshot(source);
    if (updated.state !== "unavailable" || updated.detail === prior.detail) return prior;
    this.snapshots.set(sourceId, updated);
    this.publish(updated);
    return updated;
  }

  private clearAutoBackoff(sourceId: string): void {
    this.autoBackoff.delete(sourceId);
  }

  private recordAutoBackoff(sourceId: string, error: unknown, failedAt: number): void {
    const prior = this.autoBackoff.get(sourceId);
    const consecutiveFailures = (prior?.consecutiveFailures ?? 0) + 1;
    const exponential = Math.min(
      SUBSCRIPTION_USAGE_AUTO_BACKOFF_MAX_MS,
      SUBSCRIPTION_USAGE_AUTO_BACKOFF_INITIAL_MS * (2 ** (consecutiveFailures - 1)),
    );
    const message = errorText(error);
    const retryAfterMatch = /retry[- ]after[:\s]+(\d+)/i.exec(message);
    const hintedMs = retryAfterMatch ? Number(retryAfterMatch[1]) * 1_000 : 0;
    const delayMs = Math.min(
      SUBSCRIPTION_USAGE_AUTO_BACKOFF_MAX_MS,
      Math.max(exponential, Number.isFinite(hintedMs) ? hintedMs : 0),
    );
    this.autoBackoff.set(sourceId, { consecutiveFailures, retryAfter: failedAt + delayMs });
  }

  private shouldProbeSource(source: SubscriptionSource, options?: SubscriptionUsageRefreshOptions): boolean {
    if (!options?.staleOnly) return true;
    const now = this.now();
    const backoff = this.autoBackoff.get(source.sourceId);
    if (backoff && now < backoff.retryAfter) return false;
    const maxAgeMs = typeof options.maxAgeMs === "number" && Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
      ? options.maxAgeMs
      : SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS;
    const prior = this.snapshots.get(source.sourceId);
    if (!prior) return true;
    if (prior.state === "unauthenticated" || prior.state === "unsupported" || prior.state === "not_applicable") {
      return false;
    }
    if (prior.state === "available" && prior.buckets.length > 0) {
      if (subscriptionUsageBucketResetElapsed(prior.buckets, now)) return true;
      return now - prior.fetchedAt >= maxAgeMs;
    }
    // An initial placeholder snapshot created by syncSources() has never been probed yet.
    if (!this.lastProbeAt.has(source.sourceId)) return true;
    return now - prior.fetchedAt >= maxAgeMs;
  }

  /** Schedules a debounced, cooldown-bounded probe after a session turn finishes on a provider
   * that does not push live usage updates during turns (such as Google Antigravity). */
  noteTurnCompleted(
    agentId: string,
    driver: AgentDefinition["driver"],
    context: AgentContext,
    _providerAccountId?: string,
  ): void {
    if (this.shuttingDown) return;
    if (agentId !== ANTIGRAVITY_AGENT_ID || (driver ?? "acp") !== "acp") return;
    const sources = this.syncAndListSources();
    const sourceId = subscriptionUsageSourceId(this.options.runnerId, agentId, "antigravity", context);
    const source = sources.find((candidate) => candidate.sourceId === sourceId);
    if (!source || !this.probed(source)) return;
    const now = this.now();
    const backoff = this.autoBackoff.get(sourceId);
    if (backoff && now < backoff.retryAfter) return;
    const cooldownMs = this.options.postTurnCooldownMs ?? SUBSCRIPTION_USAGE_POST_TURN_COOLDOWN_MS;
    const lastProbe = this.lastProbeAt.get(sourceId) ?? -Infinity;
    const prior = this.snapshots.get(sourceId);
    const resetElapsed = prior?.buckets.length ? subscriptionUsageBucketResetElapsed(prior.buckets, now) : false;
    if (!resetElapsed && now - lastProbe < cooldownMs) return;
    const existing = this.postTurnTimers.get(sourceId);
    if (existing) clearTimeout(existing);
    const delayMs = this.options.postTurnDebounceMs ?? SUBSCRIPTION_USAGE_POST_TURN_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      this.postTurnTimers.delete(sourceId);
      if (this.shuttingDown) return;
      void this.refreshSourceById(sourceId, { staleOnly: true, maxAgeMs: cooldownMs }).catch((error) => {
        this.options.log?.(`post-turn subscription usage refresh failed for ${agentId}: ${errorText(error)}`);
      });
    }, delayMs);
    timer.unref?.();
    this.postTurnTimers.set(sourceId, timer);
  }

  refreshAll(options?: SubscriptionUsageRefreshOptions): Promise<SubscriptionUsageSnapshot[]> {
    if (this.shuttingDown) return Promise.reject(new Error("subscription usage manager is shutting down"));
    if (this.refreshPromise) return this.refreshPromise;
    if (options?.staleOnly) {
      if (this.staleRefreshPromise) return this.staleRefreshPromise;
      const state = { probed: new Map<string, number>(), selectionGeneration: this.selectionGeneration };
      this.staleRefreshState = state;
      this.staleRefreshPromise = this.refreshAllNow(options, undefined, state.probed).finally(() => {
        this.staleRefreshPromise = null;
        if (this.staleRefreshState === state) this.staleRefreshState = null;
      });
      return this.staleRefreshPromise;
    }
    const pendingStaleState = this.staleRefreshState;
    this.refreshPromise = (async () => {
      if (this.shuttingDown) throw new Error("subscription usage manager is shutting down");
      // Start all sources immediately across distinct provider-HOME lanes without stalling behind
      // an in-flight stale-only sweep. Sources already being probed by that sweep join via
      // activeSourceProbes, and sources it already validly probed under the current selection and
      // source generation are skipped via pendingStaleState. If a selection or source generation
      // changes while this sweep is in flight, run a follow-up pass for the invalidated sources.
      const covered = new Map<string, number>();
      let passSelectionGen = this.selectionGeneration;
      await this.refreshAllNow(options, pendingStaleState, covered);
      if (pendingStaleState) {
        for (let pass = 0; pass < 2 && !this.shuttingDown; pass++) {
          const sources = this.syncAndListSources();
          if (this.selectionGeneration !== passSelectionGen) {
            passSelectionGen = this.selectionGeneration;
            covered.clear();
            await this.refreshAllNow(options, undefined, covered);
            continue;
          }
          const invalidated = sources.filter((source) => {
            if (!this.probed(source)) return false;
            const currentGen = this.sourceGeneration.get(source.sourceId) ?? 0;
            const coveredGen = covered.get(source.sourceId);
            return coveredGen !== currentGen;
          });
          if (invalidated.length === 0) break;
          await this.refreshSourcesInLanes(invalidated, passSelectionGen, options, undefined, covered);
        }
      }
      return this.inventory();
    })().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async refreshAccount(
    providerAccountId: string,
    options?: SubscriptionUsageRefreshOptions,
  ): Promise<SubscriptionUsageSnapshot[]> {
    if (this.shuttingDown) throw new Error("subscription usage manager is shutting down");
    const allSources = this.syncAndListSources();
    const selectionGeneration = this.selectionGeneration;
    const sources = allSources.filter((source) => source.providerAccountId === providerAccountId);
    if (sources.length === 0) throw new Error("provider account is not configured");
    if (!options?.staleOnly) this.startClaudeIdentityRefresh(providerAccountId);
    const deadlineAt = sources.length === 1 && sources[0]?.provider === "codex"
      ? Date.now() + (options?.timeoutMs ?? SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS)
      : (options?.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined);
    await this.refreshSourcesInLanes(sources, selectionGeneration, options, undefined, undefined, deadlineAt);
    return this.inventory();
  }

  async refreshSourceById(
    sourceId: string,
    options?: SubscriptionUsageRefreshOptions,
  ): Promise<SubscriptionUsageSnapshot[]> {
    if (this.shuttingDown) throw new Error("subscription usage manager is shutting down");
    const sources = this.syncAndListSources();
    const selectionGeneration = this.selectionGeneration;
    const source = sources.find((candidate) => candidate.sourceId === sourceId);
    if (!source) throw new Error("subscription usage source is not configured");
    if (!options?.staleOnly && source.provider === "claude" && !this.probed(source)) {
      void this.refreshIdentities((candidate) => candidate.sourceId === sourceId);
    }
    const deadlineAt = source.provider === "codex"
      ? Date.now() + (options?.timeoutMs ?? SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS)
      : (options?.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined);
    await this.refreshSource(source, selectionGeneration, options, undefined, deadlineAt);
    return this.inventory();
  }

  async refreshAntigravitySources(): Promise<SubscriptionUsageSnapshot[]> {
    if (this.shuttingDown) return this.inventory();
    const sources = this.syncAndListSources();
    const selectionGeneration = this.selectionGeneration;
    for (const source of sources.filter((candidate) => candidate.provider === "antigravity")) {
      await this.refreshSource(source, selectionGeneration);
    }
    return this.inventory();
  }

  /** Resolve a native provider-HOME path through symlinks (falling back to the parent when the
   * leaf does not exist yet) without altering case so it can be pinned in child environments. */
  private canonicalHomePath(home: string): string {
    const resolved = resolve(home);
    try {
      return realpathSync(resolved);
    } catch {
      try {
        return join(realpathSync(dirname(resolved)), basename(resolved));
      } catch {
        return resolved;
      }
    }
  }

  /** Canonicalize a native provider-HOME path identically to `provider-home-lease.ts` so symlink
   * or relative path aliases serialize on the same mutable-HOME lane. */
  private canonicalHomeKey(home: string): string {
    const resolved = this.canonicalHomePath(home);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  /** Pin symlinked/relative native provider HOME variables to their canonical physical directory
   * before calling `authorizeProbe` and launching the child so leasing and execution always target
   * the same physical directory even across an A -> B -> A symlink flip (#5346).
   * Preserves exact whitespace in explicit overrides and never injects `CLAUDE_CONFIG_DIR` or
   * `CODEX_HOME` for default-HOME layouts so production leases stay aligned with normal sessions. */
  private pinProviderHomeEnv(
    source: SubscriptionSource,
    rawEnv: Record<string, string>,
  ): Record<string, string> {
    if (source.provider !== "claude" && source.provider !== "codex") return rawEnv;
    const context = source.agent.context ?? { kind: "native" as const };
    if (context.kind !== "native") return rawEnv;
    const effectiveEnv = providerHomeLeaseEnv({ context, env: rawEnv }, this.options.runnerEnvironment ?? process.env);
    const target = providerHomeLeaseTarget({
      driver: source.agent.driver ?? "acp",
      command: source.agent.command,
      context,
      env: effectiveEnv,
    });
    if (!target) return rawEnv;
    const key = target.provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
    const explicitDir = effectiveEnv[key];
    if (explicitDir) {
      const canonicalDir = this.canonicalHomePath(explicitDir);
      if (canonicalDir === resolve(explicitDir) && rawEnv[key] === canonicalDir) return rawEnv;
      return { ...rawEnv, [key]: canonicalDir };
    }
    const canonicalHome = this.canonicalHomePath(target.home);
    if (canonicalHome !== resolve(target.home)) {
      return { ...rawEnv, HOME: canonicalHome };
    }
    return rawEnv;
  }

  /** Compute the expected one-way digest of the physical directory that `providerHomeLeaseTarget`
   * should lock for `(source, env)`. */
  private expectedLeaseHomeDigest(source: SubscriptionSource, env: Record<string, string>): string | undefined {
    const context = source.agent.context ?? { kind: "native" as const };
    if (context.kind !== "native") return undefined;
    const effectiveEnv = providerHomeLeaseEnv({ context, env }, this.options.runnerEnvironment ?? process.env);
    const target = providerHomeLeaseTarget({
      driver: source.agent.driver ?? "acp",
      command: source.agent.command,
      context,
      env: effectiveEnv,
    });
    return target ? providerHomeDigest(this.canonicalHomePath(target.home)) : undefined;
  }

  /** True when an authorization reports a bound physical HOME (`homeDigest` or `home`) that does
   * not cover this probe's scheduled lane / lease target. */
  private authorizationLaneMismatch(
    source: SubscriptionSource,
    env: Record<string, string>,
    authorization: SubscriptionUsageProbeAuthorization,
    expectedLaneKey: string,
  ): boolean {
    if (authorization.homeDigest) {
      const expectedDigest = this.expectedLeaseHomeDigest(source, env);
      if (expectedDigest && authorization.homeDigest !== expectedDigest) return true;
    }
    if (!authorization.home || !expectedLaneKey.startsWith("home:")) return false;
    const direct = `home:${this.canonicalHomeKey(authorization.home)}`;
    if (direct === expectedLaneKey) return false;
    const subdir = source.provider === "codex" ? ".codex" : source.provider === "claude" ? ".claude" : undefined;
    if (subdir && `home:${this.canonicalHomeKey(join(authorization.home, subdir))}` === expectedLaneKey) {
      return false;
    }
    return true;
  }

  /** Group sources by their effective mutable provider credential directory so distinct accounts
   * and providers probe concurrently while sources sharing one effective credential store (for
   * example default `HOME` + explicit `CODEX_HOME=HOME/.codex`, inherited overrides, or symlinks)
   * stay strictly serialized. Never throws if `resolveEnv` fails for a misconfigured source. */
  private providerHomeLaneKey(source: SubscriptionSource): string {
    if (source.provider === "antigravity") return `source:${source.sourceId}`;
    const context = source.agent.context ?? { kind: "native" as const };
    if (context.kind === "wsl") {
      return `wsl:${context.distro}:${source.provider}:${source.providerAccountId ?? "default"}`;
    }
    try {
      const env = this.options.resolveEnv(
        source.agent.id,
        source.agent.driver,
        context,
        source.providerAccountId,
      );
      const effectiveEnv = providerHomeLeaseEnv({ context, env }, this.options.runnerEnvironment ?? process.env);
      const target = providerHomeLeaseTarget({
        driver: source.agent.driver ?? "acp",
        command: source.agent.command,
        context,
        env: effectiveEnv,
      });
      if (target) {
        const credentialDir = target.provider === "codex"
          ? (effectiveEnv.CODEX_HOME || join(target.home, ".codex"))
          : (effectiveEnv.CLAUDE_CONFIG_DIR || join(target.home, ".claude"));
        return `home:${this.canonicalHomeKey(credentialDir)}`;
      }
    } catch {
      // Fall back to conservative per-provider/context/account lane serialization; the source's
      // own refresh handles and logs the environment resolution failure without aborting siblings.
    }
    return `fallback:${source.provider}:${contextKey(context)}:${source.providerAccountId ?? "default"}`;
  }

  /** Run a source probe strictly serialized on its canonical provider-HOME lane across ALL
   * overlapping refresh requests (`staleOnly`, manual `Refresh All`, `refreshAccount`, etc.).
   * When `deadlineAt` is set and expires while waiting behind an earlier probe on the same lane,
   * the waiter exits cleanly without starting a concurrent probe or disturbing the holder's cleanup. */
  private async runInHomeLane(
    laneKey: string,
    task: () => Promise<void>,
    deadlineAt?: number,
  ): Promise<void> {
    const previous = this.activeHomeLanes.get(laneKey);
    if (previous && deadlineAt !== undefined) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        previous.catch(() => {}).then(() => false),
        new Promise<boolean>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(true), remainingMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) return;
      // Re-check whether another waiter claimed the lane while we woke up.
      return this.runInHomeLane(laneKey, task, deadlineAt);
    }
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    const tail = previous ? previous.catch(() => {}).then(() => gate) : gate;
    this.activeHomeLanes.set(laneKey, tail);
    if (previous) await previous.catch(() => {});
    try {
      await task();
    } finally {
      release();
      if (this.activeHomeLanes.get(laneKey) === tail) {
        this.activeHomeLanes.delete(laneKey);
      }
    }
  }

  private async refreshSourcesInLanes(
    sources: readonly SubscriptionSource[],
    selectionGeneration: number,
    options?: SubscriptionUsageRefreshOptions,
    skipStaleState?: { probed: Map<string, number>; selectionGeneration: number } | null,
    probedOut?: Map<string, number>,
    deadlineAt?: number,
  ): Promise<void> {
    const laneMap = new Map<string, SubscriptionSource[]>();
    for (const source of sources) {
      if (!this.probed(source) || !this.shouldProbeSource(source, options)) continue;
      const key = this.providerHomeLaneKey(source);
      const lane = laneMap.get(key) ?? [];
      lane.push(source);
      laneMap.set(key, lane);
    }
    const lanePriority = (lane: readonly SubscriptionSource[]): number => {
      // Longest-processing-time-first ordering keeps slower providers (e.g. Antigravity) running
      // from t=0 so they overlap completely with faster accounts when lanes exceed the cap.
      let weight = 0;
      for (const source of lane) {
        weight += source.provider === "antigravity" ? 3 : source.provider === "claude" ? 2 : 1;
      }
      return weight;
    };
    const lanes = [...laneMap.values()].sort((left, right) => lanePriority(right) - lanePriority(left));
    if (lanes.length === 0) return;
    let nextLane = 0;
    const workerCount = Math.min(lanes.length, MAX_CONCURRENT_SUBSCRIPTION_PROBES);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (!this.shuttingDown && selectionGeneration === this.selectionGeneration) {
        const index = nextLane++;
        const lane = lanes[index];
        if (!lane) return;
        for (const source of lane) {
          if (this.shuttingDown || selectionGeneration !== this.selectionGeneration) return;
          const currentSourceGen = this.sourceGeneration.get(source.sourceId) ?? 0;
          if (skipStaleState &&
              skipStaleState.selectionGeneration === selectionGeneration &&
              skipStaleState.probed.get(source.sourceId) === currentSourceGen) {
            probedOut?.set(source.sourceId, currentSourceGen);
            continue;
          }
          await this.refreshSource(source, selectionGeneration, options, probedOut, deadlineAt);
        }
      }
    }));
  }

  private async refreshAllNow(
    options?: SubscriptionUsageRefreshOptions,
    skipStaleState?: { probed: Map<string, number>; selectionGeneration: number } | null,
    probedOut?: Map<string, number>,
  ): Promise<SubscriptionUsageSnapshot[]> {
    const sources = this.syncAndListSources();
    const selectionGeneration = this.selectionGeneration;
    if (!options?.staleOnly) this.startClaudeIdentityRefresh();
    // Probe distinct provider-HOME lanes concurrently while keeping sources sharing one provider
    // HOME strictly sequential. Duplicate manual requests share refreshPromise and each source
    // still honors its own minimum dedupe interval and active-probe coalescing.
    await this.refreshSourcesInLanes(sources, selectionGeneration, options, skipStaleState, probedOut);
    return this.inventory();
  }

  private async refreshSource(
    source: SubscriptionSource,
    selectionGeneration: number,
    options?: SubscriptionUsageRefreshOptions,
    probedOut?: Map<string, number>,
    deadlineAt?: number,
  ): Promise<void> {
    if (!this.probed(source)) return;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (this.shuttingDown || selectionGeneration !== this.selectionGeneration) return;
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw new Error("subscription usage refresh timed out");
      }
      const liveSource = this.sources().find((candidate) => candidate.sourceId === source.sourceId);
      if (!liveSource || !this.probed(liveSource)) return;
      source = liveSource;
      const sourceGen = this.sourceGeneration.get(source.sourceId) ?? 0;
      const active = this.activeSourceProbes.get(source.sourceId);
      if (active) {
        const waited = await this.raceWithDeadline(active.promise, deadlineAt);
        if (waited.timedOut) throw new Error("subscription usage refresh timed out");
        if (active.completedForGen &&
            active.selectionGeneration === selectionGeneration &&
            active.sourceGeneration === sourceGen &&
            (this.sourceGeneration.get(source.sourceId) ?? 0) === sourceGen) {
          if (!this.shuttingDown && this.selectionGeneration === selectionGeneration) {
            probedOut?.set(source.sourceId, sourceGen);
          }
          return;
        }
        // Active probe either expired before running, was superseded by a generation bump, or
        // released a stale HOME lane; loop to probe or join the current generation.
        continue;
      }
      if (!this.shouldProbeSource(source, options)) return;
      const laneKey = this.providerHomeLaneKey(source);
      const entry = {
        selectionGeneration,
        sourceGeneration: sourceGen,
        completedForGen: false,
        promise: Promise.resolve(),
      };
      let ranProbe = false;
      const run = this.runInHomeLane(laneKey, async () => {
        if (this.shuttingDown || selectionGeneration !== this.selectionGeneration) return;
        if ((this.sourceGeneration.get(source.sourceId) ?? 0) !== sourceGen) return;
        const currentAtRun = this.sources().find((candidate) => candidate.sourceId === source.sourceId);
        if (!currentAtRun || !this.probed(currentAtRun)) return;
        // Re-verify the effective provider HOME after acquiring the lane: if a symlink repointed
        // while waiting, release this lane without launching and let the loop acquire the new lane.
        if (this.providerHomeLaneKey(currentAtRun) !== laneKey) {
          this.clearIdentityCache(source.sourceId);
          return;
        }
        let outcome: "done" | "lane_changed" = "done";
        if (currentAtRun.provider === "codex") {
          outcome = await this.refreshCodex(currentAtRun, selectionGeneration, deadlineAt, laneKey);
        } else if (currentAtRun.provider === "antigravity") {
          await this.refreshAntigravity(currentAtRun, selectionGeneration);
        } else {
          outcome = await this.refreshClaude(currentAtRun, selectionGeneration, laneKey);
        }
        if (outcome === "lane_changed") return;
        ranProbe = true;
        if (!this.shuttingDown &&
            this.selectionGeneration === selectionGeneration &&
            (this.sourceGeneration.get(source.sourceId) ?? 0) === sourceGen) {
          entry.completedForGen = true;
        }
      }, deadlineAt).finally(() => {
        if (this.activeSourceProbes.get(source.sourceId) === entry) {
          this.activeSourceProbes.delete(source.sourceId);
        }
      });
      // Prevent unhandled rejection if a targeted caller times out via raceWithDeadline before run settles.
      const sharedRun = run.catch(() => {});
      entry.promise = sharedRun;
      this.activeSourceProbes.set(source.sourceId, entry);
      const waited = await this.raceWithDeadline(run, deadlineAt);
      if (waited.timedOut) {
        // The underlying probe/cleanup keeps holding activeHomeLanes until settle() completes,
        // while the targeted caller returns promptly within its RPC budget.
        throw new SubscriptionRefreshTimeoutError();
      }
      if (ranProbe) {
        if (entry.completedForGen &&
            !this.shuttingDown &&
            this.selectionGeneration === selectionGeneration &&
            (this.sourceGeneration.get(source.sourceId) ?? 0) === sourceGen) {
          probedOut?.set(source.sourceId, sourceGen);
        }
        return;
      }
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw new Error("subscription usage refresh timed out");
      }
      // The source's generation or effective HOME symlink changed while waiting for its lane;
      // loop to acquire the current lane and probe the current generation.
    }
  }

  private async refreshAntigravity(source: SubscriptionSource, selectionGeneration: number): Promise<void> {
    while (true) {
      const sourceGen = this.sourceGeneration.get(source.sourceId) ?? 0;
      const active = this.activeAntigravityProbes.get(source.sourceId);
      if (active) {
        await active.promise;
        if (active.selectionGeneration === selectionGeneration && active.sourceGeneration === sourceGen) {
          return;
        }
        if (this.shuttingDown || selectionGeneration !== this.selectionGeneration) return;
        const refreshedSource = this.sources().find((candidate) => candidate.sourceId === source.sourceId);
        if (!refreshedSource || !this.probed(refreshedSource)) return;
        source = refreshedSource;
        continue;
      }

      const initial = this.initialSnapshot(source);
      if (source.agent.available !== true || initial.state === "unsupported" ||
          initial.state === "unauthenticated" || initial.state === "not_applicable") return;
      const now = this.now();
      if (now - (this.lastProbeAt.get(source.sourceId) ?? -Infinity) < SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS) return;

      const acquired = this.options.acquireAntigravityLaunch
        ? this.options.acquireAntigravityLaunch()
        : {
            command: source.agent.command,
            version: source.agent.version,
            context: antigravityCredentialContext(),
            release: () => {},
          };
      if (!acquired) return;
      // Enforce the CLI version floor on the exact executable acquired for launch, not only on the
      // catalog view (which can already reflect an uncommitted managed update candidate).
      if (!antigravityCliVersionSupportsUsage(acquired.version)) {
        acquired.release();
        return;
      }

      const antigravityExecutableMatches = () => {
        if (!acquired.targetIdentity) return true;
        return launchTargetStillMatches(
          { command: acquired.command, args: [] },
          source.agent.context ?? { kind: "native" },
          acquired.targetIdentity,
        );
      };
      const reportAntigravityTargetChanged = () => {
        this.options.onAntigravityTargetChanged?.();
        const prior = this.snapshots.get(source.sourceId);
        const detail = "The Google Antigravity executable changed; retry after setup re-checks it.";
        const next: SubscriptionUsageSnapshot = prior?.buckets.length
          ? { ...prior, state: "unavailable", detail }
          : { ...initial, state: "unavailable", detail, fetchedAt: this.now() };
        this.snapshots.set(source.sourceId, next);
        this.publish(next);
      };
      if (!antigravityExecutableMatches()) {
        acquired.release();
        reportAntigravityTargetChanged();
        return;
      }

      const isCurrent = () => {
        if (this.shuttingDown || selectionGeneration !== this.selectionGeneration) return false;
        if ((this.sourceGeneration.get(source.sourceId) ?? 0) !== sourceGen) return false;
        const live = this.sources().find((candidate) => candidate.sourceId === source.sourceId);
        if (!live || live.unsupportedDetail || live.agent.id !== source.agent.id) return false;
        if (live.agent.available !== true || live.authStatus === "unauthenticated" || live.agent.authStatus === "unauthenticated") {
          return false;
        }
        if (live.agent.command !== source.agent.command || live.agent.version !== source.agent.version) return false;
        if (!this.probed(live)) return false;
        if (this.options.antigravityLaunchTarget) {
          const currentLaunch = this.options.antigravityLaunchTarget();
          if (!currentLaunch || currentLaunch.command !== acquired.command || currentLaunch.version !== acquired.version ||
              currentLaunch.targetIdentity !== acquired.targetIdentity) {
            return false;
          }
        }
        return true;
      };
      if (!isCurrent()) {
        acquired.release();
        return;
      }

      const run = (async () => {
        const kill = this.options.killProbe ?? killTree;
        let authorization: SubscriptionUsageProbeAuthorization | undefined;
        const probeChildren: AgentProcess[] = [];
        try {
          authorization = await this.options.authorizeProbe?.(source.agent, acquired.context.env, source.sourceId);
          if (!authorization) throw new Error("subscription usage probe authorization is unavailable");
          if (!isCurrent()) return;
          if (!antigravityExecutableMatches()) {
            reportAntigravityTargetChanged();
            return;
          }
          const priorSnapshot = this.snapshots.get(source.sourceId);
          const antigravityTargetFingerprint = `${acquired.command}\0${acquired.version ?? ""}\0${acquired.targetIdentity ?? ""}`;
          const parallelCredits = priorSnapshot?.state === "available" &&
            (!acquired.targetIdentity || acquired.managed === true) &&
            this.verifiedAntigravityUsageTarget.get(source.sourceId) === antigravityTargetFingerprint;
          const result = await (this.options.probeAntigravity ?? probeAntigravitySubscriptionUsage)({
            command: acquired.command,
            ...(acquired.version ? { version: acquired.version } : {}),
            ...(parallelCredits ? { parallelCredits: true } : {}),
            cwd: authorization.cwd,
            context: acquired.context,
            isolation: authorization.isolation,
            timeoutMs: SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS,
            now: () => this.now(),
            verifyExecutable: antigravityExecutableMatches,
            deps: {
              kill,
              onSpawn: (child) => {
                probeChildren.push(child);
                this.activeProbeChildren.add(child);
                if (this.shuttingDown) kill(child);
              },
              onFinish: (child) => this.activeProbeChildren.delete(child),
            },
          });
          if (!isCurrent()) return;
          if (result.state === "target_changed" || !antigravityExecutableMatches()) {
            this.verifiedAntigravityUsageTarget.delete(source.sourceId);
            reportAntigravityTargetChanged();
            return;
          }
          const fetchedAt = this.now();
          this.lastProbeAt.set(source.sourceId, fetchedAt);
          const plan = this.options.antigravityPlanTier?.();
          if (result.state === "available") {
            this.verifiedAntigravityUsageTarget.set(source.sourceId, antigravityTargetFingerprint);
            const snapshot: SubscriptionUsageSnapshot = withReadingTimes({
              sourceId: source.sourceId,
              runnerId: this.options.runnerId,
              agentId: source.agent.id,
              provider: "antigravity",
              state: "available",
              fetchedAt,
              buckets: result.buckets,
              ...(plan ? { plan } : {}),
              ...(result.credits ? { credits: result.credits } : {}),
            });
            this.clearAutoBackoff(source.sourceId);
            this.snapshots.set(source.sourceId, snapshot);
            this.publish(snapshot);
            return;
          }
          this.verifiedAntigravityUsageTarget.delete(source.sourceId);
          const next: SubscriptionUsageSnapshot = {
            ...initial,
            state: result.state,
            detail: result.detail,
            fetchedAt,
            buckets: [],
            ...(plan && result.state !== "unauthenticated" ? { plan } : {}),
          };
          this.clearAutoBackoff(source.sourceId);
          this.snapshots.set(source.sourceId, next);
          this.publish(next);
          if (result.state === "unauthenticated") {
            this.options.onAntigravityUnauthenticated?.();
          }
        } catch (error) {
          if (!isCurrent()) return;
          const failedAt = this.now();
          this.lastProbeAt.set(source.sourceId, failedAt);
          this.recordAutoBackoff(source.sourceId, error, failedAt);
          this.options.log?.(`subscription usage probe failed for ${source.agent.id}: ${errorText(error)}`);
          const prior = this.snapshots.get(source.sourceId);
          const failed: SubscriptionUsageSnapshot = prior?.buckets.length
            ? {
                ...prior,
                detail: "The latest Google Antigravity refresh failed; showing the last provider snapshot.",
              }
            : {
                ...initial,
                state: "unavailable",
                detail: "Google Antigravity subscription usage could not be refreshed. Try again.",
                fetchedAt: prior?.fetchedAt ?? failedAt,
              };
          this.snapshots.set(source.sourceId, failed);
          this.publish(failed);
        } finally {
          acquired.release();
          try {
            await authorization?.settle?.(probeChildren);
          } catch (error) {
            this.options.log?.(`subscription usage probe ownership settlement failed: ${errorText(error)}`);
          }
        }
      })();

      const entry = { selectionGeneration, sourceGeneration: sourceGen, promise: run };
      this.activeAntigravityProbes.set(source.sourceId, entry);
      try {
        await run;
      } finally {
        if (this.activeAntigravityProbes.get(source.sourceId) === entry) {
          this.activeAntigravityProbes.delete(source.sourceId);
        }
      }
      return;
    }
  }

  /** The probe's launch target moved since discovery: report it and ask for rediscovery. */
  private launchTargetChanged(source: SubscriptionSource, initial: SubscriptionUsageSnapshot): boolean {
    const target = source.agent.installation?.targetIdentity;
    if (!target || launchTargetStillMatches(
      { command: source.agent.command, args: source.agent.args ?? [] },
      source.agent.context ?? { kind: "native" },
      target,
    )) return false;
    this.clearIdentityCache(source.sourceId);
    this.options.onTargetChanged?.();
    const unavailable: SubscriptionUsageSnapshot = {
      ...initial,
      state: "unavailable",
      detail: "The harness installation changed; retry after Machine rediscovery.",
      fetchedAt: this.now(),
    };
    this.snapshots.set(source.sourceId, unavailable);
    this.publish(unavailable);
    return true;
  }

  private async refreshClaude(
    source: SubscriptionSource,
    selectionGeneration: number,
    expectedLaneKey?: string,
  ): Promise<"done" | "lane_changed"> {
    const isCurrent = () => !this.shuttingDown && selectionGeneration === this.selectionGeneration &&
      this.isCurrentSource(source);
    if (!isCurrent()) return "done";
    const initialBeforeIdentity = this.initialSnapshot(source);
    // Source sync already shows these states, and a session may still report into an unavailable one.
    if (source.agent.available !== true || initialBeforeIdentity.state === "unsupported" ||
        initialBeforeIdentity.state === "unauthenticated" || initialBeforeIdentity.state === "not_applicable") return "done";
    const nowBeforeIdentity = this.now();
    if (nowBeforeIdentity - (this.lastProbeAt.get(source.sourceId) ?? -Infinity) < SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS) return "done";
    // Verify the discovered executable identity before launching either `claude auth status` or `get_usage`.
    if (this.launchTargetChanged(source, initialBeforeIdentity)) return "done";
    let identityCheck: { verified: boolean; failed: boolean; targetChanged: boolean; laneChanged: boolean; identity?: string } = {
      verified: true,
      failed: false,
      targetChanged: false,
      laneChanged: false,
      identity: undefined,
    };
    if (this.options.resolveSubscriptionIdentity) {
      // First, so a sign-in that changed the subscription clears the old windows before the new ones.
      identityCheck = await this.refreshIdentity(source, selectionGeneration, false, expectedLaneKey);
      if (identityCheck.laneChanged) return "lane_changed";
      if (!isCurrent() || identityCheck.targetChanged) return "done";
    }
    const initial = this.initialSnapshot(source);
    if (source.agent.available !== true || initial.state === "unsupported" ||
        initial.state === "unauthenticated" || initial.state === "not_applicable") return "done";
    const now = this.now();
    if (now - (this.lastProbeAt.get(source.sourceId) ?? -Infinity) < SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS) return "done";
    const kill = this.options.killProbe ?? killTree;
    let authorization: SubscriptionUsageProbeAuthorization | undefined;
    const probeChildren: AgentProcess[] = [];
    try {
      if (this.options.resolveSubscriptionIdentity &&
          (identityCheck.failed || (this.identities.has(source.sourceId) && !identityCheck.verified))) {
        // Never merge an unverified usage reading into a prior organization's snapshot when
        // `claude auth status` failed or did not produce a verified canonical orgId.
        throw new Error("Claude subscription identity could not be verified");
      }
      const rawEnv = this.options.resolveEnv(
        source.agent.id,
        source.agent.driver,
        source.agent.context ?? { kind: "native" },
        source.providerAccountId,
      );
      const env = this.pinProviderHomeEnv(source, rawEnv);
      authorization = await this.options.authorizeProbe?.(source.agent, env, source.sourceId);
      if (!authorization) throw new Error("subscription usage probe authorization is unavailable");
      if (!isCurrent() || this.launchTargetChanged(source, initial)) return "done";
      if (expectedLaneKey &&
          (this.authorizationLaneMismatch(source, env, authorization, expectedLaneKey) ||
           this.providerHomeLaneKey(source) !== expectedLaneKey)) {
        this.clearIdentityCache(source.sourceId);
        return "lane_changed";
      }
      const probeDeps = {
        kill,
        onSpawn: (child: AgentProcess) => {
          probeChildren.push(child);
          this.activeProbeChildren.add(child);
          if (this.shuttingDown) kill(child);
        },
        onFinish: (child: AgentProcess) => this.activeProbeChildren.delete(child),
      };
      const reply = await (this.options.probeClaude ?? probeClaudeSubscriptionUsage)(
        source.agent,
        env,
        authorization,
        probeDeps,
        SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS,
      );
      if (!isCurrent()) return "done";
      const fetchedAt = this.now();
      this.lastProbeAt.set(source.sourceId, fetchedAt);
      const reading = normalizeClaudeUsageReply(reply, fetchedAt);
      if (!reading) throw new Error("Claude Code answered get_usage without plan readings");
      const base = {
        sourceId: source.sourceId,
        runnerId: this.options.runnerId,
        agentId: source.agent.id,
        provider: "claude" as const,
        fetchedAt,
        ...(reading.plan ? { plan: reading.plan } : {}),
        ...(source.accountLabel ? { accountLabel: source.accountLabel } : {}),
        ...(source.providerAccountId ? { providerAccountId: source.providerAccountId } : {}),
      };
      if (reading.state === "not_applicable") {
        const notApplicable: SubscriptionUsageSnapshot = {
          ...base,
          state: "not_applicable",
          detail: "Claude Code is not using Claude.ai subscription billing for this source.",
          buckets: [],
        };
        this.snapshots.set(source.sourceId, notApplicable);
        this.publish(notApplicable);
        return "done";
      }
      // An authoritative read is current whatever it says: it takes over each window it reports,
      // drops each it names as empty, and leaves alone the windows only sessions report. When
      // canonical orgId identity is unavailable (incomplete status response), never carry forward
      // prior windows that might belong to a different organization under the same email.
      const prior = this.options.resolveSubscriptionIdentity && !identityCheck.verified
        ? undefined
        : this.snapshots.get(source.sourceId);
      const update = withReadingTimes({ ...base, state: "available", buckets: reading.buckets });
      const merged = mergeSnapshot(prior, update, "plain");
      const cleared = new Set(reading.cleared);
      const spendControls = [
        ...(merged.spendControls ?? []).filter((control) => control.id !== "extra_usage"),
        ...reading.spendControls,
      ];
      const { spendControls: _merged, ...withoutSpend } = merged;
      const current: SubscriptionUsageSnapshot = {
        ...withoutSpend,
        buckets: merged.buckets.filter((bucket) => !cleared.has(bucket.id)),
        ...(spendControls.length > 0 ? { spendControls } : {}),
      };
      const pending = this.pendingDecreases.get(source.sourceId);
      for (const id of [...reading.buckets.map((bucket) => bucket.id), ...cleared]) pending?.delete(id);
      this.clearAutoBackoff(source.sourceId);
      this.snapshots.set(source.sourceId, current);
      this.publish(current);
      return "done";
    } catch (error) {
      if (!isCurrent()) return "done";
      const failedAt = this.now();
      this.lastProbeAt.set(source.sourceId, failedAt);
      const prior = this.snapshots.get(source.sourceId);
      if (error instanceof ClaudeUsageUnsupportedError) {
        this.recordAutoBackoff(source.sourceId, error, failedAt);
        // What sessions reported stands; only an empty source needs the reason.
        if (prior?.buckets.length) return "done";
        const unsupported: SubscriptionUsageSnapshot = {
          ...initial,
          state: "unavailable",
          detail: "This Claude Code version can't report usage on request. " +
            "Usage appears after the first provider response in a session.",
          fetchedAt: prior?.fetchedAt ?? failedAt,
        };
        this.snapshots.set(source.sourceId, unsupported);
        this.publish(unsupported);
        return "done";
      }
      this.recordAutoBackoff(source.sourceId, error, failedAt);
      this.options.log?.(`subscription usage probe failed for ${source.agent.id}: ${errorText(error)}`);
      const failed: SubscriptionUsageSnapshot = prior?.buckets.length
        ? { ...prior, detail: "The latest Claude refresh failed; showing the last provider snapshot." }
        : {
            ...initial,
            state: "unavailable",
            detail: "Claude subscription usage could not be refreshed. Try again.",
            fetchedAt: prior?.fetchedAt ?? failedAt,
          };
      this.snapshots.set(source.sourceId, failed);
      this.publish(failed);
      return "done";
    } finally {
      try {
        await authorization?.settle?.(probeChildren);
      } catch (error) {
        this.options.log?.(`subscription usage probe ownership settlement failed: ${errorText(error)}`);
      }
    }
  }

  private async refreshCodex(
    source: SubscriptionSource,
    selectionGeneration: number,
    deadlineAt?: number,
    expectedLaneKey?: string,
  ): Promise<"done" | "lane_changed"> {
    if (this.shuttingDown || selectionGeneration !== this.selectionGeneration ||
        !this.sources().some((current) => current.sourceId === source.sourceId &&
          current.agent.id === source.agent.id)) return "done";
    let identityCheck: { verified: boolean; failed: boolean; targetChanged: boolean; laneChanged: boolean; identity?: string } = {
      verified: true,
      failed: false,
      targetChanged: false,
      laneChanged: false,
      identity: undefined,
    };
    if (this.options.resolveSubscriptionIdentity) {
      // First, so a sign-in that changed the subscription clears the old windows before the new ones.
      identityCheck = await this.refreshIdentity(source, selectionGeneration, false, expectedLaneKey);
      if (identityCheck.laneChanged) return "lane_changed";
      if (this.shuttingDown || selectionGeneration !== this.selectionGeneration) return "done";
    }
    const initial = this.initialSnapshot(source);
    if (initial.state === "unsupported" ||
        initial.state === "unauthenticated" ||
        initial.state === "not_applicable" ||
        (initial.state === "unavailable" && source.agent.available !== true)) {
      this.snapshots.set(source.sourceId, initial);
      this.publish(initial);
      return "done";
    }
    const now = this.now();
    const lastProbeAt = this.lastProbeAt.get(source.sourceId) ?? -Infinity;
    if (now - lastProbeAt < SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS) return "done";
    let authorization: SubscriptionUsageProbeAuthorization | undefined;
    let lateAuthorizationPromise: Promise<SubscriptionUsageProbeAuthorization | undefined> | undefined;
    const probeChildren: AgentProcess[] = [];
    try {
      const rawEnv = this.options.resolveEnv(
        source.agent.id,
        source.agent.driver,
        source.agent.context ?? { kind: "native" },
        source.providerAccountId,
      );
      if (rawEnv.OPENAI_API_KEY) {
        this.lastProbeAt.set(source.sourceId, now);
        const notApplicable: SubscriptionUsageSnapshot = {
          ...initial,
          state: "not_applicable",
          detail: "Codex is using API-key billing; subscription allowances do not apply.",
          fetchedAt: now,
        };
        this.snapshots.set(source.sourceId, notApplicable);
        this.publish(notApplicable);
        return "done";
      }
      if (this.options.resolveSubscriptionIdentity &&
          (identityCheck.failed || (this.identities.has(source.sourceId) && !identityCheck.verified))) {
        // Never publish or merge an unverified Codex reading under a prior account's identity
        // when identity verification failed (for example during an auth.json rewrite after a HOME switch).
        throw new Error("Codex subscription identity could not be verified");
      }
      const env = this.pinProviderHomeEnv(source, rawEnv);
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw new SubscriptionRefreshTimeoutError("codex subscription usage probe timed out waiting for budget");
      }
      const authPromise = this.options.authorizeProbe
        ? Promise.resolve(this.options.authorizeProbe(source.agent, env, source.sourceId))
        : Promise.resolve(undefined);
      const authOutcome = await this.raceWithDeadline(authPromise, deadlineAt);
      if (authOutcome.timedOut) {
        // Keep the HOME lane held in finally until any late grant arrives and settles once.
        lateAuthorizationPromise = authPromise;
        throw new SubscriptionRefreshTimeoutError("codex subscription usage probe timed out waiting for authorization");
      }
      authorization = authOutcome.value;
      if (!authorization) throw new Error("subscription usage probe authorization is unavailable");
      if (this.shuttingDown || selectionGeneration !== this.selectionGeneration || !this.isCurrentSource(source)) return "done";
      if (this.launchTargetChanged(source, initial)) return "done";
      if (expectedLaneKey &&
          (this.authorizationLaneMismatch(source, env, authorization, expectedLaneKey) ||
           this.providerHomeLaneKey(source) !== expectedLaneKey)) {
        this.clearIdentityCache(source.sourceId);
        return "lane_changed";
      }
      const coldTimeoutMs = deadlineAt !== undefined
        ? deadlineAt - Date.now()
        : SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS;
      if (coldTimeoutMs <= 0) {
        throw new SubscriptionRefreshTimeoutError("codex subscription usage probe timed out before launch");
      }
      const result = await (this.options.probeCodex ?? probeCodexSubscriptionUsage)(
        source.agent,
        env,
        coldTimeoutMs,
        {
          kill: this.options.killProbe ?? killTree,
          onSpawn: (child) => {
            probeChildren.push(child);
            this.activeProbeChildren.add(child);
            if (this.shuttingDown) (this.options.killProbe ?? killTree)(child);
          },
          onFinish: (child) => this.activeProbeChildren.delete(child),
        },
        authorization,
      );
      if (this.shuttingDown || selectionGeneration !== this.selectionGeneration || !this.isCurrentSource(source)) return "done";
      const fetchedAt = this.now();
      this.lastProbeAt.set(source.sourceId, fetchedAt);
      if (result.state === "available") {
        const normalized = normalizeCodexRateLimits(
          result.rateLimits,
          {
            sourceId: source.sourceId,
            runnerId: this.options.runnerId,
            agentId: source.agent.id,
            ...(source.providerAccountId ? { providerAccountId: source.providerAccountId } : {}),
          },
          fetchedAt,
        );
        if (!normalized) throw new Error("Codex returned no recognizable rate-limit fields");
        const prior = this.options.resolveSubscriptionIdentity && !identityCheck.verified
          ? undefined
          : this.snapshots.get(source.sourceId);
        const update = {
          ...withReadingTimes(normalized),
          ...(result.plan && !normalized.plan ? { plan: result.plan } : {}),
          ...(source.accountLabel ? { accountLabel: source.accountLabel } :
            result.accountLabel ? { accountLabel: result.accountLabel } : {}),
        };
        // A provider-account switch changes the authority behind every allowance. Replace the
        // source atomically so absent buckets from the new account cannot survive from the old one.
        const accountChanged = Boolean(prior) && prior?.accountLabel !== update.accountLabel;
        const merged = accountChanged
          ? update
          : mergeSnapshot(prior, update, "plain");
        this.clearAutoBackoff(source.sourceId);
        this.snapshots.set(source.sourceId, merged);
        this.publish(merged);
        return "done";
      }
      const unavailable: SubscriptionUsageSnapshot = {
        ...initial,
        state: result.state,
        detail: result.detail ?? initial.detail,
        fetchedAt,
        ...(result.plan ? { plan: result.plan } : {}),
        ...(source.accountLabel ? { accountLabel: source.accountLabel } :
          result.accountLabel ? { accountLabel: result.accountLabel } : {}),
      };
      this.clearAutoBackoff(source.sourceId);
      this.snapshots.set(source.sourceId, unavailable);
      this.publish(unavailable);
      return "done";
    } catch (error) {
      if (error instanceof SubscriptionRefreshTimeoutError) {
        // Pre-launch targeted timeout never ran a provider probe: do not stamp lastProbeAt or
        // backoff so a joined Refresh All with its own budget can immediately retry and succeed.
        throw error;
      }
      if (this.shuttingDown || selectionGeneration !== this.selectionGeneration || !this.isCurrentSource(source)) return "done";
      const failedAt = this.now();
      this.lastProbeAt.set(source.sourceId, failedAt);
      this.recordAutoBackoff(source.sourceId, error, failedAt);
      this.options.log?.(`subscription usage probe failed for ${source.agent.id}: ${errorText(error)}`);
      const prior = this.snapshots.get(source.sourceId);
      const failed: SubscriptionUsageSnapshot = prior?.buckets.length
        ? {
            ...prior,
            detail: "The latest Codex refresh failed; showing the last provider snapshot.",
          }
        : {
            ...initial,
            state: "unavailable",
            detail: "Codex subscription usage could not be refreshed. Try again.",
            fetchedAt: prior?.fetchedAt ?? failedAt,
          };
      this.snapshots.set(source.sourceId, failed);
      this.publish(failed);
      return "done";
    } finally {
      if (lateAuthorizationPromise) {
        try {
          const lateAuth = await lateAuthorizationPromise.catch(() => undefined);
          await lateAuth?.settle?.([]);
        } catch (error) {
          this.options.log?.(`late subscription usage probe ownership settlement failed: ${errorText(error)}`);
        }
      }
      try {
        await authorization?.settle?.(probeChildren);
      } catch (error) {
        this.options.log?.(`subscription usage probe ownership settlement failed: ${errorText(error)}`);
      }
    }
  }

  shutdown(): void {
    this.shuttingDown = true;
    for (const timer of this.postTurnTimers.values()) clearTimeout(timer);
    this.postTurnTimers.clear();
    for (const child of this.activeProbeChildren) (this.options.killProbe ?? killTree)(child);
  }
}

export function shouldPublishSubscriptionUsageInventory(
  discoveryDone: boolean,
  controlPlaneProtocolVersion: number | null,
): boolean {
  return discoveryDone && runnerSupportsProtocol(controlPlaneProtocolVersion, "subscriptionUsage");
}
