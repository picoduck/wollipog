import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import { adoptProviderContainment } from "../linux-cgroup.js";
import { PiRpcRequestTimeoutError } from "../pi-rpc-peer.js";
import { adoptProviderHomeRunnerMarker } from "../provider-home-lease-evidence.js";
import { readPosixProcessNow, WORKTREE_DESCENDANT_MARKER_ENV } from "../posix-process-tree.js";
import {
  killTree, reapWslGroup, terminateDescendantBoundariesAfterPendingKills, waitForPendingKills, type AgentProcess, type SpawnAgentOptions,
} from "../spawn.js";
import { probeAcpInitialize } from "./acp-probe.js";
import { queryClaudeModels, queryCodexAppServerModels } from "./models.js";
import { probePiRpcInThread } from "./pi-rpc.js";
import { execTracked, execUntracked, ProbeDeadlineError, type ProbeOutcome, type ProbeReport } from "./probe-exec.js";
import type { DiscoveryProbeJobs, DiscoveryProbeName, ProbeRuntime, ProbeWorkerData, ProbeWorkerReply, ProbeWorkerRequest } from "./probe-worker-client.js";
import {
  adoptProbeLaunchGate, discoveryProbeCancelled, discoveryStopped, launchDiscoveryProbe,
  observeDiscoveryProbeLaunches, shutdownDiscoveryProbes, spawnDiscoveryProbe,
} from "./probes.js";

/** The main thread applies its own, shorter shutdown deadline. */
const SHUTDOWN_DRAIN_MS = 30_000;
/** How long the last launches may take to be reported as over once their trees are gone. */
const LAST_REPORTS_MS = 1_000;

/** The probe this code runs for, and the one process it launched. */
interface ProbeLaunch { id: number; child?: AgentProcess }
const currentLaunch = new AsyncLocalStorage<ProbeLaunch>();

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

async function execute({ name, input, runtime }: Extract<ProbeWorkerRequest, { kind: "probe" }>): Promise<Settled> {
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
  }
}

/** Whether a launch is over: everything a deadline would have ended is gone. This can be long after
 * the answer. False: that is not proven, so the main thread keeps its record. */
async function launchIsOver({ child }: ProbeLaunch, provenTreeExit: boolean): Promise<boolean> {
  if (child?.pid === undefined) return true;
  if (child.posixBoundary) return provenTreeExit;
  // If the relay exited by itself, nothing has tried to end the group yet.
  if (child.wslReap && await (child.wslReapCompletion ??= reapWslGroup(child.wslReap)) !== true) return false;
  // What is left has no boundary here: a command, of which only the root is ours to end, or the
  // launcher of an interactive Windows probe, whose exit ends the Windows Job that holds the tree.
  if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once("exit", resolve));
  return true;
}

/** Only the fixed source/SEA entry starts this worker; there is no public RPC or CLI entry. */
function runDiscoveryProbeWorker(): void {
  if (!parentPort) throw new Error("invalid discovery probe worker startup");
  const port = parentPort;
  adoptProbeLaunchGate((workerData as ProbeWorkerData).launchGate);
  const send = (reply: ProbeWorkerReply) => port.postMessage(reply);
  // As in the runner itself, a stray rejection must not take down every probe that is running. The
  // probe it came from still has its deadline. Only the type is logged: a message could be private.
  process.on("unhandledRejection", (reason) => {
    const type = reason instanceof Error && /^\w+$/u.test(reason.name) ? reason.name : typeof reason;
    console.error(`[runner] unhandledRejection in the discovery probe worker (continuing) — ${type}`);
  });
  observeDiscoveryProbeLaunches({
    probe: () => currentLaunch.getStore()?.id ?? 0,
    launched: (child, from, to) => {
      const launch = currentLaunch.getStore();
      if (!launch) return;
      launch.child = child;
      const { id } = launch;
      // This thread has not reaped the process yet, so whatever has its PID now is that process.
      if (child.pid !== undefined) send({ kind: "launched", id, pid: child.pid, from, to, identity: readPosixProcessNow(child.pid) });
      if (process.platform === "win32") child.once("exit", () => send({ kind: "exited", id }));
      if (child.posixBoundary) child.posixBoundary.onTracked = (processes) => send({ kind: "tracked", id, processes });
    },
  });
  const running = new Set<Promise<void>>();
  port.on("message", (message: ProbeWorkerRequest) => {
    if (message.kind === "shutdown") {
      shutdownDiscoveryProbes();
      // Also try again to end trees that an earlier attempt could not.
      terminateDescendantBoundariesAfterPendingKills();
      void waitForPendingKills(SHUTDOWN_DRAIN_MS).then(async (complete) => {
        await Promise.race([Promise.all(running), delay(LAST_REPORTS_MS)]);
        send({ kind: "stopped", complete });
      });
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
      return await execute(message);
    };
    const { id } = message;
    const launch: ProbeLaunch = { id };
    const finished = currentLaunch.run(launch, async () => {
      const settled = await start().catch((error: unknown) => failed("protocol_failed", error));
      send({ kind: "settled", id, ...settled, sentAt: process.hrtime.bigint() });
      send({ kind: await launchIsOver(launch, settled.proven) ? "over" : "unproven", id });
    }).finally(() => { running.delete(finished); });
    running.add(finished);
  });
}

runDiscoveryProbeWorker();
