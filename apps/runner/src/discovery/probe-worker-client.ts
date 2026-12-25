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

/** Tries to end what a lost worker left, after the first. Shutdown makes one more. */
const CLEANUP_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
/** At shutdown, how long a worker may take to stop. One that a system call holds up may never. */
const WORKER_EXIT_WAIT_MS = 3_000;
/** A worker stuck in a launch keeps its thread. This many of them, and no further one is started. */
const MAX_WORKERS = 4;

/** A probe that has not been answered. */
interface Pending {
  watchdog: ReturnType<typeof setTimeout>;
  settle(reply: Extract<ProbeWorkerReply, { kind: "settled" }>): void;
  fail(): void;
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
  private shutdownBegins!: () => void;
  private readonly shutdownBegun = new Promise<void>((resolve) => { this.shutdownBegins = resolve; });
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
    const failure = (outcome: ProbeOutcome, message: string) => {
      prove?.(false);
      const report: ProbeReport = { outcome, exitCode: null, executionMs: 0, deliveryDelayMs: 0 };
      this.record(name, options, report);
      return new DiscoveryProbeError(report, message);
    };
    if (discoveryStopped() || this.stopping) return Promise.reject(failure("cancelled", "Runner discovery stopped"));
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
      return Promise.reject(failure("spawn_failed", "discovery probe could not be started"));
    }
    lane.worker.ref();
    return new Promise((resolve, reject) => {
      // A stalled main thread runs this timer late, with the reply already queued: take it first.
      const watchdog = setTimeout(() => setImmediate(() => {
        if (lane.pending.has(id)) this.lose(lane, "discovery probe worker stopped answering");
      }), options.timeoutMs + this.replyGraceMs);
      watchdog.unref?.();
      lane.pending.set(id, {
        watchdog,
        settle: (reply) => {
          prove?.(reply.proven);
          const report: ProbeReport = { ...reply.report,
            deliveryDelayMs: Math.max(0, Math.round(Number(process.hrtime.bigint() - reply.sentAt) / 1e6)) };
          this.record(name, options, report);
          if (reply.error) reject(new DiscoveryProbeError(report, reply.error.message, reply.error.code));
          else resolve({ value: reply.value as DiscoveryProbeJobs[N]["value"], report });
        },
        fail: () => reject(failure("worker_failed", "discovery probe worker failed")),
      });
    });
  }

  /** Cancel every probe and resolve once their trees are gone. False retains provider-HOME leases. */
  shutdown(): Promise<boolean> {
    if (this.stopping) return this.stopping;
    const lanes = [...this.lanes];
    let resolve!: (complete: boolean) => void;
    this.stopping = new Promise<boolean>((done) => { resolve = done; });
    this.shutdownBegins();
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
      if (!closeProbeLaunchGate(lane.gate)) {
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
      if (reply.kind === "settled") {
        this.take(lane, reply.id)?.settle(reply);
        if (lane.pending.size === 0) worker.unref();
      } else if (reply.kind !== "stopped") lane.launches.receive(reply);
      else if (!lane.lost) {
        worker.unref();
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

  /** Give a worker up. It is gone or will be, but processes it launched may not be. Ending them is
   * cleanup, not a tree proof for any one probe, so every affected provider-HOME reference stays
   * retained. */
  private lose(lane: Lane, reason: string): void {
    if (lane.lost) return;
    lane.lost = true;
    if (this.current === lane) this.current = undefined;
    const lost = [...lane.pending.keys()].map((id) => this.take(lane, id)!);
    this.log(JSON.stringify({ event: "discovery_probe_worker_failed", reason, pending: lost.length }));
    stopProbeLaunches(lane.gate);
    this.terminate(lane);
    const ended = this.endWithRetries(lane);
    for (const probe of lost) probe.fail();
    void ended.then((complete) => lane.stopped?.(complete && lost.length === 0));
  }

  /** Stop a worker once no launch is in progress, so that it has reported every process. A runner
   * that is stopping does not wait: ending with it, or by marker, has to do for that one. */
  private terminate(lane: Lane): void {
    if (lane.exited) return;
    if (this.stopping || probeLaunchInProgress(lane.gate) === undefined) void lane.worker.terminate();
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
    // The records find a launcher that has not joined the cgroup yet, and commands that never do. The
    // cgroup finds what the worker had not seen yet.
    const sweep = async (launching = probeLaunchInProgress(lane.gate), launchedOnly = false) => {
      const swept = await lane.launches.end({ launching, launchedOnly });
      return (launchedOnly || await (lane.containment?.terminate() ?? true)) && swept;
    };
    // Runner shutdown waits for work registered here, so waiting for a stuck launch is not part of it.
    const track = (work: Promise<boolean>) => { trackPendingKill(work); return work; };
    if (lane.lost && !lane.exited) {
      // What already runs need not wait for a launch that is stuck. At shutdown that includes what this
      // launch may have created, because the runner can end before it returns.
      const launching = probeLaunchInProgress(lane.gate);
      if (launching !== undefined) await track(sweep(launching, !this.stopping));
      await Promise.race([lane.exit, this.stopping ? this.stopWaitingForWorkers : this.shutdownBegun]);
      if (!lane.exited) return false;
    }
    // The worker can no longer launch anything behind this.
    return await track(sweep());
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
