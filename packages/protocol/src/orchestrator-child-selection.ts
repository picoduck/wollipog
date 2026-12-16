import {
  agentAvailableForRunnerDefault, agentHarnessIdentityKey, exactAgentHarnessIdentityKey, isRetiredCodexExec,
  resolveAgentHarnessRow, type AgentCapabilities, type AgentDefinition, type AgentHarnessIdentity,
  type OrchestratorCampaignPolicy, type RunnerView,
} from "./index.js";

type ChildSelection = Partial<Pick<OrchestratorCampaignPolicy["behavior"], "childHarness" | "childModel" | "childEffort">>;

export function agentHarnessIdentityFor(agent: Pick<AgentDefinition, "id" | "driver" | "context">): AgentHarnessIdentity {
  return {
    agentId: agent.id,
    driver: agent.driver ?? "acp",
    context: agent.context?.kind === "wsl"
      ? { kind: "wsl", distro: agent.context.distro }
      : { kind: "native" },
  };
}

export function installationSupportsBehavior(
  installation: { identity: AgentHarnessIdentity; capabilities: AgentCapabilities },
  defaults: ChildSelection,
): boolean {
  if (defaults.childHarness && agentHarnessIdentityKey(installation.identity) !== agentHarnessIdentityKey(defaults.childHarness)) return false;
  const capabilities = installation.capabilities;
  const visible = capabilities.models.filter((model) => model.id !== "default" && !model.hidden);
  const model = defaults.childModel ? visible.find((candidate) => candidate.id === defaults.childModel) : undefined;
  if (defaults.childModel && !model) return false;
  if (!defaults.childEffort) return true;
  const effort = defaults.childEffort;
  if (model) return (model.efforts?.length ? model.efforts : capabilities.effortLevels).includes(effort);
  return capabilities.effortLevels.includes(effort) ||
    visible.some((candidate) => candidate.efforts?.includes(effort));
}

export function machineSupportsChildModel(
  runner: RunnerView,
  selection: ChildSelection,
  match: OrchestratorCampaignPolicy["childHarnessMatch"],
): boolean {
  return runner.agents.some(agent => {
    if (!agentAvailableForRunnerDefault(agent, runner.providerAccountDefaults) || !agent.capabilities || isRetiredCodexExec(agent) ||
        agent.installation?.selection === "other" || agent.harnessSelectionBlocked === true) return false;
    const identity = agentHarnessIdentityFor(agent);
    // Campaigns before #3247 also pin the Machine-local agent id.
    if (match !== "harness" && selection.childHarness &&
        exactAgentHarnessIdentityKey(identity) !== exactAgentHarnessIdentityKey(selection.childHarness)) return false;
    return installationSupportsBehavior({ identity, capabilities: agent.capabilities }, selection);
  });
}

/** The policy catalog covers every connected machine. Custom schedules need the fixed
 * choices together on each target. Only check explicit choices in a partial editor draft. */
export function customScheduleChildError(runner: RunnerView, selection: ChildSelection): string | null {
  if (runner.status !== "online") return null;
  const { childHarness, childModel, childEffort } = selection;
  const machine = runner.displayName || runner.hostname || runner.runnerId;
  const remedy = "In Orchestrator Policy, choose Automatic or another option under Behavior.";
  if (childHarness && !resolveAgentHarnessRow(runner.agents, childHarness)) {
    return `${machine} cannot run the selected Child Harness. ${remedy}`;
  }
  if (childModel && !machineSupportsChildModel(runner, { childHarness, childModel }, "harness")) {
    return `${machine} cannot run Child Model “${childModel}” with this Child Harness. ${remedy}`;
  }
  if (childEffort && !machineSupportsChildModel(runner, selection, "harness")) {
    return `${machine} cannot use Child Effort “${childEffort}” with this Child Harness and Child Model. ${remedy}`;
  }
  return null;
}
