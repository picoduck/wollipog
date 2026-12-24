import React, { useContext, useEffect, useId, useRef, useState } from "react";
import type { IncreaseCampaignBudgetRequest, SessionView, SetCampaignRootAllocationRequest } from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { allocationBasis, allocationLimits, allocationRequest, allocationUsage, campaignLimits, draftText, increaseBasis, increaseRefusal, increaseRequest,
  increaseTotals, needsIncrease, ownsRootAllocation, rangeText, restartOfThisRun, toolCallsText,
  type AllocationKind, type AllocationLimit, type AllocationSession } from "../campaign-allocation.js";
import { formatRecordedTimestamp } from "../format.js";
import { formatUsd, plainDecimal } from "../guardrail-values.js";
import { ViewerIdentityContext } from "../resolver-identity.js";
import { sessionCommandRefusal } from "../session-command-permissions.js";
import { FieldError } from "./FieldError.js";
import { Notice } from "./Notice.js";
import { BusyButton } from "./ui/BusyButton.js";

const TERMINAL: ReadonlySet<SessionView["status"] | undefined> = new Set(["completed", "failed", "stopped"]);

/** What the server says about a session's allocation and what its reader may do. Other members' usage
 * and reservations, and the reader's access, change without touching the session's own `updatedAt`. */
const stateOf = (session: AllocationSession) =>
  JSON.stringify([session.updatedAt, session.status, session.campaignAllocation, session.orchestratorCampaign?.budget, session.commandPermissions]);

const join = (parts: Array<string | null>) => parts.filter((part): part is string => part !== null).join(", ");

function Stamp({ at }: { at: number }) {
  const stamp = formatRecordedTimestamp(at);
  return <time dateTime={stamp?.dateTime} title={stamp?.title}>{stamp?.label}</time>;
}

type Amounts = { costUsd?: number; toolCalls?: number };

/** A labelled amount with its helper, or its error in the helper's place. */
function AmountField({ id, label, kind, value, error, helper, busy, inputRef, onChange }: {
  id: string; label: string; kind: AllocationKind; value: string; error: string | undefined; helper: string; busy: boolean;
  inputRef: (element: HTMLInputElement | null) => void; onChange: (next: string) => void;
}) {
  return <div className="field">
    <div className="field-head"><label htmlFor={id}>{label}</label></div>
    <input id={id} type="text" inputMode={kind === "cost" ? "decimal" : "numeric"} autoComplete="off" spellCheck={false}
      ref={inputRef} value={value} readOnly={busy} aria-invalid={error ? true : undefined} aria-describedby={`${id}-help`}
      onChange={(event) => onChange(event.target.value)} />
    {error ? <FieldError id={`${id}-help`}>{error}</FieldError> : <p className="field-helper" id={`${id}-help`}>{helper}</p>}
  </div>;
}

/** The owner's explicit confirmation of higher campaign-wide limits: each current and new total, what
 * it covers, and what it leaves. With `allocation`, the Orchestrator's own is saved in the same step. */
function IncreaseForm({ session, allocation, increase, onCancel, cancelLabel, onStale }: {
  session: AllocationSession;
  allocation?: Amounts;
  /** Sends the increase and shows its result; it rejects with the server's refusal. */
  increase: (request: IncreaseCampaignBudgetRequest) => Promise<void>;
  onCancel: () => void;
  cancelLabel: string;
  onStale: (message: string) => void;
}) {
  const idBase = useId();
  const limits = campaignLimits(session, allocation);
  // The increase applies to the limits the person confirmed it from, not to ones that arrived since.
  const [basis] = useState(() => increaseBasis(session)!);
  const [draft, setDraft] = useState<Partial<Record<AllocationKind, string>>>(() =>
    Object.fromEntries(limits.map((limit) => [limit.kind, plainDecimal(limit.proposed)])));
  const [errors, setErrors] = useState<Partial<Record<AllocationKind, string>>>({});
  const [busy, setBusy] = useState(false);
  const inputs = useRef<Partial<Record<AllocationKind, HTMLInputElement | null>>>({});
  useEffect(() => { (inputs.current[limits.find((limit) => limit.proposed > limit.current)?.kind ?? limits[0]!.kind])?.focus(); }, []);
  const totals = increaseTotals(limits, draft);
  const granted = allocation && allocationText(limits.flatMap((limit) =>
    allocation[limit.kind === "cost" ? "costUsd" : "toolCalls"] === undefined ? [] : [limit.text(allocation[limit.kind === "cost" ? "costUsd" : "toolCalls"]!)]));

  const save = async () => {
    if (busy) return;
    const wrong = limits.filter((limit) => !totals[limit.kind]!.ok);
    const request = wrong.length ? null : increaseRequest(limits, totals, allocation, basis);
    if (!request) {
      setErrors(wrong.length ? Object.fromEntries(wrong.map((limit) => [limit.kind, (totals[limit.kind] as { error: string }).error]))
        : { [limits[0]!.kind]: "Enter a higher total for at least one limit." });
      inputs.current[(wrong[0] ?? limits[0]!).kind]?.focus();
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await increase(request);
    } catch (cause) {
      setBusy(false);
      onStale(cause instanceof Error && cause.message ? cause.message : "The server did not accept the increase.");
    }
  };

  const left = limits.map((limit) => {
    const total = totals[limit.kind]!;
    return total.ok ? { limit, amount: Math.max(0, total.total - limit.least) } : null;
  });
  const none = left.some((entry) => entry && (entry.limit.kind === "cost" ? entry.amount < 0.01 : entry.amount < 1));
  return <form className="form" noValidate aria-labelledby={`${idBase}-title`} onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <h4 className="field-label" id={`${idBase}-title`}>Increase Campaign Limits</h4>
    <p className="field-helper">{granted ? `Giving the Orchestrator ${granted} needs higher limits for the whole campaign. ` : ""}
      Confirm the campaign's new totals. They include everything its sessions have used and reserved.</p>
    {limits.map((limit) => {
      const orchestrator = `${limit.text(limit.root)} ${allocation ? "for" : "used or reserved by"} the Orchestrator`;
      return <AmountField key={limit.kind} id={`${idBase}-${limit.kind}`} label={`New ${limit.label}`} kind={limit.kind} value={draft[limit.kind] ?? ""}
        error={errors[limit.kind]} busy={busy} inputRef={(element) => { inputs.current[limit.kind] = element; }}
        helper={`Now ${limit.text(limit.current)}. It must cover ${orchestrator}, and ${limit.text(limit.others.used)} used and ${limit.text(limit.others.reserved)} reserved by other sessions.`}
        onChange={(next) => {
          setDraft((current) => ({ ...current, [limit.kind]: next }));
          setErrors({});
        }} />;
    })}
    <dl className="facts">
      {limits.map((limit) => {
        const total = totals[limit.kind]!;
        return <div key={limit.kind}><dt>{limit.label}</dt><dd>{!total.ok ? limit.text(limit.current)
          : total.total === limit.current ? `${limit.text(limit.current)}, unchanged` : `${limit.text(limit.current)} to ${limit.text(total.total)}`}</dd></div>;
      })}
      <div><dt>Left Unallocated</dt><dd>{join(left.map((entry) => entry && entry.limit.text(entry.amount))) || "Enter the new totals"}
        {none && <span className="campaign-status-meta">Enter higher totals to leave room for new workers and reviews.</span>}</dd></div>
    </dl>
    <p className="field-helper">This authorizes this campaign to spend more. It changes no other limit or schedule, and starts nothing.</p>
    <div>
      <BusyButton className="btn sm primary" type="submit" busy={busy} progress="Increasing the campaign's limits…">Increase Campaign Limits</BusyButton>{" "}
      <button className="btn ghost sm" type="button" disabled={busy} onClick={onCancel}>{cancelLabel}</button>
    </div>
  </form>;
}

const allocationText = (parts: string[]) => parts.length ? parts.join(" and ") : null;

function AllocationForm({ session, limits, change, increase, onCancel, onStale }: {
  session: AllocationSession;
  limits: AllocationLimit[];
  /** Sends the change and shows its result; it rejects with the server's refusal. */
  change: (request: SetCampaignRootAllocationRequest) => Promise<void>;
  increase: (request: IncreaseCampaignBudgetRequest) => Promise<void>;
  onCancel: () => void;
  /** The server refused the change; the amounts shown may have moved. */
  onStale: (message: string) => void;
}) {
  const idBase = useId();
  // The change applies to the amounts the person chose from, not to ones that arrived since.
  const [basis] = useState(() => allocationBasis(session)!);
  const editable = limits.filter((limit) => limit.range || limit.raise);
  const [draft, setDraft] = useState<Partial<Record<AllocationKind, string>>>(() =>
    Object.fromEntries(editable.map((limit) => [limit.kind, draftText(limit)])));
  const [errors, setErrors] = useState<Partial<Record<AllocationKind, string>>>({});
  const [busy, setBusy] = useState(false);
  /** The allocation that needs higher campaign limits, while the owner confirms them. */
  const [beyond, setBeyond] = useState<Amounts | null>(null);
  const inputs = useRef<Partial<Record<AllocationKind, HTMLInputElement | null>>>({});
  useEffect(() => { if (!beyond) inputs.current[editable[0]!.kind]?.focus(); }, [beyond]);

  const save = async () => {
    if (busy) return;
    const result = allocationRequest(limits, draft, basis);
    if (!result.ok) {
      setErrors(result.errors);
      const first = editable.find((limit) => result.errors[limit.kind]);
      if (first) inputs.current[first.kind]?.focus();
      return;
    }
    setErrors({});
    const { basis: _basis, ...amounts } = result.request ?? { basis };
    if (editable.some((limit) => limit.raise) && needsIncrease(session, amounts)) { setBeyond(amounts); return; }
    if (!result.request) { onCancel(); return; }
    setBusy(true);
    try {
      await change(result.request);
    } catch (cause) {
      setBusy(false);
      onStale(cause instanceof Error && cause.message ? cause.message : "The server did not accept the allocation.");
    }
  };

  if (beyond) {
    return <IncreaseForm session={session} allocation={beyond} increase={increase} onStale={onStale} cancelLabel="Back" onCancel={() => setBeyond(null)} />;
  }
  return <form className="form" noValidate onSubmit={(event) => { event.preventDefault(); void save(); }}>
    {editable.map((limit) => <AmountField key={limit.kind} id={`${idBase}-${limit.kind}`} label={limit.label} kind={limit.kind} value={draft[limit.kind] ?? ""}
      error={errors[limit.kind]} helper={rangeText(limit)} busy={busy} inputRef={(element) => { inputs.current[limit.kind] = element; }}
      onChange={(next) => {
        setDraft((current) => ({ ...current, [limit.kind]: next }));
        if (errors[limit.kind]) setErrors((current) => ({ ...current, [limit.kind]: undefined }));
      }} />)}
    <p className="field-helper">Saving moves allowance no session has reserved. It never clears recorded usage, and the campaign's own limits
      change only if you confirm new ones.</p>
    <div>
      <BusyButton className="btn sm primary" type="submit" busy={busy} progress="Saving the allocation…">Save Allocation</BusyButton>{" "}
      <button className="btn ghost sm" type="button" disabled={busy} onClick={onCancel}>Cancel</button>
    </div>
  </form>;
}

/**
 * A session's campaign allocation: what it was assigned, used and still reserves, and for the
 * Orchestrator, what the campaign has left. The campaign's owner can change the Orchestrator's
 * allocation here, running or stopped, and then restart it, which is the way back for one that used up
 * its share: once stopped it can't ask for more itself. Where the campaign has too little left, the
 * same steps let them confirm higher limits for the whole campaign. Guardrails and Campaign Status
 * both show it.
 */
export function CampaignAllocation({ session: rendered, onChanged }: {
  session: AllocationSession;
  /** The session as the server returned it after a change or restart. */
  onChanged?: (session: SessionView) => void;
}) {
  const api = useApi();
  const viewer = useContext(ViewerIdentityContext);
  const [answered, setAnswered] = useState<{ session: SessionView; asked: number } | null>(null);
  const [editing, setEditing] = useState<"allocation" | "limits" | null>(null);
  const [saved, setSaved] = useState<{ pending: boolean; increased: boolean } | null>(null);
  const [failure, setFailure] = useState<{ title: string; message: string } | null>(null);
  const [restarting, setRestarting] = useState(false);
  const outcome = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (saved) outcome.current?.focus(); }, [saved]);

  // The server's own answer until the live session catches up with it: either is newer by its
  // `updatedAt`, and at the same one the answer holds only if no live change has arrived since it was
  // asked for. Changes are counted, not compared, so an old answer can't return with an old amount.
  const live = useRef({ state: "", changes: 0 });
  const state = stateOf(rendered);
  if (live.current.state !== state) live.current = { state, changes: live.current.changes + 1 };
  const ahead = answered ? (answered.session.updatedAt ?? 0) - (rendered.updatedAt ?? 0) : -1;
  const latest = answered?.asked === live.current.changes;
  const requests = useRef(0);
  /** Called as a request is sent; shows its answer unless another has been sent since. */
  const ask = () => {
    const asked = live.current.changes, request = ++requests.current;
    return (next: SessionView) => { if (request === requests.current) setAnswered({ session: next, asked }); };
  };
  const session: AllocationSession = answered && (ahead > 0 || ahead === 0 && latest)
    // A mutation's answer does not say what its reader may do (#1843).
    ? { ...answered.session, commandPermissions: latest && answered.session.commandPermissions || rendered.commandPermissions } : rendered;
  const allocation = session.campaignAllocation;
  if (!allocation) return null;
  const root = allocation.rootSessionId === session.id;
  const budget = ownsRootAllocation(session) ? session.orchestratorCampaign!.budget! : undefined;
  const refusal = sessionCommandRefusal(session, "changeCampaignAllocation");
  const notIncreased = increaseRefusal(session, viewer?.userId ?? null);
  const canIncrease = notIncreased === null && refusal === null;
  const limits = allocationLimits(session, canIncrease);
  if (!limits.length) return null;
  const cost = limits.find((limit) => limit.kind === "cost"), tools = limits.find((limit) => limit.kind === "tool_calls");
  const restartRefusal = sessionCommandRefusal(session, "restart");
  const stopped = TERMINAL.has(session.status);
  const exhausted = limits.filter((limit) => allocation.exhausted.includes(limit.kind));
  const campaignUsedUp = budget?.state === "exhausted";
  const canChange = Boolean(budget) && refusal === null && limits.some((limit) => limit.range || limit.raise);
  const recoverable = exhausted.length > 0 && exhausted.every((limit) => limit.range || limit.raise);
  const both = (read: (limit: AllocationLimit) => number | null) => join([cost, tools].map((limit) => {
    const amount = limit ? read(limit) : null;
    return limit && amount !== null ? limit.text(amount) : null;
  })) || "None";
  const available = budget && (join([budget.remaining.costUsd === null ? null : formatUsd(budget.remaining.costUsd),
    budget.remaining.toolCalls === null ? null : toolCallsText(budget.remaining.toolCalls)]) || "No Limit");
  const ceiling = budget && (join([budget.authority.costUsd === undefined ? null : formatUsd(budget.authority.costUsd),
    budget.authority.toolCalls === undefined ? null : toolCallsText(budget.authority.toolCalls)]) || "No Limit");
  const own = budget?.sessionLimits && join([budget.sessionLimits.costBudgetUsd === null ? null : formatUsd(budget.sessionLimits.costBudgetUsd),
    budget.sessionLimits.maxToolCalls === null ? null : toolCallsText(budget.sessionLimits.maxToolCalls)]);
  const last = budget?.rootReallocations?.[0];
  const raised = budget?.ceilingIncreases?.[0];
  const amountChanges = (change: { from: { costUsd: number | null; toolCalls: number | null }; to: { costUsd: number | null; toolCalls: number | null } }) =>
    join([change.from.costUsd !== change.to.costUsd ? `${change.from.costUsd === null ? "None" : formatUsd(change.from.costUsd)} to ${change.to.costUsd === null ? "none" : formatUsd(change.to.costUsd)}` : null,
      change.from.toolCalls !== change.to.toolCalls ? `${change.from.toolCalls ?? "no"} to ${change.to.toolCalls === null ? "no tool calls" : toolCallsText(change.to.toolCalls)}` : null]);

  const refresh = async (title: string, message: string) => {
    setFailure({ title, message });
    // What the refusal was about may have changed: show it from the server before another try.
    const show = ask();
    try { show((await api.session(session.id)).session); } catch { /* The refusal is already shown. */ }
  };
  const restart = async () => {
    if (restarting) return;
    setRestarting(true); setFailure(null);
    const show = ask();
    try {
      const next = await api.restart(session.id, restartOfThisRun(session as SessionView));
      setSaved(null); show(next); onChanged?.(next);
    } catch (cause) {
      await refresh("Couldn't Restart the Session", cause instanceof Error && cause.message ? cause.message : "The server did not restart it.");
    } finally {
      setRestarting(false);
    }
  };

  const change = async (request: SetCampaignRootAllocationRequest) => {
    const show = ask();
    const next = await api.setCampaignRootAllocation(session.id, request);
    setEditing(null); setFailure(null); show(next); setSaved({ pending: next.allocationDelivery === "pending", increased: false });
    onChanged?.(next);
  };
  const increase = async (request: IncreaseCampaignBudgetRequest) => {
    const show = ask();
    const next = await api.increaseCampaignBudget(session.id, request);
    setEditing(null); setFailure(null); show(next); setSaved({ pending: next.allocationDelivery === "pending", increased: true });
    onChanged?.(next);
  };
  const open = (form: "allocation" | "limits") => { setSaved(null); setFailure(null); setEditing(form); };
  const close = () => { setEditing(null); setFailure(null); };
  /** Shown again from the current amounts once the ones a form was opened from no longer hold. */
  const formKey = JSON.stringify([allocationBasis(session), budget?.ceilingRevision]);

  return <>
    {campaignUsedUp && !editing && <Notice tone="warning" title="Campaign Limits Used Up">
      {budget.reason ?? "The campaign used all of its allowance."} None of its sessions can continue.{" "}
      {canIncrease ? "Increase the campaign's limits, then restart the Orchestrator." : refusal ?? notIncreased}
    </Notice>}
    {exhausted.length > 0 && !editing && !campaignUsedUp && <Notice tone="warning" title="Campaign Allocation Used Up">
      {root ? "The Orchestrator" : "This session"} used its whole {exhausted.map((limit) => limit.noun).join(" and ")} allocation, so it can't
      continue.{" "}
      {!root ? "Its Orchestrator can raise it."
        : budget && budget.state !== "active" ? budget.reason ?? "The campaign's allowance is unavailable."
          : canChange && recoverable ? stopped ? "Raise it, then restart the session." : "Raise it to continue."
            : refusal ?? [...exhausted.map((limit) => limit.blocked), notIncreased].filter(Boolean).join(" ")}
    </Notice>}
    <dl className="facts">
      <div><dt>Assigned</dt><dd>{both((limit) => limit.assigned)}<span className="campaign-status-meta">
        The most this session may use in total, across restarts.</span></dd></div>
      <div><dt>Used</dt><dd>{both((limit) => limit.used)}{allocationUsage(session).includesEstimate && cost &&
        <span className="campaign-status-meta">Includes an estimate for usage not yet settled.</span>}</dd></div>
      <div><dt>Reserved</dt><dd>{allocation.reserved ? both((limit) => Math.max(0, (limit.assigned ?? limit.used) - limit.used)) : "None"}
        {!allocation.reserved && <span className="campaign-status-meta">A stopped session reserves its unused part again when it restarts.</span>}</dd></div>
      {available && <div><dt>Unallocated</dt><dd>{available}<span className="campaign-status-meta">
        Campaign allowance no session has used or reserved.</span></dd></div>}
      {ceiling && <div><dt>Campaign Limit</dt><dd>{ceiling}{raised && <span className="campaign-status-meta">
        Increased from {amountChanges(raised)} by {raised.increasedByName ?? raised.increasedByUserId}, <Stamp at={raised.increasedAt} /></span>}</dd></div>}
      {own && <div><dt>Session Limit</dt><dd>{own}<span className="campaign-status-meta">
        Set on this session itself. Its allocation can't go above it.</span></dd></div>}
      {last && <div><dt>Last Changed</dt><dd>{amountChanges(last)}
        <span className="campaign-status-meta">By {last.changedByName ?? last.changedByUserId}, <Stamp at={last.changedAt} /></span></dd></div>}
    </dl>
    {!root && !exhausted.length && <p className="section-note">Its Orchestrator sets this session's allocation.</p>}
    {budget && !exhausted.length && limits.filter((limit) => limit.blocked).map((limit) =>
      <p className="section-note" key={limit.kind}>{limit.blocked}</p>)}
    {failure && <Notice tone="danger" role="alert" title={failure.title}>{failure.message}</Notice>}
    {saved && <Notice tone="success" role="status" title={saved.increased ? "Campaign Limits Increased" : "Allocation Changed"}>
      {saved.pending ? "It reaches the session when its machine reconnects."
        : !stopped ? "The running session uses it now."
          : session.archived ? "Unarchive the session to restart it."
            : exhausted.length ? saved.increased ? "The Orchestrator's own allocation is still used up. Change it to continue." : "The session still can't continue."
              : restartRefusal ?? "Restart the session to continue its work."}
    </Notice>}
    {editing === "limits" && canIncrease
      ? <IncreaseForm key={formKey} session={session} increase={increase} cancelLabel="Cancel" onCancel={close}
          onStale={(message) => void refresh("Couldn't Increase the Campaign Limits", message)} />
      : editing === "allocation" && canChange
        ? <AllocationForm key={formKey} session={session} limits={limits} change={change} increase={increase} onCancel={close}
            onStale={(message) => void refresh("Couldn't Change the Allocation", message)} />
        : (canChange || canIncrease || saved) && <div>
            {saved && stopped && !session.archived && !exhausted.length && !campaignUsedUp && restartRefusal === null && <>
              <BusyButton ref={outcome} className="btn sm primary" busy={restarting} progress="Restarting the session…" onClick={() => void restart()}>Restart Session</BusyButton>{" "}
            </>}
            {canChange && <><button className="btn sm" type="button" disabled={restarting} onClick={() => open("allocation")}>Change Allocation</button>{" "}</>}
            {canIncrease && <button className="btn sm" type="button" disabled={restarting} onClick={() => open("limits")}>Increase Campaign Limits</button>}
          </div>}
  </>;
}
