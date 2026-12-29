import React, { useLayoutEffect, useState, type ReactNode } from "react";
import { useApi } from "../api-context.js";
import {
  machineLabel, outstanding, prepareChoices, reconcile, runUpdates, selectUpdates, stillOffered, updateHistory,
  type UpdateChoice, type UpdateResult,
} from "../coordinated-updates.js";
import type { ShellInventory } from "../use-update-inventory.js";
import { BusyButton } from "./ui/BusyButton.js";
import { Checkbox } from "./ui/ChoiceControls.js";
import { SettingsGroup } from "./ui/SettingsRows.js";
import { PageHeader } from "./PageHeader.js";
import { AutomaticUpdates } from "./AutomaticUpdates.js";

const categories = {
  desktop: "Wollipog",
  runner: "Runners",
  harness: "Harnesses",
  antigravity: "Harnesses",
};

function Versions({ item }: { item: UpdateChoice | UpdateResult }) {
  return <span>{item.from || "Unknown version"}{item.to && item.to !== item.from && <> to {item.to}</>}</span>;
}

function ChoiceRow({ choice, children, skipped }: { choice: UpdateChoice; children?: ReactNode; skipped?: boolean }) {
  return <div className="inventory-row">
    <div className="inventory-info">
      {children ?? <strong>{choice.name} · {choice.machine}</strong>}
      <Versions item={choice} />
      {choice.source && <span>{choice.source}</span>}
      <span>{skipped && choice.install ? "Not selected." : choice.detail}</span>
    </div>
  </div>;
}

function Summary({ rows, inventory }: { rows: UpdateResult[]; inventory: ShellInventory }) {
  const priority = (row: UpdateResult) => row.state === "Installing" ? 0 : outstanding(row) ? 1 : row.state === "Verified" ? 2 : 3;
  const selected = rows.filter(r => r.state !== "Skipped");
  const complete = selected.filter(r => !["Installing", "Queued"].includes(r.state)).length;
  return <>
    <div className="inventory-summary" role="status">
      <strong>{inventory.batch.running ? "Updating Installations" : "Update Results"}</strong>
      {inventory.batch.running && <>
        <p>You can leave this page while updates run. Return here to check progress.</p>
        <progress aria-label="Installation Progress" value={complete} max={selected.length} />
      </>}
      <p>{(["Verified", "Skipped", "Failed", "Unverified", "Deferred", "Installing", "Queued"] as const)
        .map(state => [rows.filter(row => row.state === state).length, state] as const)
        .filter(([count]) => count).map(([count, state]) => count + " " + state.toLowerCase()).join(" · ")}</p>
    </div>
    <SettingsGroup title="Installations">
      {[...rows].sort((a, b) => priority(a) - priority(b)).map(row => <div key={row.id} className="inventory-row">
        <div className="inventory-info">
          <strong>{row.name}{row.runnerId && " · " + machineLabel(inventory, row.runnerId)}</strong>
          <Versions item={row} />
          {row.digest && <span>Build · {row.digest.slice(0, 16)}</span>}
          <span>{row.detail}</span>
        </div>
        <strong>{row.state}</strong>
      </div>)}
    </SettingsGroup>
  </>;
}

interface Plan {
  connection: ShellInventory["batch"]["connection"];
  foundBuild: boolean;
  choices: UpdateChoice[];
  selected: Set<string>;
  previous: UpdateResult[];
  reviewing: boolean;
  deferred?: Set<string>;
}

export function UpdateWorkflow({ inventory, children, checking, controls, version, summary }: {
  inventory: ShellInventory; children: ReactNode; checking: boolean; controls: ReactNode; summary: ReactNode; version?: string | null;
}) {
  const api = useApi();
  const { scope, owner, read, running, setRunning } = inventory.batch;
  const [preparedPlan, setPlan] = useState<Plan | null>(null);
  const plan = preparedPlan?.connection === inventory.batch.connection ? preparedPlan : null;
  const [preparing, setPreparing] = useState(false);
  const [settings, setSettings] = useState(false);
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState(false);
  const history = owner && updateHistory(scope, owner);
  const saved = history ? history.load() : [];
  const results = running?.owner === owner ? running.rows : reconcile(saved, inventory, version);
  useLayoutEffect(() => {
    if (history && !running && results.some((row, i) => row.state !== saved[i]?.state)) history.save(results);
  }, [history, results, running, saved]);
  const showResults = !plan && results.length > 0 && (!dismissed || !!running);
  const retry = results.some(outstanding);
  const checkBuilds = inventory.local && results.some(row => row.kind === "desktop" && row.state === "Verified") &&
    inventory.machines.some(group => group.machine.box && group.canRediscover);
  const phase = settings ? "settings" : plan ? plan.reviewing ? "review" : "selection" : showResults ? running ? "progress" : "results" : "inventory";
  useLayoutEffect(() => {
    if (phase === "inventory") return;
    const title = document.getElementById("page-title");
    title?.focus({ preventScroll: true });
    title?.closest(".main-body")?.scrollTo(0, 0);
  }, [phase]);

  const prepare = async (previous: UpdateResult[]) => {
    if (!owner || preparing || running) return;
    setPreparing(true);
    setError("");
    try {
      const choices = await prepareChoices(inventory, api, version);
      if (!read()) return;
      const next = selectUpdates(choices, previous, checkBuilds && !!previous.length);
      setPlan({ ...next, connection: inventory.batch.connection,
        foundBuild: choices.some(choice => choice.install?.kind === "runner" &&
          !inventory.machines.find(group => group.machine.runnerId === choice.runnerId)?.runnerEntry.actionable),
        reviewing: false });
    } catch {
      setError("Couldn’t prepare updates. Check your connection and try again.");
    } finally { setPreparing(false); }
  };

  const start = async () => {
    if (!owner || !plan || !history || running || !read()) return;
    setError("");
    setPlan(null);
    setDismissed(false);
    const ok = await runUpdates({ ...plan, api, read, save(rows) {
      if (!history.save(rows)) return false;
      setRunning({ owner, rows: rows.map(row => ({ ...row })) });
      return true;
    } }).catch(() => false);
    setRunning(null);
    if (!ok) setError("Couldn’t save progress on this device. Check storage and installed versions before retrying.");
  };
  const prepareButton = (previous: UpdateResult[], label?: string) => <BusyButton className="btn primary update-action"
    busy={preparing} disabled={!owner || !!running || inventory.loading || checking || inventory.desktop.installing}
    progress="Checking installation sources…" onClick={() => void prepare(previous)}>
    {label ?? (previous.length ? "Retry Outstanding" : "Choose Updates")}
  </BusyButton>;
  const message = error && <p role="alert">{error}</p>;
  if (settings) return <AutomaticUpdates key={scope} inventory={inventory} back={() => setSettings(false)} />;
  if (showResults) return <section className="page wide updates-page" aria-labelledby="page-title">
    <PageHeader title="Updates" />
    {checkBuilds && <p>Wollipog restarted. Check runner builds from the updated server and review any changes.</p>}
    {!running && <div className="batch-actions">
      {retry ? prepareButton(results) : checkBuilds && prepareButton(results, "Check Runner Builds")}
      <button className="btn update-action" type="button" onClick={() => {
        if (!retry && history) history.clear();
        setDismissed(true);
      }}>{retry ? "View All Updates" : "Done"}</button>
    </div>}
    {message}
    <Summary rows={results} inventory={inventory} />
  </section>;
  if (!plan) return <section className="page wide updates-page" aria-labelledby="page-title">
    <PageHeader title="Updates" controls={controls} />
    {message}
    <div className="batch-overview">
      {summary}
      <div className="batch-actions">
        {(inventory.count > 0 || inventory.machines.some(g => g.canRediscover && g.machine.box) || !!saved.length) && prepareButton([])}
        <button className="btn update-action" type="button" disabled={preparing} onClick={() => setSettings(true)}>Automatic Updates</button>
        {!!saved.length && <button className="btn update-action" type="button" onClick={() => setDismissed(false)}>Update Results</button>}
      </div>
    </div>
    {children}
  </section>;

  const { choices, selected, reviewing, previous } = plan;
  const eligible = choices.filter(item => item.install);
  const included = eligible.filter(item => selected.has(item.id));
  const skipped = choices.filter(item => !selected.has(item.id));
  const restarting = included.filter(item => item.kind === "desktop" || item.kind === "runner");
  const stale = included.some(choice => !stillOffered(inventory, choice));
  const toggle = (items: UpdateChoice[], check: boolean) => {
    const next = new Set(selected);
    for (const item of items) {
      if (check) next.add(item.id);
      else next.delete(item.id);
    }
    setPlan({ ...plan, selected: next });
  };
  const picker = (items: UpdateChoice[], label: string, ariaLabel?: string) => {
    const count = items.filter(item => selected.has(item.id)).length;
    return <Checkbox label={label} ariaLabel={ariaLabel} checked={count === items.length}
      indeterminate={count > 0 && count < items.length} onChange={check => toggle(items, check)} />;
  };
  const machines = new Map<string, UpdateChoice[]>();
  for (const item of eligible) {
    const list = machines.get(item.runnerId) ?? [];
    list.push(item);
    machines.set(item.runnerId, list);
  }
  return <section className="page wide updates-page" aria-labelledby="page-title">
    <PageHeader title="Updates" />
    <div className="inventory-summary" role="status">
      <strong>{reviewing ? "Review Updates" : previous.length && checkBuilds ? "Check Runner Builds" : previous.length ? "Retry Updates" : "Choose Updates"}</strong>
      <p>{included.length} selected · {skipped.length} skipped · {restarting.length} requiring a restart</p>
      {!reviewing && plan.foundBuild && <p>Checking the server found additional runner updates.</p>}
      {reviewing && <p>Active work blocks installation. Skipped items and manual steps are listed below.</p>}
      {reviewing && restarting.some(c => c.kind === "desktop") && restarting.length > 1 &&
        <p>After the app restarts, return here to review runner builds from the updated server.</p>}
      {previous.length > 0 && <p>{checkBuilds ? "Review the builds offered by the updated server. Already verified builds are excluded."
        : "Verified installations are excluded. Review current versions and sources before retrying."}</p>}
      {stale && <p>Availability changed. Deselect affected updates or cancel and check again.</p>}
    </div>
    <div className="batch-actions">
      <button type="button" className="btn primary update-action" disabled={!included.length || stale}
        onClick={() => reviewing ? void start() : setPlan({ ...plan, reviewing: true })}>
        {reviewing ? "Update Selected" : "Review Selected"} ({included.length})
      </button>
      {reviewing && restarting.length > 0 && <button className="btn update-action" type="button" onClick={() => {
        setPlan({ ...plan, reviewing: false, deferred: new Set([...(plan.deferred ?? []), ...restarting.map(item => item.id)]),
          selected: new Set(included.filter(item => !restarting.includes(item)).map(item => item.id)) });
      }}>Defer Restarts</button>}
      <button className="btn update-action" type="button" onClick={() => setPlan(reviewing ? { ...plan, reviewing: false } : null)}>
        {reviewing ? "Back" : "Cancel"}
      </button>
    </div>
    {!reviewing && !!eligible.length && <div className="batch-actions">
      {picker(eligible, "All Eligible")}
      {["Wollipog", "Runners", "Harnesses"].map(category => {
        const group = eligible.filter(item => categories[item.kind] === category);
        return group.length ? <React.Fragment key={category}>{picker(group, category)}</React.Fragment> : null;
      })}
    </div>}
    {reviewing ? <SettingsGroup title="Selected Installations">
      {included.map(item => <ChoiceRow key={item.id} choice={item} />)}
    </SettingsGroup> : [...machines].map(([id, items]) =>
      <SettingsGroup key={id} title={items[0]!.machine} action={picker(items, "All", "All on " + items[0]!.machine)}>
        {items.map(item => <ChoiceRow key={item.id} choice={item}>
          {picker([item], item.name, item.name + " on " + item.machine)}
        </ChoiceRow>)}
      </SettingsGroup>)}
    {skipped.some(item => reviewing || !item.install) && <SettingsGroup title="Skipped">
      {skipped.filter(item => reviewing || !item.install).map(item => <ChoiceRow key={item.id} choice={item} skipped />)}
    </SettingsGroup>}
  </section>;
}
