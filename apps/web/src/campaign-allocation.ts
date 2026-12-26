import type { CampaignAllocationBasis, IncreaseCampaignBudgetRequest, SessionView, SetCampaignRootAllocationRequest } from "@wollipog/protocol";
import { formatUsd, parseCount, parseUsd, plainDecimal } from "./guardrail-values.js";

/**
 * What a campaign allowance gives one session, and what its owner may change (docs/campaign-limits.md).
 *
 * An allocation is cumulative: it is compared with everything the session ever used, so a restart
 * never resets it. Only the Orchestrator's own can be changed by a person, and only with allowance no
 * session has reserved. When that is too little, the owner can confirm higher limits for the whole
 * campaign, a new authorization. The server checks every bound again; these only keep the form from
 * offering a change it would refuse.
 */

export type AllocationSession = Pick<SessionView, "id"> & Partial<Pick<SessionView,
  "status" | "archived" | "updatedAt" | "costUsd" | "liveUsage" | "toolCallCount" | "costBudgetUsd" | "maxToolCalls" | "campaignAllocation" | "orchestratorCampaign" | "commandPermissions">>;

export type AllocationKind = "cost" | "tool_calls";

export interface AllocationLimit {
  kind: AllocationKind;
  /** The field's label, and its name inside a sentence. */
  label: string;
  noun: string;
  /** The cumulative allocation, or null for none. */
  assigned: number | null;
  used: number;
  /** The amounts a change may choose, or null when there is no usable choice now. */
  range: { above: number; from: number | null; to: number } | null;
  /** The amounts the owner could choose by also increasing the campaign's own limit, or null when that
   * can't help or isn't theirs to do. `to` is the session's own limit, null for none. */
  raise: { above: number; from: number | null; to: number | null } | null;
  /** Why there is no choice, for a limit the campaign allocates. */
  blocked: string | null;
  text: (amount: number) => string;
}

export function toolCallsText(count: number): string {
  return `${count} tool call${count === 1 ? "" : "s"}`;
}

/** Whether this is the campaign's own session on a control plane that lets its owner change the
 * allocation, with the campaign's amounts visible to this person. */
export function ownsRootAllocation(session: AllocationSession): boolean {
  return session.campaignAllocation?.rootSessionId === session.id && session.orchestratorCampaign?.budget?.rootUsage !== undefined;
}

/** Why this person can't increase the campaign's own limits, null when they can, and undefined where it
 * doesn't apply: no Full Control allowance, or a control plane without increases. The server decides
 * again. `viewerId` is null until the viewer's identity loads. */
export function increaseRefusal(session: AllocationSession, viewerId: string | null): string | null | undefined {
  const campaign = session.orchestratorCampaign, budget = campaign?.budget, control = campaign?.control;
  if (!ownsRootAllocation(session) || budget?.ceilingRevision === undefined || control?.mode !== "full_control" ||
      budget.authority.costUsd === undefined && budget.authority.toolCalls === undefined) return undefined;
  if (viewerId !== null && control.boundary.authorizedByUserId !== viewerId) {
    return "Only the owner who authorized this campaign's Full Control can increase its limits.";
  }
  return budget.state === "active" || budget.state === "exhausted" ? null
    : budget.reason ?? "The campaign's allowance is unavailable.";
}

/** The options of a restart chosen for the run `session` shows. In a campaign with an allowance the
 * server then refuses it once another restart replaced that run, whichever screen or tab sent it;
 * any other session restarts as before. */
export function restartOfThisRun(session: Pick<SessionView, "campaignAllocation">, options?: { waitForProviderHome?: boolean }):
  { waitForProviderHome?: boolean; expectedCampaignGeneration?: string } | undefined {
  return session.campaignAllocation ? { ...options, expectedCampaignGeneration: session.campaignAllocation.generation } : options;
}

/** Float error in a sum of amounts: far below the 1e-9 the server tolerates above unreserved
 * capacity, so an amount this close to its maximum is always one it accepts. */
const NOISE_USD = 1e-11;

const withoutNoise = (amount: number) => Math.round(amount * 1e9) / 1e9;

/** Exactly this amount: cents, or every digit where it isn't whole cents. */
const exactUsd = (amount: number) => amount === Number(amount.toFixed(2)) ? formatUsd(amount) : `$${plainDecimal(amount)}`;

/** An amount only to read. The form itself never rounds: what it opens with, shows and sends is exact. */
const readableUsd = (amount: number) => exactUsd(withoutNoise(amount));

/** The highest cost to offer above `floor`, or null for none: whole cents, or micro-USD where whole
 * cents would leave no choice, or else the server's `maximum` itself. The session's `own` limit is
 * exact, so nothing is offered above it and any room below it is real. */
function offeredCost(maximum: number, own: number | null, floor: number): number | null {
  for (const scale of [100, 1e6]) {
    const units = Math.round(maximum * scale), nearest = units / scale;
    const amount = nearest <= maximum + NOISE_USD && (own === null || nearest <= own) ? nearest : (units - 1) / scale;
    if (amount > floor + NOISE_USD) return amount;
  }
  return maximum > floor + (maximum === own ? 0 : NOISE_USD) ? maximum : null;
}

/** What counts against the allocation: the campaign's record for the Orchestrator, else the session's own usage. */
export function allocationUsage(session: AllocationSession): { costUsd: number; toolCalls: number; includesEstimate: boolean } {
  const recorded = ownsRootAllocation(session) ? session.orchestratorCampaign!.budget!.rootUsage! : undefined;
  if (recorded) return { ...recorded, includesEstimate: recorded.includesEstimate === true };
  const estimate = session.liveUsage?.costUsd ?? 0;
  return { costUsd: (session.costUsd ?? 0) + estimate, toolCalls: session.toolCallCount ?? 0, includesEstimate: estimate > 0 };
}

/** The limits the allowance governs, cost first. An independent one stays an ordinary session limit.
 * `canIncrease`: this person can also increase the campaign's own limits (`increaseRefusal`). */
export function allocationLimits(session: AllocationSession, canIncrease = false): AllocationLimit[] {
  const allocation = session.campaignAllocation;
  if (!allocation) return [];
  const budget = ownsRootAllocation(session) ? session.orchestratorCampaign!.budget! : undefined;
  const usage = allocationUsage(session);
  return ([
    { kind: "cost", source: allocation.cost, label: "Cost Allocation", noun: "cost", text: readableUsd,
      assigned: budget?.rootAllocation?.costUsd ?? session.costBudgetUsd ?? null, used: usage.costUsd,
      maximum: budget?.rootAllocationMaximum?.costUsd ?? null, own: budget?.sessionLimits?.costBudgetUsd ?? null },
    { kind: "tool_calls", source: allocation.toolCalls, label: "Tool-Call Allocation", noun: "tool-call", text: toolCallsText,
      assigned: budget?.rootAllocation?.toolCalls ?? session.maxToolCalls ?? null, used: usage.toolCalls,
      maximum: budget?.rootAllocationMaximum?.toolCalls ?? null, own: budget?.sessionLimits?.maxToolCalls ?? null },
  ] as const).filter((limit) => limit.source !== "independent").map((limit) => {
    // Until its reservation settles, an allocation can only grow.
    const from = allocation.reserved && limit.assigned !== null && limit.assigned > limit.used ? limit.assigned : null;
    const floor = from ?? limit.used;
    const to = limit.maximum === null || limit.kind !== "cost" ? limit.maximum : offeredCost(limit.maximum, limit.own, floor);
    const open = budget?.state === "active" && limit.source === "allocated" && to !== null && to > floor;
    const raise = canIncrease && limit.source === "allocated" && (limit.own === null || limit.own > floor);
    const blocked = !budget || limit.source !== "allocated" || open || raise ? null
      : budget.state !== "active" ? null
        : limit.own !== null && limit.maximum !== null && limit.maximum >= limit.own
          ? `The ${limit.noun} allocation can't go above the Orchestrator's own session limit of ${limit.text(limit.own)}.`
          : `The campaign has no unreserved ${limit.noun} allowance left. It returns when a worker's unused reservation settles.`;
    return { kind: limit.kind, label: limit.label, noun: limit.noun, assigned: limit.assigned, used: limit.used, text: limit.text,
      range: open ? { above: limit.used, from, to: to! } : null, raise: raise ? { above: limit.used, from, to: limit.own } : null, blocked };
  });
}

/** A field's bounds in words. The first of a pair leaves its unit to the second. */
function boundTexts(limit: AllocationLimit, { above, from, to }: NonNullable<AllocationLimit["range"]>) {
  if (limit.kind !== "cost") return { above: String(above), used: limit.text(above), from: String(from), to: limit.text(to) };
  // Recorded usage is a sum, so it is shown without its float error, unless that reaches the maximum.
  const sum = withoutNoise(above), used = exactUsd(Math.abs(sum - above) <= NOISE_USD && sum < to ? sum : above);
  return { above: used, used, from: exactUsd(from ?? above), to: exactUsd(to) };
}

/** What a field accepts, as its helper. */
export function rangeText(limit: AllocationLimit): string {
  if (!limit.range) {
    if (!limit.raise) return "";
    const { used, from } = boundTexts(limit, { ...limit.raise, to: Infinity });
    return `${limit.raise.from !== null ? `At least ${from}` : `More than the ${used} already used`}. The campaign has no ${limit.noun} allowance left, so you confirm a higher campaign limit next.`;
  }
  const { used, from, to } = boundTexts(limit, limit.range);
  const beyond = limit.raise && (limit.raise.to === null || limit.raise.to > limit.range.to) ? " For more, you confirm a higher campaign limit next." : "";
  return (limit.range.from !== null
    ? `From ${from} to ${to}. It can't go lower while the Orchestrator's reservation is held.`
    : `More than the ${used} already used, up to ${to}.`) + beyond;
}

/** The change a form sends, or each field's error. Only a changed amount is sent. An amount only a higher
 * campaign limit allows is accepted where this person can increase it (`increaseLimits`). */
export function allocationRequest(limits: AllocationLimit[], draft: Partial<Record<AllocationKind, string>>, basis: CampaignAllocationBasis):
  { ok: true; request: SetCampaignRootAllocationRequest | null } | { ok: false; errors: Partial<Record<AllocationKind, string>> } {
  const errors: Partial<Record<AllocationKind, string>> = {};
  const amounts: Pick<SetCampaignRootAllocationRequest, "costUsd" | "toolCalls"> = {};
  for (const limit of limits) {
    const text = draft[limit.kind];
    const bounds = limit.raise ?? limit.range;
    if (!bounds || text === undefined || text === draftText(limit) && !spent(limit)) continue;
    const parsed = limit.kind === "cost" ? parseUsd(text) : parseCount(text, Number.POSITIVE_INFINITY, 1);
    const value = parsed.ok ? parsed.value : null;
    const { above, from, to } = bounds;
    if (value === null || value <= above || from !== null && value < from || to !== null && value > to) {
      const bound = boundTexts(limit, { ...bounds, to: to ?? Infinity });
      errors[limit.kind] = to === null ? from !== null ? `Enter at least ${bound.from}.` : `Enter more than ${bound.above}.`
        : (from !== null ? `Enter an amount from ${bound.from} to ${bound.to}.` : `Enter more than ${bound.above} and at most ${bound.to}.`) +
          (limit.raise && value !== null && value > to ? " That is the Orchestrator's own session limit, which a campaign allocation can't exceed." : "");
    } else if (value !== limit.assigned) {
      amounts[limit.kind === "cost" ? "costUsd" : "toolCalls"] = value;
    }
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, request: Object.keys(amounts).length ? { ...amounts, basis } : null };
}

function spent(limit: AllocationLimit): boolean {
  return limit.assigned === null || limit.used >= limit.assigned;
}

/** A field's opening text: the current allocation. */
export function draftText(limit: AllocationLimit): string {
  return limit.assigned === null ? "" : plainDecimal(limit.assigned);
}

/** One of the campaign's own limits, as an increase shows it. */
export interface CampaignLimit {
  kind: AllocationKind;
  label: string;
  current: number;
  /** What sessions other than the Orchestrator used and still reserve. */
  others: { used: number; reserved: number };
  /** The Orchestrator's part: what its allocation would be, or what it used and reserves now. */
  root: number;
  /** What the limit must cover, and whether it must also exceed that. */
  least: number;
  above: boolean;
  /** The total to propose: the current limit, or the least that covers everything. */
  proposed: number;
  text: (amount: number) => string;
}

/** Float error an increase may carry, a tenth of what the server tolerates. */
const COVER_NOISE_USD = 1e-10;

/** The least whole-cent total that covers `amount`. */
function coveringUsd(amount: number): number {
  return Math.ceil((amount - COVER_NOISE_USD) * 100) / 100;
}

/** The campaign's own limits for an increase. With `allocation`, the Orchestrator's new one (empty to
 * keep it), each limit must cover it too, so a stopped Orchestrator can restart with it. */
export function campaignLimits(session: AllocationSession, allocation?: { costUsd?: number; toolCalls?: number }): CampaignLimit[] {
  const budget = ownsRootAllocation(session) ? session.orchestratorCampaign!.budget! : undefined;
  if (!budget) return [];
  return ([
    { kind: "cost", key: "costUsd", label: "Campaign Cost Limit", text: readableUsd, cover: coveringUsd, noise: COVER_NOISE_USD },
    { kind: "tool_calls", key: "toolCalls", label: "Campaign Tool-Call Limit", text: toolCallsText, cover: (amount: number) => amount, noise: 0 },
  ] as const).flatMap(({ kind, key, label, text, cover, noise }) => {
    const current = budget.authority[key];
    if (current === undefined) return [];
    const used = budget.rootUsage![key], unspent = Math.max(0, (budget.rootAllocation?.[key] ?? 0) - used);
    const reserved = session.campaignAllocation!.reserved ? unspent : 0;
    const others = { used: Math.max(0, budget.actual[key] - used), reserved: Math.max(0, budget.outstanding[key] - reserved) };
    const root = allocation ? allocation[key] ?? used + unspent : used + reserved;
    const least = budget.actual[key] + budget.outstanding[key] - used - reserved + root;
    const above = budget.actual[key] >= least - noise;
    return [{ kind, label, current, others, root, least, above, text, proposed: least > current + noise ? cover(least) : current }];
  });
}

/** Whether this allocation fits only once the campaign's limits are higher. An amount it keeps counts
 * too: other sessions can have taken the capacity a stopped Orchestrator's settled allocation had. */
export function needsIncrease(session: AllocationSession, allocation: { costUsd?: number; toolCalls?: number }): boolean {
  return session.orchestratorCampaign?.budget?.state === "exhausted" ||
    campaignLimits(session, allocation).some((limit) => limit.proposed > limit.current);
}

/** The new totals an increase form holds: each field's amount, or its error. */
export function increaseTotals(limits: CampaignLimit[], draft: Partial<Record<AllocationKind, string>>):
  Partial<Record<AllocationKind, { ok: true; total: number } | { ok: false; error: string }>> {
  return Object.fromEntries(limits.map((limit) => {
    const text = draft[limit.kind] ?? "";
    const parsed = limit.kind === "cost" ? parseUsd(text) : parseCount(text, Number.POSITIVE_INFINITY, 1);
    const total = parsed.ok ? parsed.value : null;
    const exact = limit.kind === "cost" ? exactUsd : limit.text, noise = limit.kind === "cost" ? COVER_NOISE_USD : 0;
    const least = limit.kind === "cost" ? coveringUsd(limit.least) : limit.least;
    const error = total === null ? `Enter the campaign's new total, like ${limit.kind === "cost" ? plainDecimal(limit.proposed) : limit.proposed}.`
      : total < limit.current ? `Enter at least the current ${exact(limit.current)}. This form only increases limits.`
        : limit.above && total <= limit.least ? `Enter more than the ${limit.text(limit.least)} the campaign already used.`
          : total < limit.least - 2 * noise ? `Enter at least ${exact(least)} to cover what is used and reserved.` : null;
    return [limit.kind, error === null ? { ok: true, total: total! } : { ok: false, error }];
  }));
}

/** The increase to send: only the totals that rise. Null when none does. */
export function increaseRequest(limits: CampaignLimit[], totals: ReturnType<typeof increaseTotals>, allocation: { costUsd?: number; toolCalls?: number } | undefined,
  basis: IncreaseCampaignBudgetRequest["basis"]): IncreaseCampaignBudgetRequest | null {
  const amounts: Pick<IncreaseCampaignBudgetRequest, "costUsd" | "toolCalls"> = {};
  for (const limit of limits) {
    const entry = totals[limit.kind];
    if (entry?.ok && entry.total > limit.current) amounts[limit.kind === "cost" ? "costUsd" : "toolCalls"] = entry.total;
  }
  if (!Object.keys(amounts).length) return null;
  return { ...amounts, ...(allocation && Object.keys(allocation).length ? { rootAllocation: allocation } : {}), basis };
}

/** The state an increase is chosen from: the allocation's, and the campaign's own limits. */
export function increaseBasis(session: AllocationSession): IncreaseCampaignBudgetRequest["basis"] | null {
  const basis = allocationBasis(session), ceilingRevision = session.orchestratorCampaign?.budget?.ceilingRevision;
  return basis && ceilingRevision !== undefined ? { ...basis, ceilingRevision } : null;
}

/** The state a change is chosen from. The server refuses the change once any of it has moved. */
export function allocationBasis(session: AllocationSession): CampaignAllocationBasis | null {
  const budget = session.orchestratorCampaign?.budget;
  if (!session.campaignAllocation || !budget) return null;
  return { generation: session.campaignAllocation.generation, revision: session.campaignAllocation.revision,
    policyRevision: session.orchestratorCampaign!.policyRevision };
}
