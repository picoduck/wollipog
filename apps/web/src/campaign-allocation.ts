import type { CampaignAllocationBasis, SessionView, SetCampaignRootAllocationRequest } from "@wollipog/protocol";
import { formatUsd, parseCount, parseUsd, plainDecimal } from "./guardrail-values.js";

/**
 * What a campaign allowance gives one session, and what its owner may change (docs/campaign-limits.md).
 *
 * An allocation is cumulative: it is compared with everything the session ever used, so a restart
 * never resets it. Only the Orchestrator's own can be changed by a person, and only with allowance no
 * session has reserved. The server checks every bound again; these only keep the form from offering a
 * change it would refuse.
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

/** An amount to type: cents, or every digit where it isn't whole cents. */
const exactUsd = (amount: number) => amount === Number(amount.toFixed(2)) ? formatUsd(amount) : `$${plainDecimal(amount)}`;

/** An amount to read, without float error. */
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

/** The limits the allowance governs, cost first. An independent one stays an ordinary session limit. */
export function allocationLimits(session: AllocationSession): AllocationLimit[] {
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
    const blocked = !budget || limit.source !== "allocated" || open ? null
      : budget.state !== "active" ? null
        : limit.own !== null && limit.maximum !== null && limit.maximum >= limit.own
          ? `The ${limit.noun} allocation can't go above the Orchestrator's own session limit of ${limit.text(limit.own)}.`
          : `The campaign has no unreserved ${limit.noun} allowance left. It returns when a worker's unused reservation settles.`;
    return { kind: limit.kind, label: limit.label, noun: limit.noun, assigned: limit.assigned, used: limit.used, text: limit.text,
      range: open ? { above: limit.used, from, to: to! } : null, blocked };
  });
}

/** The first amount of a pair, whose unit the second one names. */
function amountText(limit: AllocationLimit, amount: number): string {
  return limit.kind === "cost" ? limit.text(amount) : String(amount);
}

/** The most a field accepts, in digits that are themselves accepted. */
function mostText(limit: AllocationLimit, to: number): string {
  return limit.kind === "cost" ? exactUsd(to) : limit.text(to);
}

/** What a field accepts, as its helper. */
export function rangeText(limit: AllocationLimit): string {
  const { range, text } = limit;
  if (!range) return "";
  return range.from !== null
    ? `From ${amountText(limit, range.from)} to ${mostText(limit, range.to)}. It can't go lower while the Orchestrator's reservation is held.`
    : `More than the ${text(range.above)} already used, up to ${mostText(limit, range.to)}.`;
}

/** The change a form sends, or each field's error. Only a changed amount is sent. */
export function allocationRequest(limits: AllocationLimit[], draft: Partial<Record<AllocationKind, string>>, basis: CampaignAllocationBasis):
  { ok: true; request: SetCampaignRootAllocationRequest | null } | { ok: false; errors: Partial<Record<AllocationKind, string>> } {
  const errors: Partial<Record<AllocationKind, string>> = {};
  const amounts: Pick<SetCampaignRootAllocationRequest, "costUsd" | "toolCalls"> = {};
  for (const limit of limits) {
    const text = draft[limit.kind];
    if (!limit.range || text === undefined || text === draftText(limit) && !spent(limit)) continue;
    const parsed = limit.kind === "cost" ? parseUsd(text) : parseCount(text, Number.POSITIVE_INFINITY, 1);
    const value = parsed.ok ? parsed.value : null;
    const { above, from, to } = limit.range;
    if (value === null || value <= above || from !== null && value < from || value > to) {
      errors[limit.kind] = from !== null
        ? `Enter an amount from ${amountText(limit, from)} to ${mostText(limit, to)}.`
        : `Enter more than ${amountText(limit, above)} and at most ${mostText(limit, to)}.`;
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
  return limit.assigned === null ? "" : plainDecimal(limit.kind === "cost" ? withoutNoise(limit.assigned) : limit.assigned);
}

/** The state a change is chosen from. The server refuses the change once any of it has moved. */
export function allocationBasis(session: AllocationSession): CampaignAllocationBasis | null {
  const budget = session.orchestratorCampaign?.budget;
  if (!session.campaignAllocation || !budget) return null;
  return { generation: session.campaignAllocation.generation, revision: session.campaignAllocation.revision,
    policyRevision: session.orchestratorCampaign!.policyRevision };
}
