import type { AgentDefinition, HarnessUpdateAssessment, RunnerView } from "@wollipog/protocol";

/** Idle Machines apart from the Shell fixture’s active runner. */
export function updateMachines(base: RunnerView, current: boolean): RunnerView[] {
  const agent = (id: string, name: string, update: Partial<HarnessUpdateAssessment>): AgentDefinition => ({
    ...base.agents[0]!, id, name, driver: id === "codex" ? "codex-app-server" : id === "claude" ? "claude-code" : "acp", version: "1.0.0", source: "discovered",
    installation: { id, path: "/opt/" + id, via: "path" },
    update: { managedExternally: false, evidenceSource: "npm", status: "update_available",
      checkedAt: 1, channel: "stable", guidance: "", latestPublishedVersion: "2.0.0", ...update },
  });
  const codex = agent("codex", "Codex", current
    ? { status: "up_to_date", latestPublishedVersion: "1.0.0" }
    : { releaseManager: "codex_npm", offerId: "a".repeat(64) });
  const studio: RunnerView = { ...base, runnerId: "studio-1", version: "0.29.0", displayName: "Design Studio",
    canManage: true, agentsRefreshed: true, agents: [codex] };
  if (current) return [studio];
  studio.agents.push(
    agent("claude", "Claude Code", { evidenceSource: "Anthropic" }),
    agent("pi", "Pi", { status: "check_failed", latestPublishedVersion: undefined }),
    agent("pinned", "Build Tools", { status: "managed_externally", evidenceSource: "Machine pinned-version policy" }),
    agent("external", "External Tools", { status: "managed_externally", managedExternally: true }),
    agent("disabled", "Local Tools", { status: "managed_externally", evidenceSource: "Machine update-check policy" }),
    agent("preview", "Preview", { status: "preview_channel" }),
    agent("long", "Analysis " + "Workbench".repeat(12), { latestPublishedVersion: "2.0.0-" + "preview".repeat(12) }),
  );
  return [studio, { ...studio, runnerId: "studio-2", displayName: "Testing Laptop", agents: [] },
    { ...studio, runnerId: "studio-3", displayName: "Build Server", status: "offline", agents: [codex] },
    { ...studio, runnerId: "studio-4", displayName: "Remote " + "Workstation".repeat(10), protocolVersion: 150, agents: [codex] }];
}
