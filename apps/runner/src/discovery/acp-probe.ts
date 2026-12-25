import type { AcpRuntimeCapabilities, AgentContext } from "@wollipog/protocol";
import { AcpClient } from "../acp.js";
import type { CodexProbeObserver } from "../codex-probe.js";
import type { killTree } from "../spawn.js";
import { spawnDiscoveryProbe } from "./probes.js";

export interface AcpInitializeProbeInput {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  context: AgentContext;
  timeoutMs: number;
}

export type AcpInitializeProbeResult =
  | { ok: true; capabilities?: AcpRuntimeCapabilities }
  | { ok: false; reason: "spawn_failed" | "exited" | "timed_out" | "invalid_response" };

/** Launch one configured ACP command for the side-effect-free initialize call, then end its tree.
 * Runs in the probe worker, so its deadline never depends on the runner's main event loop. */
export async function probeAcpInitialize(
  input: AcpInitializeProbeInput,
  deps: { spawn?: typeof spawnDiscoveryProbe; kill?: typeof killTree } & CodexProbeObserver = {},
): Promise<AcpInitializeProbeResult> {
  let exited = false;
  let spawnFailed = false;
  let timedOut = false;
  let capabilities: AcpRuntimeCapabilities | undefined;
  let client: AcpClient | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    client = new AcpClient({
      command: input.command,
      args: input.args,
      cwd: input.cwd,
      env: input.env,
      context: input.context,
      initializeOnly: true,
    }, {
      onEvent: () => {},
      onStderr: (text) => { if (text.startsWith("spawn error:")) spawnFailed = true; },
      onExit: () => { exited = true; },
      onAcpCapabilities: (value) => { capabilities = value; },
    }, { spawn: deps.spawn ?? spawnDiscoveryProbe, ...(deps.kill ? { kill: deps.kill } : {}) });
    await Promise.race([
      client.initialize(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error("configured ACP probe timed out"));
        }, input.timeoutMs);
      }),
    ]);
    return { ok: true, ...(capabilities ? { capabilities } : {}) };
  } catch {
    return { ok: false, reason: spawnFailed ? "spawn_failed" : exited ? "exited" : timedOut ? "timed_out" : "invalid_response" };
  } finally {
    if (timer) clearTimeout(timer);
    client?.dispose();
    deps.onProcess?.(client ? client.proveProcessTreeGone().catch(() => false) : Promise.resolve(false));
  }
}
