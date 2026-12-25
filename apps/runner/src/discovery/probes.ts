import { killTree, spawnAgent, trackPendingKill, type AgentProcess, type SpawnAgentOptions } from "../spawn.js";

// One daemon per process. Stopping the coordinator prevents another pass, but the current
// pass can still resume between probes, after the final descendant sweep has started.
let stopped = false;
/** In the probe worker, the word it shares with the main thread. See `launchDiscoveryProbe`. */
let launchGate: Int32Array | undefined;
const LAUNCHING = 1;
const STOPPED = 2;
/** Launching is synchronous and takes milliseconds. Only a stuck worker reaches this. */
const LAUNCH_IN_PROGRESS_WAIT_MS = 1_000;
const active = new Set<AgentProcess>();
const cancelled = new WeakSet<AgentProcess>();
let stopProbeWorker: (() => Promise<boolean>) | undefined;

/** The probe worker's client registers how to cancel what runs there. */
export function onDiscoveryShutdown(stop: () => Promise<boolean>): void {
  stopProbeWorker = stop;
}

export function createProbeLaunchGate(): Int32Array {
  return new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
}

export function adoptProbeLaunchGate(gate: Int32Array): void {
  launchGate = gate;
}

/** Let the other thread begin no further launch. One that is in progress goes on. */
export function stopProbeLaunches(gate: Int32Array): void {
  Atomics.or(gate, 0, STOPPED);
}

/** Stop another thread from launching. True means that no launch is in progress: one that was has
 * finished, so its process exists and the shutdown message will find it. False means that one is
 * stuck, and the caller must stop that thread. No other launch can begin in either case.
 * This blocks the calling thread, which is acceptable only because the runner is stopping. */
export function closeProbeLaunchGate(gate: Int32Array): boolean {
  stopProbeLaunches(gate);
  const deadline = performance.now() + LAUNCH_IN_PROGRESS_WAIT_MS;
  while ((Atomics.load(gate, 0) & LAUNCHING) !== 0) {
    const left = deadline - performance.now();
    if (left <= 0) return false;
    Atomics.wait(gate, 0, LAUNCHING | STOPPED, left);
  }
  return true;
}

export function discoveryStopped(): boolean {
  return stopped || (launchGate !== undefined && (Atomics.load(launchGate, 0) & STOPPED) !== 0);
}

/** True when shutdown ended this process. However it then exits, the result is not an answer. */
export function discoveryProbeCancelled(child: AgentProcess): boolean {
  return cancelled.has(child);
}

export class DiscoveryStoppedError extends Error {
  constructor() { super("Runner discovery stopped"); }
}

/** The only way a discovery probe starts. `launch` must create the process before it returns. In the
 * worker, checking for shutdown and launching are one step to the main thread. */
export function launchDiscoveryProbe(launch: () => AgentProcess): AgentProcess {
  if (stopped) throw new DiscoveryStoppedError();
  if (launchGate) {
    // No other launch can be in progress: this thread is the only one that launches, one at a time.
    if (Atomics.compareExchange(launchGate, 0, 0, LAUNCHING) !== 0) throw new DiscoveryStoppedError();
  }
  try {
    const child = launch();
    active.add(child);
    child.once("close", () => active.delete(child));
    return child;
  } finally {
    if (launchGate) {
      Atomics.and(launchGate, 0, ~LAUNCHING);
      Atomics.notify(launchGate, 0);
    }
  }
}

export function spawnDiscoveryProbe(options: SpawnAgentOptions): AgentProcess {
  return launchDiscoveryProbe(() => spawnAgent(options));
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
