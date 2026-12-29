import { PROTOCOL_VERSION } from "@wollipog/protocol";
import { ApiError, type ApiClient, type RunnerUpdateTarget } from "./api.js";
import { installReviewedDesktopUpdate, updateCheckMatchesStatus } from "./desktop-updates.js";
import { loadInstanceStorageValue, removeInstanceStorageValue, saveInstanceStorageValue } from "./instance-storage.js";
import type { UpdateInventory } from "./use-update-inventory.js";

type Group = UpdateInventory["machines"][number];
type Requests = Pick<ApiClient, "updateHarness" | "installAntigravity" | "reviewedRunnerUpdate">;
type Kind = "desktop" | "runner" | "harness" | "antigravity";
type State = "Queued" | "Installing" | "Verified" | "Skipped" | "Failed" | "Unverified" | "Deferred";

// Persist receipts, never executable requests. Retry always builds new offers from
// the current viewer's live inventory. Paths and release handles stay in memory.
export interface UpdateResult {
  id: string;
  runnerId: string;
  kind: Kind;
  name: string;
  from: string;
  to: string;
  state: State;
  detail: string;
  digest?: string;
}

type Install =
  | { kind: "desktop"; version: string; prereleaseUpdates: boolean; releaseUrl: string }
  | { kind: "runner"; boxId: string; from: string | null; version: string; target: RunnerUpdateTarget }
  | { kind: "harness"; agentId: string; installationId: string; offerId: string }
  | { kind: "antigravity"; offerId: string };

export interface UpdateChoice extends Omit<UpdateResult, "state"> {
  machine: string;
  source: string;
  install?: Install;
}

const key = (owner: string) => "wollipog.updates.v1." + owner;
export function updateHistory(scope: string, owner: string) {
  return {
    load(): UpdateResult[] {
      try {
        const rows: unknown = JSON.parse(loadInstanceStorageValue(key(owner), scope) ?? "[]");
        if (!Array.isArray(rows) || !rows.every(item => item &&
          ["id", "runnerId", "kind", "name", "from", "to", "state", "detail"].every(field => typeof item[field] === "string") &&
          (item.digest === undefined || typeof item.digest === "string"))) return [];
        return rows;
      } catch { return []; }
    },
    save: (rows: UpdateResult[]) => saveInstanceStorageValue(key(owner), JSON.stringify(rows), scope),
    clear: () => removeInstanceStorageValue(key(owner), scope),
  };
}

function desktopChoice(inventory: UpdateInventory): UpdateChoice {
  const { desktop, machines, local } = inventory;
  const status = desktop.status;
  const check = status?.lastCheck;
  const to = check?.state === "available" ? check.version : "";
  const blocked = machines.some(g => (g.bundled || !!g.machine.box) && g.active);
  const reason = !desktop.desktop ? "The deployment owner updates the web app and server."
    : !status?.checksAllowed || desktop.failure?.action === "check" ? "Check the desktop update settings."
    : !to ? check ? "Up to date." : "Check for updates first."
    : !status.reviewedInstall || status.install.mode !== "inPlace" ? "Update manually from About."
    : desktop.checking || desktop.installing || desktop.savingPrerelease ? "An update or check is in progress."
    : local && blocked ? "Finish work on local and SSH Machines before restarting." : "";
  const install = !reason && status && check?.state === "available" && updateCheckMatchesStatus(check, status)
    ? { kind: "desktop" as const, version: to, releaseUrl: check.releaseUrl, prereleaseUpdates: !!status.prereleaseUpdates } : undefined;
  const bundled = machines.find(g => g.bundled);
  return { id: "desktop", runnerId: bundled?.machine.runnerId ?? "", kind: "desktop",
    name: desktop.desktop ? "Wollipog Desktop" : "Wollipog Server", machine: bundled?.machine.name ?? "Wollipog",
    from: status?.currentVersion ?? "", to, install,
    source: install ? `${install.prereleaseUpdates ? "Prereleases Included" : "Stable"} · ${install.releaseUrl}` : "",
    detail: install ? "Restarts the app, local server and bundled runner. SSH Machines reconnect on their previous builds." :
      reason || "The release channel changed. Check again." };
}

function runnerBlock({ machine, canRediscover, active, bundled }: Group) {
  const { box, runner } = machine;
  return bundled ? "Included with the desktop app." : !box ? "Managed externally. Use the original installer."
    : !canRediscover ? machine.online ? "Check the SSH connection and admin access." : "Machine offline."
    : active || runner?.antigravitySetup?.managedInstall?.operation?.status === "running" ? "Finish active work first."
    : !runner?.version || runner.protocolVersion == null ? "Check the installed runner version."
    : runner.protocolVersion > PROTOCOL_VERSION ? "The runner uses a newer protocol." : "";
}

function runnerChoice(group: Group, target?: RunnerUpdateTarget): UpdateChoice {
  const { machine, runnerEntry } = group;
  const { runnerId, name, box, runner } = machine;
  const from = runner?.version ?? "";
  const reason = runnerBlock(group);
  const install = !reason && box && target ? { kind: "runner" as const, boxId: box.boxId,
    from: box.deployedVersion ?? null, version: from, target } : undefined;
  return { kind: "runner", name: runnerEntry.source, id: JSON.stringify([runnerId, "runner"]), runnerId,
    machine: name, from, to: target?.releaseTag ?? "", digest: target?.sha256, install,
    source: target ? [target.source === "staged" ? "Staged Build" : "Release Cache", target.triple,
      (box?.deployedVersion ?? "Unknown build") + " → " + target.sha256.slice(0, 16)].join(" · ") : "",
    detail: reason || "Restarts this runner and checks its connection and harnesses." };
}

function harnessChoices(group: Group): UpdateChoice[] {
  const { machine } = group;
  return group.harnesses.map(entry => {
    const { agent, installed, available } = entry;
    const setup = machine.runner?.antigravitySetup;
    const agy = entry.id === "antigravity";
    const offerId = agy ? setup?.managedInstall?.latest?.offerId : agent?.update?.offerId;
    let install: Install | undefined;
    if (entry.actionable && offerId && installed && available && installed !== available) {
      if (agy && setup?.managedInstall?.available && setup.executable?.source === "managed") {
        install = { kind: "antigravity", offerId };
      } else if (agent?.installation) {
        install = { kind: "harness", agentId: agent.id, installationId: agent.installation.id, offerId };
      }
    }
    return { name: entry.name, machine: machine.name, runnerId: machine.runnerId,
      id: JSON.stringify([machine.runnerId, entry.id]), kind: agy ? "antigravity" : "harness",
      source: agy ? [entry.source, setup?.executable?.path].filter(Boolean).join(" · ") : entry.source,
      from: installed ?? "", to: available ?? "", install,
      detail: install ? "For new sessions. No restart." : [entry.status, entry.guidance].filter(Boolean).join(" · ") };
  });
}

export function machineLabel(inventory: UpdateInventory, id: string) {
  const name = inventory.machines.find(group => group.machine.runnerId === id)?.machine.name;
  if (!name) return id;
  return inventory.machines.some(group => group.machine.name === name && group.machine.runnerId !== id)
    ? name + " (" + id + ")" : name;
}

/** Resolve the controlling instance's actual binary, including same-version rebuilds.
 * An older server cannot interpret review as an ordinary update. */
export async function prepareChoices(inventory: UpdateInventory, api: Requests, serverVersion?: string | null): Promise<UpdateChoice[]> {
  const groups = await Promise.all(inventory.machines.map(async group => {
    const machine = group.machine;
    let runner = runnerChoice(group);
    if (machine.box && !runnerBlock(group)) {
      try {
        const offer = await api.reviewedRunnerUpdate(machine.box.boxId, {
          action: "review", runnerId: machine.runnerId, from: machine.box.deployedVersion ?? null, version: runner.from,
        });
        if (offer.status === "ready" && /^[a-f0-9]{64}$/.test(offer.target.sha256)) runner = runnerChoice(group, offer.target);
        else runner.detail = "This runner already has the current build.";
      } catch (error) {
        runner.detail = error instanceof ApiError && error.status === 409 ? "Finish active work and check the Machine."
          : "Build unavailable. Check Connections and the server version.";
      }
    }
    return [runner, ...harnessChoices(group)];
  }));
  const desktop = desktopChoice(inventory);
  if (!inventory.desktop.desktop) desktop.from = serverVersion ?? "";
  return [desktop, ...groups.flat()].map(choice => choice.runnerId
    ? { ...choice, machine: machineLabel(inventory, choice.runnerId) } : choice);
}

function currentChoice(inventory: UpdateInventory, choice: UpdateChoice) {
  if (choice.kind === "desktop") return desktopChoice(inventory);
  const group = inventory.machines.find(g => g.machine.runnerId === choice.runnerId);
  if (!group) return;
  return choice.install?.kind === "runner" ? runnerChoice(group, choice.install.target)
    : harnessChoices(group).find(c => c.id === choice.id);
}

export function stillOffered(inventory: UpdateInventory, choice: UpdateChoice): boolean {
  if (!inventory.connected || !choice.install) return false;
  const current = currentChoice(inventory, choice);
  return !!current?.install && current.from === choice.from && current.to === choice.to &&
    (current.runnerId ? machineLabel(inventory, current.runnerId) : current.machine) === choice.machine &&
    current.source === choice.source && current.runnerId === choice.runnerId &&
    JSON.stringify(current.install) === JSON.stringify(choice.install);
}

type Outcome = Pick<UpdateResult, "state" | "detail">;
const verified: Outcome = { state: "Verified", detail: "Installed and checked." };
const unknown: Outcome = { state: "Unverified", detail: "Check the installed version before retrying." };
const changed: Outcome = { state: "Deferred", detail: "Availability or access changed. Review again." };

function observed(row: UpdateResult, inventory: UpdateInventory): Outcome | undefined {
  if (!inventory.connected || !row.to) return;
  if (row.kind === "desktop") return inventory.desktop.status?.currentVersion === row.to ? verified : undefined;
  const group = inventory.machines.find(g => g.machine.runnerId === row.runnerId);
  const { runner, box, online } = group?.machine ?? {};
  if (row.kind === "runner" && box?.status === "failed") return { state: "Failed", detail: "Check the SSH connection in Machines." };
  if (!group || !online || !runner?.agentsRefreshed || (box && box.status !== "online")) return;
  if (row.kind === "runner") {
    if (!row.digest || box?.deployedVersion !== row.digest.slice(0, 16)) return;
    if (box.harnessReadiness?.state === "failed") return { state: "Unverified", detail: "The runner connected but harness checks failed." };
    return box.harnessReadiness?.state === "ready" ? verified : undefined;
  }
  if (row.kind === "antigravity") {
    const setup = runner.antigravitySetup;
    const managed = setup?.managedInstall;
    if (managed?.operation?.status === "running") return;
    if (!managed?.activeCheckFailed && managed?.active?.version === row.to &&
      setup?.executable?.source === "managed" && setup.executable.version === row.to) return verified;
    if (managed?.operation?.status === "failed" && managed.operation.targetVersion === row.to) {
      return { state: "Failed", detail: "Check Google Antigravity in Machines." };
    }
    return;
  }
  const item = group.harnesses.find(entry => JSON.stringify([row.runnerId, entry.id]) === row.id);
  if (item?.agent?.version === row.to && item.agent.source === "discovered" &&
      item.agent.context?.kind === "native" && item.agent.update?.status === "up_to_date" &&
      !item.agent.update.managedExternally) return verified;
}

/** Reopening never replays a request. Reconcile against current discovery before
 * presenting outstanding work for renewed consent. */
export function reconcile(rows: UpdateResult[], inventory: UpdateInventory, serverVersion?: string | null): UpdateResult[] {
  return rows.map(row => {
    if (row.state === "Verified" || row.state === "Skipped") return row;
    const result = observed(row, inventory);
    if (row.kind === "desktop" && result?.state === "Verified" && inventory.local) {
      const local = inventory.machines.find(group => group.bundled && group.machine.runnerId === row.runnerId);
      if (serverVersion !== row.to || (row.runnerId && (!local?.machine.online || local.machine.runner?.version !== row.to))) {
        return { ...row, state: "Unverified", detail: "Confirm the local server and bundled runner versions after restart." };
      }
    }
    if (result?.state === "Verified" || (row.state === "Unverified" && result)) return { ...row, ...result };
    if (row.state === "Installing") return { ...row, ...(result ?? unknown) };
    return row.state === "Queued" ? { ...row, ...changed } : row;
  });
}

type Read = () => UpdateInventory | null;
async function waitForReport(row: UpdateResult, read: Read, operationId?: string): Promise<Outcome> {
  const until = Date.now() + 360_000;
  while (Date.now() < until) {
    const inventory = read();
    if (!inventory) return unknown;
    const operation = inventory.machines.find(g => g.machine.runnerId === row.runnerId)?.machine.runner?.antigravitySetup?.managedInstall?.operation;
    if (operationId && operation?.operationId === operationId && operation.status === "failed") {
      return { state: "Failed", detail: "Check Google Antigravity in Machines." };
    }
    const result = observed(row, inventory);
    if (result && (!operationId || operation?.operationId === operationId)) return result;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return unknown;
}

async function apply(choice: UpdateChoice, row: UpdateResult, api: Requests, read: Read,
  installDesktop: typeof installReviewedDesktopUpdate): Promise<Outcome> {
  const { install, runnerId } = choice;
  if (!install) return changed;
  try {
    switch (install.kind) {
      case "harness": {
        const { agentId, installationId, offerId } = install;
        const response = await api.updateHarness(runnerId, { agentId, installationId, offerId });
        return response.version === row.to ? verified : unknown;
      }
      case "antigravity": {
        const response = await api.installAntigravity(runnerId, install.offerId);
        const operation = response.setup?.managedInstall?.operation;
        return operation ? waitForReport(row, read, operation.operationId) : unknown;
      }
      case "runner": {
        const { boxId, from, version, target } = install;
        const result = await api.reviewedRunnerUpdate(boxId, { action: "install", runnerId, from, version, target });
        if (result.status === "already_current") return changed;
        return result.status === "started" && result.target.sha256 === row.digest ? waitForReport(row, read) : unknown;
      }
      case "desktop": {
        const result = await installDesktop(install);
        if (result.outcome === "heldForWork") return { state: "Deferred", detail: "Finish active work before restarting." };
        if (result.outcome === "current") return changed;
        return { state: "Unverified", detail: "Check the installed version after restart." };
      }
    }
  } catch (error) {
    if (install.kind !== "desktop" && (!(error instanceof ApiError) || error.status >= 500)) return unknown;
    return { state: "Failed", detail: install.kind === "desktop" ? "Check local and SSH Machines and review the release again."
      : "Check permissions, active work and release availability before retrying." };
  }
}

export function outstanding(row: UpdateResult) {
  return row.state !== "Verified" && row.state !== "Skipped";
}

export async function runUpdates(options: {
  choices: UpdateChoice[]; selected: Set<string>; previous: UpdateResult[]; deferred?: Set<string>;
  api: Requests; read: Read; save: (rows: UpdateResult[]) => boolean;
  installDesktop?: typeof installReviewedDesktopUpdate;
}) {
  const { choices, selected, previous, api, read, save, installDesktop = installReviewedDesktopUpdate } = options;
  const pending = choices.filter(item => item.install && selected.has(item.id));
  const rows: UpdateResult[] = previous.filter(row => row.state === "Verified" || !choices.some(c => c.id === row.id));
  for (const choice of choices) {
    if (rows.some(r => r.id === choice.id)) continue;
    const { id, runnerId, kind, name, from, to, digest } = choice;
    const selectedNow = pending.includes(choice);
    const prior = previous.find(row => row.id === id && outstanding(row));
    if (!selectedNow && prior) { rows.push(prior); continue; }
    if (!selectedNow && options.deferred?.has(id)) {
      rows.push({ id, runnerId, kind, name, from, to, digest, state: "Deferred", detail: "Restart deferred. Review when ready." });
      continue;
    }
    rows.push({ id, runnerId, kind, name, from, to, digest, state: selectedNow ? "Queued" : "Skipped",
      detail: selectedNow ? "Waiting to start." : choice.install ? "Not selected." : "See the inventory for details." });
  }
  // Run harnesses before any restarts. A desktop upgrade invalidates the
  // controlling build. Leave runner deployments for review on the new instance.
  const order = { harness: 0, antigravity: 0, desktop: 1, runner: 2 };
  const uncertain = new Set<string>();
  let restarted = false;
  for (const choice of pending.sort((a, b) => order[a.kind] - order[b.kind])) {
    const row = rows.find(r => r.id === choice.id)!;
    if (row.state !== "Queued") continue;
    const inventory = read();
    if (restarted) Object.assign(row, { state: "Deferred", detail: "Review the runner build after restart." });
    else if (!inventory || !stillOffered(inventory, choice)) Object.assign(row, changed);
    else if (uncertain.has(row.runnerId) || (row.kind === "desktop" && uncertain.size)) {
      Object.assign(row, { state: "Deferred", detail: "Verify the earlier update before continuing." });
    } else {
      row.state = "Installing";
      row.detail = row.kind === "desktop" ? "Preparing to restart…" : "Installing and verifying…";
      if (!save(rows)) return false;
      const outcome = await apply(choice, row, api, read, installDesktop);
      Object.assign(row, outcome);
      if (outcome.state === "Unverified") {
        uncertain.add(row.runnerId);
        if (row.kind === "desktop") restarted = true;
      }
    }
    if (!save(rows)) return false;
  }
  return true;
}
