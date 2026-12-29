import React, { useState, type ReactNode } from "react";
import { runnerSupportsProtocol, type AgentDefinition, type RunnerView } from "@wollipog/protocol";
import { CONTROL_PLANE_HTTP } from "../config.js";
import { useApi } from "../api-context.js";
import { useInstances } from "../instances-context.js";
import { useStoreActions } from "../store.js";
import type { UpdateEntry } from "../update-inventory.js";
import { UpdateWorkflow } from "./UpdateWorkflow.js";
import { checkRunnerBuilds } from "../coordinated-updates.js";
import type { ShellInventory } from "../use-update-inventory.js";
import { DesktopUpdates, updateBlockState, useServerVersion } from "./AboutSettingsPanel.js";
import { BusyButton } from "./ui/BusyButton.js";
import { SegmentedControl } from "./ui/ChoiceControls.js";
import { SettingsGroup } from "./ui/SettingsRows.js";
import { useHarnessUpdate } from "./useHarnessUpdate.js";

function Entry({ entry, children }: { entry: UpdateEntry; children?: ReactNode }) {
  return (
    <div className="inventory-row">
      <div className="inventory-info">
        <strong>{entry.name}</strong>
        <span>{entry.source}</span>
        <span>Installed · {entry.installed || "Unknown"}{entry.available && entry.available !== entry.installed && <> · Available · {entry.available}</>}</span>
        {entry.guidance && <span>{entry.guidance}</span>}
      </div>
      <strong className={entry.attention ? "t-warning" : undefined}>{entry.status}</strong>
      {children}
    </div>
  );
}

function HarnessAction({ runner, machine, agent, name }: {
  runner: RunnerView; machine: string; agent: AgentDefinition; name: string;
}) {
  const { update } = useHarnessUpdate(runner, agent, machine, name);
  return update && <button className="btn update-action" type="button" onClick={update}>Update…</button>;
}

export function UpdatesView({ inventory }: { inventory: ShellInventory }) {
  const { machines, desktop, count, local, connected } = inventory;
  const api = useApi();
  const { runtime } = useInstances();
  const { navigate } = useStoreActions();
  const [filter, setFilter] = useState<"all" | "available" | "attention">("all");
  const [refresh, setRefresh] = useState(0);
  const version = useServerVersion(refresh);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);
  const check = async () => {
    if (checking) return;
    if (inventory.unavailable) inventory.retry();
    setChecking(true);
    setRefresh(value => value + 1);
    if (desktop.status?.checksAllowed) desktop.check();
    // Rediscovery requests are acknowledgements. Only the live Machine report replaces a result.
    const errors = new Set<string>();
    const builds = checkRunnerBuilds(inventory, api);
    for (const { machine, manageable, canRediscover } of machines) {
      if (!manageable) continue;
      try {
        const runner = machine.runner;
        if (runner?.antigravitySetup?.managedInstall?.available && runnerSupportsProtocol(runner.protocolVersion, "verifiedHarnessReleases")) {
          await api.checkAntigravitySetup(machine.runnerId).catch(() => errors.add(machine.runnerId));
        }
        if (canRediscover) await api.rediscover(machine.runnerId);
      } catch {
        errors.add(machine.runnerId);
      }
    }
    await builds;
    setFailed([...errors]);
    setChecking(false);
  };
  const desktopState = desktop.desktop ? updateBlockState(desktop) : null;
  const server: UpdateEntry = {
    id: "server", name: local ? "Local Server" : "Wollipog Server",
    source: local ? "Bundled with Desktop" : runtime?.publicOrigin || CONTROL_PLANE_HTTP,
    installed: version ?? undefined,
    status: !connected ? "Disconnected" : version === undefined ? "Reading the server version…" : !version ? "Version Unavailable" : local ? "Included with Desktop" : "Managed Externally",
    guidance: local ? undefined : "Ask the deployment owner to upgrade the server and web app.",
    attention: version === null || !connected,
  };
  const desktopAttention = desktopState === "failed" || desktopState === "unreadable" || desktopState === "releasePage" ||
    desktop.failure?.action === "install" || desktop.failure?.action === "openRelease";
  const attention = machines.reduce((sum, group) => sum + Number(!!group.runnerEntry.attention) +
    group.harnesses.filter(item => item.attention).length, Number(!!server.attention) + Number(desktopAttention));
  const current = !inventory.loading && !inventory.unavailable && connected && !!version && local && !failed.length && !attention && desktopState === "current" &&
    machines.every(group => group.runnerEntry.status === "Included with Desktop" &&
      group.harnesses.every(item => item.status === "Up to Date"));
  const summary = count ? `${count} Update${count === 1 ? "" : "s"} Available`
    : current ? "Everything Is Up to Date" : "No Updates Ready";
  const visible = (entry: UpdateEntry) => filter === "all" || (filter === "available" ? entry.actionable : entry.attention);
  const showDesktop = desktop.desktop && (filter === "all" || (filter === "available"
    ? desktopState === "available" || desktopState === "releasePage" : desktopAttention));
  const runners = machines.filter(group => visible(group.runnerEntry));
  const groups = machines.map(group => ({ ...group, harnesses: group.harnesses.filter(visible) }))
    .filter(group => filter === "all" || group.harnesses.length || (filter === "attention" && failed.includes(group.machine.runnerId)));
  const showApp = showDesktop || visible(server) || runners.length > 0;
  const openMachine = (id: string, label = "View Machine") => (
    <button className="btn update-action" type="button"
      onClick={() => navigate({ name: "runners", section: "machines", machineId: id })}>{label}</button>
  );
  return (
    <UpdateWorkflow key={inventory.batch.owner} inventory={inventory} version={version} checking={checking || desktop.checking} controls={
        <BusyButton className="btn update-action" busy={checking || desktop.checking} progress="Checking for updates…"
          disabled={inventory.loading || desktop.installing || desktop.savingPrerelease} onClick={() => void check()}>Check for Updates</BusyButton>
      } summary={<div className="inventory-summary" role="status">
        <strong>{summary}</strong>
        {inventory.unavailable && <p>Machine reports couldn’t load. Check again or reload the app.</p>}
        {!connected && <p>Waiting for the instance to connect. Machine versions may be out of date.</p>}
        {attention > 0 && <p>{attention} {attention === 1 ? "entry needs" : "entries need"} review.</p>}
        {refresh > 0 && !checking && <p>Checks requested where supported. Results refresh as Machines report in.</p>}
        {failed.length > 0 && <p>Couldn’t request checks on {failed.length} {failed.length === 1 ? "Machine" : "Machines"}. Check their connections and retry.</p>}
      </div>}>
      <SegmentedControl label="Show Updates" value={filter} onChange={setFilter} options={[
        { value: "all", label: "All" },
        { value: "available", label: "Available" },
        { value: "attention", label: "Requires Attention" },
      ]} />
      {!showApp && !groups.length && <p role="status">No entries match this filter.</p>}
      {showApp && <SettingsGroup title="Wollipog" action={
        <button className="btn update-action" type="button" onClick={() => navigate({ name: "settings", section: "about" })}>About</button>
      }>
        {showDesktop && <DesktopUpdates update={desktop} title="Desktop App" />}
        {visible(server) && <Entry entry={server} />}
        {runners.map(({ machine, runnerEntry, reviewRunner }) => (
          <Entry key={machine.runnerId} entry={runnerEntry}>
            {openMachine(machine.runnerId, reviewRunner ? "Review Update" : "View Machine")}
          </Entry>
        ))}
      </SettingsGroup>}
      {(filter === "all" || groups.length > 0) && <h2 className="section-title">Agent Harnesses</h2>}
      {filter === "all" && !inventory.unavailable && !machines.length && <p>{inventory.loading ? "Loading machine reports…" : "No Machines reported."}</p>}
      {groups.map(({ machine, harnesses }) => (
        <SettingsGroup key={machine.runnerId} title={machine.name} action={openMachine(machine.runnerId)}>
          {failed.includes(machine.runnerId) && <p role="alert">Couldn’t request a check. Showing the previous report.</p>}
          {filter === "all" && !harnesses.length && <p>No installations reported.</p>}
          {harnesses.map(entry => (
            <Entry key={entry.id} entry={entry}>
              {entry.actionable && entry.agent && machine.runner &&
                <HarnessAction runner={machine.runner} machine={machine.name} agent={entry.agent} name={entry.name} />}
            </Entry>
          ))}
        </SettingsGroup>
      ))}
    </UpdateWorkflow>
  );
}
