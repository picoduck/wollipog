import type { AgentDefinition, AutomaticUpdateChange, HarnessUpdateAssessment, MachineUpdates, RunnerView } from "@wollipog/protocol";

export function fixturePolicies(runner: RunnerView) {
  const machines: MachineUpdates[] = updateMachines(runner, "bulk").map((machine, index) => ({
    runnerId: machine.runnerId, name: machine.displayName!, revision: "0", excluded: false,
    targets: [{
      id: "codex", name: "Codex", source: "Machine-approved release · /opt/approved/codex",
      hours: 24, policy: "notify", supported: index === 9 ? null : "idle",
    }],
    activity: [{
      name: "Codex · Machine-approved release · /opt/approved/codex", at: 1780000000000 - index * 60000,
      from: index === 3 ? "1.0.0-" + "preview".repeat(12) : "1.0.0", to: "2.0.0",
      outcome: index === 0 ? "Deferred" : index === 1 ? "Failed" : "Installed",
      detail: index === 0 ? "Waiting for work and pending decisions to finish."
        : index === 1 ? "Check the release source. Automatic retry in 1 hour." : "Rediscovery verified the installed version.",
    }],
  }));
  machines[1]!.targets.unshift({ id: "runner", name: "Managed SSH Runner", source: "Wollipog release cache · x86_64-unknown-linux-gnu",
    policy: "notify", hours: 24, supported: "download" });
  return {
    automaticUpdates: async () => structuredClone(machines),
    changeAutomaticUpdates: async (input: AutomaticUpdateChange) => {
      const machine = machines.find(m => m.runnerId === input.runnerId)!;
      if (machine.revision !== input.revision) throw new Error("Stale revision");
      machine.revision = String(Number(machine.revision) + 1);
      if ("excluded" in input) {
        machine.excluded = input.excluded;
        for (const target of machine.targets) target.policy = "notify";
      } else {
        const target = machine.targets.find(item => item.id === input.id)!;
        target.policy = input.policy;
        target.hours = input.hours;
      }
      return structuredClone(machines);
    },
  };
}

export function updateMachines(base: RunnerView, mode: string | null): RunnerView[] {
  const current = mode === "current";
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
  if (mode === "runner-only") return [{ ...studio, runnerId: "studio-2", displayName: "Build Lab", agents: [] }];
  const ssh = mode === "ssh-idle" || mode === "ssh-stopped";
  if (mode === "parked" || mode === "resident" || ssh) {
    const used = mode === "resident" ? 1 : 0;
    studio.capacity = {
      configuredUnits: 4, usedUnits: used, revision: 1, authority: "control_plane",
      dimensions: {
        activeTurns: { used: 0, limit: 4, available: 4 },
        residentProcessUnits: { used, limit: 4, available: 4 - used },
        retainedSessions: { used: 1, limit: null, available: null },
        parkedSessions: 1 - used, idleProcessPolicy: "retain",
      },
    };
    return [ssh ? { ...studio, runnerId: "studio-2", displayName: "Build Lab" } : studio];
  }
  if (current) return [studio];
  if (mode === "bulk") {
    return Array.from({ length: 10 }, (_, index) => ({
      ...studio, runnerId: "studio-" + (index + 1),
      displayName: ["Design Studio", "Build Lab", "Testing Laptop", "Remote " + "Workstation".repeat(9)][index] ?? "Studio " + (index + 1),
      agents: [{ ...codex, version: index === 3 ? "1.0.0-" + "preview".repeat(12) : "1.0.0" }],
      ...(index === 9 ? { status: "offline" as const } : {}),
    }));
  }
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
