import { killTree, spawnAgent, trackPendingKill, type AgentProcess, type SpawnAgentOptions } from "../spawn.js";

// One daemon per process. Stopping the coordinator prevents another pass, but the current
// pass can still resume between probes, after the final descendant sweep has started.
let stopped = false;
/** In the probe worker, the words it shares with the main thread. See `launchDiscoveryProbe`. */
let launchGate: Int32Array | undefined;
const LAUNCHING = 1;
const STOPPED = 2;
/** What the gate's three words hold: the two bits above, the probe that is launching, and since when. */
const STATE = 0;
const PROBE = 1;
const SINCE = 2;
const WORDS = 3;
/** The clock both threads read, in milliseconds, as far as it fits into a word. */
const CLOCK_RANGE = 2 ** 31;
const clock = () => Number(process.hrtime.bigint() / 1_000_000n % BigInt(CLOCK_RANGE));
/** Launching is synchronous and takes milliseconds. Only a stuck worker reaches this. */
const LAUNCH_IN_PROGRESS_WAIT_MS = 1_000;
const active = new Set<AgentProcess>();
const cancelled = new WeakSet<AgentProcess>();
let stopProbeWorker: (() => Promise<boolean>) | undefined;
interface LaunchObserver {
  /** Which probe is launching. */
  probe(): number;
  /** A process exists, created between these two times. */
  launched(child: AgentProcess, from: number, to: number): void;
}
let observer: LaunchObserver | undefined;

/** The probe worker's client registers how to cancel what runs there. */
export function onDiscoveryShutdown(stop: () => Promise<boolean>): void {
  stopProbeWorker = stop;
}

/** The probe worker reports each process before the gate says that its launch is over. */
export function observeDiscoveryProbeLaunches(observe: LaunchObserver): void {
  observer = observe;
}

export function createProbeLaunchGate(): Int32Array {
  return new Int32Array(new SharedArrayBuffer(WORDS * Int32Array.BYTES_PER_ELEMENT));
}

export function adoptProbeLaunchGate(gate: Int32Array): void {
  launchGate = gate;
}

/** The launch the other thread is in the middle of, and for how long. A thread that died in the
 * middle of one leaves this set: it may have created a process that it never reported. */
export function probeLaunchInProgress(gate: Int32Array): { probe: number; forMs: number } | undefined {
  if ((Atomics.load(gate, STATE) & LAUNCHING) === 0) return undefined;
  return { probe: Atomics.load(gate, PROBE), forMs: (clock() - Atomics.load(gate, SINCE) + CLOCK_RANGE) % CLOCK_RANGE };
}

/** Let the other thread begin no further launch. One that is in progress goes on. */
export function stopProbeLaunches(gate: Int32Array): void {
  Atomics.or(gate, STATE, STOPPED);
}

/** Stop another thread from launching. True means that no launch is in progress: one that was has
 * finished, so its process exists and the shutdown message will find it. False means that one is
 * stuck, and the caller must stop that thread. No other launch can begin in either case.
 * This blocks the calling thread, which is acceptable only because the runner is stopping. */
export function closeProbeLaunchGate(gate: Int32Array, waitMs = LAUNCH_IN_PROGRESS_WAIT_MS): boolean {
  stopProbeLaunches(gate);
  const deadline = performance.now() + waitMs;
  while (probeLaunchInProgress(gate)) {
    const left = deadline - performance.now();
    if (left <= 0) return false;
    Atomics.wait(gate, STATE, LAUNCHING | STOPPED, left);
  }
  return true;
}

export function discoveryStopped(): boolean {
  return stopped || (launchGate !== undefined && (Atomics.load(launchGate, STATE) & STOPPED) !== 0);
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
    // Written first, so that whoever sees the launch in progress also sees whose it is. No other
    // launch can be in progress: this thread is the only one that launches, one at a time.
    Atomics.store(launchGate, PROBE, observer?.probe() ?? 0);
    Atomics.store(launchGate, SINCE, clock());
    if (Atomics.compareExchange(launchGate, STATE, 0, LAUNCHING) !== 0) throw new DiscoveryStoppedError();
  }
  try {
    const from = Date.now();
    const child = launch();
    observer?.launched(child, from, Date.now());
    active.add(child);
    child.once("close", () => active.delete(child));
    return child;
  } finally {
    if (launchGate) {
      Atomics.and(launchGate, STATE, ~LAUNCHING);
      Atomics.notify(launchGate, STATE);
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
