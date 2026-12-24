import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { getAsset, isSea } from "node:sea";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SHARE_ENV, Worker } from "node:worker_threads";
import type { AgentContext, AgentDefinition, AgentModel } from "@wollipog/protocol";
import type { CodexProbeObserver } from "../codex-probe.js";
import { providerContainmentHandle, type ProviderContainmentHandle } from "../linux-cgroup.js";
import { terminatePosixProcessesByMarker } from "../posix-process-tree.js";
import { currentProviderHomeRunnerMarker } from "../provider-home-lease-evidence.js";
import { trackPendingKill } from "../spawn.js";
import type { AcpInitializeProbeInput, AcpInitializeProbeResult } from "./acp-probe.js";
import type { PiRpcDiscoveryResult } from "./pi-rpc.js";
import type { ExecOptions, ExecResult, ProbeOutcome, ProbeReport } from "./probe-exec.js";
import { discoveryStopped, onDiscoveryShutdown } from "./probes.js";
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

/** What a launch needs from the main thread to stay inside this runner's ownership evidence. */
export interface ProbeRuntime {
  runnerMarker?: string;
  containment: ProviderContainmentHandle | null;
  /** Finds this probe's descendants if the worker dies before cleaning them up. */
  descendantMarker: string;
}
export type ProbeWorkerRequest =
  | { kind: "probe"; id: number; name: DiscoveryProbeName; input: unknown; runtime?: ProbeRuntime }
  | { kind: "shutdown" };
export type ProbeWorkerReply =
  | { kind: "settled"; id: number; report: ProbeReport; proven: boolean; value?: unknown;
      error?: { message: string; code?: unknown }; sentAt: bigint }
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
  descendantMarker?: string;
  watchdog: ReturnType<typeof setTimeout>;
  settle(reply: Extract<ProbeWorkerReply, { kind: "settled" }> | undefined): void;
}

/** Fixed entry only: source, compiled JS, and SEA all run the same worker. */
function createProbeWorker(): Worker {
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
  return new Worker(code, { eval: true, execArgv: [], env: SHARE_ENV });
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
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private stopping: { promise: Promise<boolean>; resolve(complete: boolean): void } | undefined;

  constructor(
    private readonly factory: () => Worker = createProbeWorker,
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
      if (discoveryStopped()) return fail("cancelled", "Runner discovery stopped");
      const id = ++this.nextId;
      const descendantMarker = options.owned ? randomUUID() : undefined;
      try {
        const runtime: ProbeRuntime | undefined = descendantMarker
          ? { runnerMarker: currentProviderHomeRunnerMarker(), containment: providerContainmentHandle(), descendantMarker }
          : undefined;
        this.start().postMessage({ kind: "probe", id, name, input, runtime } satisfies ProbeWorkerRequest);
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
    if (!this.worker) return Promise.resolve(true);
    let resolve!: (complete: boolean) => void;
    this.stopping = { promise: new Promise<boolean>((done) => { resolve = done; }), resolve: (complete) => resolve(complete) };
    this.worker.ref();
    this.worker.postMessage({ kind: "shutdown" } satisfies ProbeWorkerRequest);
    return this.stopping.promise;
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    const worker = this.worker = this.factory();
    worker.unref();
    worker.on("message", (reply: ProbeWorkerReply) => { if (this.worker === worker) this.receive(reply); });
    worker.on("error", () => { if (this.worker === worker) this.fail("discovery probe worker crashed"); });
    worker.on("exit", () => { if (this.worker === worker) this.fail("discovery probe worker exited"); });
    return worker;
  }

  private receive(reply: ProbeWorkerReply): void {
    if (reply.kind === "stopped") { this.stopping?.resolve(reply.complete); this.release(); return; }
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

  /** The worker is gone, but processes it launched may not be. End them by marker; that sweep is
   * cleanup, not a tree proof, so every affected provider-HOME reference stays retained. */
  private fail(reason: string): void {
    const worker = this.worker;
    this.worker = undefined;
    const lost = [...this.pending.keys()].map((id) => this.take(id)!);
    this.log(JSON.stringify({ event: "discovery_probe_worker_failed", reason, pending: lost.length }));
    void worker?.terminate();
    for (const entry of lost) {
      if (entry.descendantMarker) trackPendingKill(terminatePosixProcessesByMarker(entry.descendantMarker));
      entry.settle(undefined);
    }
    this.stopping?.resolve(lost.length === 0);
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
