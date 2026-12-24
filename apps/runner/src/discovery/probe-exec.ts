import { execFile } from "node:child_process";
import { startCodexProbe } from "../codex-probe.js";
import { startProcessDeadline } from "../process-deadline.js";
import type { AgentProcess } from "../spawn.js";
import { windowsCommandSpec } from "../windows-cmd.js";
import { discoveryProbeCancelled, DiscoveryStoppedError, launchDiscoveryProbe } from "./probes.js";

/** How a probe ended, as seen by the thread that ran it.
 * - `completed`: the process exited by itself in time. `exitCode` says how; nonzero is still an answer.
 *   After a stall of that thread, an exit somewhat past the deadline counts too (`startProcessDeadline`).
 * - `timed_out`: still running at its deadline, then terminated. Also when the system took the whole time
 *   just to launch it: the process, if there is one, is ended as soon as the launch returns.
 * - `spawn_failed`: the command never started, so it says nothing about the installation's contents.
 * - `output_limit`: terminated for exceeding its output bound.
 * - `protocol_failed`: an interactive probe answered wrongly, or exited before answering.
 * - `cancelled`: discovery stopped (runner shutdown) before the probe ended.
 * - `worker_failed`: the probe worker itself died, so no process result was observed. */
export type ProbeOutcome = "completed" | "timed_out" | "spawn_failed" | "output_limit" | "protocol_failed" |
  "cancelled" | "worker_failed";

/** Safe to log: never a path, argument, environment value or output. */
export interface ProbeReport {
  outcome: ProbeOutcome;
  /** Null when the process was terminated, signalled or never started. */
  exitCode: number | null;
  /** Spawn to process exit (or to termination). Excludes waiting for the main thread. */
  executionMs: number;
  /** How long the finished result waited for the main thread to take it. Never affects `outcome`. */
  deliveryDelayMs: number;
}

/** An interactive probe's own deadline passed. A type, because a provider's error text may say
 * "timed out" about something else entirely. */
export class ProbeDeadlineError extends Error {}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  /** String error from execFile (ENOENT, max-buffer, etc.); numeric exit codes omit it. */
  errorCode?: string;
  provenProcessTreeExit?: boolean;
  /** Present when the probe worker ran the command (see `run`'s `trackDescendants`/`isolated`). */
  probe?: ProbeReport;
}

export interface ExecOptions {
  timeoutMs: number;
  maxBuffer: number;
  env: NodeJS.ProcessEnv;
  encoding?: BufferEncoding;
}

type Observed = ExecResult & { probe: ProbeReport };

/** How long a command may take to react to SIGTERM at its deadline, and then to SIGKILL. */
const KILL_AFTER_MS = 2_000;
const ABANDON_AFTER_MS = 1_000;

const elapsed = (from: number, to = performance.now()) => Math.max(0, Math.round(to - from));

export function cancelledExecResult(): Observed {
  return { code: 1, stdout: "", stderr: "", errorCode: "ECANCELED",
    probe: { outcome: "cancelled", exitCode: null, executionMs: 0, deliveryDelayMs: 0 } };
}

/** execFile as a promise that never rejects. It owns only the root process. `launch` runs the spawn.
 * It settles within seconds of the deadline, even if the command ignores its termination. */
export function execUntracked(
  file: string, args: string[], opts: ExecOptions, launch: (spawn: () => AgentProcess) => AgentProcess = (spawn) => spawn(),
): Promise<Observed> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    let spec;
    try {
      spec = windowsCommandSpec(file, args);
    } catch (error) {
      resolve({ code: 1, stdout: "", stderr: (error as Error).message, errorCode: "EINVAL",
        probe: { outcome: "spawn_failed", exitCode: null, executionMs: 0, deliveryDelayMs: 0 } });
      return;
    }
    let cancelDeadline: (() => void) | undefined;
    let escalation: NodeJS.Timeout | undefined;
    let expired = false;
    const spawn = () => execFile(
      spec.file,
      spec.args,
      {
        windowsHide: true,
        env: opts.env,
        encoding: opts.encoding ?? "utf8",
        // Default execFile maxBuffer is 1 MB — way too small for catting agent transcripts; let
        // callers raise it so large reads don't silently fail with ENOBUFS.
        maxBuffer: opts.maxBuffer,
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true, argv0: spec.argv0 } : {}),
      },
      (err, stdout, stderr) => {
        cancelDeadline?.();
        clearTimeout(escalation);
        if (discoveryProbeCancelled(child)) {
          const result = cancelledExecResult();
          resolve({ ...result, probe: { ...result.probe, executionMs: elapsed(startedAt) } });
          return;
        }
        const detail = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        const stringErrorCode = typeof detail?.code === "string" ? detail.code : undefined;
        const timedOut = expired && !stringErrorCode;
        const code = err && typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : err || timedOut ? 1 : 0;
        const outcome: ProbeOutcome = stringErrorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output_limit"
          : timedOut ? "timed_out" : stringErrorCode ? "spawn_failed" : "completed";
        resolve({
          code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          ...(timedOut ? { timedOut: true } : {}),
          ...(stringErrorCode ? { errorCode: stringErrorCode } : {}),
          probe: { outcome, exitCode: outcome === "completed" ? child.exitCode : null,
            executionMs: elapsed(startedAt), deliveryDelayMs: 0 },
        });
      },
    ) as AgentProcess;
    let child: AgentProcess;
    try { child = launch(spawn); }
    catch (error) {
      if (error instanceof DiscoveryStoppedError) { resolve(cancelledExecResult()); return; }
      resolve({ code: 1, stdout: "", stderr: "", errorCode: (error as NodeJS.ErrnoException).code ?? "SPAWN_FAILED",
        probe: { outcome: "spawn_failed", exitCode: null, executionMs: 0, deliveryDelayMs: 0 } });
      return;
    }
    if (opts.timeoutMs > 0) cancelDeadline = startProcessDeadline(child, () => {
      expired = true;
      // As execFile's own timeout does: a descendant that kept the pipes must not delay the result.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.kill();
      escalation = setTimeout(() => {
        child.kill("SIGKILL");
        escalation = setTimeout(() => resolve({ code: 1, stdout: "", stderr: "", timedOut: true,
          probe: { outcome: "timed_out", exitCode: null, executionMs: elapsed(startedAt), deliveryDelayMs: 0 } }), ABANDON_AFTER_MS);
      }, KILL_AFTER_MS);
    }, opts.timeoutMs);
  });
}

/** Run a command that may be a configured wrapper: end its entire process tree before returning,
 * and report whether that tree is proven gone. */
export async function execTracked(
  command: string, args: string[], opts: ExecOptions, descendantMarker?: string,
): Promise<Observed> {
  const startedAt = performance.now();
  let probe!: ReturnType<typeof startCodexProbe>;
  const cwd = process.cwd();
  // Without an injected spawner startCodexProbe always returns an AgentProcess.
  try { launchDiscoveryProbe(() => (probe = startCodexProbe({ command, args, cwd, env: opts.env, descendantMarker })).child as AgentProcess); }
  catch (error) { return error instanceof DiscoveryStoppedError ? { ...cancelledExecResult(), provenProcessTreeExit: false } : { code: 1, stdout: "", stderr: "", errorCode: (error as NodeJS.ErrnoException).code ?? "SPAWN_FAILED",
    provenProcessTreeExit: false, probe: { outcome: "spawn_failed", exitCode: null, executionMs: 0, deliveryDelayMs: 0 } }; }
  const { child } = probe;
  const result = await new Promise<Observed>((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const bytes = [0, 0];
    let settled = false;
    let exitedAt: number | undefined;
    child.once("exit", () => { exitedAt = performance.now(); });
    const finish = (observed: ProbeOutcome, result: Omit<ExecResult, "stdout" | "stderr">) => {
      if (settled) return;
      settled = true;
      cancelDeadline();
      // Shutdown wins over whatever its own signal, or a deadline passing meanwhile, looks like.
      const cancelled = discoveryProbeCancelled(child as AgentProcess);
      const outcome = cancelled ? "cancelled" : observed;
      const detail = cancelled ? { code: 1, errorCode: "ECANCELED" } : result;
      resolve({ ...detail, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"),
        probe: { outcome, exitCode: outcome === "completed" ? child.exitCode : null,
          executionMs: elapsed(startedAt, exitedAt), deliveryDelayMs: 0 } });
    };
    const cancelDeadline = startProcessDeadline(child, () => finish("timed_out", { code: 1, timedOut: true }), opts.timeoutMs);
    for (const [index, stream, chunks] of [[0, child.stdout, stdout], [1, child.stderr, stderr]] as const) {
      stream?.on("data", (chunk: Buffer) => {
        if (settled) return;
        const remaining = opts.maxBuffer - bytes[index]!;
        chunks.push(chunk.subarray(0, Math.max(0, remaining)));
        bytes[index]! += chunk.length;
        if (bytes[index]! > opts.maxBuffer) finish("output_limit", { code: 1, errorCode: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
      });
    }
    child.once("error", (error: NodeJS.ErrnoException) => finish("spawn_failed", { code: 1, errorCode: error.code ?? "SPAWN_FAILED" }));
    child.once("close", (code) => finish("completed", { code: code ?? 1 }));
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
  return { ...result, provenProcessTreeExit: await probe.finish() };
}
