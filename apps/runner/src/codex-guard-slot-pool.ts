/**
 * Bounded, strictly one-time-use pre-warmed guard slot pool for native Linux `codex-app-server`
 * launches using abstract memory-mode guard sockets.
 *
 * Why this exists (ADR 0012):
 * - Codex's `trusted_hash` is an opaque Codex-computed digest of the hook's command string + matcher.
 * - Because each session carries a unique session-bound abstract guard socket (`@wollipog-guard-...`),
 *   normal provisioning had to spawn a throwaway `codex app-server` (Probe 1) to learn `currentHash`
 *   and a second throwaway `codex app-server` (Probe 2) to prove `enabled` + `trusted`.
 * - With inline `hooks/list` verification on the session's OWN `codex app-server` before `thread/start`,
 *   Probe 2 is eliminated unconditionally for all `codex-app-server` launches.
 * - Pre-warming a single one-time abstract guard socket + querying its real `(key, currentHash)` from
 *   the exact Codex binary in an isolated empty throwaway `CODEX_HOME` (zero credentials, zero user
 *   config, zero workspace files) eliminates Probe 1 on warm launches as well:
 *   1. Each slot carries its own fresh 192-bit random abstract socket address, bound exclusively to
 *      the claiming `sessionId` at launch time and NEVER reused across sessions.
 *   2. Slots are keyed by resolved Codex binary identity (`realPath + dev:ino:mtimeNs:size`) + runner
 *      sidecar launch identity + `configDir`. Any binary upgrade immediately invalidates the slot.
 *   3. At session launch, the session's OWN `codex app-server` verifies `hooks/list` inline against
 *      the live `cwd`, real `CODEX_HOME`, and real `args` BEFORE `thread/start`. Any hash mismatch,
 *      discovery error, or foreign hook on an Orchestrator fails closed immediately and retries via
 *      a fresh live Probe 1 (or falls back unguarded with `--disable hooks` intact).
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  codexBinaryIdentity,
  codexGuardCommandString,
  codexGuardConfigOverride,
  codexGuardTrustOverride,
  codexHookInventoryProbe,
  readCodexHookInventory,
} from "./codex-managed-worktree-guard.js";
import {
  MANAGED_WORKTREE_GUARD_MODE,
  MANAGED_WORKTREE_GUARD_PROTECTIONS_SUFFIX,
  MANAGED_WORKTREE_GUARD_SOCKET_FLAG,
} from "./managed-worktree-guard.js";
import { generateAbstractGuardSocketAddress } from "./managed-worktree-guard-socket.js";
import { runnerReentryCommand, type RunnerReentryHost } from "./runner-reentry.js";

export interface CodexPrewarmedGuardSlot {
  readonly slotId: string;
  readonly binaryIdentity: string;
  readonly guardLaunchKey: string;
  readonly socketAddress: string;
  readonly protectionsFile: string;
  readonly override: string;
  readonly guardCommand: string;
  readonly trustOverride: string;
  readonly codexVersion?: string;
  readonly createdAt: number;
}

export interface CodexGuardSlotPoolOptions {
  maxSlotsPerKey?: number;
  maxTotalSlots?: number;
  slotTtlMs?: number;
  warmDebounceMs?: number;
  platform?: NodeJS.Platform;
  readHookInventory?: typeof readCodexHookInventory;
  log?: (message: string) => void;
}

export interface CodexGuardHostSpec extends RunnerReentryHost {
  configDir: string;
}

function guardHostKey(host: CodexGuardHostSpec): string {
  const launch = runnerReentryCommand(host, MANAGED_WORKTREE_GUARD_MODE);
  return createHash("sha256")
    .update(JSON.stringify([launch.command, launch.args, resolve(host.configDir)]))
    .digest("hex");
}

export class CodexGuardSlotPool {
  private readonly maxSlotsPerKey: number;
  private readonly maxTotalSlots: number;
  private readonly slotTtlMs: number;
  private readonly warmDebounceMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly readHookInventory: typeof readCodexHookInventory;
  private readonly log: (message: string) => void;

  private readonly readyByKey = new Map<string, CodexPrewarmedGuardSlot[]>();
  private readonly warmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly warmingByKey = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(options: CodexGuardSlotPoolOptions = {}) {
    this.maxSlotsPerKey = Math.max(1, options.maxSlotsPerKey ?? 1);
    this.maxTotalSlots = Math.max(this.maxSlotsPerKey, options.maxTotalSlots ?? 2);
    this.slotTtlMs = Math.max(1_000, options.slotTtlMs ?? 15 * 60 * 1_000);
    this.warmDebounceMs = Math.max(0, options.warmDebounceMs ?? 40);
    this.platform = options.platform ?? process.platform;
    this.readHookInventory = options.readHookInventory ?? readCodexHookInventory;
    this.log = options.log ?? (() => {});
  }

  readyCount(): number {
    let total = 0;
    for (const slots of this.readyByKey.values()) total += slots.length;
    return total;
  }

  private poolKey(command: string, host: CodexGuardHostSpec): { key: string; binaryIdentity: string; guardLaunchKey: string } | null {
    if (this.platform !== "linux") return null;
    const binaryIdentity = codexBinaryIdentity(command);
    if (!binaryIdentity) return null;
    const guardLaunchKey = guardHostKey(host);
    return { key: `${binaryIdentity}\0${guardLaunchKey}`, binaryIdentity, guardLaunchKey };
  }

  /** Atomically pop one strictly single-use, non-expired, binary-matched pre-warmed guard slot. */
  claim(command: string, host: CodexGuardHostSpec, now = Date.now()): CodexPrewarmedGuardSlot | null {
    if (this.disposed) return null;
    const resolved = this.poolKey(command, host);
    if (!resolved) return null;
    const slots = this.readyByKey.get(resolved.key);
    if (!slots || slots.length === 0) return null;
    while (slots.length > 0) {
      const slot = slots.shift()!;
      if (slots.length === 0) this.readyByKey.delete(resolved.key);
      if (now - slot.createdAt >= this.slotTtlMs) continue;
      if (slot.binaryIdentity !== resolved.binaryIdentity || slot.guardLaunchKey !== resolved.guardLaunchKey) continue;
      return slot;
    }
    return null;
  }

  /** Drop all cached slots (e.g. after inline verification detects hash drift or CLI upgrade). */
  invalidateAll(): void {
    this.readyByKey.clear();
  }

  /** Drop cached slots for a specific Codex command + host key. */
  invalidate(command: string, host: CodexGuardHostSpec): void {
    const resolved = this.poolKey(command, host);
    if (resolved) this.readyByKey.delete(resolved.key);
    else this.readyByKey.clear();
  }

  /** Schedule background warming of one fresh one-time guard slot for `(command, host)`. */
  scheduleWarm(command: string, host: CodexGuardHostSpec, envPath = process.env.PATH ?? ""): void {
    if (this.disposed || this.platform !== "linux") return;
    const resolved = this.poolKey(command, host);
    if (!resolved) return;
    const existing = this.readyByKey.get(resolved.key) ?? [];
    if (existing.length >= this.maxSlotsPerKey || this.warmingByKey.has(resolved.key)) return;
    const prior = this.warmTimers.get(resolved.key);
    if (prior) clearTimeout(prior);
    const run = () => {
      this.warmTimers.delete(resolved.key);
      if (this.disposed) return;
      void this.warmNow(command, host, envPath);
    };
    if (this.warmDebounceMs === 0) {
      run();
    } else {
      const timer = setTimeout(run, this.warmDebounceMs);
      timer.unref?.();
      this.warmTimers.set(resolved.key, timer);
    }
  }

  /** Immediately warm one pre-probed guard slot in an isolated empty throwaway `CODEX_HOME`. */
  warmNow(command: string, host: CodexGuardHostSpec, envPath = process.env.PATH ?? ""): Promise<void> {
    if (this.disposed || this.platform !== "linux") return Promise.resolve();
    const resolved = this.poolKey(command, host);
    if (!resolved) return Promise.resolve();
    const existing = this.warmingByKey.get(resolved.key);
    if (existing) return existing;
    const pending = this.executeWarm(command, host, resolved, envPath).finally(() => {
      if (this.warmingByKey.get(resolved.key) === pending) this.warmingByKey.delete(resolved.key);
    });
    this.warmingByKey.set(resolved.key, pending);
    return pending;
  }

  async waitForIdle(): Promise<void> {
    if (this.warmTimers.size > 0) {
      await new Promise<void>((r) => setTimeout(r, this.warmDebounceMs + 5));
    }
    await Promise.allSettled([...this.warmingByKey.values()]);
  }

  private evictOldestIfAtGlobalLimit(): void {
    while (this.readyCount() >= this.maxTotalSlots) {
      let oldest: { key: string; index: number; createdAt: number } | null = null;
      for (const [key, slots] of this.readyByKey) {
        for (let i = 0; i < slots.length; i++) {
          const slot = slots[i]!;
          if (!oldest || slot.createdAt < oldest.createdAt) {
            oldest = { key, index: i, createdAt: slot.createdAt };
          }
        }
      }
      if (!oldest) break;
      const list = this.readyByKey.get(oldest.key);
      if (list) {
        list.splice(oldest.index, 1);
        if (list.length === 0) this.readyByKey.delete(oldest.key);
      }
    }
  }

  private async executeWarm(
    command: string,
    host: CodexGuardHostSpec,
    resolved: { key: string; binaryIdentity: string; guardLaunchKey: string },
    envPath: string,
  ): Promise<void> {
    if (this.disposed) return;
    if ((this.readyByKey.get(resolved.key)?.length ?? 0) >= this.maxSlotsPerKey) return;

    const launch = runnerReentryCommand(host, MANAGED_WORKTREE_GUARD_MODE);
    const slotId = randomUUID().replaceAll("-", "").slice(0, 16);
    const socketAddress = generateAbstractGuardSocketAddress();
    const protectionsFile = join(host.configDir, `codex-slot-${slotId}${MANAGED_WORKTREE_GUARD_PROTECTIONS_SUFFIX}`);
    const hookLaunch = {
      command: launch.command,
      args: [
        ...launch.args,
        "--protections", protectionsFile,
        MANAGED_WORKTREE_GUARD_SOCKET_FLAG, socketAddress,
      ],
    };
    const override = codexGuardConfigOverride(hookLaunch);
    const guardCommand = codexGuardCommandString(hookLaunch);

    // Probe inside a brand-new empty throwaway directory with empty HOME/CODEX_HOME so background
    // hash discovery never reads user credentials, user config, or workspace repository files.
    const scratch = mkdtempSync(join(tmpdir(), "wollipog-codex-slot-"));
    try {
      const emptyHome = join(scratch, "home");
      const emptyCodexHome = join(scratch, "codex-home");
      const emptyCwd = join(scratch, "cwd");
      mkdirSync(emptyHome, { recursive: true, mode: 0o700 });
      mkdirSync(emptyCodexHome, { recursive: true, mode: 0o700 });
      mkdirSync(emptyCwd, { recursive: true, mode: 0o700 });
      const probeEnv: Record<string, string> = {
        PATH: envPath,
        HOME: emptyHome,
        CODEX_HOME: emptyCodexHome,
        XDG_CONFIG_HOME: join(emptyHome, ".config"),
        XDG_CACHE_HOME: join(emptyHome, ".cache"),
        XDG_DATA_HOME: join(emptyHome, ".local/share"),
      };
      let codexVersion: string | undefined;
      const probe = codexHookInventoryProbe(
        { command, args: [], env: probeEnv },
        emptyCwd,
        override,
        probeEnv,
      );
      const entries = await this.readHookInventory({
        ...probe,
        onVersion: (version) => { codexVersion = version; },
      });
      if (this.disposed) return;
      const trustOverride = codexGuardTrustOverride(entries, guardCommand);
      if (!trustOverride) return;
      // Re-verify binary identity didn't change mid-probe.
      if (codexBinaryIdentity(command) !== resolved.binaryIdentity) return;

      this.evictOldestIfAtGlobalLimit();
      const list = this.readyByKey.get(resolved.key) ?? [];
      if (list.length >= this.maxSlotsPerKey) return;
      list.push({
        slotId,
        binaryIdentity: resolved.binaryIdentity,
        guardLaunchKey: resolved.guardLaunchKey,
        socketAddress,
        protectionsFile,
        override,
        guardCommand,
        trustOverride,
        ...(codexVersion ? { codexVersion } : {}),
        createdAt: Date.now(),
      });
      this.readyByKey.set(resolved.key, list);
    } catch (error) {
      this.log(`Codex guard slot warmup skipped: ${(error as Error).message}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  shutdown(): void {
    this.disposed = true;
    for (const timer of this.warmTimers.values()) clearTimeout(timer);
    this.warmTimers.clear();
    this.readyByKey.clear();
  }
}
