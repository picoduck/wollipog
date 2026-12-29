import React from "react";
import type { AgentDefinition, RunnerView } from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { harnessOffer } from "../update-inventory.js";
import { useFeedback } from "./FeedbackProvider.js";

/** One confirmation and one exact runner-bound offer on both Updates and Agent Details. */
export function useHarnessUpdate(runner: RunnerView, agent: AgentDefinition, machineName: string, name: string) {
  const api = useApi();
  const { confirm, showToast } = useFeedback();
  const offer = harnessOffer(runner, agent);
  if (!offer) return {};
  const { release, installation, offerId, manager } = offer;
  const update = () => void confirm({
    title: "Update Harness",
    message: manager
      ? `Update ${agent.name} on ${machineName} from v${agent.version} to v${release} using ${agent.update?.evidenceSource}? Compatibility will be checked after activation.`
      : `Activate ${name} version ${release} on ${machineName} for new sessions? The previous file will stay on this Machine.`,
    details: <div className="code-well"><pre>{installation.path}</pre></div>,
    confirmLabel: "Update Harness",
    progress: "Verifying files, activating the release and rediscovering the harness…",
    onConfirm: async () => {
      const result = await api.updateHarness(runner.runnerId, { agentId: agent.id, installationId: installation.id, offerId });
      showToast(`Rediscovery verified version ${result.version} on ${machineName}.`, { tone: "success" });
    },
  });
  return { update, release };
}
