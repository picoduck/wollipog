/**
 * The runner side of the managed-worktree guard's verdict socket (#1336).
 *
 * Inside a runner-owned sandbox (`bwrap` on Linux, Seatbelt on macOS) the runner's hook state
 * directory is hidden from the provider and from everything it spawns: its tools, its MCP servers,
 * and the guard sidecar itself, which is a re-entry the provider starts. The sidecar therefore
 * cannot read the protection list. It hands the hook payload to a per-session Unix socket instead,
 * and the runner — outside the sandbox — judges it with the very function a file-mode sidecar runs,
 * against the list of the session that owns that socket.
 *
 * The socket is session-bound by construction: one server per session, created in that session's
 * owner-only directory, holding only that session's protections path. A request carries no session
 * identity, so there is nothing a caller could name to reach another session's list, and the
 * sandbox binds only this session's socket directory back into view. Every failure on the sidecar's
 * side is exit 2 (managed-worktree-guard.ts), so a socket that is gone refuses rather than passes.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { quote } from "shell-quote";
import { claudeHookSessionProtectionsPath, managedWorktreeGuardMemoryProtections, subscribeManagedWorktreeGuardMemory } from "./hook-settings.js";
import {
  MANAGED_WORKTREE_GUARD_ABSTRACT_PREFIX,
  MANAGED_WORKTREE_GUARD_SOCKET_FLAG,
  requestManagedWorktreeGuardVerdict,
} from "./managed-worktree-guard.js";
import {
  GUARD_STATE_REFUSAL,
  MANAGED_WORKTREE_REFUSAL,
  type ManagedWorktreeProtection,
} from "./managed-worktree-protection.js";
import { servePolicyHookRelay } from "./policy-hook.js";
import type { PolicyHookRelayRequest } from "./policy-hook-relay.js";
import { GuardSocketWorker, GuardSocketWorkerHost, type GuardSocketWorkerFactory } from "./managed-worktree-guard-worker-client.js";
import { isSafeSessionFileId } from "./session-file-id.js";
import { buildBwrapArgs, type SpawnIsolation } from "./spawn.js";

const GUARD_SOCKET_DIRECTORY_SUFFIX = ".guard";
const GUARD_SOCKET_NAME = "sock";
/** `sun_path` is 108 bytes on Linux and 104 on macOS, both including the terminator. A path that
 * does not fit cannot be bound at all, so the guard is not provisioned rather than half-working. */
export const MAX_GUARD_SOCKET_PATH_BYTES = 100;

export function managedWorktreeGuardSocketDirectory(configDir: string, sessionId: string): string {
  if (!isSafeSessionFileId(sessionId)) throw new Error("unsafe session id for the guard socket");
  return join(configDir, `${sessionId}${GUARD_SOCKET_DIRECTORY_SUFFIX}`);
}

export function managedWorktreeGuardSocketPath(configDir: string, sessionId: string): string {
  return join(managedWorktreeGuardSocketDirectory(configDir, sessionId), GUARD_SOCKET_NAME);
}

/** Owner-only, a real directory, and ours. Anything else in its place is removed, not trusted:
 * a planted symlink would move the socket somewhere the sandbox cannot hide. */
function ensurePrivateDirectory(directory: string): void {
  try {
    const existing = lstatSync(directory);
    const foreign = !existing.isDirectory() || existing.isSymbolicLink() ||
      (process.getuid !== undefined && existing.uid !== process.getuid());
    if (foreign) rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

/** Device and inode of the socket at `path`, or null when nothing (or not a socket) is there. */
function socketIdentity(path: string): string | null {
  try {
    const entry = lstatSync(path, { bigint: true });
    return entry.isSocket() ? `${entry.dev}:${entry.ino}` : null;
  } catch {
    return null;
  }
}

/**
 * The runner's side of a relayed manager policy hook event (#1472): the hook response to print,
 * for the session that owns the socket. Only an `abstract` socket relays; it is the socket of a
 * launch the runner does not sandbox, which is where the hook's files would otherwise be the
 * provider's to read and rewrite.
 */
export type PolicyHookRelayHandler = (
  sessionId: string,
  request: PolicyHookRelayRequest,
  signal: AbortSignal,
) => Promise<string>;

/**
 * How a session's verdict socket is addressed, which also decides where its list lives.
 *
 * `path`: a socket file in the session's owner-only directory, for a launch inside a runner-owned
 * sandbox. The sandbox binds that directory read-only, so the provider cannot replace the socket,
 * and the protections file stays the list: written, refreshed, tripwired, and removed as before.
 *
 * `abstract`: a Linux abstract-namespace name, for a launch the runner does NOT sandbox (`provider`
 * mode, #1336 slice 3). Measured: a second process of the same OS user can unlink a path socket and
 * listen at the same path, and the sidecar then takes its answer; the same attempt on an abstract
 * name the runner is listening on fails with EADDRINUSE, and there is no entry to delete. The list
 * is held in runner memory, so no file in the hook state directory decides a verdict. The name
 * carries 192 random bits, is generated per session per runner process, and is never logged.
 * An abstract name has no permission bits: any local user can connect and ask for a verdict.
 */
export type GuardSocketKind = "path" | "abstract";

const ABSTRACT_NAME_RANDOM_BYTES = 24;
const ABSTRACT_GUARD_SOCKET_PATTERN = /^@wollipog-guard-[A-Za-z0-9_-]{32}$/u;

/** Generate one fresh 192-bit random abstract-namespace guard socket address. */
export function generateAbstractGuardSocketAddress(): string {
  return `${MANAGED_WORKTREE_GUARD_ABSTRACT_PREFIX}wollipog-guard-${randomBytes(ABSTRACT_NAME_RANDOM_BYTES).toString("base64url")}`;
}

/**
 * One verdict server per session, alive for as long as the runner may launch that session with a
 * socket-mode guard.
 */
export class ManagedWorktreeGuardSockets {
  private readonly workerHost: GuardSocketWorkerHost;
  private readonly servers = new Map<string, {
    server: GuardSocketWorker;
    kind: GuardSocketKind;
    /** What the hook command carries: the socket path, or `@name` for an abstract one. */
    address: string;
    /** Device and inode of a path socket; an abstract name cannot be replaced while we listen. */
    identity: string | null;
    /** The runner's one-time self-test passed against this very server. Kept here, not in a set of
     * addresses, so it goes with the server on every close path and cannot outlive it (#1476). */
    proven: boolean;
  }>();

  /** Per-session tail of in-flight `ensure`/`close` work. Two launch preparations of one session
   * can overlap (an older generation being superseded), and a deletion can race both; each
   * operation runs only after the previous one for that session has settled. */
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(
    private readonly configDir: string,
    /** The in-memory list of an `abstract` session; throws when the runner holds none. */
    private readonly memoryProtections: (sessionId: string) => ManagedWorktreeProtection[] =
      managedWorktreeGuardMemoryProtections,
    private readonly platform: NodeJS.Platform = process.platform,
    /** Answers a relayed manager policy hook event on an `abstract` socket (#1472). */
    private readonly policyHookRelay: PolicyHookRelayHandler = servePolicyHookRelay,
    private readonly workerFactoryForTest?: GuardSocketWorkerFactory,
  ) { this.workerHost = new GuardSocketWorkerHost(this.workerFactoryForTest); }

  private serialized<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.pending.get(sessionId) ?? Promise.resolve()).then(operation, operation);
    const settled = next.then(() => undefined, () => undefined);
    this.pending.set(sessionId, settled);
    void settled.then(() => { if (this.pending.get(sessionId) === settled) this.pending.delete(sessionId); });
    return next;
  }

  /** Listen for this session (idempotent) and return the address the hook command carries, or
   * throw when it cannot. `preferredAbstractAddress` binds one pre-allocated 192-bit abstract
   * address exclusively to a brand-new session (never overriding an already-listening socket). */
  ensure(sessionId: string, kind: GuardSocketKind = "path", preferredAbstractAddress?: string): Promise<string> {
    return this.serialized(sessionId, () => this.ensureNow(sessionId, kind, preferredAbstractAddress));
  }

  /** Whether this session already has an active listening socket of the given kind. */
  hasActive(sessionId: string, kind?: GuardSocketKind): boolean {
    const entry = this.servers.get(sessionId);
    return !!entry && entry.server.listening && (!kind || entry.kind === kind);
  }

  close(sessionId: string): Promise<void> {
    return this.serialized(sessionId, () => this.closeNow(sessionId));
  }

  /** Whether the socket this session is served on right now is `address` and has been proven. */
  isProven(sessionId: string, address: string): boolean {
    const entry = this.servers.get(sessionId);
    return entry?.address === address && entry.server.listening && entry.proven;
  }

  /** Record a passed self-test of `address`. A proof that lands after that socket closed, or was
   * re-created under a new name, proves nothing the runner still serves and is dropped. */
  markProven(sessionId: string, address: string): void {
    const entry = this.servers.get(sessionId);
    if (entry?.address === address && entry.server.listening) entry.proven = true;
  }

  /** Custom loaders in tests explicitly publish changes; production updates publish synchronously
   * from every hook-settings list mutation, before that mutation returns. */
  refreshMemoryProtections(sessionId: string): void {
    this.servers.get(sessionId)?.server.refresh();
  }

  private async listen(sessionId: string, address: string, protectionsFile?: string): Promise<GuardSocketWorker> {
    return this.workerHost.listen({
      address, guardStateDirectory: resolve(this.configDir), platform: this.platform, protectionsFile,
    }, () => this.memoryProtections(sessionId),
    (notify) => subscribeManagedWorktreeGuardMemory(sessionId, notify),
    (request, signal) => this.policyHookRelay(sessionId, request, signal));
  }

  private async ensureNow(sessionId: string, kind: GuardSocketKind, preferredAbstractAddress?: string): Promise<string> {
    if (!isSafeSessionFileId(sessionId)) throw new Error("unsafe session id for the guard socket");
    if (kind === "abstract") {
      if (this.platform !== "linux") throw new Error("abstract-namespace sockets exist only on Linux");
      const existing = this.servers.get(sessionId);
      // A running provider has this name in the hook command it already loaded, so it is kept for
      // as long as the runner listens on it.
      if (existing?.kind === "abstract" && existing.server.listening) return existing.address;
      await this.closeNow(sessionId);
      let address: string;
      if (preferredAbstractAddress !== undefined) {
        if (!ABSTRACT_GUARD_SOCKET_PATTERN.test(preferredAbstractAddress)) {
          throw new Error("invalid pre-allocated abstract guard socket address");
        }
        for (const server of this.servers.values()) {
          if (server.address === preferredAbstractAddress) {
            throw new Error("pre-allocated abstract guard socket address is already bound to another session");
          }
        }
        address = preferredAbstractAddress;
      } else {
        address = generateAbstractGuardSocketAddress();
      }
      const server = await this.listen(sessionId, address);
      this.servers.set(sessionId, { server, kind, address, identity: null, proven: false });
      return address;
    }
    const path = managedWorktreeGuardSocketPath(this.configDir, sessionId);
    if (Buffer.byteLength(path, "utf8") > MAX_GUARD_SOCKET_PATH_BYTES) {
      throw new Error(`guard socket path is longer than ${MAX_GUARD_SOCKET_PATH_BYTES} bytes: ${path}`);
    }
    const existing = this.servers.get(sessionId);
    // Still ours only while the path on disk is the very socket this server bound. A removed entry
    // reaches nothing, and a replaced one — any other socket at the same path — would answer for
    // this session without being the runner, so either way the runner listens afresh.
    if (existing?.kind === "path" && existing.server.listening && socketIdentity(path) === existing.identity) return path;
    await this.closeNow(sessionId);
    const protectionsFile = claudeHookSessionProtectionsPath(this.configDir, sessionId);
    const directory = managedWorktreeGuardSocketDirectory(this.configDir, sessionId);
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    ensurePrivateDirectory(directory);
    rmSync(path, { force: true });
    const server = await this.listen(sessionId, path, protectionsFile);
    let identity: string | null;
    try {
      chmodSync(path, 0o600);
      identity = socketIdentity(path);
      if (!identity) throw new Error("the guard socket was replaced while it was being created");
    } catch (error) {
      await server.close();
      throw error;
    }
    this.servers.set(sessionId, { server, kind, address: path, identity, proven: false });
    return path;
  }

  private async closeNow(sessionId: string): Promise<void> {
    const entry = this.servers.get(sessionId);
    this.servers.delete(sessionId);
    if (entry) {
      // A verdict or answer still owed is refused rather than waited for: the sidecar reads a
      // connection closed without one as its fail-closed outcome.
      await entry.server.close();
    }
    try {
      rmSync(managedWorktreeGuardSocketDirectory(this.configDir, sessionId), { recursive: true, force: true });
    } catch { /* best effort: a stale directory is re-verified before the next listen */ }
  }

  async closeAll(): Promise<void> {
    const sessions = new Set([...this.servers.keys(), ...this.pending.keys()]);
    // Whole-host shutdown cannot wait for a synchronous judge to process close acknowledgements.
    await this.workerHost.closeAll();
    await Promise.all([...sessions].map((sessionId) => this.close(sessionId)));
  }
}

/** The hidden directory and what the provider must still read inside it (#1336). */
export interface GuardStateMask {
  /** The runner's hook state directory. */
  directory: string;
  /** Entries re-exposed read-only: the session's own settings documents, which the provider reads
   * at start, and the session's socket directory. Missing entries are skipped. */
  readable: string[];
  /** The verdict socket, inside one of the `readable` directories; Seatbelt needs it named to
   * allow the connection when the network is denied. */
  socket?: string;
  /** The manager policy hook's own state for this session, which that hook (a provider-spawned
   * re-entry, like the guard) reads and rewrites on every call. Seatbelt grants exactly these
   * paths back; bwrap cannot grant a write inside its read-only data root at all. */
  managerTransport?: {
    /** Read only: the credential and its acknowledgement. */
    readable: string[];
    /** Rewritten through `protectedWrite` (temp sibling, then rename): the circuit. */
    atomicWritable: string[];
    /** Created and removed in place: the circuit lock. */
    writable: string[];
  };
}

export interface GuardSandboxProbe {
  launch: { command: string; args: string[] };
  protectionsFile: string;
  socketPath: string;
}

/**
 * Prove, in the launch's OWN sandbox shape, that the guard sidecar still gets a verdict (#1336).
 *
 * The host-side self-test (`verifyManagedWorktreeGuardLaunch`) proves the sidecar starts and
 * judges; it runs outside the sandbox, so it cannot notice that the mask hides the socket or that
 * the sidecar cannot start in there. This probe runs the real sidecar through the real sandbox
 * wrapper with a payload that names the session's own protections file, which the guard refuses
 * whatever the list says — but only after loading that list, so a refusal also proves the runner
 * could read it. Anything else fails the launch: a mask that blocked the guard must stop the
 * session before it starts, not fail every tool call it makes.
 */
export async function verifyManagedWorktreeGuardInSandbox(
  probe: GuardSandboxProbe,
  /** `"unsandboxed"` is the `provider`-mode launch: the same sidecar, asked directly. */
  isolation: SpawnIsolation | "unsandboxed" | undefined,
  cwd: string,
  timeoutMs = 60_000,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const sidecarArgs = [
    ...probe.launch.args,
    "--protections", probe.protectionsFile,
    MANAGED_WORKTREE_GUARD_SOCKET_FLAG, probe.socketPath,
  ];
  let file: string;
  let args: string[];
  if (isolation === "unsandboxed") {
    file = probe.launch.command;
    args = sidecarArgs;
  } else if (isolation?.backend === "bwrap") {
    file = isolation.command;
    args = buildBwrapArgs({ command: probe.launch.command, args: sidecarArgs, cwd }, isolation);
  } else if (isolation?.backend === "seatbelt") {
    file = isolation.command;
    args = [...isolation.args, "-p", isolation.profile, probe.launch.command, ...sidecarArgs];
  } else {
    return { ok: false, reason: `no runner-owned sandbox to probe (${isolation?.backend ?? "provider"})` };
  }
  const payload = JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    cwd,
    tool_input: { command: quote(["cat", probe.protectionsFile]) },
  });
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (verdict: { ok: true } | { ok: false; reason: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(verdict);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      done({ ok: false, reason: `sandboxed guard probe could not start: ${(error as Error).message}` });
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({ ok: false, reason: "sandboxed guard probe timed out" });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => { if (stdout.length < 65_536) stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { if (stderr.length < 65_536) stderr += chunk.toString("utf8"); });
    child.on("error", (error) => done({ ok: false, reason: `sandboxed guard probe failed: ${error.message}` }));
    child.on("close", (code) => {
      if (code !== 0) {
        done({ ok: false, reason: `guard socket probe exited ${String(code)}: ${stderr.trim().slice(0, 300)}` });
      } else if (!stdout.includes('"permissionDecision":"deny"') || !stdout.includes(GUARD_STATE_REFUSAL)) {
        done({ ok: false, reason: "sandboxed guard probe did not produce the guard-state refusal" });
      } else {
        done({ ok: true });
      }
    });
    child.stdin?.on("error", () => { /* the close handler reports the outcome */ });
    child.stdin?.end(payload);
  });
}

/**
 * Verify a live per-session verdict socket directly over IPC (<1ms) after the sidecar binary and
 * sandbox shape have already been proven once for this runner process. Exercises the exact same
 * `PreToolUse` guard-state refusal payload and verdict parser as the sidecar CLI.
 */
export async function verifyManagedWorktreeGuardSocketDirect(
  socketPath: string,
  protectionsFile: string,
  cwd: string,
  timeoutMs = 5_000,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const payload = JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    cwd,
    tool_input: { command: quote(["cat", protectionsFile]) },
  });
  try {
    const outcome = await requestManagedWorktreeGuardVerdict(socketPath, payload, timeoutMs);
    if (outcome.exitCode !== 0) {
      return { ok: false, reason: `guard socket direct probe exited ${String(outcome.exitCode)}: ${outcome.stderr.trim().slice(0, 300)}` };
    }
    if (!outcome.stdout.includes('"permissionDecision":"deny"') || !outcome.stdout.includes(GUARD_STATE_REFUSAL)) {
      return { ok: false, reason: "guard socket direct probe did not produce the guard-state refusal" };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `guard socket direct probe failed: ${(error as Error).message}` };
  }
}
