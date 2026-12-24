import { killTree, spawnAgent, trackPendingKill, type AgentProcess, type SpawnAgentOptions } from "../spawn.js";

// One daemon per process. Stopping the coordinator prevents another pass, but the current
// pass can still resume between probes, after the final descendant sweep has started.
let stopped = false;
/** In the probe worker, the main thread's stop signal. It is visible at once, ahead of queued messages. */
let stopSignal: Int32Array | undefined;
const active = new Set<AgentProcess>();
const cancelled = new WeakSet<AgentProcess>();
let stopProbeWorker: (() => Promise<boolean>) | undefined;

/** The probe worker's client registers how to cancel what runs there. */
export function onDiscoveryShutdown(stop: () => Promise<boolean>): void {
  stopProbeWorker = stop;
}

export function adoptDiscoveryStopSignal(signal: Int32Array): void {
  stopSignal = signal;
}

export function discoveryStopped(): boolean {
  return stopped || (stopSignal !== undefined && Atomics.load(stopSignal, 0) !== 0);
}

/** True when shutdown ended this process. However it then exits, the result is not an answer. */
export function discoveryProbeCancelled(child: AgentProcess): boolean {
  return cancelled.has(child);
}

export function trackDiscoveryProbe(child: AgentProcess): AgentProcess {
  active.add(child);
  child.once("close", () => active.delete(child));
  return child;
}

export function spawnDiscoveryProbe(options: SpawnAgentOptions): AgentProcess {
  if (discoveryStopped()) throw new Error("Runner discovery stopped");
  return trackDiscoveryProbe(spawnAgent(options));
}

/** Register cleanup with the daemon's bounded pending-kill drain before it can exit.
 * Probe finalizers still own their individual process proofs and HOME references. */
export function shutdownDiscoveryProbes(): void {
  stopped = true;
  for (const child of active) {
    // One that already exited by itself keeps its own result; only its descendants still need ending.
    if (child.exitCode === null && child.signalCode === null) cancelled.add(child);
    killTree(child);
  }
  if (stopProbeWorker) trackPendingKill(stopProbeWorker());
}
