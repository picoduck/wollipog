import { parentPort, workerData } from "node:worker_threads";
import { adoptProviderContainment } from "../linux-cgroup.js";
import { PiRpcRequestTimeoutError } from "../pi-rpc-peer.js";
import { adoptProviderHomeRunnerMarker } from "../provider-home-lease-evidence.js";
import { WORKTREE_DESCENDANT_MARKER_ENV } from "../posix-process-tree.js";
import { killTree, waitForPendingKills, type AgentProcess, type SpawnAgentOptions } from "../spawn.js";
import { probeAcpInitialize } from "./acp-probe.js";
import { queryClaudeModels, queryCodexAppServerModels } from "./models.js";
import { probePiRpcInThread } from "./pi-rpc.js";
import { execTracked, execUntracked, ProbeDeadlineError, type ProbeOutcome, type ProbeReport } from "./probe-exec.js";
import type { DiscoveryProbeJobs, DiscoveryProbeName, ProbeRuntime, ProbeWorkerData, ProbeWorkerReply, ProbeWorkerRequest } from "./probe-worker-client.js";
import {
  adoptProbeLaunchGate, discoveryProbeCancelled, discoveryStopped, launchDiscoveryProbe, onDiscoveryProbeLaunch,
  shutdownDiscoveryProbes, spawnDiscoveryProbe,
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

  constructor(private readonly runtime: ProbeRuntime) {}

  readonly deps = {
    spawn: (options: SpawnAgentOptions): AgentProcess => {
      this.startedAt = performance.now();
      let child: AgentProcess;
      try { child = spawnDiscoveryProbe({ ...options, descendantMarker: this.runtime.descendantMarker,
        wslPidfile: this.runtime.wslPidfile }); }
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

  /** Resolves once ending the WSL group is over, which can be seconds after the answer. True means
   * that the group is gone, or that nothing was launched. */
  async reaped(): Promise<boolean> { return !this.child || await this.child.wslReapCompletion === true; }

  failed(error: unknown): void {
    this.failure = error instanceof ProbeDeadlineError || error instanceof PiRpcRequestTimeoutError ? "timed_out" : "protocol_failed";
  }

  report(): ProbeReport {
    const cancelled = this.child ? discoveryProbeCancelled(this.child) : discoveryStopped();
    // Shutdown comes first: an answer the process gave only because it was being ended is not one.
    const outcome = cancelled ? "cancelled" : !this.failure ? "completed" : this.spawnFailed ? "spawn_failed"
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

async function execute(
  { name, input, runtime }: Extract<ProbeWorkerRequest, { kind: "probe" }>, reaped: () => void,
): Promise<Settled> {
  if (name === "exec") {
    const { command, args, options, tracked } = input as DiscoveryProbeJobs["exec"]["input"];
    // Windows and WSL launches have no tree boundary here, so only their root exit is observable.
    const { probe: report, ...value } = tracked && process.platform !== "win32"
      ? await execTracked(command, args, options, runtime.descendantMarker)
      : await execUntracked(command, args, { ...options, env: { ...options.env,
        // Lets the main thread end the lookup if this worker dies.
        [WORKTREE_DESCENDANT_MARKER_ENV]: runtime.descendantMarker } }, launchDiscoveryProbe);
    return { value, report, proven: value.provenProcessTreeExit === true };
  }
  const probe = new InteractiveProbe(runtime);
  const run = interactive[name] as Handler<typeof name>;
  try {
    const value = await run(input as never, probe);
    const proven = await probe.proof;
    const report = probe.report();
    if (report.outcome === "cancelled") return { error: { message: "Runner discovery stopped" }, proven, report };
    return { value, proven, report };
  } catch (error) {
    probe.failed(error);
    // Error subclasses do not survive structured cloning; callers classify by message and RPC code.
    return { error: { message: error instanceof Error ? error.message : String(error),
      code: (error as { code?: unknown } | undefined)?.code }, proven: await probe.proof, report: probe.report() };
  } finally {
    // Without this message the main thread keeps the group, and ends it if this worker is lost.
    if (runtime.wslPidfile) void probe.reaped().then((gone) => { if (gone) reaped(); }, () => {});
  }
}

/** Only the fixed source/SEA entry starts this worker; there is no public RPC or CLI entry. */
function runDiscoveryProbeWorker(): void {
  if (!parentPort) throw new Error("invalid discovery probe worker startup");
  const port = parentPort;
  adoptProbeLaunchGate((workerData as ProbeWorkerData).launchGate);
  const send = (reply: ProbeWorkerReply) => port.postMessage(reply);
  // Elsewhere the main thread finds a lost worker's processes by marker and cgroup.
  if (process.platform === "win32") onDiscoveryProbeLaunch((child, from, to) => {
    const { pid } = child;
    if (pid === undefined) return;
    send({ kind: "launched", launch: { pid, from, to } });
    child.once("exit", () => send({ kind: "exited", pid }));
  });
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
      if (message.runtime.owned) {
        // Launching outside the runner's containment would put provider code beyond every proof.
        try {
          adoptProviderHomeRunnerMarker(message.runtime.owned.runnerMarker);
          adoptProviderContainment(message.runtime.owned.containment);
        } catch (error) { return failed("spawn_failed", error); }
      }
      return await execute(message, () => send({ kind: "reaped", id: message.id }));
    };
    void start().catch((error: unknown) => failed("protocol_failed", error))
      .then((settled) => send({ kind: "settled", id: message.id, ...settled, sentAt: process.hrtime.bigint() }));
  });
}

runDiscoveryProbeWorker();
