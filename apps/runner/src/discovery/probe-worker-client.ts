import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { getAsset, isSea } from "node:sea";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SHARE_ENV, Worker } from "node:worker_threads";
import type { AgentContext, AgentDefinition, AgentModel } from "@wollipog/protocol";
import type { CodexProbeObserver } from "../codex-probe.js";
import { createWorkerProviderContainment, type ProviderContainmentHandle, type WorkerProviderContainment } from "../linux-cgroup.js";
import { currentProviderHomeRunnerMarker } from "../provider-home-lease-evidence.js";
import { trackPendingKill } from "../spawn.js";
import type { AcpInitializeProbeInput, AcpInitializeProbeResult } from "./acp-probe.js";
import type { PiRpcDiscoveryResult } from "./pi-rpc.js";
import { ProbeLaunches, type ProbeLaunchReport } from "./probe-launches.js";
import type { ExecOptions, ExecResult, ProbeOutcome, ProbeReport } from "./probe-exec.js";
import {
  closeProbeLaunchGate, createProbeLaunchGate, discoveryStopped, onDiscoveryShutdown, probeLaunchInProgress, stopProbeLaunches,
} from "./probes.js";
import type { ResolvedLaunch } from "./resolve.js";

export const PROBE_WORKER_ASSET = "wollipog/discovery-probe-worker-v1";

/** Every probe the worker can run. Input and value are plain data. */
export interface DiscoveryProbeJobs {
  exec: { input: { command: string; args: string[]; tracked: boolean; options: ExecOptions }; value: ExecResult };
  "pi-rpc": {
    input: { launch: ResolvedLaunch; context: AgentContext; cwd?: string; timeoutMs?: number;
      env?: Record<string, string>; installationOnly?: boolean };
    value: PiRpcDiscoveryResult;
  };
  "codex-models": { input: { agent: AgentDefinition }; value: AgentModel[] };
  "claude-models": { input: { agent: AgentDefinition }; value: AgentModel[] };
  "acp-initialize": { input: AcpInitializeProbeInput; value: AcpInitializeProbeResult };
}
export type DiscoveryProbeName = keyof DiscoveryProbeJobs;

export interface ProbeRuntime {
  /** Finds this probe's processes if the worker dies before ending them. */
  descendantMarker: string;
  /** Where a WSL launch records its process group. Chosen here, so that the group can be ended even
   * if the worker dies in the middle of the launch. */
  wslPidfile?: string;
  /** What provider code needs from the main thread to stay inside this runner's ownership evidence. */
  owned?: { runnerMarker?: string; containment: ProviderContainmentHandle | null };
}
export interface ProbeWorkerData { launchGate: Int32Array }
export type ProbeWorkerRequest =
  | { kind: "probe"; id: number; name: DiscoveryProbeName; input: unknown; runtime: ProbeRuntime }
  | { kind: "shutdown" };
export type ProbeWorkerReply =
  | { kind: "settled"; id: number; report: ProbeReport; proven: boolean; value?: unknown;
      error?: { message: string; code?: unknown }; sentAt: bigint }
  | ProbeLaunchReport
  | { kind: "stopped"; complete: boolean };

/** The probe ended without a value: it was cancelled, or its worker died. `outcome` is typed. */
export class DiscoveryProbeError extends Error {
  constructor(readonly report: ProbeReport, message: string, readonly code?: unknown) { super(message); }
}

/** Cleanup after a deadline is bounded in seconds. A reply this late means the worker is stuck. */
const WORKER_REPLY_GRACE_MS = 60_000;
/** Below this, waiting for the main thread is ordinary scheduling and not worth a diagnostic. */
const NOTABLE_DELIVERY_DELAY_MS = 1_000;

/** How often to look for a stuck launch once a probe is late. */
const LATE_CHECK_MS = 1_000;
/** Tries to end what a lost worker left, after the first. Shutdown makes one more. */
const CLEANUP_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
/** At shutdown, how long a worker may take to stop. One that a system call holds up may never. */
const WORKER_EXIT_WAIT_MS = 3_000;
/** A worker stuck in a launch keeps its thread. This many of them, and no further one is started. */
const MAX_WORKERS = 4;

/** A probe that has not been answered. */
interface Pending {
  name: DiscoveryProbeName;
  input: DiscoveryProbeJobs[DiscoveryProbeName]["input"];
  options: ProbeRunOptions;
  watchdog?: ReturnType<typeof setTimeout>;
  settle(reply: Extract<ProbeWorkerReply, { kind: "settled" }>): void;
  fail(outcome: ProbeOutcome, message: string, executionMs?: number): void;
}

/** One worker, and all that belongs to it until everything it launched is gone. */
interface Lane {
  readonly worker: Worker;
  /** Shared with this worker only, so one that died while launching cannot block the next. */
  readonly gate: Int32Array;
  /** Holds the provider code the worker launches. Undefined until its first owned probe. */
  containment: WorkerProviderContainment | null | undefined;
  readonly launches: ProbeLaunches;
  readonly pending: Map<number, Pending>;
  readonly exit: Promise<void>;
  exited: boolean;
  /** The worker was given up. This thread now ends what is left. */
  lost: boolean;
  /** The attempt to do so that is running. */
  attempt?: Promise<boolean>;
  retries: number;
  retry?: ReturnType<typeof setTimeout>;
  /** Shutdown waits for this. */
  stopped?(complete: boolean): void;
}

/** Fixed entry only: source, compiled JS, and SEA all run the same worker. */
export function createProbeWorker(workerData: ProbeWorkerData): Worker {
  let code: string;
  if (isSea()) code = getAsset(PROBE_WORKER_ASSET, "utf8");
  else {
    const url = import.meta.url ?? pathToFileURL(__filename).href;
    const source = fileURLToPath(url).endsWith(".ts");
    const entry = fileURLToPath(new URL(source ? "./probe-worker.ts" : "./probe-worker.js", url));
    const loader = source ? createRequire(url).resolve("tsx/cjs") : undefined;
    code = `${loader ? `require(${JSON.stringify(loader)});` : ""}require(${JSON.stringify(entry)});`;
  }
  // Shared, because launches read the live environment, and Windows names must stay case-insensitive.
  return new Worker(code, { eval: true, execArgv: [], env: SHARE_ENV, workerData });
}

interface ProbeRunOptions extends CodexProbeObserver {
  timeoutMs: number;
  /** The command is provider code: launch it in the runner's containment and end its tree. */
  owned: boolean;
  /** `probeCommandLabel` of an `exec` probe, for diagnostics. */
  command?: string;
}

/** Runs discovery probes on one lazily started worker thread. Spawning, reading output, deadlines,
 * and tree cleanup all happen there, so a busy main thread can only delay a result, never change it. */
export class DiscoveryProbeHost {
  /** The worker that takes new probes. */
  private current: Lane | undefined;
  /** Every worker that is running, or whose launches are not proven gone. */
  private readonly lanes = new Set<Lane>();
  private stopping: Promise<boolean> | undefined;
  private stopWaiting!: () => void;
  private readonly stopWaitingForWorkers = new Promise<void>((resolve) => { this.stopWaiting = resolve; });
  private nextId = 0;

  constructor(
    private readonly factory: (data: ProbeWorkerData) => Worker = createProbeWorker,
    private readonly replyGraceMs = WORKER_REPLY_GRACE_MS,
    private readonly log: (line: string) => void = (line) => console.error(`[runner] ${line}`),
    private readonly retryDelaysMs: readonly number[] = CLEANUP_RETRY_DELAYS_MS,
  ) {}

  /** `onProcess` receives the process-tree proof for provider-HOME ownership; it is registered
   * before this returns and is false whenever the worker could not prove cleanup. */
  run<N extends DiscoveryProbeName>(
    name: N,
    input: DiscoveryProbeJobs[N]["input"],
    options: ProbeRunOptions,
  ): Promise<{ value: DiscoveryProbeJobs[N]["value"]; report: ProbeReport }> {
    let prove!: (proven: boolean) => void;
    options.onProcess?.(new Promise<boolean>((resolve) => { prove = resolve; }));
    return new Promise((resolve, reject) => this.dispatch({
      name, input, options,
      settle: (reply) => {
        prove?.(reply.proven);
        const report: ProbeReport = { ...reply.report,
          deliveryDelayMs: Math.max(0, Math.round(Number(process.hrtime.bigint() - reply.sentAt) / 1e6)) };
        this.record(name, options, report);
        if (reply.error) reject(new DiscoveryProbeError(report, reply.error.message, reply.error.code));
        else resolve({ value: reply.value as DiscoveryProbeJobs[N]["value"], report });
      },
      fail: (outcome, message, executionMs = 0) => {
        prove?.(false);
        const report: ProbeReport = { outcome, exitCode: null, executionMs, deliveryDelayMs: 0 };
        this.record(name, options, report);
        reject(new DiscoveryProbeError(report, message));
      },
    }));
  }

  private dispatch(probe: Pending): void {
    if (discoveryStopped() || this.stopping) return probe.fail("cancelled", "Runner discovery stopped");
    const { name, input, options } = probe;
    const id = ++this.nextId;
    const descendantMarker = randomUUID();
    let lane: Lane;
    try {
      lane = this.current ??= this.start();
      if (options.owned && lane.containment === undefined) lane.containment = createWorkerProviderContainment();
      const distro = wslDistro(input);
      const wsl = distro === undefined ? undefined : { distro, pidfile: `/tmp/wollipog-probe-${descendantMarker}.pgid` };
      const runtime: ProbeRuntime = { descendantMarker, ...(wsl ? { wslPidfile: wsl.pidfile } : {}), ...(options.owned ? { owned: {
        runnerMarker: currentProviderHomeRunnerMarker(), containment: lane.containment?.handle() ?? null } } : {}) };
      lane.worker.postMessage({ kind: "probe", id, name, input, runtime } satisfies ProbeWorkerRequest);
      // The worker's reports cannot arrive before this code returns.
      lane.launches.expect(id, descendantMarker, wsl);
    } catch {
      return probe.fail("spawn_failed", "discovery probe could not be started");
    }
    lane.pending.set(id, probe);
    lane.worker.ref();
    this.watch(lane, id, probe);
  }

  /** Answer a probe that the worker no longer can. */
  private watch(lane: Lane, id: number, probe: Pending): void {
    const { timeoutMs } = probe.options;
    const giveUpAt = performance.now() + timeoutMs + this.replyGraceMs;
    const arm = (delayMs: number) => {
      // A stalled main thread runs this timer late, with the reply already queued: take it first.
      probe.watchdog = setTimeout(() => setImmediate(() => {
        if (!lane.pending.has(id)) return;
        const launch = probeLaunchInProgress(lane.gate);
        const own = launch?.probe === id ? launch : undefined;
        if (own && own.forMs >= timeoutMs) return this.leaveStuckLaunch(lane, id, own.forMs);
        const left = giveUpAt - performance.now();
        if (left <= 0) return this.lose(lane, "discovery probe worker stopped answering");
        arm(Math.min(left, own ? timeoutMs - own.forMs : LATE_CHECK_MS));
      }), delayMs);
      probe.watchdog.unref?.();
    };
    arm(timeoutMs);
  }

  /** The system has taken a probe's whole time just to launch it. Answer the probe, and let the
   * others go on elsewhere. The worker stays until the launch returns, since only then is it known
   * what was launched. Those it had already launched keep their own deadlines. */
  private leaveStuckLaunch(lane: Lane, id: number, forMs: number): void {
    if (this.current === lane) this.current = undefined;
    stopProbeLaunches(lane.gate);
    this.take(lane, id)!.fail("timed_out", "discovery probe launch timed out", forMs);
    for (const other of [...lane.pending.keys()]) if (!lane.launches.launched(other)) this.dispatch(this.take(lane, other)!);
    this.release(lane);
  }

  /** Cancel every probe and resolve once their trees are gone. False retains provider-HOME leases. */
  shutdown(): Promise<boolean> {
    if (this.stopping) return this.stopping;
    const lanes = [...this.lanes];
    let resolve!: (complete: boolean) => void;
    this.stopping = new Promise<boolean>((done) => { resolve = done; });
    const stopped = lanes.map((lane) => this.stop(lane));
    // Only now, because closing the gates can itself have taken a while.
    const waiting = setTimeout(this.stopWaiting, WORKER_EXIT_WAIT_MS);
    void Promise.all(stopped).then((complete) => {
      clearTimeout(waiting);
      for (const lane of this.lanes) this.reportUnproven(lane);
      resolve(complete.every(Boolean));
    });
    return this.stopping;
  }

  private async stop(lane: Lane): Promise<boolean> {
    if (lane.lost) {
      clearTimeout(lane.retry);
      void lane.worker.terminate();
      return await lane.attempt || await this.end(lane);
    }
    return await new Promise<boolean>((resolve) => {
      lane.stopped = resolve;
      // Terminating stops the worker's code before this returns, so a stuck launch cannot go on to
      // create its process. One that the system was already creating is swept once the worker is gone.
      if (!closeProbeLaunchGate(lane.gate, lane === this.current ? undefined : 0)) {
        return this.lose(lane, "discovery probe worker was stuck in a launch at shutdown");
      }
      lane.worker.ref();
      lane.worker.postMessage({ kind: "shutdown" } satisfies ProbeWorkerRequest);
    });
  }

  private start(): Lane {
    if ([...this.lanes].filter((lane) => !lane.exited).length >= MAX_WORKERS) throw new Error("too many stuck discovery probe workers");
    const gate = createProbeLaunchGate();
    const worker = this.factory({ launchGate: gate });
    let exited!: () => void;
    const lane: Lane = { worker, gate, containment: undefined, launches: new ProbeLaunches(), pending: new Map(),
      exit: new Promise<void>((resolve) => { exited = resolve; }), exited: false, lost: false, retries: 0 };
    this.lanes.add(lane);
    worker.unref();
    // Launch reports also count after the worker was given up, until it has really stopped.
    worker.on("message", (reply: ProbeWorkerReply) => {
      if (reply.kind === "settled") { this.take(lane, reply.id)?.settle(reply); this.release(lane); }
      else if (reply.kind !== "stopped") lane.launches.receive(reply);
      else if (!lane.lost) {
        this.release(lane);
        void this.end(lane).then((ended) => lane.stopped?.(reply.complete && ended));
      }
    });
    worker.on("error", () => this.lose(lane, "discovery probe worker crashed"));
    worker.on("exit", () => {
      lane.exited = true;
      exited();
      this.lose(lane, "discovery probe worker exited");
      // Shutdown may no longer be waiting for this one, but the runner can still be draining.
      if (this.stopping && this.lanes.has(lane)) void this.end(lane);
    });
    return lane;
  }

  private take(lane: Lane, id: number): Pending | undefined {
    const probe = lane.pending.get(id);
    clearTimeout(probe?.watchdog);
    lane.pending.delete(id);
    return probe;
  }

  /** Nothing waits for this worker. One that no longer takes probes is not needed any more. */
  private release(lane: Lane): void {
    if (lane.pending.size > 0) return;
    lane.worker.unref();
    if (lane !== this.current && !this.stopping) this.lose(lane);
  }

  /** Give a worker up. It is gone or will be, but processes it launched may not be. Ending them is
   * cleanup, not a tree proof for any one probe, so every affected provider-HOME reference stays
   * retained. */
  private lose(lane: Lane, reason?: string): void {
    if (lane.lost) return;
    lane.lost = true;
    if (this.current === lane) this.current = undefined;
    const lost = [...lane.pending.keys()].map((id) => this.take(lane, id)!);
    if (reason) this.log(JSON.stringify({ event: "discovery_probe_worker_failed", reason, pending: lost.length }));
    stopProbeLaunches(lane.gate);
    this.terminate(lane);
    const ended = this.endWithRetries(lane);
    for (const probe of lost) probe.fail("worker_failed", "discovery probe worker failed");
    void ended.then((complete) => lane.stopped?.(complete && lost.length === 0));
  }

  /** Stop a worker once no launch is in progress, so that it has reported every process. A runner
   * that is stopping does not wait: ending with it, or by marker, has to do for that one. */
  private terminate(lane: Lane): void {
    if (lane.exited) return;
    if (this.stopping || !probeLaunchInProgress(lane.gate)) void lane.worker.terminate();
    else setTimeout(() => this.terminate(lane), 50).unref?.();
  }

  private async endWithRetries(lane: Lane): Promise<boolean> {
    const ended = await this.end(lane);
    if (ended || this.stopping) return ended;
    const delayMs = this.retryDelaysMs[lane.retries++];
    if (delayMs !== undefined) {
      lane.retry = setTimeout(() => void this.endWithRetries(lane), delayMs);
      lane.retry.unref?.();
    } else this.reportUnproven(lane);
    return false;
  }

  private reportUnproven(lane: Lane): void {
    this.log(JSON.stringify({ event: "discovery_probe_cleanup_unproven", launches: lane.launches.size }));
  }

  /** Try once to end everything a worker launched. False: not all of it is proven gone. */
  private end(lane: Lane): Promise<boolean> {
    return lane.attempt ??= this.endOnce(lane).catch(() => false).then((ended) => {
      lane.attempt = undefined;
      if (ended) this.lanes.delete(lane);
      return ended;
    });
  }

  private async endOnce(lane: Lane): Promise<boolean> {
    // Runner shutdown waits for work registered here, so waiting for a stuck launch is not part of it.
    const track = (work: Promise<boolean>) => { trackPendingKill(work); return work; };
    if (lane.lost && !lane.exited) {
      // What was launched before the one that is stuck need not wait for it.
      if (probeLaunchInProgress(lane.gate)) await track(lane.launches.end({ launchedOnly: true }));
      await Promise.race([lane.exit, this.stopWaitingForWorkers]);
      if (!lane.exited) return false;
    }
    return await track((async () => {
      // A worker that was still running could have launched more behind this. The records find a
      // launcher that has not joined the cgroup yet, and commands that never do. The cgroup finds
      // what the worker had not seen yet.
      const swept = await lane.launches.end({ launching: probeLaunchInProgress(lane.gate)?.probe });
      return await (lane.containment?.terminate() ?? true) && swept;
    })());
  }

  private record(probe: DiscoveryProbeName, { owned, command }: ProbeRunOptions, report: ProbeReport): void {
    // Lookups such as `command -v` answer "no" with their exit status; a provider command does not.
    const ordinary = report.outcome === "completed" && (probe !== "exec" || !owned || report.exitCode === 0);
    if (ordinary && report.deliveryDelayMs < NOTABLE_DELIVERY_DELAY_MS) return;
    this.log(JSON.stringify({ event: "discovery_probe", probe, ...(command ? { command } : {}), ...report }));
  }
}

/** The distribution an interactive probe launches into. Commands have no context of their own. */
function wslDistro(input: DiscoveryProbeJobs[DiscoveryProbeName]["input"]): string | undefined {
  const context = "agent" in input ? input.agent.context : "context" in input ? input.context : undefined;
  return context?.kind === "wsl" ? context.distro : undefined;
}

const HARNESS_COMMANDS = new Set(["claude", "codex", "pi", "npm"]);

/** Which harness a command line runs, from a fixed list. Anything else could be private. */
export function probeCommandLabel(command: string, args: readonly string[]): string {
  for (const part of [command, ...args]) {
    const name = part.split(/[\\/]/u).pop()!.toLowerCase().replace(/(?:-cli)?\.(?:exe|cmd|bat|c?js|mjs)$/u, "");
    if (HARNESS_COMMANDS.has(name)) return name;
  }
  return "other";
}

const host = new DiscoveryProbeHost();
onDiscoveryShutdown(() => host.shutdown());

export const runIsolatedProbe: DiscoveryProbeHost["run"] = (name, input, options) => host.run(name, input, options);
