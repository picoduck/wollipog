import { killTree, spawnAgent, trackPendingKill, type AgentProcess, type SpawnAgentOptions } from "../spawn.js";

// One daemon per process. Stopping the coordinator prevents another pass, but the current
// pass can still resume between probes, after the final descendant sweep has started.
let stopped = false;
const active = new Set<AgentProcess>();
let stopProbeWorker: (() => Promise<boolean>) | undefined;

/** The probe worker's client registers how to cancel what runs there. */
export function onDiscoveryShutdown(stop: () => Promise<boolean>): void {
  stopProbeWorker = stop;
}

export function discoveryStopped(): boolean {
  return stopped;
}

export function trackDiscoveryProbe(child: AgentProcess): AgentProcess {
  active.add(child);
  child.once("close", () => active.delete(child));
  return child;
}

export function spawnDiscoveryProbe(options: SpawnAgentOptions): AgentProcess {
  if (stopped) throw new Error("Runner discovery stopped");
  return trackDiscoveryProbe(spawnAgent(options));
}

/** Register cleanup with the daemon's bounded pending-kill drain before it can exit.
 * Probe finalizers still own their individual process proofs and HOME references. */
export function shutdownDiscoveryProbes(): void {
  stopped = true;
  for (const child of active) killTree(child);
  if (stopProbeWorker) trackPendingKill(stopProbeWorker());
}
