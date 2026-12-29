import {
  ANTIGRAVITY_AGENT_ID, PROTOCOL_VERSION, antigravityVersionNewer, runnerSupportsProtocol, type AgentDefinition, type RunnerView,
} from "@wollipog/protocol";
import type { RunnerUpdateTarget } from "./api.js";
import { agentDisplayName, harnessUpdateLabel } from "./agent-presentation.js";
import { antigravitySetupPresentation, antigravitySetupVisible, antigravitySignInRunning } from "./antigravity-setup.js";
import { machineAgentGroups } from "./machine-agents.js";
import { harnessUpdateGuidance, runnerOutdated, type MachineListEntry } from "./runners.js";

export { readLocalRunnerStatus } from "./local-runner.js";
export { machineListEntries } from "./runners.js";

export function harnessOffer(runner: RunnerView, agent: AgentDefinition) {
  const offerId = agent.update?.offerId;
  const installation = agent.installation;
  const manager = agent.update?.releaseManager;
  const release = manager ? agent.update?.latestPublishedVersion : agent.update?.latestKnownCompatibleVersion;
  return offerId && installation && release && agent.source === "discovered" &&
    agent.context?.kind === "native" && agent.update?.status === "update_available" &&
    !agent.update.managedExternally && runnerSupportsProtocol(runner.protocolVersion, manager ? "verifiedHarnessReleases" : "harnessUpdates")
    ? { offerId, installation, release, manager } : null;
}

export interface UpdateEntry {
  id: string;
  name: string;
  source: string;
  installed?: string;
  available?: string;
  status: string;
  guidance?: string;
  actionable?: boolean;
  attention?: boolean;
  agent?: AgentDefinition;
}

export interface BuildCheck {
  target?: RunnerUpdateTarget;
  error?: string;
}

export function buildSource(target: RunnerUpdateTarget) {
  return [target.source === "staged" ? "Staged Build" : "Release Cache", target.triple, target.sha256.slice(0, 16)].join(" · ");
}

/** A runner report is a snapshot. Keep its versions on reconnect but never act on stale offers. */
export function machineUpdates(machine: MachineListEntry, connected: boolean, active: boolean, bundled: boolean, admin: boolean,
  checks?: ReadonlyMap<string, BuildCheck>, idle = false) {
  const { runner, box } = machine;
  const online = connected && machine.online && (!box || box.status === "online");
  const manageable = online && runner?.canManage === true;
  // Rediscovery and ordinary harness updates require a personal organization admin and
  // Machine access. Antigravity setup is also available to scoped Machine managers.
  const canRediscover = manageable && admin;
  const old = runnerOutdated(runner?.protocolVersion);
  // Even parked sessions block the SSH lifecycle. They do not hold an active
  // provider process, so harness-only updates remain available.
  const idleSSH = !!box && idle;
  const runnerBlock = bundled ? "Included with the desktop app." : !box ? "Managed externally. Use the original installer."
    : !canRediscover ? online ? "Check the SSH connection and admin access." : "Machine offline."
    : idleSSH ? "SSH restarts require all sessions to finish, including idle sessions."
    : active || runner?.antigravitySetup?.managedInstall?.operation?.status === "running" ? "Finish active work first."
    : !runner?.version || runner.protocolVersion == null ? "Check the installed runner version."
    : runner.protocolVersion > PROTOCOL_VERSION ? "The runner uses a newer protocol." : "";
  const buildKey = !runnerBlock && box && runner ? JSON.stringify([machine.runnerId, box.boxId, box.createdAt,
    box.sshTarget, box.deployedVersion, runner.connectedAt, runner.version, runner.protocolVersion]) : undefined;
  const check = buildKey ? checks?.get(buildKey) : undefined;
  const target = check?.target;
  const runnerEntry: UpdateEntry = {
    id: "runner", name: machine.name, installed: runner?.version,
    available: target?.releaseTag,
    source: bundled ? "Bundled Runner" : box ? "Managed SSH Runner" : "External Runner",
    status: !connected ? "Disconnected" : box?.status === "failed" ? "Connection Failed"
      : box?.status === "deploying" || box?.status === "bootstrapping" ? "Connecting"
      : !online ? "Offline" : old ? "Update Required" : runner?.protocolVersion == null ? "Compatibility Unknown"
      : bundled ? "Included with Desktop" : target ? "Update Available" : check?.error ? "Check Failed"
      : box ? "Compatible" : "Managed Externally",
    guidance: target ? buildSource(target) : check?.error ?? (bundled ? "Updates with the desktop app." : box
      ? old && active ? "Updating the runner may interrupt active sessions." : "Review runner compatibility in Connections."
      : "Use the original installer and restart the runner after work finishes."),
    attention: old || !!check?.error || !online || runner?.protocolVersion == null || !!box?.lastError || machine.readinessNeedsAttention,
    actionable: !!target,
  };
  const harnesses: UpdateEntry[] = [];
  if (runner) {
    const busy = active || runner.antigravitySetup?.managedInstall?.operation?.status === "running";
    const fresh = online && runner.agentsRefreshed === true;
    const pending = !online ? "Offline" : !fresh ? "Awaiting Discovery" : null;
    const setup = antigravitySetupVisible(runner) ? runner.antigravitySetup : undefined;
    const seen = new Set<string>();
    for (const { agent, status } of machineAgentGroups(runner.agents, online).listed) {
      if (setup && agent.id === ANTIGRAVITY_AGENT_ID && agent.source !== "config") continue;
      const id = agent.installation ? "installation:" + agent.installation.id : "agent:" + agent.id;
      if (seen.has(id)) continue;
      seen.add(id);
      const info = agent.update;
      const offer = harnessOffer(runner, agent);
      const published = info?.status === "update_available";
      const actionable = !!offer && fresh && canRediscover && !busy;
      const blocked = offer && (!canRediscover ? "Admin Required" : busy ? "Waiting for Idle Machine" : null);
      harnesses.push({
        id, name: agentDisplayName(agent, runner.agents), agent,
        installed: info?.installedVersion ?? agent.version,
        available: offer?.release ?? info?.latestPublishedVersion ?? info?.latestKnownCompatibleVersion,
        source: [info?.evidenceSource || agent.source || "Unknown Source", agent.installation?.path].filter(Boolean).join(" · "),
        status: pending ?? blocked ?? (published && !offer ? "New Release Published"
          : info ? harnessUpdateLabel(info, true) : "Check Unavailable"),
        guidance: pending ? "Showing the last report. Reconnect and rediscover to check again."
          : published && !offer ? "No verified installation offer. Review the installation in Agent Details."
          : blocked ? canRediscover ? "Finish live sessions and other updates first." : "Ask an owner or admin of the personal organization to update this installation."
          : status === "update_required" ? "This version requires a compatibility upgrade."
          : !actionable && info?.status !== "up_to_date" ? harnessUpdateGuidance(agent, runner.os) || "Check with the installation manager." : undefined,
        actionable, attention: status === "update_required" || (!actionable && (!!pending || info?.status !== "up_to_date")),
      });
    }
    if (setup) {
      const { install, phase } = antigravitySetupPresentation(runner, online);
      const managed = setup.managedInstall;
      const check = managed?.releaseCheck?.status;
      const externalRelease = setup.executable?.source !== "managed" && setup.executable?.version && managed?.latest &&
        antigravityVersionNewer(managed.latest.version, setup.executable.version);
      const blocked = busy || antigravitySignInRunning(setup) || phase === "signing_in";
      const actionable = !!(manageable && !managed?.activeCheckFailed && install?.managedActive && install.updateTo && !blocked &&
        !check && managed?.latest?.offerId && runnerSupportsProtocol(runner.protocolVersion, "verifiedHarnessReleases"));
      if (setup.executable || install?.activeVersion || install?.failed || install?.running) harnesses.push({
        id: "antigravity", name: "Google Antigravity", installed: setup.executable?.version ?? install?.activeVersion,
        source: install?.managedActive ? "Google Managed Release" : "External Installation",
        available: managed?.latest?.version,
        status: !online ? "Offline" : install?.running ? "In Progress" : install?.failed || managed?.activeCheckFailed ? "Installation Failed"
          : check === "pinned" ? "Pinned by Machine Policy" : check === "disabled" ? "Checks Disabled" : check === "failed" ? "Check Failed"
          : externalRelease ? "New Release Published" : actionable ? "Update Available" : install?.updateTo ? blocked ? "Waiting for Idle Machine" : "New Release Published"
          : !install?.managedActive ? "Managed Externally" : managed?.latest ? "Up to Date" : "Check Unavailable",
        actionable, attention: !online || !!managed?.activeCheckFailed || !!install?.failed || !!check || !!externalRelease || (!actionable && !!install?.updateTo),
        guidance: externalRelease || (install?.updateTo && !blocked && !actionable)
          ? "No verified installation offer. Open Google Antigravity for manual guidance."
          : "Open Google Antigravity in the Machine’s Agents section.",
      });
    }
    for (const target of runner.executionTargets ?? []) {
      if (target.adapter === "host") continue;
      for (const item of target.harnessInstallations ?? []) harnesses.push({
        id: JSON.stringify([target.id, item.id]), name: item.agentId, installed: item.version,
        source: target.name + " · " + item.provenance, status: online ? "Managed Externally" : "Offline",
        guidance: "Update the target environment with its manager, then rediscover.", attention: true,
      });
    }
  }
  const reviewRunner = !!target || (old && canRediscover && !!box && !bundled);
  return { machine, runnerEntry, harnesses, manageable, canRediscover, active, bundled, runnerBlock, buildKey, reviewRunner, idleSSH };
}
