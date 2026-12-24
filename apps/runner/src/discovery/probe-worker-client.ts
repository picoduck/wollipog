import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { getAsset, isSea } from "node:sea";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SHARE_ENV, Worker } from "node:worker_threads";
import type { AgentContext, AgentDefinition, AgentModel } from "@wollipog/protocol";
import type { CodexProbeObserver } from "../codex-probe.js";
import { createWorkerProviderContainment, type ProviderContainmentHandle, type WorkerProviderContainment } from "../linux-cgroup.js";
import { terminatePosixProcessesByMarker } from "../posix-process-tree.js";
import { currentProviderHomeRunnerMarker } from "../provider-home-lease-evidence.js";
import { reapWslGroup, trackPendingKill, type WslReapInfo } from "../spawn.js";
import { endWindowsLaunches, type WindowsLaunch } from "../windows-launched-process.js";
import type { AcpInitializeProbeInput, AcpInitializeProbeResult } from "./acp-probe.js";
import type { PiRpcDiscoveryResult } from "./pi-rpc.js";
import type { ExecOptions, ExecResult, ProbeOutcome, ProbeReport } from "./probe-exec.js";
import { closeProbeLaunchGate, createProbeLaunchGate, discoveryStopped, onDiscoveryShutdown } from "./probes.js";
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
  /** This probe's WSL process group is gone. It can follow the result. */
  | { kind: "reaped"; id: number }
  /** Windows only: a process exists, and later has ended. */
  | { kind: "launched"; launch: WindowsLaunch }
  | { kind: "exited"; pid: number }
  | { kind: "stopped"; complete: boolean };

/** The probe ended without a value: it was cancelled, or its worker died. `outcome` is typed. */
export class DiscoveryProbeError extends Error {
  constructor(readonly report: ProbeReport, message: string, readonly code?: unknown) { super(message); }
}

/** Cleanup after a deadline is bounded in seconds. A reply this late means the worker is stuck. */
const WORKER_REPLY_GRACE_MS = 60_000;
/** Below this, waiting for the main thread is ordinary scheduling and not worth a diagnostic. */
const NOTABLE_DELIVERY_DELAY_MS = 1_000;

interface Pending {
  name: DiscoveryProbeName;
  descendantMarker: string;
  watchdog: ReturnType<typeof setTimeout>;
  settle(reply: Extract<ProbeWorkerReply, { kind: "settled" }> | undefined): void;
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
  private worker: Worker | undefined;
  /** Holds everything the current worker launches. Undefined until its first owned probe. */
  private containment: WorkerProviderContainment | null | undefined;
  /** Shared with the current worker only, so one that died while launching cannot block the next. */
  private launchGate = createProbeLaunchGate();
  /** WSL process groups that only this thread can still end if the current worker dies. */
  private wslGroups = new Map<number, WslReapInfo>();
  /** What the current worker is running on Windows, by process ID. */
  private windowsLaunches = new Map<number, WindowsLaunch>();
  private stopped = false;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private stopping: { promise: Promise<boolean>; resolve(complete: boolean): void } | undefined;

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
    return new Promise((resolve, reject) => {
      const fail = (outcome: ProbeOutcome, message: string) => {
        prove?.(false);
        const report: ProbeReport = { outcome, exitCode: null, executionMs: 0, deliveryDelayMs: 0 };
        this.record(name, options, report);
        reject(new DiscoveryProbeError(report, message));
      };
      if (discoveryStopped() || this.stopped) return fail("cancelled", "Runner discovery stopped");
      const id = ++this.nextId;
      const descendantMarker = randomUUID();
      try {
        if (options.owned && this.containment === undefined) this.containment = createWorkerProviderContainment();
        const distro = wslDistro(input);
        const wslGroup = distro === undefined ? undefined : { distro, pidfile: `/tmp/wollipog-probe-${descendantMarker}.pgid` };
        const runtime: ProbeRuntime = { descendantMarker, ...(wslGroup ? { wslPidfile: wslGroup.pidfile } : {}), ...(options.owned ? { owned: {
          runnerMarker: currentProviderHomeRunnerMarker(), containment: this.containment?.handle() ?? null } } : {}) };
        this.start().postMessage({ kind: "probe", id, name, input, runtime } satisfies ProbeWorkerRequest);
        if (wslGroup) this.wslGroups.set(id, wslGroup);
      } catch {
        return fail("spawn_failed", "discovery probe could not be started");
      }
      // A stalled main thread runs this timer late, with the reply already queued: take it first.
      const watchdog = setTimeout(() => setImmediate(() => {
        if (this.pending.has(id)) this.fail("discovery probe worker stopped answering");
      }), options.timeoutMs + this.replyGraceMs);
      watchdog.unref?.();
      this.pending.set(id, { name, descendantMarker, watchdog, settle: (reply) => {
        if (!reply) return fail("worker_failed", "discovery probe worker failed");
        prove?.(reply.proven);
        const report: ProbeReport = { ...reply.report,
          deliveryDelayMs: Math.max(0, Math.round(Number(process.hrtime.bigint() - reply.sentAt) / 1e6)) };
        this.record(name, options, report);
        if (reply.error) reject(new DiscoveryProbeError(report, reply.error.message, reply.error.code));
        else resolve({ value: reply.value as DiscoveryProbeJobs[N]["value"], report });
      } });
      this.worker!.ref();
    });
  }

  /** Cancel every probe and resolve once their trees are gone. False retains provider-HOME leases. */
  shutdown(): Promise<boolean> {
    if (this.stopping) return this.stopping.promise;
    this.stopped = true;
    if (!this.worker) return Promise.resolve(true);
    const launchesEnded = closeProbeLaunchGate(this.launchGate);
    let resolve!: (complete: boolean) => void;
    this.stopping = { promise: new Promise<boolean>((done) => { resolve = done; }), resolve: (complete) => resolve(complete) };
    const { promise } = this.stopping;
    // Terminating stops the worker's code before this returns, so a stuck launch cannot go on to
    // create its process. One that the system was already creating is swept once the worker is gone.
    if (!launchesEnded) this.fail("discovery probe worker was stuck in a launch at shutdown");
    else {
      this.worker.ref();
      this.worker.postMessage({ kind: "shutdown" } satisfies ProbeWorkerRequest);
    }
    return promise;
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    this.launchGate = createProbeLaunchGate();
    const worker = this.worker = this.factory({ launchGate: this.launchGate });
    const wslGroups = this.wslGroups = new Map<number, WslReapInfo>();
    const windowsLaunches = this.windowsLaunches = new Map<number, WindowsLaunch>();
    worker.unref();
    worker.on("message", (reply: ProbeWorkerReply) => {
      // These also count after the worker was given up, until it has really stopped.
      if (reply.kind === "reaped") wslGroups.delete(reply.id);
      else if (reply.kind === "launched") windowsLaunches.set(reply.launch.pid, reply.launch);
      else if (reply.kind === "exited") windowsLaunches.delete(reply.pid);
      else if (this.worker === worker) this.receive(reply);
    });
    worker.on("error", () => { if (this.worker === worker) this.fail("discovery probe worker crashed"); });
    worker.on("exit", () => { if (this.worker === worker) this.fail("discovery probe worker exited"); });
    return worker;
  }

  private receive(reply: Extract<ProbeWorkerReply, { kind: "settled" | "stopped" }>): void {
    if (reply.kind === "stopped") {
      this.containment?.releaseIfEmpty();
      this.stopping?.resolve(reply.complete);
      this.release();
      return;
    }
    this.take(reply.id)?.settle(reply);
    this.release();
  }

  private take(id: number): Pending | undefined {
    const entry = this.pending.get(id);
    if (entry) { clearTimeout(entry.watchdog); this.pending.delete(id); }
    return entry;
  }

  private release(): void {
    if (this.pending.size === 0) this.worker?.unref();
  }

  /** The worker is gone, but processes it launched may not be. Ending them is cleanup, not a tree
   * proof for any one probe, so every affected provider-HOME reference stays retained. */
  private fail(reason: string): void {
    const { worker, containment, wslGroups, windowsLaunches } = this;
    this.worker = undefined;
    this.containment = undefined;
    const lost = [...this.pending.keys()].map((id) => this.take(id)!);
    this.log(JSON.stringify({ event: "discovery_probe_worker_failed", reason, pending: lost.length }));
    const ended = endLostProbes(worker, containment, lost.map((entry) => entry.descendantMarker), wslGroups, windowsLaunches).catch(() => false);
    trackPendingKill(ended);
    for (const entry of lost) entry.settle(undefined);
    if (this.stopping) void ended.then((complete) => this.stopping!.resolve(complete && lost.length === 0));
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

async function endLostProbes(
  worker: Worker | undefined, containment: WorkerProviderContainment | null | undefined, markers: string[],
  wslGroups: ReadonlyMap<number, WslReapInfo>, windowsLaunches: ReadonlyMap<number, WindowsLaunch>,
): Promise<boolean> {
  // A worker that is still running could launch more behind the sweep.
  await worker?.terminate();
  // The markers also find a launcher that has not joined the cgroup yet. The cgroup also finds a
  // descendant that dropped its markers. Without cgroups, such a descendant is out of reach.
  // WSL has neither, but its process groups were named before they were launched. On Windows, the
  // worker reported each process with its creation time, because a PID alone could by now belong to
  // another program. Ending an interactive probe's launcher also ends the Windows Job it holds.
  const swept = await Promise.all([...markers.map((marker) => terminatePosixProcessesByMarker(marker)),
    ...[...wslGroups.values()].map((group) => reapWslGroup(group)), endWindowsLaunches([...windowsLaunches.values()])]);
  const contained = await (containment?.terminate() ?? true);
  return contained && swept.every(Boolean);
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
