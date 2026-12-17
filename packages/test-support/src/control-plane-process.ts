import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

export const CONTROL_PLANE_ENTRYPOINT = "apps/control-plane/src/index.ts";
export const DEFAULT_CONTROL_PLANE_START_TIMEOUT_MS = 20_000;
export const DEFAULT_CONTROL_PLANE_STOP_TIMEOUT_MS = 3_000;
const DEFAULT_LOG_LIMIT = 32_768;

/**
 * Parses the bound port from a single line of control-plane stdout (Pino JSON).
 * Matches only the post-settlement "control plane listening on ..." readiness log,
 * ignoring earlier Fastify listen logs emitted before startup settlement completes.
 */
export function parseControlPlaneListeningPort(line: string): number | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as { msg?: unknown; port?: unknown };
  if (typeof record.msg !== "string" || !record.msg.startsWith("control plane listening on ")) {
    return null;
  }
  if (
    typeof record.port === "number" &&
    Number.isInteger(record.port) &&
    record.port > 0 &&
    record.port <= 65_535
  ) {
    return record.port;
  }
  return null;
}

export interface WaitForControlPlaneListeningPortOptions {
  host?: string;
  timeoutMs?: number;
  verifyHealth?: boolean;
  getLogs?: () => string;
}

function formatHostAuthority(host: string): string {
  const connectHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  return connectHost.includes(":") ? `[${connectHost}]` : connectHost;
}

/**
 * Waits for a spawned control-plane child to emit its post-settlement listening port on stdout,
 * then optionally confirms `GET /healthz` returns 200. Must be called synchronously after `spawn`
 * so no initial stdout chunk is missed.
 */
export async function waitForControlPlaneListeningPort(
  child: ChildProcess,
  options: WaitForControlPlaneListeningPortOptions = {},
): Promise<number> {
  const host = options.host ?? "127.0.0.1";
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_PLANE_START_TIMEOUT_MS;
  const verifyHealth = options.verifyHealth ?? true;
  const getLogs = options.getLogs ?? (() => "");
  const stdout = child.stdout;
  if (!stdout) {
    throw new Error("control plane child must pipe stdout to report its listening port");
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`control plane exited early (${child.exitCode ?? child.signalCode})\n${getLogs()}`);
  }

  const deadline = Date.now() + timeoutMs;
  const port = await new Promise<number>((resolve, reject) => {
    let buffer = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      stdout.off("data", onData);
      stdout.off("end", onEnd);
      child.off("error", onError);
      child.off("close", onClose);
    };
    const finish = (result: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const inspectLine = (line: string): boolean => {
      const parsed = parseControlPlaneListeningPort(line);
      if (parsed === null) return false;
      finish(parsed);
      return true;
    };

    const onData = (chunk: Buffer | string) => {
      buffer += String(chunk);
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline === -1) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (inspectLine(line)) return;
      }
    };
    const onEnd = () => {
      if (buffer.length > 0) {
        const tail = buffer;
        buffer = "";
        inspectLine(tail);
      }
    };
    const onError = (error: Error) => {
      fail(new Error(`control plane failed to spawn: ${error.message}\n${getLogs()}`));
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      fail(new Error(`control plane exited early (${code ?? signal})\n${getLogs()}`));
    };

    const timer = setTimeout(() => {
      fail(new Error(`control plane did not report a listening port within ${timeoutMs}ms:\n${getLogs()}`));
    }, timeoutMs);

    stdout.on("data", onData);
    stdout.on("end", onEnd);
    child.once("error", onError);
    child.once("close", onClose);
  });

  if (verifyHealth) {
    const authority = formatHostAuthority(host);
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`control plane exited early (${child.exitCode ?? child.signalCode})\n${getLogs()}`);
      }
      try {
        const response = await fetch(`http://${authority}:${port}/healthz`, {
          signal: AbortSignal.timeout(Math.max(100, Math.min(2_000, deadline - Date.now()))),
        });
        if (response.ok) break;
      } catch {
        /* Startup races are expected until the socket accepts traffic. */
      }
      if (Date.now() > deadline) {
        throw new Error(`control plane did not become healthy on ${authority}:${port}:\n${getLogs()}`);
      }
      await delay(50);
    }
  }

  return port;
}

/** Terminates a control-plane child cleanly with SIGTERM, escalating to SIGKILL if needed. */
export async function stopControlPlaneProcess(
  child: ChildProcess,
  timeoutMs = DEFAULT_CONTROL_PLANE_STOP_TIMEOUT_MS,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  let settled = false;
  let cleanup = () => {};
  const ignoreError = () => {};
  const exited = new Promise<void>((resolve) => {
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    cleanup = () => {
      child.off("exit", finish);
      child.off("close", finish);
      child.off("error", ignoreError);
    };
    child.once("exit", finish);
    child.once("close", finish);
    // Keep a teardown-scoped error listener so non-exit errors (such as AbortError from a
    // spawn AbortSignal) cannot crash the parent, without treating them as process termination.
    child.on("error", ignoreError);
  });
  try {
    child.kill("SIGTERM");
    if (await Promise.race([exited.then(() => true), delay(timeoutMs).then(() => false)])) return;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await Promise.race([exited, delay(timeoutMs)]);
  } finally {
    cleanup();
  }
}

export interface StartControlPlaneOptions {
  cwd: string;
  /** Base environment (defaults to `process.env`). `CONTROL_PLANE_HOST` and `CONTROL_PLANE_PORT` override it. */
  env?: NodeJS.ProcessEnv;
  /** Extra Node CLI flags passed before the entrypoint (in addition to `--import tsx`). */
  nodeArgs?: readonly string[];
  /** Entrypoint path relative to `cwd` (defaults to `apps/control-plane/src/index.ts`). */
  entrypoint?: string;
  /** Bind host (defaults to `"127.0.0.1"`). */
  host?: string;
  /**
   * Port to pass as `CONTROL_PLANE_PORT`. Defaults to `0` so the OS kernel assigns an unused
   * ephemeral port atomically with no reserve-close-bind race window.
   */
  port?: number;
  /** Maximum milliseconds to wait for the listening port and `/healthz` (defaults to 20_000). */
  timeoutMs?: number;
  /** Maximum characters retained in the rolling log buffer (defaults to 32_768). */
  logLimit?: number;
  /** Whether to verify `GET /healthz` returns 200 after the readiness log (defaults to `true`). */
  verifyHealth?: boolean;
  /** Optional streaming hooks attached synchronously before any output can arrive. */
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  /** Optional hook called synchronously right after `spawn()`, before readiness resolves. */
  onSpawn?: (child: ChildProcess) => void;
}

export interface StartedControlPlaneProcess {
  child: ChildProcess;
  host: string;
  port: number;
  origin: string;
  wsOrigin: string;
  logs: () => string;
  stop: (timeoutMs?: number) => Promise<void>;
}

/**
 * Spawns the control plane on an OS-assigned ephemeral port (`CONTROL_PLANE_PORT=0` by default)
 * and waits until it announces its bound port and answers `/healthz`. Kills the child before
 * rethrowing if startup fails so callers never leak an orphan process.
 */
export async function startControlPlaneProcess(
  options: StartControlPlaneOptions,
): Promise<StartedControlPlaneProcess> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_PLANE_START_TIMEOUT_MS;
  const logLimit = options.logLimit ?? DEFAULT_LOG_LIMIT;
  const entrypoint = options.entrypoint ?? CONTROL_PLANE_ENTRYPOINT;
  let output = "";

  const child = spawn(
    process.execPath,
    ["--import", "tsx", ...(options.nodeArgs ?? []), entrypoint],
    {
      cwd: options.cwd,
      env: {
        ...(options.env ?? process.env),
        CONTROL_PLANE_HOST: host,
        CONTROL_PLANE_PORT: String(requestedPort),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  // Keep an error listener attached from spawn onward so an async spawn failure (for example,
  // ENOENT on a missing cwd) cannot crash the parent if `onSpawn` throws before readiness waits
  // attach their own error handler.
  child.on("error", () => {});
  const capture = (chunk: Buffer | string, hook?: (text: string) => void) => {
    const text = String(chunk);
    output = (output + text).slice(-logLimit);
    hook?.(text);
  };
  child.stdout?.on("data", (chunk) => capture(chunk, options.onStdout));
  child.stderr?.on("data", (chunk) => capture(chunk, options.onStderr));

  try {
    options.onSpawn?.(child);
    const port = await waitForControlPlaneListeningPort(child, {
      host,
      timeoutMs,
      verifyHealth: options.verifyHealth,
      getLogs: () => output,
    });
    const authority = formatHostAuthority(host);
    return {
      child,
      host,
      port,
      origin: `http://${authority}:${port}`,
      wsOrigin: `ws://${authority}:${port}`,
      logs: () => output,
      stop: (stopTimeoutMs?: number) => stopControlPlaneProcess(child, stopTimeoutMs),
    };
  } catch (error) {
    await stopControlPlaneProcess(child);
    throw error;
  }
}
