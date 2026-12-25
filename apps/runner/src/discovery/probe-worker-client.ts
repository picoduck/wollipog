import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { getAsset, isSea } from "node:sea";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SHARE_ENV, Worker } from "node:worker_threads";
import type { AgentContext, AgentDefinition, AgentModel } from "@wollipog/protocol";
import type { CodexProbeObserver } from "../codex-probe.js";
import { createWorkerProviderContainment, type ProviderContainmentHandle, type WorkerProviderContainment } from "../linux-cgroup.js";
import { currentProviderHomeRunnerMarker } from "../provider-home-lease-evidence.js";
import { terminatePosixProcessesByMarker } from "../posix-process-tree.js";
import { trackPendingKill } from "../spawn.js";
import type { AcpInitializeProbeInput, AcpInitializeProbeResult } from "./acp-probe.js";
import type { PiRpcDiscoveryResult } from "./pi-rpc.js";
import type { ExecOptions, ExecResult, ProbeOutcome, ProbeReport } from "./probe-exec.js";
import { closeProbeLaunchGate, createProbeLaunchGate, discoveryStopped, onDiscoveryShutdown, stopProbeLaunches } from "./probes.js";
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
  /** Finds this probe's processes on Linux and macOS if the worker dies before ending them. */
  descendantMarker: string;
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
  /** It takes no new work and is ending everything it launched: it was told to, or it crashed. */
  | { kind: "stopping" }
  /** Its last word. `complete`: everything it launched is gone, as far as the runner's own cleanup can tell. */
  | { kind: "stopped"; complete: boolean };

/** The probe ended without a value: it was cancelled, or no worker could finish it. `outcome` is typed. */
export class DiscoveryProbeError extends Error {
  constructor(readonly report: ProbeReport, message: string, readonly code?: unknown) { super(message); }
}

/** Cleanup after a deadline is bounded in seconds. A reply this late means the worker is stuck. */
const WORKER_REPLY_GRACE_MS = 60_000;
/** Below this, waiting for the main thread is ordinary scheduling and not worth a diagnostic. */
const NOTABLE_DELIVERY_DELAY_MS = 1_000;

/** At shutdown, how long a terminated worker may take to exit. One that a system call holds up may never. */
const WORKER_EXIT_WAIT_MS = 3_000;
/** And how long one that was given up may take to say that it goes on and has begun its cleanup. */
const WORKER_RESUME_WAIT_MS = 1_000;
/** A worker that was given up keeps its thread until it has cleaned up. This many workers, and no
 * further one is started. */
const MAX_WORKERS = 4;

/** A probe that has not been answered. */
interface Pending {
  watchdog: ReturnType<typeof setTimeout>;
  settle(reply: Extract<ProbeWorkerReply, { kind: "settled" }>): void;
  fail(): void;
}

/** One worker, which ends everything it launched. */
interface Lane {
  readonly worker: Worker;
  /** Shared with this worker only, so one that is stuck in a launch cannot block the next. */
  readonly gate: Int32Array;
  /** Holds the provider code the worker launches. Undefined until its first owned probe. */
  containment: WorkerProviderContainment | null | undefined;
  readonly pending: Map<number, Pending>;
  /** Every probe the worker has not finished, also after its caller was answered. */
  readonly unfinished: Map<number, { marker: string; owned: boolean }>;
  /** It gets no further probe, and those it had were answered. */
  lost: boolean;
  /** Its own cleanup is running. */
  stopping: boolean;
  ended: boolean;
  /** Whether everything it launched is known to be gone. */
  readonly done: Promise<boolean>;
  finish(complete: boolean): void;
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
  /** Every worker that has not ended. */
  private readonly lanes = new Set<Lane>();
  /** The markers of provider commands that were not proven gone, until a search finds nothing. */
  private readonly leftovers = new Set<string>();
  /** A worker ended without cleaning up, so every provider-HOME lease stays held. */
  private unproven = false;
  private stopping: Promise<boolean> | undefined;
  private nextId = 0;

  constructor(
    private readonly factory: (data: ProbeWorkerData) => Worker = createProbeWorker,
    private readonly replyGraceMs = WORKER_REPLY_GRACE_MS,
    private readonly log: (line: string) => void = (line) => console.error(`[runner] ${line}`),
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
      const runtime: ProbeRuntime = { descendantMarker, ...(options.owned ? { owned: {
        runnerMarker: currentProviderHomeRunnerMarker(), containment: lane.containment?.handle() ?? null } } : {}) };
      lane.worker.postMessage({ kind: "probe", id, name, input, runtime } satisfies ProbeWorkerRequest);
      lane.unfinished.set(id, { marker: descendantMarker, owned: options.owned });
    } catch {
      return Promise.reject(failure("worker_failed", "no discovery probe worker could take the probe"));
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
    return this.stopping ??= Promise.all([this.sweep(), ...[...this.lanes].map((lane) => this.stop(lane))])
      .then((complete) => complete.every(Boolean) && !this.unproven);
  }

  private stop(lane: Lane): Promise<boolean> {
    lane.worker.ref();
    const abandon = () => {
      // This stops the worker's code before it returns, so a stuck launch cannot go on to create its
      // process. One that the system was already creating is looked for once the worker is gone.
      void lane.worker.terminate();
      this.lose(lane, "discovery probe worker was stuck at shutdown");
      setTimeout(() => void this.end(lane), WORKER_EXIT_WAIT_MS).unref?.();
    };
    if (lane.lost) {
      // It was told when it was given up, and may be going on just now. As for the watchdog, what it
      // has already said is read before the time is up.
      setTimeout(() => setImmediate(() => { if (!lane.stopping && !lane.ended) abandon(); }), WORKER_RESUME_WAIT_MS).unref?.();
    } else if (closeProbeLaunchGate(lane.gate)) {
      lane.worker.postMessage({ kind: "shutdown" } satisfies ProbeWorkerRequest);
    } else abandon();
    return lane.done;
  }

  private start(): Lane {
    if (this.lanes.size >= MAX_WORKERS) throw new Error("too many stuck discovery probe workers");
    const gate = createProbeLaunchGate();
    const worker = this.factory({ launchGate: gate });
    let finish!: (complete: boolean) => void;
    const done = new Promise<boolean>((resolve) => { finish = resolve; });
    const lane: Lane = { worker, gate, containment: undefined, pending: new Map(), unfinished: new Map(),
      lost: false, stopping: false, ended: false, done, finish };
    this.lanes.add(lane);
    worker.unref();
    worker.on("message", (reply: ProbeWorkerReply) => {
      if (reply.kind === "settled") {
        const probe = lane.unfinished.get(reply.id);
        lane.unfinished.delete(reply.id);
        // At shutdown the worker tries again itself, and `end` searches if that fails.
        if (probe?.owned && !reply.proven && reply.report.outcome !== "spawn_failed") {
          this.leftovers.add(probe.marker);
          if (!this.stopping) void this.sweep();
        }
        this.take(lane, reply.id)?.settle(reply);
        if (lane.pending.size === 0 && !this.stopping) worker.unref();
      } else if (reply.kind === "stopping") {
        lane.stopping = true;
        if (!this.stopping) this.lose(lane, "discovery probe worker crashed");
      } else void this.end(lane, reply.complete);
    });
    worker.on("error", () => this.lose(lane, "discovery probe worker crashed"));
    worker.on("exit", () => {
      this.lose(lane, "discovery probe worker exited");
      void this.end(lane);
    });
    return lane;
  }

  private take(lane: Lane, id: number): Pending | undefined {
    const probe = lane.pending.get(id);
    clearTimeout(probe?.watchdog);
    lane.pending.delete(id);
    return probe;
  }

  /** Give a worker up, and answer its probes. It ends everything it launched, now or as soon as it goes
   * on. That is cleanup, not a tree proof for any one probe, so every affected provider-HOME reference
   * stays retained. */
  private lose(lane: Lane, reason: string): void {
    if (lane.lost || lane.ended) return;
    lane.lost = true;
    if (this.current === lane) this.current = undefined;
    const lost = [...lane.pending.keys()].map((id) => this.take(lane, id)!);
    this.log(JSON.stringify({ event: "discovery_probe_worker_failed", reason, pending: lost.length }));
    stopProbeLaunches(lane.gate);
    lane.worker.postMessage({ kind: "shutdown" } satisfies ProbeWorkerRequest);
    for (const probe of lost) probe.fail();
  }

  /** End whatever still carries the marker of a leftover. Linux and macOS only: elsewhere none is kept. */
  private async sweep(): Promise<boolean> {
    const ended = await Promise.all([...this.leftovers].map(async (marker) => {
      const gone = await terminatePosixProcessesByMarker(marker).catch(() => false);
      if (gone) this.leftovers.delete(marker);
      return gone;
    }));
    return ended.every(Boolean);
  }

  /** The worker has cleaned up, or, without `complete`, it is gone or stuck for good and never will.
   * On Linux and macOS this thread then looks for what is left, and again at shutdown. On Windows and
   * in WSL it has no safe way to tell those processes from others, so it signals nothing. */
  private async end(lane: Lane, complete?: boolean): Promise<void> {
    if (lane.pending.size > 0) this.lose(lane, "discovery probe worker stopped without answering");
    if (lane.ended) return;
    lane.ended = true;
    void lane.worker.terminate();
    if (!complete) for (const { marker } of lane.unfinished.values()) this.leftovers.add(marker);
    const swept = Promise.all([complete || this.sweep(), lane.containment?.terminate() ?? true])
      .then((ended) => ended.every(Boolean), () => false);
    trackPendingKill(swept);
    const gone = await swept && complete === true;
    if (!gone) {
      this.unproven = true;
      this.log(JSON.stringify({ event: "discovery_probe_cleanup_unproven", probes: lane.unfinished.size }));
    }
    this.lanes.delete(lane);
    lane.finish(gone);
  }

  private record(probe: DiscoveryProbeName, { owned, command }: ProbeRunOptions, report: ProbeReport): void {
    // Lookups such as `command -v` answer "no" with their exit status; a provider command does not.
    const ordinary = report.outcome === "completed" && (probe !== "exec" || !owned || report.exitCode === 0);
    if (ordinary && report.deliveryDelayMs < NOTABLE_DELIVERY_DELAY_MS) return;
    this.log(JSON.stringify({ event: "discovery_probe", probe, ...(command ? { command } : {}), ...report }));
  }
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
