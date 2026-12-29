import React, { useContext, useEffect, useLayoutEffect, useState } from "react";
import type { AutomaticUpdateActivity, AutomaticUpdateChange, AutomaticUpdateTarget, MachineUpdates } from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { readDesktopUpdateStatus, writeAutomaticDownloads, type DesktopUpdateStatus } from "../desktop-updates.js";
import type { ShellInventory } from "../use-update-inventory.js";
import { MachineAdminContext } from "./ViewerIdentityProvider.js";
import { PageHeader } from "./PageHeader.js";
import { NumberRow, SettingsGroup } from "./ui/SettingsRows.js";
import { SegmentedControl } from "./ui/ChoiceControls.js";

const labels = { notify: "Notify Only", idle: "Update When Idle", download: "Download Automatically" };
type Selection = { machine: MachineUpdates; target: AutomaticUpdateTarget };

function Policy({ selection: { machine, target }, busy, save, cancel }: {
  selection: Selection; busy: boolean; save: (change: AutomaticUpdateChange) => void; cancel: () => void;
}) {
  const [delay, setDelay] = useState(String(target.hours));
  const valid = /^\d+$/.test(delay) && Number(delay) <= 720;
  const idle = target.supported === "idle";
  const scope = { runnerId: machine.runnerId, revision: machine.revision, id: target.id };
  return <>
    <SettingsGroup title={machine.name}>
      <div className="inventory-row">
        <div className="inventory-info">
          <strong>{target.name}</strong>
          <span>{target.source}</span>
          <span>Current policy · {labels[target.policy]}</span>
        </div>
      </div>
      {idle && <NumberRow title="Stabilization Period" value={delay} onChange={setDelay}
        min={0} max={720} unit="hours" disabled={busy} error={valid ? null : "Enter a whole number from 0 to 720."}
        description="Wait after first seeing each approved release. Changing this period starts the wait again." />}
    </SettingsGroup>
    <div className="inventory-summary">
      {idle ? <p>Allow this server to switch only this installation to future stable releases approved by the Machine operator.
        It checks both files and waits for work and pending decisions to finish. Reserve this installation for Wollipog.
        It can’t see independent processes on the Machine.</p>
        : target.supported ? <p>Allow this server to cache verified runner builds for this Machine. You approve deployment and restart separately.</p>
        : <p>This installation is unavailable. Check its connection, version pins and release source.</p>}
      <p>Choose Notify Only to stop future updates. An update already authorized may finish.</p>
    </div>
    <div className="batch-actions">
      {target.supported && <button className="btn primary update-action" type="button"
        disabled={busy || !valid || (target.policy === target.supported && Number(delay) === target.hours)}
        onClick={() => save({ ...scope, hours: Number(delay), policy: target.supported! })}>{labels[target.supported]}</button>}
      {target.policy !== "notify" && <button className="btn update-action" type="button" disabled={busy}
        onClick={() => save({ ...scope, hours: 24, policy: "notify" })}>Notify Only</button>}
      <button className="btn update-action" type="button" disabled={busy} onClick={cancel}>Cancel</button>
    </div>
  </>;
}

function activity(machines: MachineUpdates[], desktop: DesktopUpdateStatus | null) {
  const rows: AutomaticUpdateActivity[] = machines.flatMap(machine => machine.activity.map(row =>
    ({ ...row, name: machine.name + " · " + row.name })));
  const last = desktop?.lastDownload;
  if (desktop && last) rows.push({ name: "Wollipog Desktop", at: last.at, from: desktop.currentVersion, to: last.version,
    outcome: last.failures ? "Failed" : "Downloaded", detail: last.failures
      ? "Check the connection and release in About. Downloads stop after three failed attempts this launch."
      : "Verified for this launch. Review the release before restarting." });
  return rows.sort((a, b) => b.at - a.at);
}

export function AutomaticUpdates({ inventory, back }: { inventory: ShellInventory; back: () => void }) {
  const api = useApi();
  const admin = useContext(MachineAdminContext);
  const [machines, setMachines] = useState<MachineUpdates[]>([]);
  const [desktop, setDesktop] = useState<DesktopUpdateStatus | null>(null);
  const [selection, select] = useState<Selection | null>(null);
  const [tab, setTab] = useState<"policies" | "activity">("policies");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const { connection, owner } = inventory.batch;
  useLayoutEffect(() => {
    const title = document.getElementById("page-title");
    title?.focus({ preventScroll: true });
    title?.closest(".main-body")?.scrollTo(0, 0);
  }, [selection, tab]);
  useEffect(() => {
    let live = true;
    setBusy(true);
    setError("");
    setMachines([]);
    setDesktop(null);
    const server = admin && owner ? api.automaticUpdates().then(result => { if (live) setMachines(result); })
      .catch(() => { if (live) setError("Couldn’t read Machine policies. Check server compatibility and access."); }) : null;
    const local = inventory.desktop.desktop ? readDesktopUpdateStatus().then(result => { if (live) setDesktop(result); })
      .catch(() => { if (live) setError("Couldn’t read desktop preferences. Check About."); }) : null;
    void Promise.all([server, local]).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [admin, api, owner, connection, refresh, tab, inventory.desktop.desktop]);

  async function save(change: AutomaticUpdateChange | boolean) {
    if (busy || !connection.current) return;
    setBusy(true);
    setError("");
    try {
      if (typeof change === "boolean") setDesktop(await writeAutomaticDownloads(change));
      else setMachines(await api.changeAutomaticUpdates(change));
    } catch {
      setError("Couldn’t confirm this change. Refresh and review the current policy before trying again.");
    } finally {
      select(null);
      setBusy(false);
    }
  }
  const downloads = desktop?.automaticDownloads;
  const supported = downloads !== undefined && desktop?.checksAllowed && desktop.automaticChecks &&
    !desktop.prereleaseUpdates && desktop.install.mode === "inPlace";
  const rows = activity(machines, desktop);
  return <section className="page wide updates-page automatic-updates" aria-labelledby="page-title">
    <PageHeader title={selection ? "Update Policy" : "Automatic Updates"} controls={!selection &&
      <button className="btn update-action" type="button" onClick={back}>Done</button>} />
    {error && <p role="alert">{error}</p>}
    {selection ? <Policy selection={selection} busy={busy} save={change => void save(change)} cancel={() => select(null)} /> : <>
      <div className="batch-overview">
        <SegmentedControl label="Automatic Updates" value={tab} onChange={setTab} options={[
          { value: "policies", label: "Policies" }, { value: "activity", label: "Activity" },
        ]} />
        <button className="btn update-action" type="button" disabled={busy} onClick={() => setRefresh(n => n + 1)}>Refresh</button>
      </div>
      {busy && <p role="status">Checking settings…</p>}
      {tab === "activity" ? <SettingsGroup title="Recent Activity">
        {rows.length === 0 && !busy && <div className="inventory-row">No automatic updates recorded.</div>}
        {rows.map((row, index) => <div key={index} className="inventory-row">
          <div className="inventory-info">
            <strong>{row.name}</strong>
            <span>{row.from && row.to && <>{row.from} to {row.to} · </>}{new Date(row.at).toLocaleString()}</span>
            <span>{row.detail}</span>
          </div>
          <strong>{row.outcome}</strong>
        </div>)}
      </SettingsGroup> : <>
        <div className="inventory-summary">
          <p>Every installation starts on Notify Only. Desktop and SSH runner restarts always need your approval.</p>
          <p>Only verified Claude Code and Codex releases approved by the Machine operator can install while idle. Other releases need manual review.</p>
        </div>
        <SettingsGroup title="Wollipog">
          <div className="inventory-row">
            <div className="inventory-info">
              <strong>{inventory.desktop.desktop ? "Desktop App" : "Server and Web App"} · {downloads ? labels.download : labels.notify}</strong>
              <span>{!inventory.desktop.desktop ? "The deployment owner manages these updates."
                : supported ? "Cache signed stable updates on this device during background checks. The bundled server and runner update with the app."
                : "Requires an updatable desktop app with automatic checks on the stable channel. See About."}</span>
            </div>
            {(supported || downloads) && <button className="btn update-action" type="button" disabled={busy}
              onClick={() => void save(!downloads)}>{downloads ? labels.notify : labels.download}</button>}
          </div>
        </SettingsGroup>
        {!admin && <p>A personal organization administrator with Machine access can manage these policies.</p>}
        {machines.map(machine => <SettingsGroup key={machine.runnerId} title={machine.name}
          intro={machine.excluded ? "Excluded. Including this Machine again leaves all policies on Notify Only."
            : machine.targets.some(target => target.policy !== "notify") ? "Excluding this Machine clears its automatic policies." : undefined}
          action={<button type="button" className="btn update-action" disabled={busy}
            onClick={() => void save({ runnerId: machine.runnerId, revision: machine.revision, excluded: !machine.excluded })}>
            {machine.excluded ? "Include" : "Exclude"}
          </button>}>
          {!machine.targets.length && <div className="inventory-row">Notify Only · No verified automatic targets. Check Connections and version pins.</div>}
          {machine.targets.map(target => <div className="inventory-row" key={target.id}>
            <div className="inventory-info">
              <strong>{target.name}</strong>
              <span>{target.source}</span>
              <span>{labels[target.policy]}{target.policy === "idle" && " · " + target.hours + " hours"}
                {!target.supported && " · Unavailable"}</span>
            </div>
            {!machine.excluded && (target.supported || target.policy !== "notify") &&
              <button className="btn update-action" type="button" disabled={busy} onClick={() => select({ machine, target })}>Configure</button>}
          </div>)}
        </SettingsGroup>)}
      </>}
    </>}
  </section>;
}
