import React, { useEffect, useId, useRef, useState } from "react";
import type { SessionView, SetCampaignRootAllocationRequest } from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { allocationBasis, allocationLimits, allocationRequest, allocationUsage, draftText, ownsRootAllocation, rangeText, restartOfThisRun, toolCallsText,
  type AllocationKind, type AllocationLimit, type AllocationSession } from "../campaign-allocation.js";
import { formatRecordedTimestamp } from "../format.js";
import { formatUsd } from "../guardrail-values.js";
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

function AllocationForm({ session, limits, change, onCancel, onStale }: {
  session: AllocationSession;
  limits: AllocationLimit[];
  /** Sends the change and shows its result; it rejects with the server's refusal. */
  change: (request: SetCampaignRootAllocationRequest) => Promise<void>;
  onCancel: () => void;
  /** The server refused the change; the amounts shown may have moved. */
  onStale: (message: string) => void;
}) {
  const idBase = useId();
  // The change applies to the amounts the person chose from, not to ones that arrived since.
  const [basis] = useState(() => allocationBasis(session)!);
  const [draft, setDraft] = useState<Partial<Record<AllocationKind, string>>>(() =>
    Object.fromEntries(limits.filter((limit) => limit.range).map((limit) => [limit.kind, draftText(limit)])));
  const [errors, setErrors] = useState<Partial<Record<AllocationKind, string>>>({});
  const [busy, setBusy] = useState(false);
  const inputs = useRef<Partial<Record<AllocationKind, HTMLInputElement | null>>>({});
  const editable = limits.filter((limit) => limit.range);
  useEffect(() => { inputs.current[editable[0]!.kind]?.focus(); }, []);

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
    if (!result.request) { onCancel(); return; }
    setBusy(true);
    try {
      await change(result.request);
    } catch (cause) {
      setBusy(false);
      onStale(cause instanceof Error && cause.message ? cause.message : "The server did not accept the allocation.");
    }
  };

  return <form className="form" noValidate onSubmit={(event) => { event.preventDefault(); void save(); }}>
    {editable.map((limit) => {
      const error = errors[limit.kind];
      const inputId = `${idBase}-${limit.kind}`;
      return <div className="field" key={limit.kind}>
        <div className="field-head"><label htmlFor={inputId}>{limit.label}</label></div>
        <input id={inputId} type="text" inputMode={limit.kind === "cost" ? "decimal" : "numeric"} autoComplete="off" spellCheck={false}
          ref={(element) => { inputs.current[limit.kind] = element; }} value={draft[limit.kind] ?? ""} readOnly={busy}
          aria-invalid={error ? true : undefined} aria-describedby={`${inputId}-help`}
          onChange={(event) => {
            const next = event.target.value;
            setDraft((current) => ({ ...current, [limit.kind]: next }));
            if (error) setErrors((current) => ({ ...current, [limit.kind]: undefined }));
          }} />
        {error ? <FieldError id={`${inputId}-help`}>{error}</FieldError>
          : <p className="field-helper" id={`${inputId}-help`}>{rangeText(limit)}</p>}
      </div>;
    })}
    <p className="field-helper">This moves allowance no session has reserved. It never raises the campaign's limits or clears recorded usage.</p>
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
 * its share: once stopped it can't ask for more itself. Guardrails and Campaign Status both show it.
 */
export function CampaignAllocation({ session: rendered, onChanged }: {
  session: AllocationSession;
  /** The session as the server returned it after a change or restart. */
  onChanged?: (session: SessionView) => void;
}) {
  const api = useApi();
  const [answered, setAnswered] = useState<{ session: SessionView; asked: number } | null>(null);
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<{ pending: boolean } | null>(null);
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
  const limits = allocationLimits(session);
  if (!limits.length) return null;
  const cost = limits.find((limit) => limit.kind === "cost"), tools = limits.find((limit) => limit.kind === "tool_calls");
  const refusal = sessionCommandRefusal(session, "changeCampaignAllocation");
  const restartRefusal = sessionCommandRefusal(session, "restart");
  const stopped = TERMINAL.has(session.status);
  const exhausted = limits.filter((limit) => allocation.exhausted.includes(limit.kind));
  const canChange = Boolean(budget) && refusal === null && limits.some((limit) => limit.range);
  const recoverable = exhausted.length > 0 && exhausted.every((limit) => limit.range);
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
  const stamp = last ? formatRecordedTimestamp(last.changedAt) : null;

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
    setEditing(false); setFailure(null); show(next); setSaved({ pending: next.allocationDelivery === "pending" });
    onChanged?.(next);
  };

  return <>
    {exhausted.length > 0 && !editing && <Notice tone="warning" title="Campaign Allocation Used Up">
      {root ? "The Orchestrator" : "This session"} used its whole {exhausted.map((limit) => limit.noun).join(" and ")} allocation, so it can't
      continue.{" "}
      {!root ? "Its Orchestrator can raise it."
        : budget && budget.state !== "active" ? budget.reason ?? "The campaign's allowance is unavailable."
          : canChange && recoverable ? stopped ? "Raise it, then restart the session." : "Raise it to continue."
            : refusal ?? exhausted.map((limit) => limit.blocked).filter(Boolean).join(" ")}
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
      {ceiling && <div><dt>Campaign Limit</dt><dd>{ceiling}</dd></div>}
      {own && <div><dt>Session Limit</dt><dd>{own}<span className="campaign-status-meta">
        Set on this session itself. Its allocation can't go above it.</span></dd></div>}
      {last && <div><dt>Last Changed</dt><dd>{join([last.from.costUsd !== last.to.costUsd ? `${last.from.costUsd === null ? "None" : formatUsd(last.from.costUsd)} to ${last.to.costUsd === null ? "none" : formatUsd(last.to.costUsd)}` : null,
        last.from.toolCalls !== last.to.toolCalls ? `${last.from.toolCalls ?? "no"} to ${last.to.toolCalls === null ? "no tool calls" : toolCallsText(last.to.toolCalls)}` : null])}
        <span className="campaign-status-meta">By {last.changedByName ?? last.changedByUserId}, <time dateTime={stamp?.dateTime} title={stamp?.title}>{stamp?.label}</time></span></dd></div>}
    </dl>
    {!root && !exhausted.length && <p className="section-note">Its Orchestrator sets this session's allocation.</p>}
    {budget && !exhausted.length && limits.filter((limit) => limit.blocked).map((limit) =>
      <p className="section-note" key={limit.kind}>{limit.blocked}</p>)}
    {failure && <Notice tone="danger" role="alert" title={failure.title}>{failure.message}</Notice>}
    {saved && <Notice tone="success" role="status" title="Allocation Changed">
      {saved.pending ? "It reaches the session when its machine reconnects."
        : !stopped ? "The running session uses it now."
          : session.archived ? "Unarchive the session to restart it."
            : exhausted.length ? "The session still can't continue."
              : restartRefusal ?? "Restart the session to continue its work."}
    </Notice>}
    {editing && canChange
      ? <AllocationForm key={JSON.stringify(allocationBasis(session))} session={session} limits={limits} change={change} onCancel={() => { setEditing(false); setFailure(null); }}
          onStale={(message) => void refresh("Couldn't Change the Allocation", message)} />
      : (canChange || saved) && <div>
          {saved && stopped && !session.archived && !exhausted.length && restartRefusal === null && <>
            <BusyButton ref={outcome} className="btn sm primary" busy={restarting} progress="Restarting the session…" onClick={() => void restart()}>Restart Session</BusyButton>{" "}
          </>}
          {canChange && <button className="btn sm" type="button" disabled={restarting}
            onClick={() => { setSaved(null); setFailure(null); setEditing(true); }}>Change Allocation</button>}
        </div>}
  </>;
}
