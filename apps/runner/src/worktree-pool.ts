/**
 * Bounded, strictly clean, runner-owned pre-warmed worktree pool for native Git repositories.
 *
 * Security & isolation invariants:
 * - Lives under `<dataDir>/worktree-pool/<repoKey>/<slotId>`, completely outside `<dataDir>/worktrees/`,
 *   `SessionStore`, `WorktreeCleanupJournal`, and `indexedWorktreeProtections`.
 * - Strictly one-way: slots are created detached in the background, NEVER run `.wollipog.json` setup
 *   hooks, are NEVER exposed to any session or provider prior to claim, and are NEVER returned to the
 *   pool after claim.
 * - Pre-claim verification is fail-closed: any missing, symlinked, dirty, untracked, branch-attached,
 *   or wrong-repository slot is discarded (never reused) and the caller falls back to ordinary
 *   `git worktree add`.
 * - Freshness (#4288) is preserved unconditionally: callers resolve the authoritative target commit
 *   (via `staleHeadRemoteBase`, `fetchRemoteDefaultBase`, or explicit `baseRef`) BEFORE claiming; if
 *   a slot's detached HEAD differs from the verified target commit, the slot is updated to the exact
 *   target commit via incremental `git checkout` and re-verified.
 * - Non-native contexts (WSL, container, cloud) and repositories with custom `core.hooksPath`,
 *   executable `post-checkout` hooks, or `.gitmodules` conservatively fall back to ordinary
 *   `git worktree add`.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rm, statfs } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AgentContext } from "@wollipog/protocol";
import { runContextCommand } from "./context-command.js";

const NATIVE_CONTEXT: AgentContext = { kind: "native" };
const MIN_FREE_BYTES = 512 * 1024 * 1024;
const SLOT_META_SUFFIX = ".meta.json";

export interface WorktreePoolOptions {
  dataDir: string;
  maxSlotsPerRepo?: number;
  maxTotalSlots?: number;
  idleTtlMs?: number;
  warmDebounceMs?: number;
  minFreeBytes?: number;
  statfsFn?: (path: string) => Promise<Awaited<ReturnType<typeof statfs>>>;
  log?: (message: string) => void;
}

export interface PooledWorktreeSlot {
  slotId: string;
  repoPath: string;
  repoKey: string;
  path: string;
  metaPath: string;
  commit: string;
  gitCommonDir: string;
  createdAt: number;
  refreshTimer?: ReturnType<typeof setTimeout>;
  refreshPromise?: Promise<void>;
}

export interface ClaimWorktreeSlotParams {
  repoPath: string;
  targetCommit: string;
  branch: string;
  destPath: string;
  /** When true (createRequestedWorktree), branch creation is atomic create-only (fails if branch exists). */
  createBranchOnly: boolean;
  /** Runs after slot cleanliness/identity proof and immediately BEFORE `git worktree move`, so a
   * rollback proof ref can be stamped into the worktree's admin dir before any file appears at `destPath`. */
  onBeforeMove?: (slotPath: string) => Promise<void>;
  /** Called right after `git worktree move` succeeds (and before branch attachment). */
  onAfterMove?: () => void;
  /** When false, caller schedules background replenishment after its own activation commits. */
  autoReplenish?: boolean;
}

export interface ClaimWorktreeSlotResult {
  commit: string;
  exactCommitHit: boolean;
}

interface PersistedSlotMeta {
  version: 1;
  slotId: string;
  repoPath: string;
  slotPath: string;
  commit: string;
  createdAt: number;
}

function poolRepoKey(repoPath: string): string {
  const normalized = resolve(repoPath);
  const name = normalized.replace(/[\\/]+$/, "").split(/[\\/]/).pop()?.replace(/[^a-zA-Z0-9._-]/g, "-") || "repo";
  return `${name}-${createHash("sha256").update(normalized).digest("hex").slice(0, 12)}`;
}

function isStrictDescendant(parentReal: string, childReal: string): boolean {
  const rel = relative(parentReal, childReal);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("..");
}

function isValidCommitOid(value: string): boolean {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);
}

function findCheckedOutBranchWorktree(porcelainZ: string, branchRef: string): string | null {
  let currentPath: string | null = null;
  for (const line of porcelainZ.split("\0")) {
    if (line === "") {
      currentPath = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length);
    } else if (line === `branch ${branchRef}` && currentPath) {
      return currentPath;
    }
  }
  return null;
}

function readTrimmedFileIfExists(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

/**
 * Match Git's `die_if_checked_out` / `find_shared_symref` check across every worktree:
 * - attached `HEAD` (`branch refs/heads/<branch>` in `git worktree list --porcelain -z`),
 * - in-progress merge/interactive rebase (`rebase-merge/head-name`),
 * - in-progress apply rebase (`rebase-apply/head-name`),
 * - in-progress bisect (`BISECT_START`).
 */
function findReservedBranchWorktree(
  porcelainZ: string,
  gitCommonDir: string,
  branch: string,
  branchRef: string,
): string | null {
  const attached = findCheckedOutBranchWorktree(porcelainZ, branchRef);
  if (attached) return attached;
  const checkGitDir = (gitDir: string, fallbackPath: string): string | null => {
    const rebaseMerge = readTrimmedFileIfExists(join(gitDir, "rebase-merge", "head-name"));
    if (rebaseMerge === branchRef) return fallbackPath;
    const rebaseApply = readTrimmedFileIfExists(join(gitDir, "rebase-apply", "head-name"));
    if (rebaseApply === branchRef) return fallbackPath;
    const bisectStart = readTrimmedFileIfExists(join(gitDir, "BISECT_START"));
    if (bisectStart === branch) return fallbackPath;
    return null;
  };
  // Inspect main worktree gitdir first.
  const firstWorktreeLine = porcelainZ.split("\0").find((line) => line.startsWith("worktree "));
  const mainWorktreePath = firstWorktreeLine ? firstWorktreeLine.slice("worktree ".length) : dirname(gitCommonDir);
  const mainMatch = checkGitDir(gitCommonDir, mainWorktreePath);
  if (mainMatch) return mainMatch;
  // Inspect every linked worktree admin dir under `<gitCommonDir>/worktrees/*`.
  const linkedRoot = join(gitCommonDir, "worktrees");
  let linkedEntries: string[];
  try {
    linkedEntries = readdirSync(linkedRoot);
  } catch {
    return null;
  }
  for (const name of linkedEntries) {
    const wtGitDir = join(linkedRoot, name);
    const gitdirTarget = readTrimmedFileIfExists(join(wtGitDir, "gitdir"));
    const wtPath = gitdirTarget ? dirname(resolve(wtGitDir, gitdirTarget)) : wtGitDir;
    const match = checkGitDir(wtGitDir, wtPath);
    if (match) return match;
  }
  return null;
}

function treeContainsSubmodules(lsTreeZ: string): boolean {
  for (const entry of lsTreeZ.split("\0")) {
    if (!entry) continue;
    if (entry.startsWith("160000 ")) return true;
    const tab = entry.indexOf("\t");
    if (tab >= 0) {
      const filePath = entry.slice(tab + 1);
      if (filePath === ".gitmodules" || filePath.endsWith("/.gitmodules")) return true;
    }
  }
  return false;
}

async function gitNative(cwd: string, args: string[], timeoutMs = 30_000, signal?: AbortSignal): Promise<string> {
  return (await runContextCommand(NATIVE_CONTEXT, "git", args, { cwd, timeoutMs, ...(signal ? { signal } : {}) })).stdout;
}

export class WorktreePool {
  readonly poolRoot: string;
  private readonly maxSlotsPerRepo: number;
  private readonly maxTotalSlots: number;
  private readonly idleTtlMs: number;
  private readonly warmDebounceMs: number;
  private readonly minFreeBytes: number;
  private readonly statfsFn: (path: string) => Promise<Awaited<ReturnType<typeof statfs>>>;
  private readonly log: (message: string) => void;

  private readonly readyByRepo = new Map<string, PooledWorktreeSlot[]>();
  private readonly warmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly warmingByRepo = new Map<string, Promise<void>>();
  private activeWarms = 0;
  private readonly abortController = new AbortController();
  private evictTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private orphanReconcilePromise: Promise<void> | null = null;
  private pendingCleanup = new Set<Promise<void>>();

  constructor(options: WorktreePoolOptions) {
    this.poolRoot = join(resolve(options.dataDir), "worktree-pool");
    this.maxTotalSlots = Math.max(1, options.maxTotalSlots ?? 4);
    this.maxSlotsPerRepo = Math.max(1, Math.min(options.maxSlotsPerRepo ?? 2, this.maxTotalSlots));
    this.idleTtlMs = Math.max(1_000, options.idleTtlMs ?? 15 * 60 * 1_000);
    this.warmDebounceMs = Math.max(0, options.warmDebounceMs ?? 40);
    this.minFreeBytes = options.minFreeBytes ?? MIN_FREE_BYTES;
    this.statfsFn = options.statfsFn ?? statfs;
    this.log = options.log ?? (() => {});
  }

  /** Total ready slots currently held in memory across all repositories. */
  readyCount(repoPath?: string): number {
    if (repoPath) {
      return this.readyByRepo.get(poolRepoKey(repoPath))?.length ?? 0;
    }
    let total = 0;
    for (const slots of this.readyByRepo.values()) total += slots.length;
    return total;
  }

  /** Reconcile and remove any orphaned pool directories left behind by a previous crashed runner. */
  reconcileOrphans(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.orphanReconcilePromise) return this.orphanReconcilePromise;
    this.orphanReconcilePromise = this.reconcileOrphansNow().catch((error) => {
      this.log(`worktree pool orphan reconciliation skipped: ${(error as Error).message}`);
    });
    return this.orphanReconcilePromise;
  }

  private async reconcileOrphansNow(): Promise<void> {
    if (!existsSync(this.poolRoot)) return;
    let poolReal: string;
    try {
      if (lstatSync(this.poolRoot).isSymbolicLink()) return;
      poolReal = realpathSync.native(this.poolRoot);
    } catch {
      return;
    }
    const livePaths = new Set<string>();
    for (const slots of this.readyByRepo.values()) {
      for (const slot of slots) livePaths.add(slot.path);
    }
    let repoDirs: string[];
    try {
      repoDirs = readdirSync(this.poolRoot);
    } catch {
      return;
    }
    for (const repoDirName of repoDirs) {
      if (this.disposed) return;
      const repoDir = join(this.poolRoot, repoDirName);
      try {
        const st = lstatSync(repoDir);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (!isStrictDescendant(poolReal, realpathSync.native(repoDir))) continue;
      } catch {
        continue;
      }
      let entries: string[];
      try {
        entries = readdirSync(repoDir);
      } catch {
        continue;
      }
      const metaEntries = entries.filter((name) => name.endsWith(SLOT_META_SUFFIX));
      for (const metaName of metaEntries) {
        const metaPath = join(repoDir, metaName);
        let parsed: PersistedSlotMeta | null = null;
        try {
          parsed = JSON.parse(readFileSync(metaPath, "utf8")) as PersistedSlotMeta;
        } catch {
          /* corrupted meta: clean slot dir best-effort below */
        }
        const slotId = metaName.slice(0, -SLOT_META_SUFFIX.length);
        const slotPath = join(repoDir, slotId);
        if (livePaths.has(slotPath)) continue;
        await this.removePoolSlotOnDisk(parsed?.repoPath, slotPath, metaPath, poolReal);
      }
      // Clean up any directory without a meta file (e.g. crash during worktree add before meta write).
      for (const name of entries) {
        if (name.endsWith(SLOT_META_SUFFIX)) continue;
        const candidate = join(repoDir, name);
        if (livePaths.has(candidate)) continue;
        try {
          const st = lstatSync(candidate);
          if (st.isSymbolicLink()) {
            rmSync(candidate, { force: true });
            continue;
          }
          const candidateReal = realpathSync.native(candidate);
          if (!isStrictDescendant(poolReal, candidateReal)) continue;
          // Try to find owning repo from its `.git` file so Git drops its worktree registration cleanly.
          const repoFromGitFile = this.repoPathFromWorktreeGitFile(candidate);
          await this.removePoolSlotOnDisk(repoFromGitFile, candidate, `${candidate}${SLOT_META_SUFFIX}`, poolReal);
        } catch {
          /* best effort */
        }
      }
      // Remove empty repo bucket directory.
      try {
        if (readdirSync(repoDir).length === 0) rmSync(repoDir, { recursive: true, force: true });
      } catch { /* best effort */ }
    }
  }

  private repoPathFromWorktreeGitFile(slotPath: string): string | undefined {
    try {
      const dotGit = join(slotPath, ".git");
      const content = readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/u.exec(content);
      if (!match) return undefined;
      const gitDir = resolve(slotPath, match[1]!.trim());
      // Standard linked worktree admin dir is `<commonGitDir>/worktrees/<name>`.
      const worktreesParent = dirname(gitDir);
      if (worktreesParent.endsWith(`${sep}worktrees`) || worktreesParent.endsWith("/worktrees")) {
        const commonDir = dirname(worktreesParent);
        return commonDir.endsWith(`${sep}.git`) || commonDir.endsWith("/.git")
          ? dirname(commonDir)
          : commonDir;
      }
    } catch { /* ignore */ }
    return undefined;
  }

  private async removePoolSlotOnDisk(
    repoPath: string | undefined,
    slotPath: string,
    metaPath: string,
    poolReal?: string,
  ): Promise<void> {
    const resolvedPool = poolReal ?? (() => {
      try { return realpathSync.native(this.poolRoot); } catch { return resolve(this.poolRoot); }
    })();
    try {
      if (existsSync(slotPath)) {
        const st = lstatSync(slotPath);
        if (!st.isSymbolicLink()) {
          const realSlot = realpathSync.native(slotPath);
          if (!isStrictDescendant(resolvedPool, realSlot)) return;
        }
      }
    } catch {
      /* slot already gone */
    }
    if (repoPath && existsSync(repoPath)) {
      await gitNative(repoPath, ["worktree", "remove", "--force", slotPath], 30_000).catch(() => undefined);
    }
    try {
      if (existsSync(slotPath)) {
        const st = lstatSync(slotPath);
        if (st.isSymbolicLink()) {
          rmSync(slotPath, { force: true });
        } else if (isStrictDescendant(resolvedPool, realpathSync.native(slotPath))) {
          await rm(slotPath, { recursive: true, force: true });
        }
      }
    } catch { /* best effort */ }
    try { rmSync(metaPath, { force: true }); } catch { /* best effort */ }
  }

  /** Schedule background warming of one clean detached worktree for `repoPath` at `targetCommit`. */
  scheduleWarm(repoPath: string, targetCommit: string): void {
    if (this.disposed || !isValidCommitOid(targetCommit)) return;
    const key = poolRepoKey(repoPath);
    const existingSlots = this.readyByRepo.get(key) ?? [];
    // If we already have a ready slot at this exact commit (or reached per-repo capacity), no need to warm.
    if (existingSlots.length >= this.maxSlotsPerRepo) return;
    if (existingSlots.some((slot) => slot.commit === targetCommit)) return;
    if (this.warmingByRepo.has(key)) return;
    const priorTimer = this.warmTimers.get(key);
    if (priorTimer) clearTimeout(priorTimer);
    const run = () => {
      this.warmTimers.delete(key);
      if (this.disposed) return;
      void this.warmNow(repoPath, targetCommit);
    };
    if (this.warmDebounceMs === 0) {
      run();
    } else {
      const timer = setTimeout(run, this.warmDebounceMs);
      timer.unref?.();
      this.warmTimers.set(key, timer);
    }
  }

  /** Immediately warm one clean detached worktree for `repoPath` at `targetCommit`. Safe to await in tests. */
  warmNow(repoPath: string, targetCommit: string): Promise<void> {
    if (this.disposed || !isValidCommitOid(targetCommit)) return Promise.resolve();
    const key = poolRepoKey(repoPath);
    const existing = this.warmingByRepo.get(key);
    if (existing) return existing;
    const pending = this.executeWarm(repoPath, key, targetCommit).finally(() => {
      if (this.warmingByRepo.get(key) === pending) this.warmingByRepo.delete(key);
    });
    this.warmingByRepo.set(key, pending);
    return pending;
  }

  /** Wait for any scheduled or in-flight warm work for `repoPath` (or all repos) to settle. */
  async waitForIdle(repoPath?: string, waitForIndexRefresh = false): Promise<void> {
    if (repoPath) {
      const key = poolRepoKey(repoPath);
      const timer = this.warmTimers.get(key);
      if (timer) {
        await new Promise<void>((r) => setTimeout(r, this.warmDebounceMs + 5));
      }
      await this.warmingByRepo.get(key);
      if (waitForIndexRefresh) {
        const slots = [...(this.readyByRepo.get(key) ?? [])];
        for (const slot of slots) {
          if (slot.refreshTimer) {
            await new Promise<void>((r) => setTimeout(r, 1050));
          }
          if (slot.refreshPromise) await slot.refreshPromise;
        }
      }
    } else {
      await Promise.all([...this.warmingByRepo.values(), ...this.pendingCleanup]);
    }
  }

  private async checkRepoEligibility(
    repoPath: string,
    targetCommit: string,
    signal?: AbortSignal,
  ): Promise<{ eligible: boolean; gitCommonDir?: string }> {
    try {
      const [commonDirRaw, hooksPathRaw, treeRaw] = await Promise.all([
        gitNative(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"], 30_000, signal),
        gitNative(repoPath, ["config", "--get", "core.hooksPath"], 30_000, signal).catch(() => ""),
        gitNative(repoPath, ["ls-tree", "-r", "-z", targetCommit], 30_000, signal),
      ]);
      const gitCommonDir = commonDirRaw.trim();
      if (!gitCommonDir) return { eligible: false };
      if (hooksPathRaw.trim().length > 0) return { eligible: false };
      if (treeContainsSubmodules(treeRaw) || existsSync(join(repoPath, ".gitmodules"))) {
        return { eligible: false };
      }
      const postCheckoutHook = join(gitCommonDir, "hooks", "post-checkout");
      if (existsSync(postCheckoutHook)) {
        try {
          accessSync(postCheckoutHook, constants.X_OK);
          return { eligible: false };
        } catch {
          /* non-executable sample/file is ignored by Git */
        }
      }
      return { eligible: true, gitCommonDir };
    } catch {
      return { eligible: false };
    }
  }

  private async hasDiskHeadroom(): Promise<boolean> {
    try {
      await mkdir(this.poolRoot, { recursive: true });
      const stats = await this.statfsFn(this.poolRoot);
      const available = Number(stats.bavail) * Number(stats.bsize);
      return !Number.isFinite(available) || available >= this.minFreeBytes;
    } catch {
      return false;
    }
  }

  private popOldestReadySlot(exceptRepoKey?: string): PooledWorktreeSlot | null {
    let oldest: { key: string; index: number; slot: PooledWorktreeSlot } | null = null;
    for (const [key, slots] of this.readyByRepo) {
      if (exceptRepoKey && key === exceptRepoKey && this.readyByRepo.size > 1) continue;
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i]!;
        if (!oldest || slot.createdAt < oldest.slot.createdAt) {
          oldest = { key, index: i, slot };
        }
      }
    }
    if (!oldest) return null;
    const list = this.readyByRepo.get(oldest.key);
    if (list) {
      list.splice(oldest.index, 1);
      if (list.length === 0) this.readyByRepo.delete(oldest.key);
    }
    this.cancelSlotIndexRefresh(oldest.slot);
    return oldest.slot;
  }

  private async executeWarm(repoPath: string, key: string, targetCommit: string): Promise<void> {
    if (this.disposed) return;
    await this.reconcileOrphans();
    if (this.disposed) return;
    const currentSlots = this.readyByRepo.get(key) ?? [];
    if (currentSlots.length >= this.maxSlotsPerRepo) return;

    const { eligible, gitCommonDir } = await this.checkRepoEligibility(repoPath, targetCommit, this.abortController.signal);
    if (!eligible || !gitCommonDir || this.disposed) return;
    if (!await this.hasDiskHeadroom() || this.disposed) return;

    // Atomically (synchronously, zero awaits) reserve global capacity for this checkout so
    // concurrent warmups across distinct repositories can neither exceed `maxTotalSlots` nor
    // launch unbounded parallel checkouts.
    const toEvict: PooledWorktreeSlot[] = [];
    while (this.readyCount() + this.activeWarms >= this.maxTotalSlots) {
      const evicted = this.popOldestReadySlot(key);
      if (!evicted) return;
      toEvict.push(evicted);
    }
    this.activeWarms++;
    try {
      for (const evicted of toEvict) {
        await this.discardSlot(evicted);
      }
      if (this.disposed) return;

      const repoBucket = join(this.poolRoot, key);
      await mkdir(repoBucket, { recursive: true });
      const slotId = `slot-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const slotPath = join(repoBucket, slotId);
      const metaPath = `${slotPath}${SLOT_META_SUFFIX}`;
      const meta: PersistedSlotMeta = {
        version: 1,
        slotId,
        repoPath: resolve(repoPath),
        slotPath,
        commit: targetCommit,
        createdAt: Date.now(),
      };
      try {
        writeFileSync(metaPath, JSON.stringify(meta), { mode: 0o600 });
      } catch {
        return;
      }
      try {
        await gitNative(
          repoPath,
          ["-c", "checkout.workers=0", "worktree", "add", "--detach", "-q", slotPath, targetCommit],
          120_000,
          this.abortController.signal,
        );
        if (this.disposed) {
          await this.removePoolSlotOnDisk(repoPath, slotPath, metaPath);
          return;
        }
        const slot: PooledWorktreeSlot = {
          slotId,
          repoPath: resolve(repoPath),
          repoKey: key,
          path: slotPath,
          metaPath,
          commit: targetCommit,
          gitCommonDir,
          createdAt: meta.createdAt,
        };
        const list = this.readyByRepo.get(key) ?? [];
        if (list.length >= this.maxSlotsPerRepo || this.readyCount() >= this.maxTotalSlots) {
          await this.discardSlot(slot);
          return;
        }
        list.push(slot);
        this.readyByRepo.set(key, list);
        this.scheduleSlotIndexRefresh(slot);
        this.ensureEvictionTimer();
      } catch {
        await this.removePoolSlotOnDisk(repoPath, slotPath, metaPath);
      }
    } finally {
      this.activeWarms--;
    }
  }

  private ensureEvictionTimer(): void {
    if (this.evictTimer || this.disposed) return;
    const intervalMs = Math.max(500, Math.min(60_000, Math.floor(this.idleTtlMs / 2)));
    this.evictTimer = setInterval(() => {
      void this.evictExpired();
    }, intervalMs);
    this.evictTimer.unref?.();
  }

  /** Evict slots older than `idleTtlMs`. Public for deterministic tests. */
  async evictExpired(now = Date.now()): Promise<number> {
    const expired: PooledWorktreeSlot[] = [];
    for (const [key, slots] of this.readyByRepo) {
      const kept: PooledWorktreeSlot[] = [];
      for (const slot of slots) {
        if (now - slot.createdAt >= this.idleTtlMs) expired.push(slot);
        else kept.push(slot);
      }
      if (kept.length > 0) this.readyByRepo.set(key, kept);
      else this.readyByRepo.delete(key);
    }
    for (const slot of expired) {
      await this.discardSlot(slot);
    }
    if (this.readyCount() === 0 && this.evictTimer) {
      clearInterval(this.evictTimer);
      this.evictTimer = null;
    }
    return expired.length;
  }

  /**
   * Files checked out by `git worktree add` share the same 1-second mtime as the freshly written
   * index (racy-git). Refreshing the index once the wall-clock second advances eliminates full-tree
   * SHA-1 re-hashing on subsequent `git status` checks without forging timestamps.
   */
  private scheduleSlotIndexRefresh(slot: PooledWorktreeSlot): void {
    if (this.disposed) return;
    const delayMs = Math.max(15, 1020 - (Date.now() % 1000));
    const timer = setTimeout(() => {
      slot.refreshTimer = undefined;
      if (this.disposed) return;
      const slots = this.readyByRepo.get(slot.repoKey);
      if (!slots || !slots.includes(slot)) return;
      const promise = gitNative(slot.path, ["update-index", "-q", "--refresh"], 30_000, this.abortController.signal)
        .then(() => undefined, () => undefined);
      slot.refreshPromise = promise;
      void promise.finally(() => {
        if (slot.refreshPromise === promise) slot.refreshPromise = undefined;
      });
    }, delayMs);
    timer.unref?.();
    slot.refreshTimer = timer;
  }

  private cancelSlotIndexRefresh(slot: PooledWorktreeSlot): void {
    if (slot.refreshTimer) {
      clearTimeout(slot.refreshTimer);
      slot.refreshTimer = undefined;
    }
  }

  private popSlot(key: string, targetCommit: string): PooledWorktreeSlot | null {
    const slots = this.readyByRepo.get(key);
    if (!slots || slots.length === 0) return null;
    // Prefer an exact commit match (zero file checkout needed); otherwise take the newest slot.
    let idx = slots.findIndex((slot) => slot.commit === targetCommit);
    if (idx < 0) idx = slots.length - 1;
    const [slot] = slots.splice(idx, 1);
    if (slots.length === 0) this.readyByRepo.delete(key);
    if (slot) this.cancelSlotIndexRefresh(slot);
    return slot ?? null;
  }

  private trackCleanup(promise: Promise<void>): void {
    this.pendingCleanup.add(promise);
    void promise.finally(() => this.pendingCleanup.delete(promise));
  }

  private async discardSlot(slot: PooledWorktreeSlot): Promise<void> {
    this.cancelSlotIndexRefresh(slot);
    if (slot.refreshPromise) await slot.refreshPromise.catch(() => undefined);
    await this.removePoolSlotOnDisk(slot.repoPath, slot.path, slot.metaPath);
  }

  private async findBranchWorktree(
    repoPath: string,
    gitCommonDir: string,
    branch: string,
    branchRef: string,
  ): Promise<string | null> {
    const porcelainZ = await gitNative(repoPath, ["worktree", "list", "--porcelain", "-z"], 15_000);
    return findReservedBranchWorktree(porcelainZ, gitCommonDir, branch, branchRef);
  }

  /**
   * Verify a popped slot is strictly inside the pool root, non-symlinked, detached, owned by
   * `repoPath`'s Git common dir, and 100% clean (no staged, unstaged, untracked, or ignored files),
   * and check in parallel that `branchRef` is not currently checked out/rebased/bisected in any
   * worktree and that `targetCommit` introduces no submodules/gitlinks.
   */
  private async verifySlotBeforeClaim(
    slot: PooledWorktreeSlot,
    repoPath: string,
    branch: string,
    branchRef: string,
    targetCommit: string,
  ): Promise<
    | { status: "ok"; headOid: string }
    | { status: "branch_checked_out"; worktreePath: string }
    | { status: "ineligible_target" }
    | { status: "invalid" }
  > {
    let poolReal: string;
    try {
      if (lstatSync(this.poolRoot).isSymbolicLink()) return { status: "invalid" };
      poolReal = realpathSync.native(this.poolRoot);
      const st = lstatSync(slot.path);
      if (st.isSymbolicLink() || !st.isDirectory()) return { status: "invalid" };
      const slotReal = realpathSync.native(slot.path);
      if (!isStrictDescendant(poolReal, slotReal)) return { status: "invalid" };
      // Verify `.git` inside slot is a regular file (standard linked worktree pointer), not a symlink.
      const dotGit = lstatSync(join(slot.path, ".git"));
      if (dotGit.isSymbolicLink() || !dotGit.isFile()) return { status: "invalid" };
    } catch {
      return { status: "invalid" };
    }
    try {
      // Fast synchronous checks for hooks/submodules before running parallel Git verification.
      if (existsSync(join(repoPath, ".gitmodules"))) return { status: "ineligible_target" };
      const postCheckoutHook = join(slot.gitCommonDir, "hooks", "post-checkout");
      if (existsSync(postCheckoutHook)) {
        try {
          accessSync(postCheckoutHook, constants.X_OK);
          return { status: "ineligible_target" };
        } catch { /* non-executable sample/file is ignored by Git */ }
      }
      const [statusOut, revParseOut, hooksPathOut, worktreeListOut, targetTreeOut] = await Promise.all([
        gitNative(
          slot.path,
          ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=traditional"],
          15_000,
        ),
        gitNative(slot.path, [
          "rev-parse", "--path-format=absolute", "--git-common-dir", "HEAD^{commit}", "--abbrev-ref", "HEAD",
        ], 15_000),
        gitNative(repoPath, ["config", "--get", "core.hooksPath"], 15_000).catch(() => ""),
        gitNative(repoPath, ["worktree", "list", "--porcelain", "-z"], 15_000),
        gitNative(repoPath, ["ls-tree", "-r", "-z", targetCommit], 15_000),
      ]);
      const checkedOutAt = findReservedBranchWorktree(worktreeListOut, slot.gitCommonDir, branch, branchRef);
      if (checkedOutAt) return { status: "branch_checked_out", worktreePath: checkedOutAt };
      if (hooksPathOut.trim().length > 0 || treeContainsSubmodules(targetTreeOut)) {
        return { status: "ineligible_target" };
      }
      if (statusOut.length > 0) return { status: "invalid" };
      const lines = revParseOut.trim().split("\n");
      if (lines.length < 3) return { status: "invalid" };
      const [slotCommonDir, headOid, abbrevHead] = lines;
      if (!slotCommonDir || !headOid || !isValidCommitOid(headOid)) return { status: "invalid" };
      if (realpathSync.native(slotCommonDir) !== realpathSync.native(slot.gitCommonDir)) return { status: "invalid" };
      // Detached HEAD reports literal "HEAD" for --abbrev-ref HEAD.
      if (abbrevHead !== "HEAD") return { status: "invalid" };
      return { status: "ok", headOid };
    } catch {
      return { status: "invalid" };
    }
  }

  /**
   * Attempt to claim a verified pre-warmed clean worktree slot for `(repoPath, targetCommit, branch, destPath)`.
   * Returns `null` when no verified clean slot is available (caller falls back to ordinary `git worktree add`).
   * Throws only on refusal (e.g. branch already checked out/rebased or already exists when `createBranchOnly`)
   * or an irreversible claim failure.
   */
  async claimForBranch(params: ClaimWorktreeSlotParams): Promise<ClaimWorktreeSlotResult | null> {
    if (this.disposed || !isValidCommitOid(params.targetCommit)) return null;
    const key = poolRepoKey(params.repoPath);
    if (!this.readyByRepo.get(key)?.length) return null;
    const branchRef = `refs/heads/${params.branch}`;
    const zeroOid = "0".repeat(params.targetCommit.length);

    while (true) {
      const slot = this.popSlot(key, params.targetCommit);
      if (!slot) return null;
      let cleanedOrMoved = false;
      let createdExclusiveBranch = false;
      let attachedHeadOnSlot = false;
      const cleanupUnmovedSlot = async (): Promise<void> => {
        if (cleanedOrMoved) return;
        cleanedOrMoved = true;
        await this.discardSlot(slot);
        if (createdExclusiveBranch) {
          await gitNative(params.repoPath, ["update-ref", "-d", branchRef, params.targetCommit], 15_000).catch(() => undefined);
        }
      };

      try {
        if (slot.refreshPromise) await slot.refreshPromise.catch(() => undefined);

        const verification = await this.verifySlotBeforeClaim(
          slot,
          params.repoPath,
          params.branch,
          branchRef,
          params.targetCommit,
        );
        if (verification.status === "branch_checked_out") {
          // Match `git worktree add -B`: refuse without moving or attaching a branch checked out/rebased elsewhere.
          this.trackCleanup(cleanupUnmovedSlot());
          throw new Error(`'${params.branch}' is already used by worktree at '${verification.worktreePath}'`);
        }
        if (verification.status === "ineligible_target") {
          // Target commit introduces submodules/gitlinks (which `git worktree move` rejects) or
          // custom hooks: fall back cleanly to ordinary `git worktree add`.
          this.trackCleanup(cleanupUnmovedSlot());
          return null;
        }
        if (verification.status !== "ok") {
          // Dirty, ignored-file-tainted, tampered, or vanished slot: discard it permanently and try next (or fall back).
          this.trackCleanup(cleanupUnmovedSlot());
          continue;
        }
        const slotHead = verification.headOid;

        // Ensure destination parent exists and destination itself is absent before move.
        await mkdir(dirname(params.destPath), { recursive: true });
        if (existsSync(params.destPath)) {
          // Destination unexpectedly exists: never recycle after touching claim path; discard.
          this.trackCleanup(cleanupUnmovedSlot());
          return null;
        }

        // Update working tree to targetCommit and attach HEAD to `branchRef` INSIDE `slot.path`
        // BEFORE `git worktree move`, so a crash at any point after `move` never leaves a detached
        // or stale worktree at `destPath`, and a crash before `move` stays inside `worktree-pool/`
        // where `reconcileOrphans()` cleans it up.
        const exactCommitHit = slotHead === params.targetCommit;
        if (!exactCommitHit) {
          await gitNative(slot.path, ["-c", "checkout.workers=0", "checkout", "-q", "--detach", params.targetCommit], 120_000);
          const updatedHead = (await gitNative(slot.path, ["rev-parse", "--verify", "HEAD^{commit}"], 15_000)).trim();
          if (updatedHead !== params.targetCommit) {
            throw new Error(`claimed worktree HEAD ${updatedHead} did not match verified base commit ${params.targetCommit}`);
          }
        }

        if (params.createBranchOnly) {
          // Atomically reserve the new branch BEFORE stamping rollback proof or moving files into
          // destPath, so a concurrent branch creation fails closed without touching destPath.
          await gitNative(params.repoPath, ["update-ref", branchRef, params.targetCommit, zeroOid], 30_000);
          createdExclusiveBranch = true;
        } else {
          if (!exactCommitHit) {
            const checkedOutAt = await this.findBranchWorktree(params.repoPath, slot.gitCommonDir, params.branch, branchRef);
            if (checkedOutAt) {
              throw new Error(`'${params.branch}' is already used by worktree at '${checkedOutAt}'`);
            }
          }
          await gitNative(params.repoPath, ["update-ref", branchRef, params.targetCommit], 30_000);
        }

        // Attach HEAD to `branchRef` while still at `slot.path` (slot's tree is already verified at
        // `targetCommit`), then stamp any rollback proof (#4209) before `git worktree move`.
        await gitNative(slot.path, ["symbolic-ref", "HEAD", branchRef], 30_000);
        attachedHeadOnSlot = true;
        if (params.onBeforeMove) {
          await params.onBeforeMove(slot.path);
        }

        try {
          await gitNative(params.repoPath, ["worktree", "move", slot.path, params.destPath], 60_000);
        } catch {
          // Move failed before destination was populated; discard slot and release our exclusive branch.
          await cleanupUnmovedSlot();
          if (params.onBeforeMove) {
            throw new Error("failed to move pre-warmed worktree slot into destination");
          }
          return null;
        }

        // Slot is now at destPath on branchRef at targetCommit; remove its pool manifest immediately
        // so crash cleanup never touches destPath.
        cleanedOrMoved = true;
        try { rmSync(slot.metaPath, { force: true }); } catch { /* best effort */ }
        params.onAfterMove?.();

        // Replenish the pool in the background for the next warm launch.
        if (params.autoReplenish !== false) {
          this.scheduleWarm(params.repoPath, params.targetCommit);
        }
        return { commit: params.targetCommit, exactCommitHit };
      } catch (error) {
        if (!cleanedOrMoved) {
          if (attachedHeadOnSlot || createdExclusiveBranch) {
            await cleanupUnmovedSlot();
          } else {
            this.trackCleanup(cleanupUnmovedSlot());
          }
        }
        throw error;
      }
    }
  }

  /** Initiate shutdown synchronously (for SessionManager.shutdownAll) and return a cleanup promise. */
  shutdown(): Promise<void> {
    this.disposed = true;
    this.abortController.abort();
    for (const timer of this.warmTimers.values()) clearTimeout(timer);
    this.warmTimers.clear();
    if (this.evictTimer) {
      clearInterval(this.evictTimer);
      this.evictTimer = null;
    }
    const toRemove: PooledWorktreeSlot[] = [];
    for (const slots of this.readyByRepo.values()) toRemove.push(...slots);
    this.readyByRepo.clear();
    const priorCleanup = [...this.pendingCleanup];
    const cleanup = (async () => {
      await Promise.allSettled([...this.warmingByRepo.values()]);
      await Promise.allSettled(toRemove.map((slot) => this.discardSlot(slot)));
      await Promise.allSettled(priorCleanup);
    })();
    this.trackCleanup(cleanup);
    return cleanup;
  }
}

/** Expose stat check helper for tests verifying worktree-pool boundary containment. */
export function isWorktreePoolPath(dataDir: string, candidatePath: string): boolean {
  try {
    const poolRoot = join(resolve(dataDir), "worktree-pool");
    const realPool = existsSync(poolRoot) ? realpathSync.native(poolRoot) : resolve(poolRoot);
    const realCandidate = existsSync(candidatePath) ? realpathSync.native(candidatePath) : resolve(candidatePath);
    return isStrictDescendant(realPool, realCandidate);
  } catch {
    return false;
  }
}
