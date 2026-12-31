import React, { useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent } from "react";
import {
  SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS,
  subscriptionUsageSourceNeedsRefresh,
  type SubscriptionUsageBucket,
  type SubscriptionUsageResponse,
  type SubscriptionUsageSourceView,
  type SubscriptionUsageSpendControl,
} from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { useAccountEmailPrivacy } from "../account-email-privacy.js";
import { subscriptionResetLabel } from "../account-unavailable-reasons.js";
import { viewPath } from "../navigation.js";
import { isPersonalIdentifier, redactPersonalIdentifiers } from "../personal-identifiers.js";
import { statusMeta, type StatusMeta } from "../status-meta.js";
import {
  subscriptionAccountGroups,
  type SubscriptionAccountGroup,
  type SubscriptionAccountRefreshTarget,
} from "../subscription-account-groups.js";
import { subscriptionPlanLabel } from "../usage-view-model.js";
import { startVisiblePolling } from "../visible-polling.js";
import { usageLeftPercent, usageMeterClass, usageWindowAttention, usageWindowAttentionDetail } from "./AccountChoice.js";
import { AgentIcon } from "./AgentIcon.js";
import { Spinner } from "./common.js";
import { useOnReconnect } from "./State.js";
import { useFeedback } from "./FeedbackProvider.js";
import { AccountIcon, ChevronRightIcon, ComputerIcon, RefreshIcon } from "./Icons.js";
import { PersonalIdentifierRevealButton, PersonalIdentifierText, usePersonalIdentifierReveal } from "./PersonalIdentifier.js";
import { State } from "./State.js";
import { StatusBadge } from "./StatusBadge.js";
import { BusyButton } from "./ui/BusyButton.js";

/** What Refresh All refreshes, as the in-flight key; an account's key is its group's. */
const ALL = "*";
/** How often a visible Subscriptions view checks locally whether a source went stale or passed its reset. */
export const SUBSCRIPTION_USAGE_VISIBLE_CHECK_MS = 60_000;
/** Minimum gap between automatic stale-only refresh calls for the same stale sources (matches runner backoff). */
export const SUBSCRIPTION_USAGE_AUTO_CLIENT_COOLDOWN_MS = SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS;

export type SubscriptionRefreshTarget = SubscriptionAccountRefreshTarget;

export interface SubscriptionRefreshAccount {
  key: string;
  targets: readonly SubscriptionRefreshTarget[];
}

/**
 * Asks each machine on one subscription for its usage. The answer generated last holds every
 * machine's stored readings, and a machine that could not be reached counts as a failed refresh, so
 * the rest still show. Only when none answered does the refresh itself fail.
 */
async function refreshEveryMachine(
  targets: readonly SubscriptionRefreshTarget[],
  request: (target: SubscriptionRefreshTarget) => Promise<SubscriptionUsageResponse>,
): Promise<SubscriptionUsageResponse> {
  const results = await Promise.allSettled(targets.map((target) => request(target)));
  const answers = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  const latest = answers.reduce<SubscriptionUsageResponse | null>((newest, answer) =>
    !newest || answer.generatedAt >= newest.generatedAt ? answer : newest, null);
  if (!latest) throw (results[0] as PromiseRejectedResult).reason;
  const unreachable = results.length - answers.length;
  return {
    ...latest,
    refresh: {
      attempted: answers.reduce((sum, answer) => sum + (answer.refresh?.attempted ?? 0), unreachable),
      failed: answers.reduce((sum, answer) => sum + (answer.refresh?.failed ?? 0), unreachable),
    },
  };
}

/** Stable signature of the sources currently needing an automatic stale-while-revalidate probe. */
function staleRefreshSignature(sources: readonly SubscriptionUsageSourceView[], now: number): string {
  return sources
    .filter((source) => subscriptionUsageSourceNeedsRefresh(source, now, SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS))
    .map((source) => {
      const elapsedResets = source.buckets
        .filter((bucket) => bucket.resetsAt !== undefined && bucket.resetsAt <= now)
        .map((bucket) => `${bucket.id}@${bucket.resetsAt}`)
        .sort()
        .join(",");
      return `${source.runnerId}:${source.sourceId}:${source.fetchedAt}:${elapsedResets}`;
    })
    .sort()
    .join("|");
}

/**
 * The Subscriptions tab's data (#3014, #4984): the sources, their first load, silent
 * stale-while-revalidate automatic refreshes while visible, and manual refreshes, which report
 * through toasts (§13.1). Usage and Cost holds it, so the tab's count and the phone's Refresh
 * Subscriptions item read the same sources the tab shows.
 */
export function useSubscriptionUsage(active = true) {
  const api = useApi();
  const { showToast } = useFeedback();
  const [data, setData] = useState<SubscriptionUsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [autoRefreshing, setAutoRefreshing] = useState(false);
  // One manual refresh at a time: a second press while one runs would only race the first.
  const inFlight = useRef(false);
  const autoInFlight = useRef(false);
  const loadInFlight = useRef(false);
  const syncInFlight = useRef(false);
  const manualRefreshSeq = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const mounted = useRef(true);
  const dataRef = useRef<SubscriptionUsageResponse | null>(null);
  dataRef.current = data;
  const lastAutoAttempt = useRef<{ signature: string; at: number } | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(async () => {
    loadInFlight.current = true;
    setLoading(true);
    setError(null);
    try {
      const next = await api.subscriptionUsage();
      if (!mounted.current) return;
      if (dataRef.current && next.generatedAt < dataRef.current.generatedAt) return;
      dataRef.current = next;
      setData(next);
    } catch (cause) {
      if (!mounted.current) return;
      setError(cause instanceof Error ? cause.message : "Unable to load subscription usage");
    } finally {
      loadInFlight.current = false;
      if (mounted.current) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshStale = useCallback(async () => {
    if (!activeRef.current || inFlight.current || autoInFlight.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const current = dataRef.current;
    if (!current || current.sources.length === 0) return;
    const now = Date.now();
    const signature = staleRefreshSignature(current.sources, now);
    if (!signature) return;
    const previous = lastAutoAttempt.current;
    if (previous && previous.signature === signature && now - previous.at < SUBSCRIPTION_USAGE_AUTO_CLIENT_COOLDOWN_MS) {
      return;
    }
    const startedManualSeq = manualRefreshSeq.current;
    lastAutoAttempt.current = { signature, at: now };
    autoInFlight.current = true;
    setAutoRefreshing(true);
    try {
      const refreshed = await api.refreshSubscriptionUsage(undefined, { staleOnly: true });
      if (!mounted.current || manualRefreshSeq.current !== startedManualSeq) return;
      // Never overwrite a newer manual refresh that landed while this automatic probe ran.
      if (!dataRef.current || refreshed.generatedAt >= dataRef.current.generatedAt) {
        dataRef.current = refreshed;
        setData(refreshed);
        setError(null);
      }
    } catch {
      // Automatic refreshes stay quiet: cached Last Known values remain visible without toast spam.
    } finally {
      autoInFlight.current = false;
      if (mounted.current) setAutoRefreshing(false);
    }
  }, [api]);

  /** Quietly reads the cached control-plane snapshots, whose newest answer wins. */
  const readLatest = useCallback(async () => {
    const startedManualSeq = manualRefreshSeq.current;
    try {
      const latest = await api.subscriptionUsage();
      if (!mounted.current || manualRefreshSeq.current !== startedManualSeq) return;
      if (!dataRef.current || latest.generatedAt >= dataRef.current.generatedAt) {
        dataRef.current = latest;
        setData(latest);
        setError(null);
      }
    } catch {
      // Fall back to checking existing cached sources without disruptive toasts.
    }
  }, [api]);

  /** Quietly re-reads cached control-plane snapshots to discover reconnected runners, new accounts,
   * or live session updates, then probes stale/reset-elapsed sources if any remain. */
  const pollVisible = useCallback(async () => {
    if (!activeRef.current || inFlight.current || loadInFlight.current || syncInFlight.current || autoInFlight.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const startedManualSeq = manualRefreshSeq.current;
    syncInFlight.current = true;
    await readLatest();
    syncInFlight.current = false;
    if (!mounted.current || !activeRef.current || manualRefreshSeq.current !== startedManualSeq) return;
    await refreshStale();
  }, [readLatest, refreshStale]);

  // Trigger stale-while-revalidate when data arrives on an active, visible Subscriptions tab.
  useEffect(() => {
    if (!active || !data) return;
    void refreshStale();
  }, [active, data, refreshStale]);

  // While Subscriptions is visible, check on a gentle cadence and on tab return.
  useEffect(() => {
    if (!active) return;
    return startVisiblePolling(() => { void pollVisible(); }, SUBSCRIPTION_USAGE_VISIBLE_CHECK_MS);
  }, [active, pollVisible]);

  // Reads even while an earlier read is in flight: that one may predate the reconnect. A manual
  // refresh shows its own answer, or reads again when it fails.
  useOnReconnect(() => { if (activeRef.current && !inFlight.current) void readLatest(); });

  const refresh = useCallback(async (account?: SubscriptionRefreshAccount) => {
    if (inFlight.current) return;
    inFlight.current = true;
    manualRefreshSeq.current += 1;
    setRefreshing(account?.key ?? ALL);
    try {
      const refreshed = account
        ? await refreshEveryMachine(account.targets, api.refreshSubscriptionUsage)
        : await api.refreshSubscriptionUsage(undefined);
      if (!mounted.current) return;
      dataRef.current = refreshed;
      lastAutoAttempt.current = null;
      setData(refreshed);
      setError(null);
      const result = refreshed.refresh;
      if (result?.attempted === 0) {
        showToast("No machine was online to refresh. The last known values are unchanged.", { tone: "warning" });
      } else if (result?.failed) {
        showToast(result.attempted === 1
          ? "The machine couldn't refresh. The last known values are still shown."
          : `${result.failed} of ${result.attempted} machines couldn't refresh. The last known values are still shown.`,
        { tone: "warning" });
      } else {
        showToast(account ? "Account refreshed." : "Subscriptions refreshed.", { tone: "success" });
      }
    } catch (cause) {
      if (!mounted.current) return;
      showToast(account ? "Couldn't refresh the account." : "Couldn't refresh subscriptions.", {
        tone: "error",
        detail: cause instanceof Error ? cause.message : undefined,
      });
      void readLatest();
    } finally {
      inFlight.current = false;
      if (mounted.current) setRefreshing(null);
    }
  }, [api, readLatest, showToast]);

  const groups = useMemo(() => subscriptionAccountGroups(data?.sources ?? []), [data]);
  // The tab's count is exactly the window badges the tab shows (Exhausted, Approaching Limit,
  // On Pace to Run Out, Usage Warning).
  const attention = useMemo(
    () => groups.flatMap((group) => group.account.buckets.map(usageWindowAttention)).filter((badge) => badge !== null),
    [groups],
  );

  return { data, groups, loading, error, reload: load, refreshing, autoRefreshing, refresh, attention };
}

export type SubscriptionUsageState = ReturnType<typeof useSubscriptionUsage>;

/** A reset or update time in full, to the minute: the tooltip behind "Resets in 6 days". */
export function subscriptionFullTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, {
    month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });
}

/** "12:35 AM" on the day of `today`, otherwise (or without it) "Sep 25, 12:25 AM". */
function shortTime(timestamp: number, today?: number): string {
  const date = new Date(timestamp);
  const sameDay = today !== undefined && date.toDateString() === new Date(today).toDateString();
  return date.toLocaleString(undefined, sameDay
    ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function providerName(source: SubscriptionUsageSourceView): string {
  if (source.provider === "codex") return "Codex";
  if (source.provider === "antigravity") return "Google Antigravity";
  return "Claude";
}

function subscriptionCardTitle(source: SubscriptionUsageSourceView): string {
  const provider = providerName(source);
  if (!source.plan) return provider;
  const plan = subscriptionPlanLabel(source.plan);
  return source.provider === "antigravity" ? `${provider} — ${plan}` : `${provider} ${plan}`;
}

/** The account's one badge, only when something is wrong (§11.1): no "Available" on a healthy one. */
function accountBadge(source: SubscriptionUsageSourceView): StatusMeta | null {
  switch (source.state) {
    case "unauthenticated": return statusMeta("usage", "sign_in_required");
    case "unavailable": return statusMeta("usage", "temporarily_unavailable");
    case "unsupported": return statusMeta("usage", "unsupported");
    case "not_applicable": return statusMeta("usage", "not_applicable");
    default: return source.freshness === "stale" ? statusMeta("usage", "stale") : null;
  }
}

/** Why a source shows no windows, as one sentence. The machine being offline says the most. */
function unavailableReason(source: SubscriptionUsageSourceView, hide: boolean): string {
  if (source.runnerStatus === "offline") {
    return `The machine is offline. Last update ${shortTime(source.fetchedAt)}.`;
  }
  if (source.detail) return hide ? redactPersonalIdentifiers(source.detail) : source.detail;
  switch (source.state) {
    case "unauthenticated": return `${source.agentName} is not signed in.`;
    case "not_applicable": return "This sign-in has no subscription allowance.";
    case "unsupported": return `This version of ${source.agentName} doesn't report subscription usage.`;
    default: return "No allowance windows were reported.";
  }
}

/** The neutral badge of an unavailable source: what kind of unavailable it is. */
function unavailableLabel(source: SubscriptionUsageSourceView): string {
  if (source.runnerStatus === "offline") return "Offline";
  switch (source.state) {
    case "unauthenticated": return "Signed Out";
    case "not_applicable": return "Not Applicable";
    case "unsupported": return "Unsupported";
    default: return "Unavailable";
  }
}

function spendControlText(control: SubscriptionUsageSpendControl, now: number): string {
  const amount = control.used && control.limit ? `${control.used} of ${control.limit}`
    : control.used ? `${control.used} used`
      : control.limit ?? "";
  return `${control.label}${amount ? `: ${amount}` : ""}${control.reached ? ", reached" : ""}` +
    (control.resetsAt ? `, ${lowerFirst(subscriptionResetLabel(control.resetsAt, now))}` : "");
}

/**
 * One usage window as a row (§11.6), read as Switch Account reads it: the window's name, a meter of
 * what is left, "N% left" in tabular figures and when it resets, with the full time in the tooltip.
 * A window the provider does not measure says so instead of drawing a dash.
 */
function SubscriptionWindow({ bucket, now }: { bucket: SubscriptionUsageBucket; now: number }) {
  const left = usageLeftPercent(bucket);
  const attention = usageWindowAttention(bucket);
  return (
    <li className={left === undefined ? "subscription-window unmeasured" : "subscription-window"}>
      <span className="subscription-window-name">
        <span className="subscription-window-label">{bucket.label}</span>
        {attention && <StatusBadge meta={statusMeta("usage", attention)} title={usageWindowAttentionDetail(bucket, now)} />}
      </span>
      {left === undefined ? (
        <span className="subscription-window-left">No percentage reported</span>
      ) : (
        <>
          <span
            className={usageMeterClass(bucket)}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={left}
            aria-label={`${bucket.label} Left`}
          >
            <span style={{ width: `${left}%` }} />
          </span>
          <span className="subscription-window-left">{left}% left</span>
        </>
      )}
      {bucket.resetsAt !== undefined && (
        <span className="subscription-window-reset" title={subscriptionFullTime(bucket.resetsAt)}>
          {subscriptionResetLabel(bucket.resetsAt, now)}
        </span>
      )}
    </li>
  );
}

/**
 * The account on the meta line, through the shared mask (§11.8). Its reveal control sits with the
 * account's other controls at the line's end, so the identifier and its control are passed apart.
 */
function useAccountText(source: SubscriptionUsageSourceView) {
  const privacy = useAccountEmailPrivacy();
  const value = source.accountLabel ?? "";
  // Without an account binding the label is the provider-reported email.
  const masked = privacy.hide && value !== "" && (!source.providerAccountId || isPersonalIdentifier(value));
  const [revealed, toggle] = usePersonalIdentifierReveal(
    JSON.stringify([privacy.revision, source.runnerId, source.sourceId, source.providerAccountId ?? "", value]),
  );
  if (!value) return { text: null, reveal: null };
  if (!masked) {
    return {
      text: <span className="subscription-plan-account"><AccountIcon size={14} /><span className="pid-value">{value}</span></span>,
      reveal: null,
    };
  }
  return {
    text: (
      <span className="pid subscription-plan-account" data-revealed={revealed}>
        {/* The lead names a mask (§11.8); a revealed email says what it is. */}
        <PersonalIdentifierText value={value} revealed={revealed} kind="email" lead={revealed ? undefined : "Account"} />
      </span>
    ),
    reveal: <PersonalIdentifierRevealButton label="Account Email" revealed={revealed} onToggle={toggle} />,
  };
}

/** One machine on a shared subscription: whether it is reporting, and when it last did. */
function SubscriptionMachine({ source, hide }: { source: SubscriptionUsageSourceView; hide: boolean }) {
  const reporting = source.buckets.length > 0;
  const offline = source.runnerStatus === "offline";
  return (
    <li className="subscription-unavailable-row">
      <span className="subscription-unavailable-text">
        <span className="subscription-unavailable-name">
          <AgentIcon provider={source.provider} agentName={source.agentName} size={14} />
          <span>{source.agentName} on {source.runnerName}</span>
        </span>
        <span className="subscription-unavailable-reason">
          {reporting && !offline ? `Last update ${shortTime(source.fetchedAt)}.` : unavailableReason(source, hide)}
        </span>
      </span>
      {!reporting || offline
        ? <StatusBadge tone="neutral" label={unavailableLabel(source)} />
        : source.freshness === "stale" && <StatusBadge meta={statusMeta("usage", "stale")} />}
    </li>
  );
}

function SubscriptionAccount({ group, now, refreshing, onRefresh }: {
  group: SubscriptionAccountGroup;
  now: number;
  refreshing: string | null;
  onRefresh: (account: SubscriptionRefreshAccount) => void;
}) {
  const source = group.account;
  const titleId = `subscription-${useId().replace(/:/g, "")}`;
  const privacy = useAccountEmailPrivacy();
  const account = useAccountText(source);
  const badge = accountBadge(source);
  const canRefresh = group.refreshTargets.length > 0;
  const busy = canRefresh && (refreshing === ALL || refreshing === group.key);
  const shared = group.members.length > 1;
  const machines = `On ${group.machineCount} ${group.machineCount === 1 ? "Machine" : "Machines"}`;
  const extras = [
    ...(source.credits ? [`Credits: ${source.credits.unlimited ? "Unlimited"
      : source.credits.balance ?? (source.credits.hasCredits ? "Available" : "None")}`] : []),
    ...(source.spendControls ?? []).map((control) => spendControlText(control, now)),
  ];
  const lastUpdate = `Last update ${subscriptionFullTime(source.fetchedAt)}.`;
  return (
    <section className="surface subscription-plan" aria-labelledby={titleId}>
      <header className="subscription-plan-head">
        <div className="subscription-plan-heading">
          <span className="subscription-plan-title-group">
            <AgentIcon provider={source.provider} agentName={source.agentName} size={16} />
            <h3 className="subscription-plan-title" id={titleId}>
              {subscriptionCardTitle(source)}
            </h3>
          </span>
          {badge && (
            <StatusBadge
              meta={badge}
              title={source.runnerStatus === "offline" ? `The machine is offline. ${lastUpdate}` : lastUpdate}
            />
          )}
        </div>
        <p className="subscription-plan-meta">
          <span className="subscription-plan-machine">
            <ComputerIcon size={14} />
            <span>{shared ? machines : `${source.agentName} on ${source.runnerName}`}</span>
          </span>
          {account.text}
        </p>
        {(account.reveal || canRefresh) && (
          <div className="subscription-plan-actions">
            {account.reveal}
            {canRefresh && (
              <BusyButton
                className="icon-btn sm"
                busy={busy}
                progress="Refreshing the account…"
                aria-label="Refresh Account"
                title="Refresh Account"
                aria-disabled={refreshing !== null && !busy ? true : undefined}
                icon={<RefreshIcon size={14} />}
                onClick={() => onRefresh({ key: group.key, targets: group.refreshTargets })}
              >
                {null}
              </BusyButton>
            )}
          </div>
        )}
      </header>
      <ul className="subscription-windows" aria-label="Usage Windows">
        {source.buckets.map((bucket) => <SubscriptionWindow key={bucket.id} bucket={bucket} now={now} />)}
      </ul>
      {source.detail && (
        <p className="subscription-plan-note">{privacy.hide ? redactPersonalIdentifiers(source.detail) : source.detail}</p>
      )}
      {extras.length > 0 && (
        <p className="subscription-plan-extras">{extras.map((text) => <span key={text}>{text}</span>)}</p>
      )}
      {shared && (
        <details className="disclosure inline subscription-plan-machines">
          <summary>
            <ChevronRightIcon size={14} className="disclosure-chevron" />
            {machines}
          </summary>
          <div className="disclosure-body">
            <ul className="subscription-unavailable-list" aria-label="Machines">
              {group.members.map((member) => (
                <SubscriptionMachine key={`${member.runnerId}:${member.sourceId}`} source={member} hide={privacy.hide} />
              ))}
            </ul>
          </div>
        </details>
      )}
    </section>
  );
}

function unavailableRefreshTarget(
  source: SubscriptionUsageSourceView,
): SubscriptionAccountGroup["refreshTargets"][number] | null {
  if (
    source.runnerStatus === "offline" ||
    source.state === "unauthenticated" ||
    source.state === "not_applicable" ||
    source.state === "unsupported"
  ) {
    return null;
  }
  if (source.providerAccountId && (source.refreshable ?? source.provider === "codex")) {
    return { runnerId: source.runnerId, providerAccountId: source.providerAccountId };
  }
  if (!source.providerAccountId && source.refreshable === true) {
    return { runnerId: source.runnerId, sourceId: source.sourceId };
  }
  return null;
}

function UnavailableSources({ sources, refreshing, onRefresh }: {
  sources: readonly SubscriptionUsageSourceView[];
  refreshing: string | null;
  onRefresh: (account: SubscriptionRefreshAccount) => void;
}) {
  const privacy = useAccountEmailPrivacy();
  return (
    <details className="disclosure inline">
      <summary>
        <ChevronRightIcon size={14} className="disclosure-chevron" />
        {sources.length} {sources.length === 1 ? "Source" : "Sources"} Unavailable
      </summary>
      <div className="disclosure-body">
        <ul className="surface subscription-unavailable-list">
          {sources.map((source) => {
            const rowKey = `${source.runnerId}:${source.sourceId}`;
            const target = unavailableRefreshTarget(source);
            const busy = target !== null && (refreshing === ALL || refreshing === rowKey);
            return (
              <li className="subscription-unavailable-row" key={rowKey}>
                <span className="subscription-unavailable-text">
                  <span className="subscription-unavailable-name">
                    <AgentIcon provider={source.provider} agentName={source.agentName} size={14} />
                    <span>{source.agentName} on {source.runnerName}</span>
                  </span>
                  <span className="subscription-unavailable-reason">{unavailableReason(source, privacy.hide)}</span>
                </span>
                <StatusBadge tone="neutral" label={unavailableLabel(source)} />
                {target && (
                  <BusyButton
                    className="icon-btn sm"
                    busy={busy}
                    progress="Refreshing the account…"
                    aria-label="Refresh Account"
                    title="Refresh Account"
                    aria-disabled={refreshing !== null && !busy ? true : undefined}
                    icon={<RefreshIcon size={14} />}
                    onClick={() => onRefresh({ key: rowKey, targets: [target] })}
                  >
                    {null}
                  </BusyButton>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </details>
  );
}

/**
 * The Subscriptions tab (#3014, docs/design-system.md §5.1, §5.5, §11.6, §12): "{N} Accounts" with
 * when it last updated and Refresh All, one surface per subscription with a row per usage window
 * and, when it is on several machines, a disclosure listing them, the sources that report no
 * windows folded into one disclosure, and the loading, error and empty states. On phones Refresh
 * All is the app bar's Refresh Subscriptions instead (`UsageView`).
 */
export function SubscriptionsTab({ usage, phone, onOpenConnections }: {
  usage: SubscriptionUsageState;
  phone: boolean;
  onOpenConnections?: () => void;
}) {
  const { data, groups, loading, error, reload, refreshing, autoRefreshing, refresh } = usage;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  // A refresh moves every reset closer, so the labels catch up with it at once.
  useEffect(() => setNow(Date.now()), [data]);

  if (!data) {
    if (loading) {
      return (
        <div className="surface" role="status">
          <span className="sr-only">Loading subscriptions…</span>
          {[0, 1, 2].map((index) => (
            <div className="row subscription-skeleton-row" aria-hidden="true" key={index}>
              <span className="skeleton-bar title" />
              <span className="skeleton-bar" />
            </div>
          ))}
        </div>
      );
    }
    return (
      <State
        variant="error"
        title="Couldn't Load Subscriptions"
        actions={<button type="button" className="btn sm" onClick={() => void reload()}>Retry</button>}
        details={error ?? undefined}
      >
        Each plan's remaining allowance couldn't be read. Retry to ask again.
      </State>
    );
  }

  if (data.sources.length === 0) {
    const connections = viewPath({ name: "runners", section: "machines" });
    return (
      <State
        pageLevel
        icon={<AccountIcon />}
        title="No Subscriptions Connected"
        actions={(
          <a
            className="btn primary lg"
            href={connections}
            onClick={(event: MouseEvent<HTMLAnchorElement>) => {
              if (!onOpenConnections || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onOpenConnections();
            }}
          >
            Open Connections
          </a>
        )}
      >
        Sign in to Codex, Claude, or Google Antigravity on a connected machine, and each plan's remaining allowance shows here.
      </State>
    );
  }

  const accounts = groups.filter((group) => group.hasWindows);
  const unavailable = groups.filter((group) => !group.hasWindows).flatMap((group) => group.members);
  const updatedAt = Math.max(...data.sources.map((source) => source.fetchedAt));
  return (
    <>
      <div className="section-head">
        <div className="subscriptions-heading">
          <h2 className="section-title">{accounts.length} {accounts.length === 1 ? "Account" : "Accounts"}</h2>
          <span className="subscriptions-updated" title={subscriptionFullTime(updatedAt)}>Updated {shortTime(updatedAt, now)}</span>
          {autoRefreshing && !refreshing && (
            <span className="subscriptions-updating" role="status">
              <Spinner decorative />
              <span>Updating…</span>
            </span>
          )}
        </div>
        {!phone && (
          <BusyButton
            className="btn sm"
            busy={refreshing === ALL}
            progress="Refreshing subscriptions…"
            aria-disabled={refreshing !== null && refreshing !== ALL ? true : undefined}
            icon={<RefreshIcon size={14} />}
            onClick={() => void refresh()}
          >
            Refresh All
          </BusyButton>
        )}
      </div>
      {accounts.length > 0 && (
        <div className="subscription-plans">
          {accounts.map((group) => (
            <SubscriptionAccount
              key={group.key}
              group={group}
              now={now}
              refreshing={refreshing}
              onRefresh={(account) => void refresh(account)}
            />
          ))}
        </div>
      )}
      {unavailable.length > 0 && (
        <UnavailableSources
          sources={unavailable}
          refreshing={refreshing}
          onRefresh={(account) => void refresh(account)}
        />
      )}
    </>
  );
}
