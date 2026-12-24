import { parentPort, workerData } from "node:worker_threads";
import { adoptProviderContainment } from "../linux-cgroup.js";
import { PiRpcRequestTimeoutError } from "../pi-rpc-peer.js";
import { adoptProviderHomeRunnerMarker } from "../provider-home-lease-evidence.js";
import { killTree, waitForPendingKills, type AgentProcess, type SpawnAgentOptions } from "../spawn.js";
import { probeAcpInitialize } from "./acp-probe.js";
import { queryClaudeModels, queryCodexAppServerModels } from "./models.js";
import { probePiRpcInThread } from "./pi-rpc.js";
import { execTracked, execUntracked, ProbeDeadlineError, type ProbeOutcome, type ProbeReport } from "./probe-exec.js";
import type { DiscoveryProbeJobs, DiscoveryProbeName, ProbeRuntime, ProbeWorkerData, ProbeWorkerReply, ProbeWorkerRequest } from "./probe-worker-client.js";
import {
  adoptDiscoveryStopSignal, discoveryProbeCancelled, discoveryStopped, shutdownDiscoveryProbes, spawnDiscoveryProbe,
  trackDiscoveryProbe,
} from "./probes.js";

/** The main thread applies its own, shorter shutdown deadline. */
const SHUTDOWN_DRAIN_MS = 30_000;

/** Watches the one process an interactive probe launches, and what the probe made of it. */
class InteractiveProbe {
  private child: AgentProcess | undefined;
  private startedAt = performance.now();
  private endedAt: number | undefined;
  private exitCode: number | null = null;
  private spawnFailed = false;
  private exitedItself = false;
  private failure: ProbeOutcome | undefined;
  proof: Promise<boolean> = Promise.resolve(false);

  constructor(private readonly runtime: ProbeRuntime | undefined) {}

  readonly deps = {
    spawn: (options: SpawnAgentOptions): AgentProcess => {
      this.startedAt = performance.now();
      let child: AgentProcess;
      try { child = spawnDiscoveryProbe({ ...options, descendantMarker: this.runtime?.descendantMarker }); }
      catch (error) { this.spawnFailed = true; throw error; }
      this.child = child;
      child.once("error", () => { if (!child.pid) this.spawnFailed = true; });
      child.once("exit", (code) => {
        if (this.endedAt !== undefined) return;
        this.endedAt = performance.now();
        this.exitCode = code;
        this.exitedItself = true;
      });
      return child;
    },
    kill: (child: AgentProcess): void => {
      this.endedAt ??= performance.now();
      killTree(child);
    },
    onProcess: (proof: Promise<boolean>): void => { this.proof = proof; },
  };

  failed(error: unknown): void {
    this.failure = error instanceof ProbeDeadlineError || error instanceof PiRpcRequestTimeoutError ? "timed_out" : "protocol_failed";
  }

  report(): ProbeReport {
    const cancelled = this.child ? discoveryProbeCancelled(this.child) : discoveryStopped();
    const outcome = !this.failure ? "completed" : cancelled ? "cancelled" : this.spawnFailed ? "spawn_failed"
      // The request ran out of time only because nothing was left to answer it.
      : this.exitedItself ? "protocol_failed" : this.failure;
    return { outcome, exitCode: this.exitCode, deliveryDelayMs: 0,
      executionMs: Math.max(0, Math.round((this.endedAt ?? performance.now()) - this.startedAt)) };
  }
}

type Handler<N extends DiscoveryProbeName> =
  (input: DiscoveryProbeJobs[N]["input"], probe: InteractiveProbe) => Promise<DiscoveryProbeJobs[N]["value"]>;

const interactive: { [N in Exclude<DiscoveryProbeName, "exec">]: Handler<N> } = {
  "pi-rpc": ({ launch, context, ...options }, probe) =>
    probePiRpcInThread(launch, context, { ...options, ...probe.deps, onFailure: (error) => probe.failed(error) }),
  "codex-models": ({ agent }, probe) => queryCodexAppServerModels(agent, probe.deps),
  "claude-models": ({ agent }, probe) => queryClaudeModels(agent, probe.deps),
  "acp-initialize": async (input, probe) => {
    const result = await probeAcpInitialize(input, probe.deps);
    if (!result.ok) probe.failed(result.reason === "timed_out" ? new ProbeDeadlineError() : result.reason);
    return result;
  },
};

type Settled = Omit<Extract<ProbeWorkerReply, { kind: "settled" }>, "kind" | "id" | "sentAt">;

async function execute({ name, input, runtime }: Extract<ProbeWorkerRequest, { kind: "probe" }>): Promise<Settled> {
  if (name === "exec") {
    const { command, args, options, tracked } = input as DiscoveryProbeJobs["exec"]["input"];
    // Windows and WSL launches have no tree boundary here, so only their root exit is observable.
    const { probe: report, ...value } = tracked && process.platform !== "win32"
      ? await execTracked(command, args, options, runtime?.descendantMarker)
      : await execUntracked(command, args, options, trackDiscoveryProbe);
    return { value, report, proven: value.provenProcessTreeExit === true };
  }
  const probe = new InteractiveProbe(runtime);
  const run = interactive[name] as Handler<typeof name>;
  try {
    const value = await run(input as never, probe);
    return { value, proven: await probe.proof, report: probe.report() };
  } catch (error) {
    probe.failed(error);
    // Error subclasses do not survive structured cloning; callers classify by message and RPC code.
    return { error: { message: error instanceof Error ? error.message : String(error),
      code: (error as { code?: unknown } | undefined)?.code }, proven: await probe.proof, report: probe.report() };
  }
}

/** Only the fixed source/SEA entry starts this worker; there is no public RPC or CLI entry. */
function runDiscoveryProbeWorker(): void {
  if (!parentPort) throw new Error("invalid discovery probe worker startup");
  const port = parentPort;
  adoptDiscoveryStopSignal((workerData as ProbeWorkerData).stopSignal);
  const send = (reply: ProbeWorkerReply) => port.postMessage(reply);
  port.on("message", (message: ProbeWorkerRequest) => {
    if (message.kind === "shutdown") {
      shutdownDiscoveryProbes();
      void waitForPendingKills(SHUTDOWN_DRAIN_MS).then((complete) => send({ kind: "stopped", complete }));
      return;
    }
    const failed = (outcome: ProbeOutcome, error: unknown): Settled => ({ proven: false,
      error: { message: error instanceof Error ? error.message : "discovery probe failed" },
      report: { outcome, exitCode: null, executionMs: 0, deliveryDelayMs: 0 } });
    const start = async (): Promise<Settled> => {
      if (discoveryStopped()) return failed("cancelled", new Error("Runner discovery stopped"));
      if (message.runtime) {
        // Launching outside the runner's containment would put provider code beyond every proof.
        try {
          adoptProviderHomeRunnerMarker(message.runtime.runnerMarker);
          adoptProviderContainment(message.runtime.containment);
        } catch (error) { return failed("spawn_failed", error); }
      }
      return await execute(message);
    };
    void start().catch((error: unknown) => failed("protocol_failed", error))
      .then((settled) => send({ kind: "settled", id: message.id, ...settled, sentAt: process.hrtime.bigint() }));
  });
}

runDiscoveryProbeWorker();
