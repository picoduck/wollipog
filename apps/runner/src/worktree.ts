/** Context-native, externally stored per-session git worktrees. */

import { spawn } from "node:child_process";
import { readWorktreeList, WORKTREE_LIST_ENV } from "./worktree-list.js";
import { addWorktree } from "./worktree-add.js";
import { createHash, randomUUID } from "node:crypto";
import { worktreeDirtyPaths } from "@wollipog/protocol";
import { homedir } from "node:os";
import { performance } from "node:perf_hooks";
import { basename, dirname, join, posix, resolve, sep, win32 } from "node:path";
import { lstat, mkdir, open, readdir, rm, rmdir, statfs } from "node:fs/promises";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type {
  AgentContext,
  AgentDriverKind,
  ExecutionHandoffReceipt,
  ExecutionTargetRef,
  ForgeProvider,
  SessionWorktreeProgressPhase,
  WorktreePortBlock,
  WorktreeTeardownState,
} from "@wollipog/protocol";
import type { WorktreeHookSnapshot } from "./worktree-setup.js";
import { contextCommandSpec, runContextCommand } from "./context-command.js";
import { patchDeliveryContains, type WorktreePatchDeliveryProof } from "./worktree-patch-delivery.js";
import { runWorktreeHistoryGit } from "./worktree-history-git.js";
import {
  isBranchInUseInWorktreeAdminDirs,
  withLockedWorktrees,
  WorktreeRefDeletionRefusal,
  type RefDeletionLockJournal,
} from "./worktree-ref-deletion.js";
import { CONTAINMENT_FETCH_GIT_CONFIG, CONTAINMENT_FETCH_GIT_ENV } from "./worktree-forge-fetch.js";
export { CONTAINMENT_FETCH_GIT_CONFIG, CONTAINMENT_FETCH_GIT_ENV } from "./worktree-forge-fetch.js";
import { oversizedTurnDiffSummary } from "./history-event-bound.js";
import {
  captureWorktreeTree,
  isMissingGitRepositoryError,
  parseForgeRemote,
  restoreWorktreeToTree,
  withGitExecutionContext,
} from "./git-ops.js";
import { canIgnoreRunnerDataDirDirectorySyncError } from "./runner-data-dir.js";
import type { WorktreePool } from "./worktree-pool.js";

const MIN_FREE_BYTES = 512 * 1024 * 1024;
/** The most a per-turn diff read may buffer. A larger diff is summarized without being read. */
const TURN_DIFF_READ_MAX_BYTES = 64 * 1024 * 1024;
const nativeContext: AgentContext = { kind: "native" };
type StatfsResult = Awaited<ReturnType<typeof statfs>>;
let statfsRunner: (path: string) => Promise<StatfsResult> = statfs;

/** A native cleanup target that cannot be a repository is terminal. A present non-directory path
 * is conclusive. ENOENT/ENOTDIR is conclusive only while its immediate parent is reachable: UNC
 * shares, mapped drives, and mounted filesystems can report those codes while their root is
 * transiently offline. Ambiguous roots and all other filesystem failures remain retryable. */
export function nativeRepositoryPathIsUnavailable(context: AgentContext, repoPath: string): boolean {
  if (context.kind !== "native") return false;
  try {
    return !statSync(repoPath).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return false;
    const parent = dirname(repoPath);
    if (parent === repoPath) return false;
    try {
      // A reachable parent proves the final path is absent or unusable. If the parent itself is a
      // regular file, the original ENOTDIR is equally terminal. Do not walk beyond this boundary:
      // an accessible local ancestor (for example C:\ or /mnt) does not prove its child share is
      // currently reachable.
      statSync(parent);
      return true;
    } catch {
      return false;
    }
  }
}

export function setStatfsForTests(runner?: (path: string) => Promise<StatfsResult>): void {
  statfsRunner = runner ?? statfs;
}

export interface WorktreeOptions {
  /** Persist that a failed addition is continuing on a branch it cannot claim to have made. */
  preserveWorktreeBranch?: (path: string, branch: string) => void;
  /** Called before createWorktree makes a new worktree at `path`, and never for one that is already there,
   * so that its caller has it on record however the call ends (#5452). */
  beforeCreate?: (path: string) => void;
  context?: AgentContext;
  /** Runner data directory. Native worktrees live below `<dataDir>/worktrees`. */
  dataDir?: string;
  /** Stable attested owner for WSL paths and repository-global branch names. */
  ownerHash?: string;
  /** Cleanup-only compatibility boundary for a persisted pre-attestation WSL worktree path. */
  legacyWslRoot?: boolean;
  /** Persisted pre-attestation WSL worktree. Creation may reuse this exact registered path, but
   * must never silently replace or abandon it. */
  legacyWslWorktreePath?: string;
  /** Content-free progress for independently bounded worktree preparation phases. */
  onProgress?: (phase: SessionWorktreeProgressPhase) => void;
  /** Optional runner-owned clean worktree pool for accelerating native checkouts. */
  pool?: WorktreePool;
  /** When false, caller schedules background pool warming only after its own activation commits. */
  poolAutoWarm?: boolean;
  /** Runner-owned lock journal coordinating HEAD.lock/index.lock across native branch deletions. */
  refDeletionLocks?: RefDeletionLockJournal;
}

export interface WorktreeHandle {
  path: string;
  branch: string;
  /** True only when this create call materialized the linked worktree. A healthy registered
   * worktree is returned with false so a losing launch cannot reap durable user changes. */
  created?: boolean;
  /** (#4209) The worktree is new but its branch is not: it holds commits from before this call, so
   * undoing this call removes the worktree and never the branch. */
  branchPreexisted?: boolean;
  /** The ref a newly created worktree started from when it was not the primary checkout's HEAD:
   * the fetched remote default branch, because HEAD was strictly behind it (#4288). */
  baseRef?: string;
  /** Resolved base commit OID when already established during worktree creation. */
  baseCommit?: string;
  /** Safe explanation when the remote check failed and this worktree started at HEAD. */
  baseFallbackWarning?: string;
}

/** A session-requested worktree keeps its user-selected Git identity instead of deriving either
 * coordinate from the session id. `baseRef` is the exact caller-selected ref used at creation;
 * `baseCommit` makes the result stable and auditable even when that ref moves later. */
export interface SessionWorktreeHandle extends WorktreeHandle {
  baseRef: string;
  baseCommit: string;
  attached: boolean;
}

export interface RequestedWorktreeOptions extends WorktreeOptions {
  /** Exact configured Project Location roots. An existing worktree may be attached when one of
   * these roots contains the repository that registers it, when the worktree itself sits inside
   * one of them, or when it sits inside the runner-owned worktree root. */
  allowedProjectPaths?: string[];
  /** Called with no await before it, just before Git makes a NEW worktree, and never for one that
   * already exists, so a caller can claim and journal it first (#4209). A throw creates nothing.
   * `createsBranchAt` is the commit a branch this very call proved absent is about to be made at. */
  reserveWorktree?: (path: string, branch: string, createsBranchAt?: string) => void;
  /** Awaited once Git has registered the worktree `reserveWorktree` announced, before it holds any
   * file, so what the caller reserved is tied to what resulted before there is anything to lose.
   * When claiming a pre-warmed slot, `stampPath` is the slot's current path before atomic move. */
  materializedWorktree?: (path: string, stampPath?: string) => Promise<void>;
  /** Whether the caller's own records prove the worktree registered at `path` on `branch` is its own,
   * and no one else holds it (#4209). Only then may a registration whose directory has gone be dropped
   * and the worktree made again: a slot's path alone says nothing about who made what is there. */
  ownsMissingRegistration?: (path: string, branch: string) => boolean;
  /** Pre-resolved session requested-worktree boundary to avoid duplicate `statfs`/`mkdir` preflight. */
  boundary?: string;
}

export interface WorktreeCleanupRecord {
  sessionId: string;
  /** Stable per-worktree identity. Absent records are the singular legacy session worktree. */
  worktreeId?: string;
  /** Unique durable cleanup occurrence; added lazily when replaying legacy rows. */
  cleanupId?: string;
  repoPath: string;
  worktreePath: string;
  context: AgentContext;
  /** Exact branch recorded when this generation was created or attached. Legacy records derive
   * `agent/<sessionId>` during cleanup. */
  branch?: string;
  source?: "legacy" | "created";
  baseRef?: string;
  /** (#4138) The branch existed before this worktree: cleanup removes only an unchanged worktree
   * and keeps the branch, whatever the removal mode. */
  preserveBranch?: boolean;
  /** Exact checkpoint namespace owned by this worktree generation. Absent means legacy refs. */
  checkpointOwnerHash?: string;
  /** Durable proof that rollback owns the session's current checkpoint generation, not merely an
   * auxiliary worktree created for an otherwise-live session. */
  checkpointGenerationDisposable?: boolean;
  /** (#5452) On a launch's own rollback: once the worktree is gone, the session's row loses the entry that
   * launch wrote for it, and its selection of it too, unless this is "kept". That is for a worktree the
   * launch made again where the session's selected one was missing: the selection was there first, so it
   * stays, unless a discard was waiting for that launch. */
  undoneSelection?: "kept" | "cleared";
  /** Durable proof that creation rollback targets only an auxiliary requested worktree while the
   * session and its checkpoint generation remain live. */
  auxiliaryWorktreeRollback?: boolean;
  /** Exact initiating lifecycle. Startup replay preserves rather than replaces this value. */
  trigger?: "explicit_discard" | "archive_retirement" | "pull_request_reconciliation" | "external_removal" | "session_delete" | "creation_rollback";
  /** Preserve attribution when an archive request strengthens a pending explicit intent. */
  initiatingTrigger?: WorktreeCleanupRecord["trigger"] | "legacy_unknown";
  /** Explicit discard/reconciliation retains Git safety checks; deletion/rollback keeps legacy force cleanup. */
  removalMode?: "safe" | "force";
  /** Human-only, one directory generation. Delivery is waived, but all branch refs are kept. */
  ownerConfirmation?: {
    state: import("@wollipog/protocol").CampaignWorktreeRetirementState;
    userId: string;
    at: number;
  };
  /** Exact approved teardown material. Runner-private and never projected to the control plane. */
  hooks?: WorktreeHookSnapshot;
  /** Minimal runner-private launch identity needed to recreate the approved execution boundary
   * after the session row has been deleted. Adapter secret values are never stored here. */
  execution?: {
    agentId: string | null;
    driver: AgentDriverKind;
    command: string;
    args: string[];
    permissionMode?: string;
    executionTarget?: ExecutionTargetRef;
    executionHandoff?: ExecutionHandoffReceipt;
    /** Opaque runner-local reconnect identity, not an adapter credential or environment value. */
    cloudAdapterHandoffKey?: string;
  };
  /** Stable allocation retained until worktree removal succeeds. */
  portBlock?: WorktreePortBlock;
  /** Durable bounded teardown progress/output, including crash-uncertain steps. */
  teardown?: WorktreeTeardownState;
  /** Set before termination begins so an interrupted attempt remains replayable. */
  processTerminationStartedAt?: number;
  /** Runner-private random marker inherited by worktree-owned native POSIX descendants. */
  processMarker?: string;
  processesTerminatedAt?: number;
  /** Durable proof that removal completed even if port/history finalization must retry. */
  worktreeRemovedAt?: number;
  /** (#4209) The token stamped in the worktree an auxiliary creation rollback made. Absent until Git
   * has registered it: a rollback whose proof does not hold at its path never removes anything there. */
  rollbackProof?: string;
  /** (#4209) The commit a branch this attempt itself made started at. Given back only while it is
   * still there. Absent for a branch that existed first, which is never this rollback's to delete. */
  rollbackBranchBase?: string;
  /** Durable marker that `releaseRecoveredWorktree` already cleared the rollback's worktree
   * directory and only branch release or post-delete branch restoration remains to retry. */
  rollbackWorktreeCleared?: boolean;
  /** Generation token captured for the rollback branch before deferring release so a same-OID
   * branch recreated by another writer is never deleted on retry. */
  rollbackBranchIdentityToken?: string;
  /** Set when rollback branch release hit transient lock contention (such as a concurrent detached
   * pool warmup) and must retry automatically instead of stranding the branch. */
  rollbackBranchReleasePending?: boolean;
  /** Set before compare-and-delete runs and retained when post-delete restore fails transiently
   * or the runner crashes mid-delete; retries restore (preserving zero-OID precondition) before finishing. */
  rollbackBranchRestorePending?: boolean;
  /** (#4209) What the runner last left in the worktree, from captureRollbackSnapshot. A forced removal
   * happens only while it still matches; with none recorded, it never does. */
  rollbackSnapshot?: string;
  /** (#4209) Failed attempts at an auxiliary creation rollback, when the schedule next tries it, and
   * when the schedule gave up. A restart or a new request for the worktree still tries it. */
  rollbackAttempts?: number;
  rollbackRetryAt?: number;
  rollbackGaveUpAt?: number;
  /** (#4209) When an auxiliary creation rollback decided to keep its worktree. Its later retries only
   * stop its processes and give back its ports, and never tell the session again. */
  rollbackKeptAt?: number;
  /** (#4209) A session deletion's record for a worktree the runner kept for a person's work. It stops
   * the worktree's processes and gives back its ports, and leaves the worktree and its branch alone.
   * Such a record also carries `preserveBranch`, so a runner that predates this field removes the
   * worktree only if nothing in it changed. */
  keepWorktree?: boolean;
  createdAt?: number;
  completedAt?: number;
  /** Forge-verified head used only for safe cleanup when the branch upstream disappeared. */
  verifiedMergedHead?: string;
  /** Forge-verified head of a merged pull request whose history contains the tip (#4068). Safe
   * cleanup re-proves that containment against the tree's current head before removing anything. */
  containingMergedHead?: string;
  patchDelivery?: WorktreePatchDeliveryProof;
  campaignDeliveredPullRequests?: Array<{ repository: string; number: number; headSha: string }>;
  /** Unknown proof outages retry at most three times for this durable cleanup intent. */
  patchUnavailableAttempts?: number;
}

export type RetainedWorktreeRefReason =
  | "deletion_intent"
  | "recorded_branch"
  | "shared_checkout"
  | "default_branch"
  | "default_unknown";

export type RetainedWorktreeRefPendingReason =
  | "checked_out"
  | "default_unknown"
  | "git_unavailable";

export type RetainedWorktreeRefTerminalReason =
  | "deleted"
  | "already_missing"
  | "default_branch"
  | "default_unproved_at_handoff"
  | "ref_changed_or_recreated"
  | "identity_unproved"
  | "delivery_unproved"
  | "operator_retired_ref_intact";

/** An unchanged pending row becomes an operator task after one day. This changes visibility only:
 * it never grants ref-deletion authority or removes the durable ownership record. */
export const RETAINED_REF_OPERATOR_ATTENTION_AFTER_MS = 24 * 60 * 60 * 1_000;

export type RetainedWorktreeRefIdentityProof = {
  stage: "capture" | "reclaim";
  status: "proved" | "unavailable" | "changed";
  reason:
    | "proof_recorded"
    | "reflogs_disabled"
    | "unsupported_ref_storage"
    | "metadata_read_failed"
    | "ref_oid_changed"
    | "identity_rotated"
    | "legacy_unclassified";
};

/** Durable ownership of one local branch deliberately left behind by safe worktree removal. */
export interface RetainedWorktreeRefRecord {
  sessionId: string;
  worktreeId?: string;
  /** Binds ownership to one cleanup occurrence even when a requested slot is reused later. */
  cleanupId?: string;
  repoPath: string;
  context: AgentContext;
  branch: string;
  expectedOid: string;
  /** Hash of the latest reflog entry and its file identity; distinguishes same-OID recreation. */
  identityToken?: string;
  /** Bounded, path-free explanation of the identity evidence captured for this exact row. */
  identityProof?: RetainedWorktreeRefIdentityProof;
  reasons: RetainedWorktreeRefReason[];
  /** Exact merged-head proof already accepted by worktree cleanup, when one exists. */
  verifiedMergedHead?: string;
  /** Merged pull request head whose history contained this ref when cleanup accepted it (#4068). */
  containingMergedHead?: string;
  patchDelivery?: WorktreePatchDeliveryProof;
  state: "pending" | "completed" | "retained";
  pendingReason?: RetainedWorktreeRefPendingReason;
  /** True before compare-and-delete runs and while a post-delete branch repair or restore-identity
   * verification remains outstanding across retries or runner restarts. */
  restorePending?: boolean;
  /** Runner-generated nonce written into the reflog message of `restoreBranchRef` so retries can
   * prove the branch generation was created by this runner's own restore rather than another writer. */
  restoreNonce?: string;
  terminalReason?: RetainedWorktreeRefTerminalReason;
  /** Set only after the associated worktree was successfully removed. */
  armedAt?: number;
  /** Durable scheduling evidence only. It never changes lifecycle or deletion authority. */
  lastAttemptAt?: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

/** Captured before the worktree is removed; the caller must persist every candidate durably. */
export interface RetainedWorktreeRefCandidate {
  branch: string;
  expectedOid: string;
  identityToken?: string;
  identityProof: RetainedWorktreeRefIdentityProof;
  reasons: RetainedWorktreeRefReason[];
  verifiedMergedHead?: string;
  containingMergedHead?: string;
  patchDelivery?: WorktreePatchDeliveryProof;
}

export interface RetainedWorktreeRefDiagnostic {
  /** Stable opaque coordinates for support correlation; raw branch and repository values stay local. */
  recordId: string;
  generationId: string;
  state: "pending" | "deleted" | "already_absent" | "retained";
  reason: RetainedWorktreeRefPendingReason | RetainedWorktreeRefTerminalReason |
    "not_armed" | "awaiting_reclamation";
  identityProof: RetainedWorktreeRefIdentityProof;
  lifecycle: "transient_pending" | "operator_attention" | "resolved" | "retired_ref_intact";
  ageSeconds: number;
  unchangedSeconds: number;
}

function retainedRefOpaqueId(salt: string, ...values: Array<string | undefined>): string {
  return createHash("sha256").update(salt).update("\0").update(values.map((value) => value ?? "legacy").join("\0"))
    .digest("hex").slice(0, 16);
}

/** Project runner-private reclamation rows into deterministic, bounded operator diagnostics. */
export function retainedWorktreeRefDiagnostics(
  pending: RetainedWorktreeRefRecord[],
  history: RetainedWorktreeRefRecord[],
  salt: string,
  limit = 256,
  now = Date.now(),
): { records: RetainedWorktreeRefDiagnostic[]; omitted: number } {
  const authoritative = new Map<string, RetainedWorktreeRefRecord>();
  const key = (record: RetainedWorktreeRefRecord) =>
    `${record.sessionId}\0${record.worktreeId ?? "legacy"}\0${record.cleanupId ?? "legacy-cleanup"}\0${record.branch}`;
  for (const record of pending) authoritative.set(key(record), record);
  for (const record of history) authoritative.set(key(record), record);
  const records = [...authoritative.values()].map((record): RetainedWorktreeRefDiagnostic => {
    const terminal = record.terminalReason;
    const state = terminal === "deleted"
      ? "deleted" as const
      : terminal === "already_missing"
        ? "already_absent" as const
        : record.state === "retained"
          ? "retained" as const
          : "pending" as const;
    const reason = terminal ?? (!record.armedAt
      ? "not_armed" as const
      : record.pendingReason ?? "awaiting_reclamation" as const);
    const identityProof = record.identityProof ?? (record.identityToken
      ? { stage: "capture", status: "proved", reason: "proof_recorded" } as const
      : { stage: "capture", status: "unavailable", reason: "legacy_unclassified" } as const);
    const createdAt = Number.isFinite(record.createdAt) ? record.createdAt : now;
    const updatedAt = Number.isFinite(record.updatedAt) ? record.updatedAt : createdAt;
    const ageSeconds = Math.max(0, Math.floor((now - createdAt) / 1_000));
    const unchangedSeconds = Math.max(0, Math.floor((now - updatedAt) / 1_000));
    const futureStateTimestamp = updatedAt > now;
    const lifecycle = terminal === "operator_retired_ref_intact"
      ? "retired_ref_intact" as const
      : record.state === "pending"
        ? futureStateTimestamp || now - updatedAt >= RETAINED_REF_OPERATOR_ATTENTION_AFTER_MS
          ? "operator_attention" as const
          : "transient_pending" as const
        : state === "retained"
          ? "operator_attention" as const
          : "resolved" as const;
    return {
      recordId: retainedRefOpaqueId(
        salt,
        record.sessionId,
        record.worktreeId,
        record.cleanupId,
        record.branch,
      ),
      generationId: retainedRefOpaqueId(salt, record.sessionId, record.worktreeId, record.cleanupId),
      state,
      reason,
      identityProof,
      lifecycle,
      ageSeconds,
      unchangedSeconds,
    };
  }).sort((left, right) => {
    const lifecyclePriority = (lifecycle: RetainedWorktreeRefDiagnostic["lifecycle"]): number =>
      lifecycle === "operator_attention" ? 0
        : lifecycle === "transient_pending" ? 1
          : lifecycle === "retired_ref_intact" ? 2 : 3;
    const priority = (state: RetainedWorktreeRefDiagnostic["state"]): number =>
      state === "retained" ? 0 : state === "pending" ? 1 : 2;
    return lifecyclePriority(left.lifecycle) - lifecyclePriority(right.lifecycle) ||
      priority(left.state) - priority(right.state) ||
      (left.recordId < right.recordId ? -1 : left.recordId > right.recordId ? 1 : 0);
  });
  const boundedLimit = Math.max(0, Math.min(256, Math.trunc(limit)));
  return { records: records.slice(0, boundedLimit), omitted: Math.max(0, records.length - boundedLimit) };
}

/** Native-host cleanup journal. Session rows can be deleted immediately while failed context
 * cleanup remains durable and is retried on the next runner start. */
export class WorktreeCleanupJournal {
  private readonly path: string;
  private readonly historyPath: string;
  private readonly retainedRefPath: string;
  private readonly retainedRefHistoryPath: string;
  private records = new Map<string, WorktreeCleanupRecord>();
  private completedRecords = new Map<string, WorktreeCleanupRecord>();
  private retainedRefs = new Map<string, RetainedWorktreeRefRecord>();
  private completedRetainedRefs = new Map<string, RetainedWorktreeRefRecord>();
  /** First terminal results whose durable history write has not succeeded yet. These remain
   * process-local because the pending row is still the durable retry authority. */
  private pendingRetainedRefTerminals = new Map<string, RetainedWorktreeRefRecord>();

  constructor(dataDir = join(homedir(), ".agent-manager")) {
    mkdirSync(dataDir, { recursive: true });
    this.path = join(dataDir, "worktree-cleanup.json");
    this.historyPath = join(dataDir, "worktree-cleanup-history.json");
    this.retainedRefPath = join(dataDir, "worktree-retained-refs.json");
    this.retainedRefHistoryPath = join(dataDir, "worktree-retained-ref-history.json");
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as WorktreeCleanupRecord[];
      if (Array.isArray(parsed)) for (const record of parsed) this.records.set(this.key(record), record);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`could not read worktree cleanup journal ${this.path}: ${(error as Error).message}`);
      }
    }
    try {
      const parsed = JSON.parse(readFileSync(this.historyPath, "utf8")) as WorktreeCleanupRecord[];
      if (Array.isArray(parsed)) for (const record of parsed) this.completedRecords.set(this.key(record), record);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`could not read worktree cleanup history ${this.historyPath}: ${(error as Error).message}`);
      }
    }
    try {
      const parsed = JSON.parse(readFileSync(this.retainedRefPath, "utf8")) as RetainedWorktreeRefRecord[];
      if (Array.isArray(parsed)) for (const record of parsed) this.retainedRefs.set(this.retainedRefKey(record), record);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`could not read retained worktree refs ${this.retainedRefPath}: ${(error as Error).message}`);
      }
    }
    try {
      const parsed = JSON.parse(readFileSync(this.retainedRefHistoryPath, "utf8")) as RetainedWorktreeRefRecord[];
      if (Array.isArray(parsed)) {
        for (const record of parsed) this.completedRetainedRefs.set(this.retainedRefKey(record), record);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`could not read retained worktree ref history ${this.retainedRefHistoryPath}: ${(error as Error).message}`);
      }
    }
    // A terminal receipt is written before its pending row is removed. If the runner crashes
    // between those atomic writes, the receipt wins: replaying the stale row could otherwise
    // delete a same-name ref recreated after reclamation completed.
    let removedTerminalPending = false;
    for (const key of this.completedRetainedRefs.keys()) {
      removedTerminalPending = this.retainedRefs.delete(key) || removedTerminalPending;
    }
    if (removedTerminalPending) this.flushRetainedRefs();
  }

  list(): WorktreeCleanupRecord[] { return [...this.records.values()]; }

  history(): WorktreeCleanupRecord[] { return [...this.completedRecords.values()]; }

  listRetainedRefs(): RetainedWorktreeRefRecord[] { return [...this.retainedRefs.values()]; }

  retainedRefHistory(): RetainedWorktreeRefRecord[] { return [...this.completedRetainedRefs.values()]; }

  retainedRefIdentityKey(
    record: Pick<RetainedWorktreeRefRecord, "sessionId" | "worktreeId" | "cleanupId" | "branch">,
  ): string {
    return this.retainedRefKey(record);
  }

  /** Reload one exact pending cleanup generation before admitting more Git work. Callers can hold
   * stale sweep snapshots after another trigger has completed or updated the durable row. */
  currentRetainedRef(
    record: Pick<RetainedWorktreeRefRecord, "sessionId" | "worktreeId" | "cleanupId" | "branch">,
  ): RetainedWorktreeRefRecord | undefined {
    const current = this.retainedRefs.get(this.retainedRefKey(record));
    return current ? structuredClone(current) : undefined;
  }

  add(record: WorktreeCleanupRecord): void {
    this.records.set(this.key(record), record);
    this.flush();
  }

  remove(sessionId: string, worktreeId?: string): void {
    let removed = false;
    if (worktreeId !== undefined) {
      removed = this.records.delete(`${sessionId}\0${worktreeId}`);
    } else {
      for (const [key, record] of this.records) {
        if (record.sessionId !== sessionId) continue;
        this.records.delete(key);
        removed = true;
      }
    }
    if (!removed) return;
    this.flush();
  }

  /** Persist a bounded durable receipt before removing the retry record. A crash between the two
   * writes is idempotent: replay replaces the same receipt key before retry-state removal. */
  complete(record: WorktreeCleanupRecord): void {
    const completed = { ...structuredClone(record), completedAt: record.completedAt ?? Date.now() };
    this.completedRecords.set(this.key(completed), completed);
    while (this.completedRecords.size > 256) {
      const oldest = this.completedRecords.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.completedRecords.delete(oldest);
    }
    this.flushFile(this.historyPath, this.history());
    this.remove(record.sessionId, record.worktreeId ?? "legacy");
  }

  /** First ownership wins. A retry must never bless a ref that advanced or was recreated under
   * the same name, and a terminal receipt must never be re-armed by stale cleanup replay. */
  addRetainedRef(record: RetainedWorktreeRefRecord): RetainedWorktreeRefRecord {
    const key = this.retainedRefKey(record);
    const existing = this.retainedRefs.get(key) ?? this.completedRetainedRefs.get(key);
    if (existing) return existing;
    this.retainedRefs.set(key, structuredClone(record));
    this.flushRetainedRefs();
    return record;
  }

  updateRetainedRef(record: RetainedWorktreeRefRecord): void {
    const key = this.retainedRefKey(record);
    const previous = this.retainedRefs.get(key);
    if (!previous) return;
    this.retainedRefs.set(key, structuredClone(record));
    try {
      this.flushRetainedRefs();
    } catch (error) {
      this.retainedRefs.set(key, previous);
      throw error;
    }
  }

  /** Retire one exact armed row without touching Git. The terminal receipt is persisted before
   * the pending authority is removed, so current and rollback runners can only retain the ref. */
  retireRetainedRefIntact(recordId: string, ownerHash: string): RetainedWorktreeRefRecord {
    const matches = this.listRetainedRefs().filter((record) =>
      retainedWorktreeRefDiagnostics([record], [], ownerHash, 1).records[0]?.recordId === recordId);
    if (!matches.length) {
      const completed = this.retainedRefHistory().filter((record) =>
        retainedWorktreeRefDiagnostics([], [record], ownerHash, 1).records[0]?.recordId === recordId);
      if (completed.length === 1 && completed[0]!.terminalReason === "operator_retired_ref_intact") {
        return structuredClone(completed[0]!);
      }
    }
    if (matches.length !== 1) throw new Error("retained-ref record id does not name one pending row");
    const record = matches[0]!;
    if (!record.armedAt) {
      throw new Error("retained-ref row is not armed; finish or recover its worktree cleanup instead");
    }
    if (record.restorePending) {
      throw new Error("retained-ref row has a pending branch restoration; start the runner to finish repairing it before retiring");
    }
    this.finishRetainedRef(record, "retained", "operator_retired_ref_intact");
    return {
      ...structuredClone(record),
      state: "retained",
      pendingReason: undefined,
      terminalReason: "operator_retired_ref_intact",
    };
  }

  armRetainedRefs(sessionId: string, worktreeId?: string, cleanupId?: string): void {
    const now = Date.now();
    let changed = false;
    for (const [key, record] of this.retainedRefs) {
      if (record.sessionId !== sessionId ||
          (record.worktreeId ?? "legacy") !== (worktreeId ?? "legacy") ||
          (record.cleanupId ?? "legacy-cleanup") !== (cleanupId ?? "legacy-cleanup") || record.armedAt) continue;
      this.retainedRefs.set(key, { ...record, armedAt: now, updatedAt: now });
      changed = true;
    }
    if (changed) this.flushRetainedRefs();
  }

  removeUnarmedRetainedRefs(
    sessionId: string,
    worktreeId?: string,
    cleanupId?: string,
    beforeWrite?: () => void,
  ): void {
    const keys: string[] = [];
    for (const [key, record] of this.retainedRefs) {
      if (record.sessionId !== sessionId || record.armedAt ||
          (record.worktreeId ?? "legacy") !== (worktreeId ?? "legacy") ||
          (record.cleanupId ?? "legacy-cleanup") !== (cleanupId ?? "legacy-cleanup")) continue;
      keys.push(key);
    }
    if (!keys.length) return;
    beforeWrite?.();
    for (const key of keys) this.retainedRefs.delete(key);
    this.flushRetainedRefs();
  }

  finishRetainedRef(
    record: RetainedWorktreeRefRecord,
    state: "completed" | "retained",
    terminalReason: RetainedWorktreeRefTerminalReason,
  ): void {
    const key = this.retainedRefKey(record);
    // Concurrent startup/periodic/post-cleanup sweeps can all hold the same pending snapshot.
    // The first terminal receipt is authoritative: a later stale sweep that observes the ref
    // already missing must not replace an exact `deleted` receipt with `already_missing`.
    const existing = this.completedRetainedRefs.get(key) ?? this.pendingRetainedRefTerminals.get(key);
    const completed = existing ?? {
      ...structuredClone(record),
      state,
      pendingReason: undefined,
      terminalReason,
      updatedAt: Date.now(),
      completedAt: Date.now(),
    } satisfies RetainedWorktreeRefRecord;
    this.persistRetainedRefTerminal(key, completed);
  }

  /** Resume only terminal persistence when a prior sweep already reached a terminal Git result.
   * This avoids repeating deletion and preserves the first terminal reason after a failed write. */
  resumeRetainedRefCompletion(record: RetainedWorktreeRefRecord): boolean {
    const key = this.retainedRefKey(record);
    const completed = this.completedRetainedRefs.get(key) ?? this.pendingRetainedRefTerminals.get(key);
    if (!completed) return false;
    this.persistRetainedRefTerminal(key, completed);
    return true;
  }

  private persistRetainedRefTerminal(key: string, completed: RetainedWorktreeRefRecord): void {
    // Keep exact first-terminal authority outside the bounded history map until both ordered
    // writes finish. Otherwise 256 later completions could evict a receipt whose pending-row
    // removal is still failing, and a later same-process sweep would re-run Git work.
    this.pendingRetainedRefTerminals.set(key, completed);
    if (!this.completedRetainedRefs.has(key)) {
      const previous = new Map(this.completedRetainedRefs);
      this.completedRetainedRefs.set(key, completed);
      while (this.completedRetainedRefs.size > 256) {
        const oldest = this.completedRetainedRefs.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.completedRetainedRefs.delete(oldest);
      }
      try {
        this.flushFile(this.retainedRefHistoryPath, this.retainedRefHistory());
      } catch (error) {
        this.completedRetainedRefs = previous;
        throw error;
      }
    }

    if (!this.retainedRefs.has(key)) {
      this.pendingRetainedRefTerminals.delete(key);
      return;
    }
    const previous = new Map(this.retainedRefs);
    this.retainedRefs.delete(key);
    try {
      this.flushRetainedRefs();
    } catch (error) {
      this.retainedRefs = previous;
      throw error;
    }
    this.pendingRetainedRefTerminals.delete(key);
  }

  private key(record: WorktreeCleanupRecord): string {
    return `${record.sessionId}\0${record.worktreeId ?? "legacy"}`;
  }

  private retainedRefKey(
    record: Pick<RetainedWorktreeRefRecord, "sessionId" | "worktreeId" | "cleanupId" | "branch">,
  ): string {
    return `${record.sessionId}\0${record.worktreeId ?? "legacy"}\0${record.cleanupId ?? "legacy-cleanup"}\0${record.branch}`;
  }

  private flush(): void {
    this.flushFile(this.path, this.list());
  }

  private flushRetainedRefs(): void {
    this.flushFile(this.retainedRefPath, this.listRetainedRefs());
  }

  private flushFile<T>(path: string, records: T[]): void {
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      fd = openSync(temp, "wx", 0o600);
      writeFileSync(fd, JSON.stringify(records, null, 2));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temp, path);
      let directoryFd: number | undefined;
      try {
        directoryFd = openSync(dirname(this.path), constants.O_RDONLY);
        fsyncSync(directoryFd);
      } catch (error) {
        if (!canIgnoreRunnerDataDirDirectorySyncError(error as NodeJS.ErrnoException)) throw error;
      } finally {
        if (directoryFd !== undefined) closeSync(directoryFd);
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(temp, { force: true });
    }
  }
}

function repoKey(repoPath: string): string {
  const name = repoPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop()?.replace(/[^a-zA-Z0-9._-]/g, "-") || "repo";
  return `${name}-${createHash("sha256").update(repoPath).digest("hex").slice(0, 12)}`;
}

async function command(context: AgentContext, cwd: string, args: string[], timeoutMs = 30_000): Promise<string> {
  const listing = context.kind === "native" && args[0] === "worktree" && args[1] === "list";
  const addition = context.kind === "native" && args.includes("worktree") && args.includes("add");
  const run = async () => (await runContextCommand(context, "git", args, {
    cwd, timeoutMs, ...(listing || addition ? { env: WORKTREE_LIST_ENV } : {}),
  })).stdout;
  return listing ? readWorktreeList(cwd, run) : run();
}

/** Coordinate only the local command that mutates a checkout. In particular, fetching and
 * materializedWorktree callbacks stay outside this scope and cannot acquire the lane recursively. */
async function checkoutCommand(
  context: AgentContext, cwd: string, args: string[], options: WorktreeOptions,
): Promise<string> {
  const run = () => command(context, cwd, args, 120_000);
  if (context.kind !== "native" || !options.refDeletionLocks) return run();
  const commonGitDir = await resolveNativeCommonGitDirFast(cwd);
  // No coordination identity is not a new creation refusal. Keep Git's original behavior/error
  // for a missing or unreadable repository, rather than inventing a different failure here.
  if (!commonGitDir) return run();
  return options.refDeletionLocks.runGitStep(commonGitDir, run);
}

async function worktreeAddCommand(
  context: AgentContext, cwd: string, path: string, branch: string, target: string,
  args: string[], options: WorktreeOptions,
): ReturnType<typeof addWorktree> {
  if (context.kind !== "native") {
    await checkoutCommand(context, cwd, args, options);
    return { branchPreexisted: false };
  }
  return addWorktree({ cwd, path, branch, target, args,
    run: (next) => checkoutCommand(context, cwd, next, options),
    git: (directory, next) => command(context, directory, next),
    preserveBranch: () => options.preserveWorktreeBranch?.(path, branch),
  });
}

async function dirtyWorktreeReason(context: AgentContext, cwd: string): Promise<string | null> {
  const { stdout: porcelain } = await runWorktreeHistoryGit(
    context, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd },
  );
  if (!porcelain) return null;
  const records = porcelain.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (!record) continue;
    paths.push(record.slice(3));
    // Porcelain -z rename/copy entries have a second, NUL-separated source path.
    if (/[RC]/u.test(record.slice(0, 2))) i++;
  }
  return worktreeDirtyPaths(paths.length, paths);
}

async function wslHome(context: Extract<AgentContext, { kind: "wsl" }>): Promise<string> {
  const result = await runContextCommand(context, "sh", ["-c", 'printf "%s" "$HOME"'], { cwd: "/", timeoutMs: 8_000 });
  const home = result.stdout.trim();
  if (!home.startsWith("/")) throw new Error(`could not resolve HOME inside WSL distro ${context.distro}`);
  return home;
}

/** Resolve/create the external root without a capacity gate (cleanup must work on a full disk). */
async function worktreeRootPath(options: WorktreeOptions = {}): Promise<string> {
  const context = options.context ?? nativeContext;
  if (context.kind === "wsl") {
    if (options.legacyWslRoot) {
      const root = `${await wslHome(context)}/.agent-manager/worktrees`;
      await runContextCommand(context, "mkdir", ["-p", "--", root], { cwd: "/", timeoutMs: 8_000 });
      return root;
    }
    if (!options.ownerHash || !/^[a-f0-9]{64}$/u.test(options.ownerHash)) {
      throw new Error("WSL worktrees require a valid attested runner owner hash");
    }
    const root = `${await wslHome(context)}/.agent-manager/runner-instances/${options.ownerHash}/worktrees`;
    await runContextCommand(context, "mkdir", ["-p", "--", root], { cwd: "/", timeoutMs: 8_000 });
    return root;
  }
  const root = join(options.dataDir ?? join(homedir(), ".agent-manager"), "worktrees");
  await mkdir(root, { recursive: true });
  return root;
}

/** Resolve and capacity-preflight the external worktree root before creation. */
export async function resolveWorktreeRoot(options: WorktreeOptions = {}): Promise<string> {
  const context = options.context ?? nativeContext;
  const root = await worktreeRootPath(options);
  if (context.kind === "wsl") {
    const disk = await runContextCommand(context, "df", ["-Pk", root], { cwd: "/", timeoutMs: 8_000 });
    const fields = disk.stdout.trim().split("\n").at(-1)?.trim().split(/\s+/) ?? [];
    const available = Number(fields[3]) * 1024;
    if (Number.isFinite(available) && available < MIN_FREE_BYTES) {
      throw new Error(`worktree storage has only ${Math.floor(available / 1024 / 1024)} MiB free (512 MiB required)`);
    }
    return root;
  }
  const disk = await statfsRunner(root);
  const available = Number(disk.bavail) * Number(disk.bsize);
  if (available < MIN_FREE_BYTES) {
    throw new Error(`worktree storage has only ${Math.floor(available / 1024 / 1024)} MiB free (512 MiB required)`);
  }
  return root;
}

async function sessionPath(
  repoPath: string,
  sessionId: string,
  options: WorktreeOptions,
  capacityPreflight = true,
): Promise<string> {
  validateSessionId(sessionId);
  const root = capacityPreflight ? await resolveWorktreeRoot(options) : await worktreeRootPath(options);
  const context = options.context ?? nativeContext;
  const parent = context.kind === "wsl" ? `${root}/${repoKey(repoPath)}` : join(root, repoKey(repoPath));
  if (capacityPreflight) {
    if (context.kind === "wsl") await runContextCommand(context, "mkdir", ["-p", "--", parent], { cwd: "/", timeoutMs: 8_000 });
    else await mkdir(parent, { recursive: true });
  }
  return context.kind === "wsl" ? `${parent}/${sessionId}` : join(parent, sessionId);
}

/** Check the automatic launch coordinate without creating directories or allocating storage. */
export async function isAutomaticSessionWorktree(
  repoPath: string, sessionId: string, path: string, options: WorktreeOptions = {},
): Promise<boolean> {
  return sameWorktreePath(options.context ?? nativeContext, path,
    await sessionPath(repoPath, sessionId, options, false));
}

/** The last path segment of a requested worktree: a hash of its branch name. Exported for tests. It is
 * the same in every repository, so it is never a worktree's identity: see `worktreeIdForPath`. */
export function requestedSlot(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/** The identity a session gives a worktree it makes or attaches: a hash of its whole path. A path names
 * one repository's worktree, since each repository's requested worktrees sit under their own root,
 * so the same branch name in two Locations gets two identities. Hooks, process markers, port owners
 * and cleanup records are keyed by it. Rows already stored keep the id they were given. */
export function worktreeIdForPath(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}

function validateSessionId(sessionId: string): void {
  if (!/^[a-zA-Z0-9._-]+$/.test(sessionId) || sessionId === "." || sessionId === "..") {
    throw new Error("session id is not safe for a worktree path/branch");
  }
}

/** Stable session-private directory used by platform isolation before a requested worktree exists.
 * Binding this directory writable is narrower than exposing the runner's shared worktree root. */
export async function requestedWorktreeBoundary(
  repoPath: string,
  sessionId: string,
  options: WorktreeOptions = {},
  capacityPreflight = true,
): Promise<string> {
  const boundary = await requestedWorktreeBoundaryPath(repoPath, sessionId, options, capacityPreflight);
  const context = options.context ?? nativeContext;
  if (context.kind === "wsl") {
    await runContextCommand(context, "mkdir", ["-p", "--", boundary], { cwd: "/", timeoutMs: 8_000 });
  } else {
    await mkdir(boundary, { recursive: true });
  }
  return boundary;
}

async function requestedWorktreeBoundaryPath(
  repoPath: string,
  sessionId: string,
  options: WorktreeOptions,
  capacityPreflight: boolean,
): Promise<string> {
  validateSessionId(sessionId);
  const context = options.context ?? nativeContext;
  const root = capacityPreflight ? await resolveWorktreeRoot(options) : await worktreeRootPath(options);
  const parent = context.kind === "wsl" ? `${root}/${repoKey(repoPath)}` : join(root, repoKey(repoPath));
  return context.kind === "wsl"
    ? `${parent}/${sessionId}.requested`
    : join(parent, `${sessionId}.requested`);
}

/** Remove only an empty runner-owned session boundary. A retained attached worktree or any
 * unexpected content makes the non-recursive removal fail closed and leaves the boundary intact. */
export async function removeRequestedWorktreeBoundary(
  repoPath: string,
  sessionId: string,
  options: WorktreeOptions = {},
): Promise<boolean> {
  const context = options.context ?? nativeContext;
  const boundary = await requestedWorktreeBoundaryPath(repoPath, sessionId, options, false);
  try {
    if (context.kind === "wsl") {
      await runContextCommand(context, "rmdir", ["--", boundary], { cwd: "/", timeoutMs: 8_000 });
    } else {
      await rmdir(boundary);
    }
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const detail = `${(error as { stderr?: string }).stderr ?? ""}\n${(error as Error).message}`;
    if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST" || /not empty|no such file/i.test(detail)) {
      return false;
    }
    throw error;
  }
}

function safeGitArgument(value: string, label: string): string {
  if (!value || value.startsWith("-") || /[\0\r\n]/u.test(value)) {
    throw new Error(`${label} is not a safe Git argument`);
  }
  return value;
}

async function validateBranch(context: AgentContext, repoPath: string, branch: string): Promise<string> {
  safeGitArgument(branch, "worktree branch");
  const validated = (await command(context, repoPath, ["check-ref-format", "--branch", branch])).trim();
  if (validated !== branch) throw new Error("worktree branch did not round-trip through Git validation");
  return branch;
}

/** Restore only the verified, selected linked checkout. Never reset a branch, guess a remote,
 * stash changes or overwrite ignored files. Git also checks branch occupancy at switch time. */
export async function restoreWorktreeBranch(
  repoPath: string,
  path: string,
  expected: string,
  current: string,
  options: WorktreeOptions,
  beforeSwitch: () => void,
): Promise<void> {
  const context = options.context ?? nativeContext;
  await validateBranch(context, repoPath, expected);
  await validateBranch(context, repoPath, current);
  const listed = parseWorktreePorcelain(await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]));
  if (listed.some((item) => item.branch === current && !sameWorktreePath(context, item.path, path))) {
    throw new Error(`Branch ${current} is checked out in another worktree. Check which branch this session should use.`);
  }
  if (listed.some((item) => item.branch === expected)) {
    throw new Error(`Branch ${expected} is already checked out in another worktree. Free that branch and try again.`);
  }
  const ref = `refs/heads/${expected}`;
  if (!(await command(context, repoPath, ["for-each-ref", "--format=%(refname)", ref])).split("\n").includes(ref)) {
    throw new Error(`The recorded branch ${expected} no longer exists locally. Restore it before switching back.`);
  }
  // Also proves the link back to this exact checkout and the branch in its own HEAD.
  await verifyRecoveredBranchWorktree(repoPath, path, current, options);
  const dirty = await command(context, path,
    ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
  if (dirty) {
    throw new Error("This worktree has uncommitted changes. Commit or stash them before switching branches.");
  }
  beforeSwitch();
  await command(context, path, ["switch", "--no-guess", "--no-overwrite-ignore", "--no-recurse-submodules", "--", expected], 120_000);
  const restored = await registeredSessionWorktree(repoPath, path, options);
  if (restored.branch !== expected) throw new Error("The selected worktree changed during recovery. Check its branch and try again.");
}

/** Create a distinct session-owned worktree from an explicit ref without consulting the primary
 * checkout's HEAD. The branch is created, never reset: a pre-existing branch fails closed instead
 * of moving an unrelated ref. */
export async function createRequestedWorktree(
  repoPath: string,
  sessionId: string,
  request: {
    baseRef: string;
    branch: string;
    /** Only incident-bound recovery may release and check out an existing local branch. */
    releaseBranch?: (destination: string) => Promise<void>;
  },
  options: RequestedWorktreeOptions = {},
): Promise<SessionWorktreeHandle> {
  const context = options.context ?? nativeContext;
  if (context.kind === "native" && options.pool) {
    // Reconcile any orphaned pool slots (e.g. a crash right before `git worktree move`) before
    // inspecting `worktree list` so an abandoned pool slot never blocks a branch checkout.
    await options.pool.reconcileOrphans();
  }
  options.onProgress?.("validating");
  const baseRef = safeGitArgument(request.baseRef, "worktree base ref");
  const rawBranch = safeGitArgument(request.branch, "worktree branch");
  const candidateBranchRef = `refs/heads/${rawBranch}`;
  // Run the independent read-only Git and storage preflight probes in parallel, while surfacing
  // any error in the exact deterministic order of the sequential checks.
  const [branchResult, baseCommitResult, boundaryResult, listedResult, existingBranchResult] = await Promise.allSettled([
    validateBranch(context, repoPath, rawBranch),
    command(context, repoPath, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`]),
    options.boundary ? Promise.resolve(options.boundary) : requestedWorktreeBoundary(repoPath, sessionId, options),
    command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]),
    request.releaseBranch
      ? Promise.resolve("")
      : command(context, repoPath, ["for-each-ref", "--format=%(refname)", candidateBranchRef]),
  ]);
  if (branchResult.status === "rejected") throw branchResult.reason;
  const branch = branchResult.value;
  if (baseCommitResult.status === "rejected") throw baseCommitResult.reason;
  const baseCommit = baseCommitResult.value.trim();
  if (!/^[a-f0-9]{40,64}$/u.test(baseCommit)) throw new Error("worktree base did not resolve to a commit");
  if (boundaryResult.status === "rejected") throw boundaryResult.reason;
  const boundary = boundaryResult.value;
  const path = context.kind === "wsl"
    ? `${boundary}/${requestedSlot(branch)}`
    : join(boundary, requestedSlot(branch));
  if (listedResult.status === "rejected") throw listedResult.reason;
  let listed = listedResult.value;
  let matching = parseWorktreePorcelain(listed).find((entry) => sameWorktreePath(context, entry.path, path));
  if (request.releaseBranch) {
    if (matching || !await worktreePathAbsent(path, options)) {
      throw new Error("The destination for this branch is already in use. Check the session's linked worktrees.");
    }
    await request.releaseBranch(path);
    const tip = (await command(context, repoPath, ["rev-parse", "--verify", `refs/heads/${branch}`])).trim();
    if (tip !== baseCommit) throw new Error("The branch tip changed during recovery. Check the branch before continuing.");
    options.reserveWorktree?.(path, branch);
    await materializeWorktree(context, repoPath, path, [path, branch], options);
    const created = await registeredSessionWorktree(repoPath, path, options);
    if (created.branch !== branch || created.baseCommit !== baseCommit) {
      throw new Error("The recovered worktree changed during checkout. Check the branch before continuing.");
    }
    return { path, branch, baseRef, baseCommit, attached: false, created: true, branchPreexisted: true };
  }
  // The slot, registered on this branch, whose directory has gone (#4209). Its registration still holds
  // an index, a reflog and private refs, so it goes only when the caller proves it is its own and no
  // one else's: then just it goes, never another worktree's, and the worktree is made again on the
  // branch as it stands. Otherwise it is left exactly as it is. One the drop leaves, because it is
  // locked or its admin directory cannot be told apart from another's, is refused by name.
  let branchPreexisted = false;
  if (matching?.branch === branch && await removalPathIdentity(context, path).catch(() => undefined) === null) {
    if (!options.ownsMissingRegistration?.(path, branch)) {
      throw new Error(`the requested worktree for ${branch} is registered at ${path}, but its directory is not there, and nothing ` +
        "shows this session made it, so it was left as it is. Put the directory back, or, if nothing needs what Git keeps for " +
        "it, remove that one registration (its entry under the repository's .git/worktrees), then try again");
    }
    await pruneOwnRegistration(context, repoPath, path);
    listed = await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]);
    matching = parseWorktreePorcelain(listed).find((entry) => sameWorktreePath(context, entry.path, path));
    if (matching) {
      // Returned as it stands, it would read as an existing worktree whose directory is not there. Said for
      // why the drop left it: the directory came back meanwhile, or it is locked, or ambiguous.
      if (await removalPathIdentity(context, path).catch(() => undefined) !== null) {
        throw new Error(`the requested worktree for ${branch} at ${path} came back while the runner was dropping its stale ` +
          "registration, so nothing was dropped or made. Ask again, and it continues there");
      }
      throw new Error(`the requested worktree for ${branch} is registered at ${path}, but its directory is not there, and its ` +
        `registration was left as it is: ${matching.locked ? `it is locked, so unlock it (git worktree unlock ${path})`
          : "Git's records for it could not be told apart from another worktree's, so remove that one registration by hand"}, ` +
        "or put the directory back, then try again");
    }
    branchPreexisted = true;
  }
  if (matching) {
    if (matching.branch === branch) {
      return { path: matching.path, branch, baseRef, baseCommit, attached: false, created: false };
    }
    throw new Error("requested worktree slot is already registered with different Git coordinates");
  }
  if (branchPreexisted) {
    // Its branch may hold the session's commits, so it is checked out as it is, never reset or made
    // again, and a rollback of this worktree keeps it: no branch is made here for one to give back.
    options.onProgress?.("materializing");
    options.reserveWorktree?.(path, branch);
    await removeExternalDirectory(context, repoPath, path, options);
    await materializeWorktree(context, repoPath, path, [path, branch], options);
    return { path, branch, baseRef, baseCommit, attached: false, created: true, branchPreexisted: true };
  }
  // Never delete the deterministic leaf while the requested branch exists. Git may have
  // canonicalized a symlinked path differently from the runner; a branch/registration collision is
  // therefore ambiguity, not proof that the leaf is an abandoned session directory.
  if (parseWorktreePorcelain(listed).some((entry) => entry.branch === branch)) {
    throw new Error("requested worktree branch is already registered at a different path; move that worktree back or remove it, then try again");
  }
  const branchRef = `refs/heads/${branch}`;
  if (existingBranchResult.status === "rejected") throw existingBranchResult.reason;
  const existingBranch = existingBranchResult.value.trim();
  if (existingBranch === branchRef) {
    throw new Error(`requested worktree branch already exists with no worktree here: ${branch}. It may hold commits, so it was left as it is. ` +
      "Continue on it by naming it as the branch to recover in a Location switch, or delete the branch if nothing needs it, then try again");
  }
  options.onProgress?.("materializing");
  options.reserveWorktree?.(path, branch, baseCommit);
  await removeExternalDirectory(context, repoPath, path, options);
  const claimed = context.kind === "native" && options.pool
    ? await options.pool.claimForBranch({
      repoPath,
      targetCommit: baseCommit,
      branch,
      destPath: path,
      createBranchOnly: true,
      autoReplenish: options.poolAutoWarm !== false,
      onBeforeMove: options.materializedWorktree
        ? (slotPath) => options.materializedWorktree!(path, slotPath)
        : undefined,
    })
    : null;
  if (!claimed) {
    branchPreexisted = await materializeWorktree(context, repoPath, path, ["-b", branch, path, baseCommit], options);
    if (context.kind === "native" && options.poolAutoWarm !== false) options.pool?.scheduleWarm(repoPath, baseCommit);
  }
  return { path, branch, baseRef, baseCommit, attached: false, created: true,
    ...(branchPreexisted ? { branchPreexisted: true } : {}) };
}

/** Make a new worktree in the three steps that let a rollback tell what it is looking at (#4209):
 * Git registers it with no files, the caller records its proof, and only then does any file appear.
 * So a checkout that fails or is killed leaves a proved worktree, never an unproved partial one. Each
 * step has its own time limit, and `post-checkout` runs at the last one as it does for a plain add. */
async function materializeWorktree(
  context: AgentContext,
  repoPath: string,
  path: string,
  addArguments: string[],
  options: RequestedWorktreeOptions,
): Promise<boolean> {
  const branchFlag = addArguments.findIndex((arg) => arg === "-b" || arg === "-B");
  const branch = branchFlag >= 0 ? addArguments[branchFlag + 1]! : addArguments[1]!;
  const target = branchFlag >= 0 ? addArguments.at(-1)! : branch;
  const result = await worktreeAddCommand(context, repoPath, path, branch, target,
    ["worktree", "add", "--no-checkout", ...addArguments], options);
  await options.materializedWorktree?.(path);
  await checkoutCommand(context, path, ["-c", "checkout.workers=0", "checkout", "--force", "HEAD"], options);
  if (result.recoveredCommit) {
    const current = await registeredSessionWorktree(repoPath, path, options);
    if (current.branch !== branch || current.baseCommit !== result.recoveredCommit) {
      throw result.recoveryError;
    }
  }
  return result.branchPreexisted;
}

/** Who on this runner still has a claim on a worktree path (#4138): a session that records it as
 * its own (now or in an earlier Location), or a pending cleanup that will remove it. A runner fact,
 * read from its own session store and cleanup journal; never what an agent says. */
export interface WorktreeHolder {
  sessionId: string;
  /** The holder is the session asking to recover the branch, from one of its earlier Locations. */
  self?: boolean;
  /** The holder's provider is running or about to, so the worktree is in use right now. */
  live?: boolean;
  /** A recorded cleanup is going to remove the worktree. */
  removalPending?: boolean;
  /** The holder records the worktree only from a Location it has since left. */
  earlierLocation?: boolean;
}

/** Where a recovered branch continues (#4138):
 * - `slot`: this session's own recovery worktree already has it;
 * - `new`: no worktree has it, so the runner checks it out in a new one;
 * - `reuse`: a linked worktree nothing on this runner holds already has it, and the session
 *   continues there in place, so its files, uncommitted changes included, stay exactly as they are;
 * - `refuse`: it is checked out somewhere the session may not take over, with what to do instead. */
export type RecoveredBranchPlacement =
  | { kind: "slot"; entry: ListedWorktree }
  | { kind: "new" }
  | { kind: "reuse"; entry: ListedWorktree }
  | { kind: "refuse"; reason: string };

/** How to continue in the session that holds a worktree, said the same way by every refusal that
 * finds one (#4209): that session itself is the way on, and nothing about it changes. */
export function heldWorktreeWayOn(holder: WorktreeHolder): string {
  return `To continue the task there, send session ${holder.sessionId} a message ` +
    (holder.earlierLocation ? "and have it switch back to this Location" : "so it resumes in its own worktree") +
    "; its work and pull request stay with it. Nothing about that session or its worktree has changed";
}

/** Why a Location switch cannot continue on `branch` in the worktree at `path`, which `holder` has,
 * and the way on. Every holder check a switch makes says it this way. */
export function heldWorktreeRefusal(branch: string, path: string, holder: WorktreeHolder): string {
  const at = `branch ${branch} is checked out in worktree ${path}, which`;
  if (holder.removalPending) return `${at} the runner is removing for session ${holder.sessionId}; ask again once that finishes`;
  if (holder.self) return `${at} this session still owns from an earlier Location; switch that worktree to another branch, then ask again`;
  if (holder.live && holder.earlierLocation) {
    return `${at} session ${holder.sessionId} has from an earlier Location and is running in another Location now. To continue ` +
      `the task there, have session ${holder.sessionId} switch back to this Location; its work and pull request stay with it. ` +
      "Nothing about that session or its worktree has changed";
  }
  if (holder.live) {
    return `${at} session ${holder.sessionId} is using; continue the task in that session instead, so the work and its pull ` +
      "request stay with it";
  }
  // A stopped holder keeps its worktree (#4209): handing it over is a decision no switch makes. The
  // way on is that session itself, which still has everything it had.
  return holder.earlierLocation
    ? `${at} session ${holder.sessionId} kept from an earlier Location and is not running. ${heldWorktreeWayOn(holder)}`
    : `${at} session ${holder.sessionId} still owns although it is not running. ${heldWorktreeWayOn(holder)}`;
}

/** Decide where a recovered branch continues from the repository's own worktree list. Paths are
 * compared in the session's execution context, so a Direct WSL distro path is matched as the POSIX
 * path it is and a Windows path case-insensitively, exactly as every other worktree identity check. */
export function recoveredBranchPlacement(
  context: AgentContext,
  listed: readonly ListedWorktree[],
  branch: string,
  slotPath: string,
  holderOf: (path: string) => WorktreeHolder | undefined,
): RecoveredBranchPlacement {
  const slot = listed.find((entry) => sameWorktreePath(context, entry.path, slotPath));
  if (slot) {
    return slot.branch === branch && slot.head
      ? { kind: "slot", entry: slot }
      : { kind: "refuse", reason: "the recovery worktree slot is already registered with different Git coordinates" };
  }
  const elsewhere = listed.find((entry) => entry.branch === branch);
  if (!elsewhere) return { kind: "new" };
  const where = `branch ${branch} is checked out in`;
  if (elsewhere.primary) {
    // A session never works in a Location's own checkout; that would hand it the Location itself.
    return { kind: "refuse", reason: `${where} the Location's primary checkout (${elsewhere.path}); a session never works ` +
      "there, so switch that checkout to another branch, then ask again" };
  }
  const holder = holderOf(elsewhere.path);
  if (holder) return { kind: "refuse", reason: heldWorktreeRefusal(branch, elsewhere.path, holder) };
  if (elsewhere.locked) {
    return { kind: "refuse", reason: `${where} worktree ${elsewhere.path}, which is locked; unlock it (git worktree unlock) ` +
      "once nothing uses it, then ask again" };
  }
  return { kind: "reuse", entry: elsewhere };
}

/** A recovered branch's worktree. `reusedInPlace` marks one that already existed and is continued as
 * it was, with the number of uncommitted changes it held (unknown when Git could not say). */
export type RecoveredBranchWorktree = SessionWorktreeHandle & { reusedInPlace?: { uncommittedChanges?: number } };

/** Find or create the worktree a recovered, EXISTING branch continues in, so work that already
 * exists (a pushed pull request's head branch, or a local branch) continues without being recreated
 * (#4138). The branch is checked out as it is, never reset or rebased. When a linked worktree that
 * nothing on this runner holds already has it checked out, that worktree is reused in place:
 * nothing in it is moved, stashed, reset or deleted. It is reused only after the same proof a
 * session's own attach needs (registered by this repository, not its primary checkout, on a branch,
 * healthy, and sharing this repository's Git directory). A branch only the remote has is fetched and
 * tracked under the same name. */
export async function createRecoveredBranchWorktree(
  repoPath: string,
  sessionId: string,
  branchName: string,
  options: RequestedWorktreeOptions & { holderOf: (path: string) => WorktreeHolder | undefined },
  remote = "origin",
): Promise<RecoveredBranchWorktree> {
  const context = options.context ?? nativeContext;
  const branch = await validateBranch(context, repoPath, branchName);
  safeGitArgument(remote, "Git remote");
  const boundary = await requestedWorktreeBoundary(repoPath, sessionId, options);
  const path = context.kind === "wsl"
    ? `${boundary}/${requestedSlot(branch)}`
    : join(boundary, requestedSlot(branch));
  const listed = parseWorktreePorcelain(await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]));
  const placement = recoveredBranchPlacement(context, listed, branch, path, options.holderOf);
  if (placement.kind === "refuse") throw new Error(placement.reason);
  if (placement.kind === "slot") {
    return { path: placement.entry.path, branch, baseRef: branch, baseCommit: placement.entry.head!, attached: false, created: false };
  }
  if (placement.kind === "reuse") return reuseRecoveredBranchWorktree(repoPath, placement.entry.path, branch, options);
  const branchRef = `refs/heads/${branch}`;
  const local = (await command(context, repoPath, ["for-each-ref", "--format=%(refname)", branchRef])).trim() === branchRef;
  options.reserveWorktree?.(path, branch);
  await removeExternalDirectory(context, repoPath, path, options);
  let continuedBranch = false;
  if (local) {
    await materializeWorktree(context, repoPath, path, [path, branch], options);
  } else {
    const advertised = (await command(context, repoPath, ["ls-remote", "--heads", remote, branchRef], 120_000)).trim();
    if (!advertised) throw new Error(`branch ${branch} exists neither in this repository nor on its remote`);
    const trackingRef = `refs/remotes/${remote}/${branch}`;
    await command(context, repoPath, ["fetch", "--no-tags", remote, `+${branchRef}:${trackingRef}`], 120_000);
    continuedBranch = await materializeWorktree(context, repoPath, path, ["--track", "-b", branch, path, trackingRef], options);
  }
  const head = (await command(context, path, ["rev-parse", "HEAD"])).trim();
  if (!/^[a-f0-9]{40,64}$/u.test(head)) throw new Error("the recovered branch did not resolve to a commit");
  return { path, branch, baseRef: branch, baseCommit: head, attached: false, created: true,
    ...(continuedBranch ? { branchPreexisted: true } : {}) };
}

/** One spelling of a native absolute path, without touching the filesystem: Git for Windows lists
 * worktrees as `C:/repos/docs` where the real path reads `C:\repos\docs`, and Windows paths compare
 * case-insensitively. Exported for tests, which pass the platform. */
export function nativePathSpelling(value: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? win32.resolve(value).replace(/\\/gu, "/").toLowerCase() : posix.resolve(value);
}

/** How many uncommitted changes a worktree holds, read without touching even its index. Undefined
 * when Git cannot say: only reported to a person, so an unreadable status is never zero. */
export async function worktreeUncommittedChanges(path: string, options: WorktreeOptions = {}): Promise<number | undefined> {
  try {
    const porcelain = await command(options.context ?? nativeContext, path,
      ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const records = porcelain.split("\0");
    let changes = 0;
    for (let i = 0; i < records.length; i++) {
      if (!records[i]) continue;
      changes++;
      // Porcelain -z rename/copy entries have a second, NUL-separated source path.
      if (/[RC]/u.test(records[i]!.slice(0, 2))) i++;
    }
    return changes;
  } catch {
    return undefined;
  }
}

/** Prove an existing worktree that has the recovered branch checked out, and hand it back as it is.
 * Read-only: Git is asked only questions, and the status read takes no optional lock, so not even
 * the worktree's index is rewritten. */
async function reuseRecoveredBranchWorktree(
  repoPath: string,
  path: string,
  branch: string,
  options: WorktreeOptions,
): Promise<RecoveredBranchWorktree> {
  const verified = await verifyRecoveredBranchWorktree(repoPath, path, branch, options);
  const uncommittedChanges = await worktreeUncommittedChanges(verified.path, options);
  return { ...verified, baseRef: branch, attached: true, created: false,
    reusedInPlace: uncommittedChanges === undefined ? {} : { uncommittedChanges } };
}

async function verifyRecoveredBranchWorktree(
  repoPath: string,
  path: string,
  branch: string,
  options: WorktreeOptions,
): Promise<SessionWorktreeHandle> {
  const context = options.context ?? nativeContext;
  const unverified = (reason: string) => new Error(`branch ${branch} is checked out in worktree ${path}, which could not be ` +
    `verified as this Location's repository: ${reason}`);
  // The path that was checked is the path that is used. A registered path reached through a symbolic
  // link could otherwise pass every check below in one directory and hand the session another (the
  // primary checkout, or a worktree someone else holds under its real name).
  if (context.kind === "native") {
    let real: string | null;
    try {
      real = lstatSync(path).isSymbolicLink() ? null : realpathSync.native(path);
    } catch (error) {
      throw unverified((error as Error).message);
    }
    if (real === null || nativePathSpelling(real) !== nativePathSpelling(path)) {
      throw unverified("its registered path is not its real path");
    }
  }
  let verified: SessionWorktreeHandle;
  try {
    verified = await registeredSessionWorktree(repoPath, path, options);
  } catch (error) {
    throw unverified((error as Error).message);
  }
  if (verified.branch !== branch) {
    throw new Error(`worktree ${path} moved off branch ${branch} while it was being verified; ask again`);
  }
  // Registration describes the repository's record of the worktree; the directory itself must agree.
  // Its `.git` link could name another worktree's admin directory of the same repository, which
  // shares the Git directory checked above but has a different branch and index.
  const [toplevel, gitDir, head] = (await command(context, path,
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--symbolic-full-name", "HEAD"]))
    .trim().split("\n");
  if (!toplevel || !sameWorktreePath(context, toplevel, path) || head !== `refs/heads/${branch}`) {
    throw unverified("the directory does not have that branch checked out as its own worktree");
  }
  if (context.kind === "native") {
    let backPointer = "";
    try {
      backPointer = readFileSync(join(gitDir!, "gitdir"), "utf8").replace(/\r?\n$/u, "");
    } catch { /* a missing back-pointer is refused below */ }
    if (!backPointer || !sameWorktreePath(context, resolve(gitDir!, backPointer), join(path, ".git"))) {
      throw unverified("its Git admin directory belongs to another worktree");
    }
  }
  return verified;
}

class RemoteDefaultBaseError extends Error {
  constructor(readonly step: string, attempts: number, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Failed ${step} after ${attempts} attempt${attempts === 1 ? "" : "s"}. Retry, or pass an explicit base ref to skip remote default-branch lookup and fetch. Git error: ${detail}`, { cause });
  }
}

const inFlightRemoteDefaultBaseFetches = new Map<string, Promise<{ ref: string; branch: string; commit?: string }>>();

/** Resolve and fetch the remote's advertised default branch. No primary-checkout HEAD or current
 * branch participates in the result. */
export async function fetchRemoteDefaultBase(
  repoPath: string,
  options: WorktreeOptions = {},
  remote = "origin",
  budget: { attempts: number; stepMs: number } = { attempts: 3, stepMs: 120_000 },
): Promise<{ ref: string; branch: string }> {
  const { ref, branch } = await fetchRemoteDefaultBaseWithCommit(repoPath, options, remote, budget);
  return { ref, branch };
}

async function fetchRemoteDefaultBaseWithCommit(
  repoPath: string,
  options: WorktreeOptions = {},
  remote = "origin",
  budget: { attempts: number; stepMs: number } = { attempts: 3, stepMs: 120_000 },
): Promise<{ ref: string; branch: string; commit?: string }> {
  const context = options.context ?? nativeContext;
  safeGitArgument(remote, "Git remote");
  const coalesceKey = !options.onProgress
    ? `${context.kind === "wsl" ? `wsl:${context.distro}` : "native"}\0${resolve(repoPath)}\0${remote}`
    : null;
  if (coalesceKey) {
    const existing = inFlightRemoteDefaultBaseFetches.get(coalesceKey);
    if (existing) return existing;
  }
  const runFetch = async (): Promise<{ ref: string; branch: string; commit?: string }> => {
  // Preserve each step's existing 120-second allowance, shared across up to three attempts and
  // 500/1,000 ms backoff. Both steps together stay within a 240-second configured budget.
  async function retryStep<T>(
    phase: SessionWorktreeProgressPhase,
    step: string,
    run: (timeoutMs: number) => Promise<T>,
    deadline = performance.now() + budget.stepMs,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; ; attempt++) {
      options.onProgress?.(phase);
      try {
        const remainingMs = Math.ceil(deadline - performance.now());
        if (remainingMs <= 0) throw lastError ?? new Error("Git command deadline expired");
        return await run(remainingMs);
      } catch (error) {
        lastError = error;
        const backoffMs = 500 * (attempt + 1);
        if (attempt >= budget.attempts - 1 || deadline - performance.now() <= backoffMs) {
          throw new RemoteDefaultBaseError(step, attempt + 1, error);
        }
        await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
      }
    }
  }
  const advertisedHead = await retryStep("resolving_remote", "resolving the remote default branch", async (timeoutMs) => {
    const advertised = await command(context, repoPath, ["ls-remote", "--symref", remote, "HEAD"], timeoutMs);
    const lines = advertised.split(/\r?\n/u);
    const ref = lines
      .map((line) => /^ref:\s+(refs\/heads\/[^\s]+)\s+HEAD$/u.exec(line)?.[1])
      .find((value): value is string => !!value);
    if (!ref) throw new Error(`remote ${remote} did not advertise a default branch`);
    const oid = lines
      .map((line) => /^([a-f0-9]{40,64})\s+HEAD$/u.exec(line)?.[1])
      .find((value): value is string => !!value);
    return { ref, oid };
  });
  const headRef = advertisedHead.ref;
  const branch = headRef.slice("refs/heads/".length);
  safeGitArgument(branch, "remote default branch");
  const trackingRef = `refs/remotes/${remote}/${branch}`;
  // Share the single `fetching_remote` step deadline across the optional local up-to-date probe
  // and any fallback `git fetch` so lookup + probe + fetch stay strictly within `2 * budget.stepMs`.
  // Cap the optional probe well below the remaining step budget so a stalled probe can never
  // starve the fallback `git fetch`.
  const fetchDeadline = performance.now() + budget.stepMs;
  // `ls-remote --symref` already queried the remote in real time for both its default branch name
  // and its exact tip commit OID. When our local tracking ref already resolves to that exact commit
  // object, a second remote round trip via `git fetch` would be a no-op and can be skipped without
  // relaxing freshness guarantees.
  if (advertisedHead.oid) {
    const remainingMs = Math.ceil(fetchDeadline - performance.now());
    const probeTimeoutMs = Math.min(5_000, Math.floor(remainingMs / 4));
    if (probeTimeoutMs > 0) {
      const localTip = await command(
        context,
        repoPath,
        ["rev-parse", "--verify", "--quiet", "--end-of-options", `${trackingRef}^{commit}`],
        probeTimeoutMs,
      ).then((value) => value.trim(), () => "");
      if (localTip === advertisedHead.oid) {
        options.onProgress?.("fetching_remote");
        return { ref: `${remote}/${branch}`, branch, commit: localTip };
      }
    }
  }
  await retryStep(
    "fetching_remote",
    "fetching the remote default branch",
    (timeoutMs) => command(context, repoPath, ["fetch", "--no-tags", remote, `+${headRef}:${trackingRef}`], timeoutMs),
    fetchDeadline,
  );
  // The branch is returned alongside the ref because this call just asked the remote itself, which
  // makes it the only authoritative answer available without a second round trip. Do not return
  // the earlier `ls-remote` OID after `git fetch` ran: the remote branch may have advanced or been
  // rewritten between advertisement and fetch, so callers must resolve the fetched tracking ref.
  return { ref: `${remote}/${branch}`, branch };
  };
  if (!coalesceKey) return runFetch();
  const pending = runFetch();
  inFlightRemoteDefaultBaseFetches.set(coalesceKey, pending);
  try {
    return await pending;
  } finally {
    if (inFlightRemoteDefaultBaseFetches.get(coalesceKey) === pending) {
      inFlightRemoteDefaultBaseFetches.delete(coalesceKey);
    }
  }
}

/**
 * The repository's default branch, read from the remote HEAD Git already tracks locally.
 *
 * Deliberately network-free, unlike `fetchRemoteDefaultBase` above: this rides along with every
 * worktree record purely so the UI can tell a routine base from a deliberate one, and that is not
 * worth a round trip on the worktree-creation path. `refs/remotes/<remote>/HEAD` is written by
 * `git clone` and by `git remote set-head`; where it is absent the repository has no locally known
 * default and callers get `undefined`, which they must treat as unknown rather than as a guess.
 *
 * KNOWN STALE WINDOW, measured: `git fetch` — including `--all` — never refreshes this ref. A
 * remote that changes its default after clone leaves it pointing at the old branch until someone
 * runs `git remote set-head`. Callers that have just spoken to the remote must therefore prefer
 * what it advertised; this is the fallback for callers that have not. The dangling case is handled
 * here: if the recorded default no longer has a tracking ref, the answer is `undefined` rather than
 * a branch name nothing backs.
 */
export async function readRepositoryDefaultBranch(
  repoPath: string,
  options: WorktreeOptions = {},
  remote = "origin",
): Promise<string | undefined> {
  const context = options.context ?? nativeContext;
  safeGitArgument(remote, "Git remote");
  // Single read-only Git query: `for-each-ref` resolves the symbolic ref AND omits dangling symrefs
  // whose target tracking ref no longer exists. Match `%(refname)` against the exact remote HEAD
  // name so a descendant ref such as `refs/remotes/<remote>/HEAD/alias` is never accepted.
  const exactRef = `refs/remotes/${remote}/HEAD`;
  let output: string;
  try {
    output = await command(
      context,
      repoPath,
      ["for-each-ref", "--format=%(refname)%09%(symref)%09%(objectname)", exactRef],
    );
  } catch {
    return undefined;
  }
  const line = output.split(/\r?\n/u).find((candidate) => candidate.startsWith(`${exactRef}\t`));
  if (!line) return undefined;
  const [, symrefRaw = "", objectnameRaw = ""] = line.split("\t");
  const symref = symrefRaw.trim();
  const objectname = objectnameRaw.trim();
  if (!symref || !/^[a-f0-9]{40,64}$/u.test(objectname)) return undefined;
  const remotePrefix = `refs/remotes/${remote}/`;
  if (symref.startsWith(remotePrefix)) {
    const branch = symref.slice(remotePrefix.length);
    return branch || undefined;
  }
  // Unusual symref pointing outside `refs/remotes/<remote>/`: preserve the legacy verification
  // against `refs/remotes/<remote>/<branch>` before accepting it.
  const shortBranch = symref.replace(/^refs\/(?:heads|remotes)\//u, "");
  const prefix = `${remote}/`;
  const branch = shortBranch.startsWith(prefix) ? shortBranch.slice(prefix.length) : shortBranch;
  if (!branch) return undefined;
  try {
    await command(context, repoPath, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/remotes/${remote}/${branch}`]);
  } catch {
    return undefined;
  }
  return branch;
}

export interface ListedWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  /** Git documents the main worktree as the first porcelain record, including for bare repos. */
  primary: boolean;
  bare: boolean;
  /** `git worktree lock` marked it: someone asked Git to leave it alone. */
  locked?: boolean;
}

export function parseWorktreePorcelain(value: string): ListedWorktree[] {
  return value.split("\0\0").flatMap((block, index) => {
    const fields = block.split("\0");
    const path = fields.find((field) => field.startsWith("worktree "))?.slice(9);
    const head = fields.find((field) => field.startsWith("HEAD "))?.slice(5) ?? null;
    const branchRef = fields.find((field) => field.startsWith("branch "))?.slice(7);
    if (!path) return [];
    const bare = fields.includes("bare");
    const locked = fields.some((field) => field === "locked" || field.startsWith("locked "));
    return [{
      path,
      head,
      branch: branchRef?.startsWith("refs/heads/") ? branchRef.slice(11) : null,
      primary: index === 0 || bare,
      bare,
      ...(locked ? { locked } : {}),
    }];
  });
}

export function pathWithin(context: AgentContext, candidate: string, root: string): boolean {
  if (sameWorktreePath(context, candidate, root)) return true;
  if (context.kind === "wsl") return candidate.startsWith(root.replace(/\/$/u, "") + "/");
  const normalizedCandidate = canonicalNativePath(candidate).replace(/\\/gu, "/");
  const normalizedRoot = canonicalNativePath(root).replace(/\\/gu, "/");
  const insensitive = process.platform === "win32";
  return (insensitive ? normalizedCandidate.toLowerCase() : normalizedCandidate)
    .startsWith((insensitive ? normalizedRoot.toLowerCase() : normalizedRoot) + "/");
}

/** Attach only a Git-registered linked worktree of the session's own repository. Merely existing on
 * disk is insufficient — and so is living inside a configured Project Location, which is not what
 * ties a worktree to a project. The repository's worktree list is that authoritative link, so the
 * Location boundary is applied to the REPOSITORY rather than to the worktree's own directory: a
 * worktree a configured project registers may live anywhere, which the common
 * `../<repo>-worktrees/<slug>` layout beside the checkout routinely does. This never widens what a
 * session may reach beyond its own repository's worktrees, because registration is still required.
 * Callers re-verifying an already-attributed coordinate keep passing that exact path, and the
 * runner-owned session boundary stays accepted on its own. */
export async function attachRequestedWorktree(
  repoPath: string,
  sessionId: string,
  requestedPath: string,
  options: RequestedWorktreeOptions = {},
): Promise<SessionWorktreeHandle> {
  const context = options.context ?? nativeContext;
  const path = safeGitArgument(requestedPath, "worktree path");
  const listed = parseWorktreePorcelain(await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]));
  // Git documents the main worktree first, so this is the repository every listed entry belongs
  // to. It is named in both refusals below: a caller has to be able to tell "this repository does
  // not know that path" from "no Project Location covers this repository".
  const repository = listed.find((entry) => entry.primary)?.path ?? repoPath;
  if (!listed.some((entry) => sameWorktreePath(context, entry.path, path))) {
    throw new Error(`worktree path is not registered by the repository it was matched against (${repository})`);
  }
  const allowedRoots = options.allowedProjectPaths ?? [];
  const runnerBoundary = await requestedWorktreeBoundary(repoPath, sessionId, options, false);
  const registeringRepositoryIsConfigured = allowedRoots.some((root) =>
    pathWithin(context, repository, root) || pathWithin(context, repoPath, root));
  const pathIsInsideAnAllowedRoot = pathWithin(context, path, runnerBoundary) ||
    allowedRoots.some((root) => pathWithin(context, path, root));
  if (!registeringRepositoryIsConfigured && !pathIsInsideAnAllowedRoot) {
    throw new Error(
      `worktree path matched none of the runner's configured Project Locations: the repository that registers it (${repository}) is outside every configured Location`,
    );
  }
  return registeredSessionWorktree(repoPath, path, options, listed);
}

/** Prove a path is still a usable linked worktree of `repoPath`: registered, not the primary
 * workspace, not detached, and healthy. Split out of attachRequestedWorktree() so callers that
 * already hold a runner-persisted coordinate can re-prove it without the Project Locations boundary
 * check — and, more importantly, without the boundary's `mkdir`, which has no business running on a
 * read path such as a file listing. */
export async function registeredSessionWorktree(
  repoPath: string,
  requestedPath: string,
  options: WorktreeOptions = {},
  preloadedListed?: ListedWorktree[],
): Promise<SessionWorktreeHandle> {
  const context = options.context ?? nativeContext;
  const path = safeGitArgument(requestedPath, "worktree path");
  const listed = preloadedListed ?? parseWorktreePorcelain(await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]));
  const repository = listed.find((entry) => entry.primary)?.path ?? repoPath;
  const match = listed.find((entry) => sameWorktreePath(context, entry.path, path));
  if (!match) {
    throw new Error(`worktree path is not registered by the repository it was matched against (${repository})`);
  }
  if (match.primary) {
    throw new Error("the repository's primary workspace cannot be attached as a session worktree");
  }
  if (!match.branch || !match.head) throw new Error("a detached worktree cannot be attached to a session");
  // Registration proves only that the repository once recorded this path, and the health check
  // proves only that *some* work tree is there now. Combine the work-tree check and common-dir
  // resolution on `match.path` in parallel with `repoPath`'s common-dir lookup (2 git calls in 1
  // hop instead of 3 across 2 sequential hops).
  const [matchRevParse, sessionRepository] = await Promise.all([
    command(context, match.path, ["rev-parse", "--is-inside-work-tree", "--path-format=absolute", "--git-common-dir"]),
    command(context, repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ]);
  const [insideLine, ...restLines] = matchRevParse.trim().split(/\r?\n/u);
  if (insideLine?.trim() !== "true") throw new Error("registered worktree is not healthy");
  const attachedRepository = restLines.join("\n").trim();
  if (!attachedRepository || !sameWorktreePath(context, attachedRepository, sessionRepository.trim())) {
    throw new Error(`registered worktree belongs to a different repository than the session (${repository})`);
  }
  return {
    path: match.path,
    branch: match.branch,
    baseRef: match.head,
    baseCommit: match.head,
    attached: true,
    created: false,
  };
}

type WorktreeRemovalIdentity = {
  worktree: ListedWorktree;
};

type RemovalPathIdentity = { dev: string; ino: string };

function nativeRemovalPathIdentity(path: string): RemovalPathIdentity | null {
  try {
    const current = lstatSync(path);
    if (current.isSymbolicLink() || !current.isDirectory()) {
      throw new Error("worktree cleanup path is no longer a directory with its recorded identity");
    }
    return { dev: String(current.dev), ino: String(current.ino) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Whether nothing is at `path`. Throws when that cannot be told, as on an unavailable WSL distro. */
export async function worktreePathAbsent(path: string, options: WorktreeOptions = {}): Promise<boolean> {
  return await removalPathIdentity(options.context ?? nativeContext, path) === null;
}

async function removalPathIdentity(context: AgentContext, path: string): Promise<RemovalPathIdentity | null> {
  if (context.kind === "native") return nativeRemovalPathIdentity(path);
  const result = (await runContextCommand(
    context,
    "sh",
    [
      "-c",
      'if [ -L "$1" ]; then printf invalid; elif [ -d "$1" ]; then ' +
        'stat -c "present:%d:%i" -- "$1" 2>/dev/null || printf invalid; ' +
        'elif [ -e "$1" ]; then printf invalid; else printf absent; fi',
      "sh",
      path,
    ],
    { cwd: "/", timeoutMs: 8_000 },
  )).stdout.trim();
  if (result === "absent") return null;
  const match = /^present:(\d+):(\d+)$/u.exec(result);
  if (!match) throw new Error("worktree cleanup path is no longer a directory with its recorded identity");
  return { dev: match[1]!, ino: match[2]! };
}

function nativeRegisteredWorktreeGitDir(commonDir: string, worktreePath: string): string | null {
  const adminRoot = join(commonDir, "worktrees");
  const expectedMarker = join(worktreePath, ".git");
  let entries;
  try {
    entries = readdirSync(adminRoot, { withFileTypes: true });
  } catch (error) {
    // Missing, or something that is not a directory: either way Git keeps no registration there.
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
  const matches = entries.flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    const gitDir = join(adminRoot, entry.name);
    try {
      const pointer = readFileSync(join(gitDir, "gitdir"), "utf8").trim();
      const marker = resolve(gitDir, pointer);
      return sameWorktreePath(nativeContext, marker, expectedMarker) ? [gitDir] : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  });
  if (matches.length !== 1) return null;
  return matches[0]!;
}

async function registeredWorktreeGitDir(
  context: AgentContext,
  commonDir: string,
  worktreePath: string,
): Promise<string | null> {
  if (context.kind === "native") return nativeRegisteredWorktreeGitDir(commonDir, worktreePath);
  const result = await runContextCommand(
    context,
    "sh",
    [
      "-c",
      'target="$1/.git"; root="$2/worktrees"; count=0; found=""; ' +
        'for marker in "$root"/*/gitdir; do [ -f "$marker" ] || continue; ' +
        'pointer=$(cat -- "$marker") || continue; case "$pointer" in /*) ;; ' +
        '*) pointer=$(dirname -- "$marker")/"$pointer" ;; esac; ' +
        'if [ "$pointer" = "$target" ]; then count=$((count + 1)); found=$(dirname -- "$marker"); fi; done; ' +
        'if [ "$count" -eq 1 ]; then printf "%s" "$found"; fi',
      "sh",
      worktreePath,
      commonDir.replace(/\/$/u, ""),
    ],
    { cwd: "/", timeoutMs: 8_000 },
  );
  return result.stdout.trim() || null;
}

/** Drop one worktree's registration once its directory has gone, as `git worktree prune` would for it
 * alone. Prune itself drops every worktree whose directory is away, even for a moment, as on an
 * unmounted volume, and with each its index, HEAD and reflog and private refs. A locked registration,
 * or a path that is there again, is left as it is. */
async function pruneOwnRegistration(context: AgentContext, repoPath: string, path: string): Promise<void> {
  const commonDir = (await command(context, repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
    .trim().replace(/[\\/]$/u, "");
  const gitDir = await registeredWorktreeGitDir(context, commonDir, path);
  if (!gitDir) return;
  try {
    if (await removalPathIdentity(context, path) !== null) return;
  } catch {
    return;
  }
  if (context.kind === "wsl") {
    await runContextCommand(context, "sh", ["-c", 'test -e "$1/locked" || rm -rf -- "$1"', "sh", gitDir], { cwd: "/", timeoutMs: 30_000 });
    return;
  }
  if (existsSync(join(gitDir, "locked"))) return;
  await rm(gitDir, { recursive: true, force: true });
}

async function registeredWorktreeForRemoval(
  repoPath: string,
  requestedPath: string,
  options: WorktreeOptions,
): Promise<ListedWorktree> {
  const context = options.context ?? nativeContext;
  const path = safeGitArgument(requestedPath, "worktree path");
  const listed = parseWorktreePorcelain(
    await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]),
  );
  const repository = listed.find((entry) => entry.primary)?.path ?? repoPath;
  const match = listed.find((entry) => sameWorktreePath(context, entry.path, path));
  if (!match) {
    throw new Error(`worktree path is not registered by the repository it was matched against (${repository})`);
  }
  if (match.primary) throw new Error("the repository's primary workspace cannot be removed as a session worktree");
  const [currentGitDir, attachedRepository, sessionRepository] = await Promise.all([
    command(context, match.path, ["rev-parse", "--path-format=absolute", "--git-dir"]),
    command(context, match.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    command(context, repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ]);
  const commonDir = sessionRepository.trim();
  if (!sameWorktreePath(context, attachedRepository.trim(), commonDir)) {
    throw new Error(`registered worktree belongs to a different repository than the session (${repository})`);
  }
  const registeredGitDir = await registeredWorktreeGitDir(context, commonDir, match.path);
  if (!registeredGitDir || !sameWorktreePath(context, currentGitDir.trim(), registeredGitDir)) {
    throw new Error("worktree path no longer resolves to its registered linked-worktree identity");
  }
  return match;
}

/** Re-prove the destructive target from current Git and filesystem state. Persisted coordinates
 * locate the candidate only; they never authorize removal after the path has been replaced. */
async function revalidateWorktreeRemovalIdentity(
  repoPath: string,
  requestedPath: string,
  options: WorktreeOptions,
  expectedPathIdentity?: RemovalPathIdentity,
): Promise<WorktreeRemovalIdentity | null> {
  const context = options.context ?? nativeContext;
  const before = await removalPathIdentity(context, requestedPath);
  if (before === null) return null;
  if (expectedPathIdentity &&
    (before.dev !== expectedPathIdentity.dev || before.ino !== expectedPathIdentity.ino)) {
    throw new Error("worktree cleanup path changed after its initial safety proof");
  }
  const worktree = await registeredWorktreeForRemoval(repoPath, requestedPath, options);
  const after = await removalPathIdentity(context, requestedPath);
  if (!after || after.dev !== before!.dev || after.ino !== before!.ino) {
    throw new Error("worktree cleanup path changed while its Git identity was being revalidated");
  }
  return { worktree };
}

/** True if `repoPath` is inside a git work tree in the requested context. */
export async function isGitRepo(repoPath: string, options: WorktreeOptions = {}): Promise<boolean> {
  try {
    return (await command(options.context ?? nativeContext, repoPath, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
  } catch (error) {
    const detail = `${(error as { stderr?: string }).stderr ?? ""}\n${(error as Error).message}`;
    if (/not a git repository/i.test(detail)) return false;
    throw new Error(`git preflight failed in the selected runner context: ${(error as Error).message}`);
  }
}

/** Whether Git positively found no repository for this folder. `isGitRepo` is also false inside a bare
 * repository, and when a `.git` here or in a parent folder is damaged or points at a repository that has
 * gone: those folders belong to a repository no worktree can be made from, so they are not proof of a
 * plain one. Git passes over a damaged `.git` directory and stops at a filesystem boundary without
 * saying what lies beyond, so every folder up to the root is checked for a marker of its own. */
export async function provenNotGitRepository(repoPath: string, options: WorktreeOptions = {}): Promise<boolean> {
  const context = options.context ?? nativeContext;
  try {
    await command(context, repoPath, ["rev-parse", "--git-dir"]);
    return false;
  } catch (error) {
    // Discovery that reached the top names the parents it searched. A `.git` file whose target is
    // missing reports "not a git repository: <path>" instead.
    if (!/not a git repository \(or any /iu.test((error as { stderr?: string }).stderr ?? "")) return false;
  }
  try {
    if (context.kind !== "native") {
      return (await runContextCommand(context, "sh", ["-c", GIT_MARKER_ABOVE, "sh", repoPath],
        { cwd: "/", timeoutMs: 8_000 })).stdout.trim() === "absent";
    }
    // Git searches the parents of the physical folder, not of a link to it.
    for (let folder = realpathSync.native(repoPath); ; folder = dirname(folder)) {
      if (lstatSync(join(folder, ".git"), { throwIfNoEntry: false })) return false;
      if (dirname(folder) === folder) return true;
    }
  } catch {
    return false;
  }
}

// The trailing x keeps a newline that ends the folder's own name, which $(...) would drop.
const GIT_MARKER_ABOVE = `folder=$(cd -P -- "$1" && pwd -P && printf x) || exit 1
folder=\${folder%?x}
while :; do
  if [ -e "$folder/.git" ] || [ -L "$folder/.git" ]; then printf present; exit 0; fi
  if [ "$folder" = / ]; then break; fi
  folder=\${folder%/*}
  folder=\${folder:-/}
done
printf absent`;

/** Reuse a persisted pre-attestation WSL worktree only when its exact expected path remains
 * registered and healthy. Kept independent from WSL command execution so every fail-closed
 * decision is covered on all CI hosts. */
export async function reuseRegisteredLegacyWslWorktree(
  persistedPath: string,
  expectedPath: string,
  sessionId: string,
  porcelain: string,
  isHealthy: () => Promise<boolean>,
): Promise<WorktreeHandle> {
  if (persistedPath.replace(/\/$/u, "") !== expectedPath.replace(/\/$/u, "")) {
    throw new Error("persisted WSL worktree is outside the expected legacy session path");
  }
  const registered = porcelain
    .split(/\n\s*\n/u)
    .map((block) => block.split("\n").find((line) => line.startsWith("worktree "))?.slice(9).trim())
    .filter((candidate): candidate is string => !!candidate)
    .some((candidate) => candidate.replace(/\/$/u, "") === expectedPath.replace(/\/$/u, ""));
  if (!registered) {
    throw new Error("persisted legacy WSL worktree is no longer registered; recover it manually before restarting this session");
  }
  try {
    if (await isHealthy()) {
      return { path: expectedPath, branch: `agent/${sessionId}`, created: false };
    }
  } catch {
    // Fail closed below so user changes are never replaced.
  }
  throw new Error("persisted legacy WSL worktree is not healthy; recover it manually before restarting this session");
}

/** The branch `createWorktree` gives a session its own worktree under `path`. Session metadata that
 * predates `worktreeBranch` records no identity of its own, so verification derives it here instead
 * of inventing one. The owner-instance root is the only layout that carries the hash prefix: a
 * pre-attestation worktree under the legacy home root keeps the plain name even on an owner-hashed
 * runner, because that is the branch `createWorktree` reuses it under. Matching the owner root
 * positively — rather than ruling the legacy root out — keeps an unusual WSL `$HOME` from
 * misclassifying a real owner-rooted path. Deliberately free of WSL command execution so every case
 * is covered on any CI host. */
/** True when `path` is exactly this session's pre-attestation legacy WSL worktree: the root
 * `worktreeRootPath({ legacyWslRoot: true })` builds, followed by this repository's key and session
 * id. Deciding it by that whole suffix rather than by a bare `/.agent-manager/worktrees/` substring
 * is what keeps an owner-instance path out: its own `worktrees` segment sits under
 * `runner-instances/<ownerHash>`, so it can never end this way, however unusual the distro user's
 * `$HOME` is. `$HOME` is deliberately not consulted — resolving it costs a round trip into the
 * distro, and `reuseRegisteredLegacyWslWorktree()` re-proves the whole path before reusing
 * anything, so a wrong guess here fails closed rather than adopting a foreign tree. */
export function isLegacyWslSessionWorktreePath(
  path: string,
  repoPath: string,
  sessionId: string,
): boolean {
  return path.replace(/\/$/u, "")
    .endsWith(`/.agent-manager/worktrees/${repoKey(repoPath)}/${sessionId}`);
}

export function sessionWorktreeBranch(
  sessionId: string,
  path: string,
  context: AgentContext,
  ownerHash?: string,
): string {
  return context.kind === "wsl" && ownerHash &&
    path.includes(`/.agent-manager/runner-instances/${ownerHash}/worktrees/`)
    ? `agent/${ownerHash.slice(0, 16)}/${sessionId}`
    : `agent/${sessionId}`;
}

export async function createWorktree(repoPath: string, sessionId: string, options: WorktreeOptions = {}): Promise<WorktreeHandle> {
  const context = options.context ?? nativeContext;
  if (context.kind === "native" && options.pool) {
    // Reconcile any orphaned pool slots (e.g. a crash right before `git worktree move`) before
    // inspecting `worktree list` so an abandoned pool slot never blocks a branch checkout.
    await options.pool.reconcileOrphans();
  }
  const branch = context.kind === "wsl" && options.ownerHash
    ? `agent/${options.ownerHash.slice(0, 16)}/${sessionId}`
    : `agent/${sessionId}`;
  const listed = await command(context, repoPath, ["worktree", "list", "--porcelain"]);
  if (context.kind === "wsl" && options.legacyWslWorktreePath) {
    // Reusing an already registered worktree neither allocates storage nor needs the new owner's
    // root. Avoid rejecting recovery solely because creation capacity is currently unavailable.
    const legacyPath = await sessionPath(repoPath, sessionId, { ...options, legacyWslRoot: true }, false);
    return reuseRegisteredLegacyWslWorktree(
      options.legacyWslWorktreePath, legacyPath, sessionId, listed,
      async () => (await command(context, legacyPath, ["rev-parse", "--is-inside-work-tree"])).trim() === "true",
    );
  }
  const path = await sessionPath(repoPath, sessionId, options);
  const registered = listed
    .split(/\n\s*\n/)
    .map((block) => block.split("\n").find((line) => line.startsWith("worktree "))?.slice(9).trim())
    .filter((candidate): candidate is string => !!candidate)
    .some((candidate) => sameWorktreePath(context, candidate, path));
  if (registered) {
    // A registration whose directory has gone holds no file, so only it goes. A directory that is
    // there but does not answer as a worktree may still hold work: its configuration no longer
    // parses, say, or Git failed just this once. Git's own forced removal would take it regardless,
    // so it is left for a person to look at (#4209).
    if (await removalPathIdentity(context, path).catch(() => undefined) === null) {
      await pruneOwnRegistration(context, repoPath, path);
    } else {
      let failure = "Git says it is not a work tree";
      try {
        if ((await command(context, path, ["rev-parse", "--is-inside-work-tree"])).trim() === "true") {
          return { path, branch, created: false };
        }
      } catch (error) {
        const detail = String((error as { stderr?: string }).stderr ?? "").trim().split("\n")[0];
        failure = (detail || (error as Error).message).slice(0, 200);
      }
      // The path and the instruction come first, since a failure reason is bounded.
      throw new Error(`this session's worktree at ${path} was left as it is, in case it holds work: it is registered with Git ` +
        "but does not answer as a worktree. Repair it, or move anything you want to keep out of it and remove it with " +
        `git worktree remove --force, then try again (${failure})`);
    }
  } else {
    // A crash can leave an unregistered directory at the deterministic path. It is owned by this
    // exact session root, so clear it before `git worktree add` rather than failing every restart.
    await removeExternalDirectory(context, repoPath, path, options);
  }
  options.beforeCreate?.(path);
  const branchRef = `refs/heads/${branch}`;
  const base = await staleHeadRemoteBase(repoPath, options);
  const target = base?.kind === "remote" ? base.commit : base?.kind === "head" ? base.commit : "HEAD";
  const targetCommit = base?.kind === "remote" || base?.kind === "head"
    ? base.commit
    : context.kind === "native" && options.pool
      ? (await command(context, repoPath, ["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => "")).trim() || undefined
      : undefined;
  // Check branch existence AFTER the remote check completes so a session branch restored while
  // waiting on a slow remote is never overwritten by `git worktree add -B` (#4209).
  const existingBranchRef = await command(context, repoPath, ["for-each-ref", "--format=%(refname)", branchRef]);
  // `-B` moves an existing branch. That loses nothing only when the branch's commits are all in what
  // it moves to. Otherwise this session's earlier commits are on it, reachable after a reset only
  // through the reflog, so the worktree goes on that branch as it stands (#4209).
  const holdsOwnCommits = existingBranchRef.trim() === branchRef &&
    !await runWorktreeHistoryGit(context, ["merge-base", "--is-ancestor", branchRef, target], { cwd: repoPath })
      .then(() => true, () => false);
  if (holdsOwnCommits) {
    await worktreeAddCommand(context, repoPath, path, branch, branch,
      ["-c", "checkout.workers=0", "worktree", "add", path, branch], options);
    return { path, branch, created: true, branchPreexisted: true };
  }
  const claimed = context.kind === "native" && options.pool && targetCommit
    ? await options.pool.claimForBranch({
      repoPath,
      targetCommit,
      branch,
      destPath: path,
      createBranchOnly: false,
      autoReplenish: options.poolAutoWarm !== false,
    })
    : null;
  let recoveredBranch = false;
  if (!claimed) {
    recoveredBranch = (await worktreeAddCommand(context, repoPath, path, branch, target,
      ["-c", "checkout.workers=0", "worktree", "add", "-B", branch, path, target], options)).branchPreexisted;
    if (context.kind === "native" && targetCommit && options.poolAutoWarm !== false) {
      options.pool?.scheduleWarm(repoPath, targetCommit);
    }
  }
  return {
    path, branch, created: true,
    ...(recoveredBranch ? { branchPreexisted: true } : {}),
    ...(claimed ? { baseCommit: claimed.commit } : targetCommit ? { baseCommit: targetCommit } : {}),
    ...(base?.kind === "remote" ? { baseRef: base.ref } : {}),
    ...(base?.kind === "fallback" ? { baseFallbackWarning: base.message } : {}),
  };
}

/** Git stderr can contain credentialed URLs, paths, or arbitrary remote output. Classify known
 * errors with fixed text and report only the exit code or signal for unrecognized diagnostics. */
function safeBaseCheckGitError(error: unknown): string {
  if (!(error instanceof Error)) return "Git did not provide a diagnostic.";
  const processError = (error.cause ?? error) as { code?: unknown; signal?: unknown; killed?: boolean };
  const stderr = (error as { stderr?: string }).stderr ?? "";
  if (processError.killed || /timed out|timeout/iu.test(stderr)) return "The Git command timed out.";
  if (/could not resolve host|could not resolve hostname/iu.test(stderr)) return "Could not resolve the remote host.";
  if (/connection refused|failed to connect/iu.test(stderr)) return "Could not connect to the remote host.";
  if (/host key verification failed/iu.test(stderr)) return "SSH host key verification failed.";
  if (/certificate (?:verification|problem)|unable to get local issuer certificate/iu.test(stderr)) return "TLS certificate verification failed.";
  if (/authentication failed|permission denied|could not read username|access denied/iu.test(stderr)) return "Authentication or access was denied.";
  if (/cannot lock ref|could not lock ref/iu.test(stderr)) return "Could not lock a ref.";
  if (/not (?:appear to be )?a git repository/iu.test(stderr)) return "The destination is not a Git repository.";
  if (error.message === "remote origin did not advertise a default branch") return "The remote did not advertise a default branch.";
  if (processError.code === "ENOENT") return "Git could not be started.";
  if (typeof processError.code === "number") return `Git exited with code ${processError.code}.`;
  if (typeof processError.signal === "string" && /^SIG[A-Z]+$/u.test(processError.signal)) {
    return `Git was stopped by ${processError.signal}.`;
  }
  return "Git did not provide a diagnostic that could be displayed safely.";
}

/**
 * The freshly fetched remote default branch, but only when the primary checkout's HEAD is strictly
 * behind it (#4288). A session worktree started from a stale local default branch makes its first
 * turn's diff carry every upstream change the agent then pulls in. Starting at the remote tip
 * instead loses nothing: HEAD is an ancestor of it. Any other HEAD (local commits, a diverged or
 * unrelated branch) is the person's deliberate starting point and is kept, as is HEAD whenever the
 * remote cannot be resolved or fetched quickly; this never makes worktree creation fail.
 */
async function staleHeadRemoteBase(
  repoPath: string,
  options: WorktreeOptions,
): Promise<
  | { kind: "remote"; ref: string; commit: string }
  | { kind: "head"; commit: string }
  | { kind: "fallback"; message: string }
  | null
> {
  const context = options.context ?? nativeContext;
  let step = "checking for the origin remote";
  try {
    // A repository without an origin knows of nothing fresher; skip the network entirely.
    const remotes = await command(context, repoPath, ["remote"]);
    if (!remotes.trim().split(/\r?\n/u).includes("origin")) return null;
    step = "resolving the remote default branch";
    const [remote, headRaw] = await Promise.all([
      fetchRemoteDefaultBaseWithCommit(repoPath, options, "origin", { attempts: 2, stepMs: 30_000 }),
      command(context, repoPath, ["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => ""),
    ]);
    step = "comparing local HEAD with the remote default branch";
    const head = headRaw.trim() || (await command(context, repoPath, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    const tip = remote.commit && /^[a-f0-9]{40,64}$/u.test(remote.commit)
      ? remote.commit
      : (await command(context, repoPath,
          ["rev-parse", "--verify", "--end-of-options", `refs/remotes/${remote.ref}^{commit}`])).trim();
    if (!/^[a-f0-9]{40,64}$/u.test(head) || !/^[a-f0-9]{40,64}$/u.test(tip)) {
      throw new Error("Git did not return a commit ID");
    }
    if (head === tip) return { kind: "head", commit: head };
    try {
      await runWorktreeHistoryGit(context, ["merge-base", "--is-ancestor", head, tip], { cwd: repoPath });
    } catch (error) {
      // Git uses exit 1 for a proven non-ancestor. Other failures leave the relation unknown.
      if ((error as { code?: unknown }).code === 1) return { kind: "head", commit: head };
      throw error;
    }
    return { kind: "remote", ref: remote.ref, commit: tip };
  } catch (error) {
    const failedStep = error instanceof RemoteDefaultBaseError ? error.step : step;
    const diagnostic = safeBaseCheckGitError(error instanceof RemoteDefaultBaseError ? error.cause : error);
    return { kind: "fallback", message: `The worktree started at local HEAD, which may be behind the remote. Git error while ${failedStep}. ${diagnostic}` };
  }
}

export function sameWorktreePath(context: AgentContext, left: string, right: string): boolean {
  if (context.kind === "wsl") return left.replace(/\/$/, "") === right.replace(/\/$/, "");
  const normalize = (value: string) => {
    const normalized = canonicalNativePath(value).replace(/\\/g, "/");
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  return normalize(left) === normalize(right);
}

function canonicalNativePath(value: string): string {
  const absolute = resolve(value);
  let cursor = absolute;
  const suffix: string[] = [];
  try {
    while (true) {
      try {
        return join(realpathSync.native(cursor), ...suffix.reverse());
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const parent = dirname(cursor);
        if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === cursor) return absolute;
        suffix.push(basename(cursor));
        cursor = parent;
      }
    }
  } catch {
    return absolute;
  }
}

export async function createWorktreeFromTree(
  repoPath: string,
  sessionId: string,
  tree: string,
  baseRef: string,
  options: WorktreeOptions = {},
): Promise<WorktreeHandle> {
  const context = options.context ?? nativeContext;
  const path = await sessionPath(repoPath, sessionId, options);
  const branch = context.kind === "wsl" && options.ownerHash
    ? `agent/${options.ownerHash.slice(0, 16)}/${sessionId}`
    : `agent/${sessionId}`;
  const result = await worktreeAddCommand(context, repoPath, path, branch, baseRef,
    ["worktree", "add", "-B", branch, path, baseRef], options);
  const handle = { path, branch, created: true, ...(result.branchPreexisted ? { branchPreexisted: true } : {}) };
  try {
    await withGitExecutionContext(context, () => restoreWorktreeToTree(path, tree));
    return handle;
  } catch (error) {
    await removeWorktree(repoPath, handle, options);
    throw error;
  }
}

export async function worktreeHead(worktreePath: string, options: WorktreeOptions = {}): Promise<string> {
  return (await command(options.context ?? nativeContext, worktreePath, ["rev-parse", "HEAD"])).trim();
}

/** Return the branch Git currently has checked out, or no value for a detached/unavailable tree. */
export async function worktreeBranch(
  worktreePath: string,
  options: WorktreeOptions & { timeoutMs?: number } = {},
): Promise<string | undefined> {
  const context = options.context ?? nativeContext;
  try {
    // Git can only point HEAD at a valid ref, so one bounded symbolic-ref probe supplies both the
    // detached check and the already-validated short branch name.
    const branch = (await command(
      context,
      worktreePath,
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      options.timeoutMs,
    )).trim();
    return branch ? safeGitArgument(branch, "worktree branch") : undefined;
  } catch {
    return undefined;
  }
}

export type PullRequestLifecycleState = "open" | "merged" | "closed";
export type PullRequestLifecycleProof = {
  state: PullRequestLifecycleState;
  headOid?: string;
};
export type DiscoveredMergedPullRequest = {
  url: string;
  state: "merged";
  headOid: string;
} & (
  | { provider: "github"; kind: "pull_request" }
  | { provider: "gitlab"; kind: "merge_request" }
);

export type MissingUpstreamPullRequestIdentity = {
  remote: string;
  merge: string;
  headOid: string;
  /** The upstream tracking ref still exists; only `includeLiveUpstream` callers see this. */
  liveUpstream?: true;
};

export interface MergedWorktreePullRequestDiscoveryOptions extends WorktreeOptions {
  /** Test-only subprocess seam. Production resolves the forge command exactly as before. */
  runForgeCommand?: typeof runContextCommand;
  /** Periodic reconciliation shortens local probes; explicit operations retain the default. */
  preflightTimeoutMs?: number;
  /** Admission hook used by periodic reconciliation after all cheap fail-closed Git gates pass. */
  onForgeAttempt?: (identity: MissingUpstreamPullRequestIdentity) => boolean;
  /** Clears a prior negative when Git proves this branch no longer has the cached eligibility. */
  onIneligible?: () => void;
  /** Distinguishes transport/auth/tool failure from an authoritative empty forge response. */
  onForgeUnavailable?: () => void;
  /** Also probe a branch whose upstream tracking ref still exists. Archive retirement needs
   * delivery proof even when publication is already proven by a live upstream. */
  includeLiveUpstream?: boolean;
  /** Accept only a same-repository change request whose source branch is this local branch or its
   * configured upstream branch (#3981). Discovery otherwise ignores the source branch name. */
  requireHeadBranch?: boolean;
}
type LinkedChangeRequest = {
  provider: ForgeProvider;
  host: string;
  project: string;
  number: number;
};

/** Which forge a change-request URL names (a GitLab `/-/merge_requests/N` URL, or GitHub), for
 * reads that must pick `glab` or `gh` from the URL alone (#3602). */
export function changeRequestProvider(url: string): ForgeProvider {
  return linkedChangeRequest(url)?.provider ?? "github";
}

/** Whether two change-request URLs name the same forge project, so a pull request found by head
 * search can be tied to the repository an earlier recorded link already proved (#3981). */
export function sameChangeRequestProject(left: string, right: string): boolean {
  const a = linkedChangeRequest(left);
  const b = linkedChangeRequest(right);
  return !!a && !!b && a.provider === b.provider && a.host === b.host &&
    a.project.toLowerCase() === b.project.toLowerCase();
}

function linkedChangeRequest(value: string): LinkedChangeRequest | null {
  try {
    const url = new URL(value);
    if (!new Set(["http:", "https:"]).has(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    const github = url.pathname.match(/^\/([^/\s]+\/[^/\s]+)\/pull\/([1-9]\d*)$/u);
    if (url.protocol === "https:" && url.hostname.toLowerCase() === "github.com" && !url.port && github) {
      return { provider: "github", host: "github.com", project: github[1]!, number: Number(github[2]) };
    }
    const gitlab = url.pathname.match(/^\/(.+)\/-\/merge_requests\/([1-9]\d*)$/u);
    const project = gitlab?.[1] ?? "";
    if (!gitlab || /[\0\r\n\\]/u.test(project) || project.length > 512 ||
        project.split("/").some((part) => !part || part === "." || part === "..")) return null;
    return { provider: "gitlab", host: url.host.toLowerCase(), project, number: Number(gitlab[2]) };
  } catch {
    return null;
  }
}

// GitHub returns the canonical spelling even when the approved owner/repo is lowercase.
// Fold only ASCII owner and repository names, leaving the entire remaining URL exact.
function githubPullRequestIdentity(url: string): string {
  return url.replace(/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\//u,
    (prefix) => prefix.toLowerCase());
}

export function parseWorktreePullRequestState(
  raw: string,
  expectedUrl: string,
): PullRequestLifecycleProof | null {
  const expected = linkedChangeRequest(expectedUrl);
  if (!expected) return null;
  try {
    const parsed = JSON.parse(raw) as {
      url?: unknown;
      web_url?: unknown;
      state?: unknown;
      headRefOid?: unknown;
      sha?: unknown;
    };
    const headOid = expected.provider === "github" ? parsed.headRefOid : parsed.sha;
    const matches = expected.provider === "github"
      ? typeof parsed.url === "string" && githubPullRequestIdentity(parsed.url) === githubPullRequestIdentity(expectedUrl)
      : parsed.web_url === expectedUrl;
    if (!matches || typeof parsed.state !== "string") return null;
    const proof = typeof headOid === "string" && /^[a-f0-9]{40,64}$/iu.test(headOid)
      ? { headOid: headOid.toLowerCase() }
      : {};
    const state = parsed.state.toUpperCase();
    if (state === "OPEN" || state === "OPENED") return { state: "open", ...proof };
    if (state === "MERGED") return { state: "merged", ...proof };
    if (state === "CLOSED") return { state: "closed", ...proof };
    return null;
  } catch {
    return null;
  }
}

/** Accept discovery only when GitHub reports a merged pull request whose head is exactly the local
 * branch tip. The head branch name is not evidence: children push `agent/s_<id>` under a
 * conventional PR branch name, and a same-name PR that merged a different head proves nothing.
 * Malformed or stale results remain indistinguishable from no proof. */
export function parseMergedWorktreePullRequestForHead(
  raw: string,
  expectedHead: string,
  /** When given, also require a same-repository pull request from one of these branches. */
  headBranches?: readonly string[],
): DiscoveredMergedPullRequest | null {
  if (!/^[a-f0-9]{40,64}$/iu.test(expectedHead)) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    for (const value of parsed) {
      if (!value || typeof value !== "object") continue;
      const item = value as Record<string, unknown>;
      if (item.state !== "MERGED" ||
          typeof item.headRefOid !== "string" || item.headRefOid.toLowerCase() !== expectedHead.toLowerCase() ||
          typeof item.url !== "string") continue;
      if (headBranches && (item.isCrossRepository !== false || typeof item.headRefName !== "string" ||
          !headBranches.includes(item.headRefName))) continue;
      const request = linkedChangeRequest(item.url);
      if (request?.provider !== "github") continue;
      return {
        url: item.url,
        state: "merged",
        headOid: item.headRefOid.toLowerCase(),
        provider: "github",
        kind: "pull_request",
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** The GitLab counterpart (#3601), over `projects/:id/repository/commits/:sha/merge_requests`:
 * proof is a merged merge request on the remote's own host whose head `sha` is exactly the local
 * tip. GitLab keeps that head through squash, merge-commit, and merge-train merges, and the
 * listing survives deletion of the source branch. */
export function parseMergedGitLabMergeRequestForHead(
  raw: string,
  expectedHead: string,
  host: string,
  /** When given, also require a same-project merge request from one of these branches. */
  headBranches?: readonly string[],
): DiscoveredMergedPullRequest | null {
  if (!/^[a-f0-9]{40,64}$/iu.test(expectedHead)) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    for (const value of parsed) {
      if (!value || typeof value !== "object") continue;
      const item = value as Record<string, unknown>;
      if (item.state !== "merged" ||
          typeof item.sha !== "string" || item.sha.toLowerCase() !== expectedHead.toLowerCase() ||
          typeof item.web_url !== "string") continue;
      if (headBranches && (typeof item.source_project_id !== "number" ||
          item.source_project_id !== item.target_project_id || typeof item.source_branch !== "string" ||
          !headBranches.includes(item.source_branch))) continue;
      const request = linkedChangeRequest(item.web_url);
      if (request?.provider !== "gitlab" || request.host !== host.toLowerCase()) continue;
      return {
        url: item.web_url,
        state: "merged",
        headOid: item.sha.toLowerCase(),
        provider: "gitlab",
        kind: "merge_request",
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Which forge can prove a merged head for this remote: github.com, gitlab.com, or a self-managed
 * host this context's glab is configured for (the same local, non-secret `api_protocol` check the
 * forge summary uses). Anything else has no forge to ask. GitHub keeps its original host-only
 * check, which also admits credential-bearing HTTPS remotes that `parseForgeRemote` refuses. */
export async function mergedHeadForge(
  context: AgentContext,
  cwd: string,
  remoteUrl: string,
  run: typeof runContextCommand,
): Promise<{ provider: "github" } | { provider: "gitlab"; host: string; project: string } | null> {
  const githubRemote = /^git@github\.com:/iu.test(remoteUrl) || (() => {
    try { return new URL(remoteUrl).hostname.toLowerCase() === "github.com"; }
    catch { return false; }
  })();
  if (githubRemote) return { provider: "github" };
  const parsed = parseForgeRemote(remoteUrl);
  if (!parsed) return null;
  if (parsed.provider === "github") return { provider: "github" };
  if (parsed.provider !== "gitlab") {
    try {
      const configured = await run(
        context, "glab", ["config", "get", "api_protocol", "--host", parsed.host, "--global"],
        { cwd, timeoutMs: 30_000, maxBuffer: 64 * 1024 },
      );
      if (!new Set(["http", "https"]).has(configured.stdout.trim().toLowerCase())) return null;
    } catch {
      return null;
    }
  }
  return { provider: "gitlab", host: parsed.host, project: parsed.project };
}

/** Read one exact linked GitHub pull request. Network/auth/shape failures are deliberately
 * indistinguishable from unavailable state: absence of proof is never permission to delete. */
export async function worktreePullRequestState(
  worktreePath: string,
  pullRequestUrl: string,
  options: WorktreeOptions & { provider?: ForgeProvider; env?: Record<string, string> } = {},
): Promise<PullRequestLifecycleProof | null> {
  const request = linkedChangeRequest(pullRequestUrl);
  if (!request || (request.provider === "gitlab" && options.provider !== "gitlab")) return null;
  try {
    const result = await runContextCommand(
      options.context ?? nativeContext,
      request.provider === "github" ? "gh" : "glab",
      request.provider === "github"
        ? ["pr", "view", pullRequestUrl, "--json", "url,state,headRefOid"]
        : [
          "api", `projects/${encodeURIComponent(request.project)}/merge_requests/${request.number}`,
          "--hostname", request.host,
        ],
      { cwd: worktreePath, timeoutMs: 30_000, maxBuffer: 1024 * 1024, ...(options.env ? { env: options.env } : {}) },
    );
    return parseWorktreePullRequestState(result.stdout, pullRequestUrl);
  } catch {
    return null;
  }
}

/** Recover the merged change-request link for a branch pushed by an external workflow. A missing
 * upstream, or a configured one whose tracking ref vanished, is eligible only for exact local-head
 * proof from a merged PR, whatever its head branch is named. Partial or local upstream
 * configuration is not evidence for this branch. A live upstream already proves publication, so
 * only callers that also need delivery proof (archive retirement) opt into probing it. */
export async function mergedWorktreePullRequestForBranch(
  worktreePath: string,
  branch: string,
  options: MergedWorktreePullRequestDiscoveryOptions = {},
): Promise<DiscoveredMergedPullRequest | null> {
  const context = options.context ?? nativeContext;
  const preflightTimeoutMs = options.preflightTimeoutMs ?? 30_000;
  try {
    const remote = (await command(
      context, worktreePath,
      ["config", "--get", "--default", "", `branch.${branch}.remote`],
      preflightTimeoutMs,
    )).trim();
    const merge = (await command(
      context, worktreePath,
      ["config", "--get", "--default", "", `branch.${branch}.merge`],
      preflightTimeoutMs,
    )).trim();
    let liveUpstream = false;
    if (remote || merge) {
      if (!remote || remote === "." || !/^refs\/heads\/./u.test(merge)) {
        options.onIneligible?.();
        return null;
      }
      try {
        await command(context, worktreePath, ["rev-parse", "--verify", `${branch}@{upstream}`], preflightTimeoutMs);
        liveUpstream = true;
      } catch {
        // A configured upstream whose tracking ref vanished also needs exact forge proof.
      }
      if (liveUpstream && !options.includeLiveUpstream) {
        options.onIneligible?.();
        return null;
      }
    }
    const head = (await command(
      context, worktreePath, ["rev-parse", "--verify", "HEAD"], preflightTimeoutMs,
    )).trim();
    if (!/^[a-f0-9]{40,64}$/u.test(head)) {
      options.onIneligible?.();
      return null;
    }
    const identity: MissingUpstreamPullRequestIdentity = {
      remote, merge, headOid: head, ...(liveUpstream ? { liveUpstream: true as const } : {}),
    };
    const run = options.runForgeCommand ?? runContextCommand;
    let remoteUrl = "";
    try {
      remoteUrl = (await command(
        context, worktreePath, ["remote", "get-url", remote || "origin"], preflightTimeoutMs,
      )).trim();
    } catch (error) {
      if (!options.runForgeCommand) throw error;
    }
    // The test seam keeps its GitHub default for fixture remotes that name no forge (local paths).
    const forge = await mergedHeadForge(context, worktreePath, remoteUrl, run) ??
      (options.runForgeCommand && !parseForgeRemote(remoteUrl) ? { provider: "github" as const } : null);
    if (!forge) {
      options.onIneligible?.();
      return null;
    }
    if (options.onForgeAttempt && !options.onForgeAttempt(identity)) return null;
    const headBranches = options.requireHeadBranch
      ? [...new Set([branch, ...(merge ? [merge.replace(/^refs\/heads\//u, "")] : [])])]
      : undefined;
    try {
      if (forge.provider === "gitlab") {
        const result = await run(
          context,
          "glab",
          [
            "api", `projects/${encodeURIComponent(forge.project)}/repository/commits/${head}/merge_requests?per_page=100`,
            "--hostname", forge.host,
          ],
          { cwd: worktreePath, timeoutMs: 30_000, maxBuffer: 1024 * 1024 },
        );
        return parseMergedGitLabMergeRequestForHead(result.stdout, head, forge.host, headBranches);
      }
      const result = await run(
        context,
        "gh",
        [
          "pr", "list", "--search", head, "--state", "merged", "--limit", "100",
          "--json", headBranches ? "url,state,headRefOid,headRefName,isCrossRepository" : "url,state,headRefOid",
        ],
        { cwd: worktreePath, timeoutMs: 30_000, maxBuffer: 1024 * 1024 },
      );
      return parseMergedWorktreePullRequestForHead(result.stdout, head, headBranches);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") options.onIneligible?.();
      else options.onForgeUnavailable?.();
      return null;
    }
  } catch {
    // A failed Git preflight is unavailable evidence, not proof that the candidate became
    // ineligible. Preserve any authoritative negative so a transient timeout cannot defeat
    // the reconciliation backoff.
    return null;
  }
}

/** The pull request an attached worktree's branch already has, for its record only (#4209). */
export type DiscoveredBranchPullRequest =
  | { url: string; state: "open"; provider: "github"; kind: "pull_request" }
  | DiscoveredMergedPullRequest;

/** Find the pull request an existing branch already has, for an attached worktree: one a person or
 * an agent attached, or one a Location switch reused in place, typically the head branch of a pull
 * request someone pushed, recovered to continue it. The link is only shown and kept current. Such a
 * worktree stays its owner's, so nothing about the pull request ever removes it.
 *
 * GitHub only, and only from the repository the branch's remote names, rebuilt from that URL so
 * gh's own choice of repository plays no part. A candidate must come from that same repository
 * (not a fork) and from the branch's upstream branch, or the branch itself when it has none. One
 * open pull request is linked as open. With none open, a merged one is linked only when its head
 * is exactly the local tip, the same proof discovery asks of any merged link. Several open ones, a
 * closed one, or a merged one with an earlier head link nothing. Every failure links nothing. */
export async function branchPullRequestForAttachedWorktree(
  worktreePath: string,
  branch: string,
  options: WorktreeOptions & {
    /** Test-only subprocess seam for the forge CLI. Git always runs for real. */
    runForgeCommand?: typeof runContextCommand;
    preflightTimeoutMs?: number;
    /** Admission hook, after every local check passes, keyed by what the forge is asked about. */
    onForgeAttempt?: (identity: string) => boolean;
    /** Transport, auth or tool failure, as against an answer that lists nothing. */
    onForgeUnavailable?: () => void;
  } = {},
): Promise<DiscoveredBranchPullRequest | null> {
  const context = options.context ?? nativeContext;
  const timeout = options.preflightTimeoutMs ?? 30_000;
  let project: string;
  let headBranch: string;
  let head: string;
  try {
    const remote = (await command(context, worktreePath, ["config", "--get", "--default", "", `branch.${branch}.remote`], timeout)).trim();
    const merge = (await command(context, worktreePath, ["config", "--get", "--default", "", `branch.${branch}.merge`], timeout)).trim();
    if ((remote || merge) && (!remote || remote === "." || !/^refs\/heads\/./u.test(merge))) return null;
    headBranch = merge ? merge.slice("refs/heads/".length) : branch;
    const remoteUrl = (await command(
      context, worktreePath, ["config", "--get", "--default", "", `remote.${remote || "origin"}.url`], timeout,
    )).trim();
    const parsed = parseForgeRemote(remoteUrl);
    if (parsed?.provider !== "github" || parsed.host !== "github.com" ||
        !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(parsed.project) || parsed.project.startsWith("-")) return null;
    project = parsed.project;
    head = (await command(context, worktreePath, ["rev-parse", "--verify", "HEAD"], timeout)).trim().toLowerCase();
    if (!/^[a-f0-9]{40,64}$/u.test(head)) return null;
  } catch {
    return null;
  }
  if (options.onForgeAttempt && !options.onForgeAttempt(JSON.stringify([project, headBranch, head]))) return null;
  let listed: unknown;
  try {
    const result = await (options.runForgeCommand ?? runContextCommand)(
      context,
      "gh",
      [
        "pr", "list", "--repo", `github.com/${project}`, "--head", headBranch, "--state", "all", "--limit", "20",
        "--json", "url,state,headRefOid,headRefName,isCrossRepository",
      ],
      { cwd: worktreePath, timeoutMs: 30_000, maxBuffer: 1024 * 1024 },
    );
    listed = JSON.parse(result.stdout) as unknown;
  } catch {
    options.onForgeUnavailable?.();
    return null;
  }
  if (!Array.isArray(listed)) {
    options.onForgeUnavailable?.();
    return null;
  }
  const own = listed.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const item = value as Record<string, unknown>;
    if (typeof item.url !== "string" || item.isCrossRepository !== false || item.headRefName !== headBranch) return [];
    const request = linkedChangeRequest(item.url);
    if (request?.provider !== "github" || request.project.toLowerCase() !== project.toLowerCase()) return [];
    return [{ url: item.url, state: item.state, headOid: typeof item.headRefOid === "string" ? item.headRefOid.toLowerCase() : "" }];
  });
  const open = own.filter((item) => item.state === "OPEN");
  if (open.length === 1) return { url: open[0]!.url, state: "open", provider: "github", kind: "pull_request" };
  if (open.length > 1) return null;
  const merged = own.find((item) => item.state === "MERGED" && item.headOid === head);
  return merged ? { url: merged.url, state: "merged", headOid: merged.headOid, provider: "github", kind: "pull_request" } : null;
}

/** Candidate merged pull requests checked per containment proof; each one costs a forge fetch. */
const CONTAINING_PULL_REQUEST_CANDIDATES = 5;

/** Whether every commit reachable from `tip` is reachable from `base`, read from the commits
 * themselves (#4068). Replacement refs, a graft file and the commit-graph cache can each rewrite
 * parents, so none of them is consulted. Throws when either commit is unavailable. */
async function historyContains(
  context: AgentContext,
  cwd: string,
  base: string,
  tip: string,
): Promise<boolean> {
  const outside = (await runWorktreeHistoryGit(
    context,
    ["rev-list", "--count", `${base}..${tip}`, "--"],
    { cwd },
  )).stdout.trim();
  if (!/^\d+$/u.test(outside)) throw new Error("unexpected commit count");
  return outside === "0";
}

export type MergedPullRequestContainment =
  | { state: "contained"; url: string; headOid: string }
  /** The forge answered and no merged pull request it listed contains the tip. */
  | { state: "not_contained" }
  /** The forge or a fetch of a candidate head failed, so containment is unknown. */
  | { state: "unavailable" }
  /** A live upstream governs this branch, or no supported forge can be asked. */
  | { state: "ineligible" };

/** Prove that every commit of a branch without a live upstream was delivered by a merged GitHub
 * pull request, when no merged pull request's head is exactly the tip (#4068): a child pushes an
 * earlier head of a pull request that later receives more commits elsewhere and is squash-merged.
 *
 * Candidates are the merged pull requests the forge lists for the tip, plus a forge-verified merged
 * link, restricted to the repository the branch's remote is configured for (the configured URL,
 * before any transport rewrite). For each, the runner fetches `refs/pull/<n>/head` itself from that
 * repository's GitHub endpoint, rebuilt from the validated identity, and accepts the tip only when it
 * is an ancestor of the head commit the forge reported. Commits are content-addressed, so the server
 * a fetch reaches cannot change what the ancestry check proves. A
 * local ref is never the comparison target, and a head the fetch cannot provide is unavailable proof
 * even when the object already exists locally. An open pull request, or one whose head shares only
 * a base with the tip, proves nothing. */
export async function mergedPullRequestContainingHead(
  worktreePath: string,
  branch: string,
  options: WorktreeOptions & {
    /** Test-only subprocess seam for the forge CLI. Git always runs for real. */
    runForgeCommand?: typeof runContextCommand;
    /** Test-only local repository standing in for the forge's Git endpoint. */
    forgeFetchRepository?: string;
    /** A merged link whose head the forge already verified; checked before searching. */
    linkedPullRequest?: { url: string; headOid: string };
  } = {},
): Promise<MergedPullRequestContainment> {
  const context = options.context ?? nativeContext;
  let head: string;
  let fetchUrl: string;
  let project: string;
  try {
    const remote = (await command(
      context, worktreePath, ["config", "--get", "--default", "", `branch.${branch}.remote`],
    )).trim();
    const merge = (await command(
      context, worktreePath, ["config", "--get", "--default", "", `branch.${branch}.merge`],
    )).trim();
    if (remote || merge) {
      if (!remote || remote === "." || !/^refs\/heads\/./u.test(merge)) return { state: "ineligible" };
      try {
        await command(context, worktreePath, ["rev-parse", "--verify", `${branch}@{upstream}`]);
        return { state: "ineligible" };
      } catch {
        // A configured upstream whose tracking ref vanished is no usable upstream.
      }
    }
    head = (await command(context, worktreePath, ["rev-parse", "--verify", "HEAD"])).trim();
    if (!/^[a-f0-9]{40,64}$/u.test(head)) return { state: "unavailable" };
    const remoteUrl = (await command(
      context, worktreePath, ["config", "--get", "--default", "", `remote.${remote || "origin"}.url`],
    )).trim();
    const parsed = parseForgeRemote(remoteUrl);
    if (parsed?.provider !== "github" || parsed.host !== "github.com" ||
        !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(parsed.project) || parsed.project.startsWith("-")) {
      return { state: "ineligible" };
    }
    project = parsed.project;
    // Rebuild the endpoint from the validated identity: neither the configured remote name nor its
    // raw URL ever reaches Git's argument list, so session-written configuration cannot add options.
    fetchUrl = options.forgeFetchRepository ?? `https://github.com/${project}.git`;
  } catch {
    return { state: "unavailable" };
  }

  const candidates = new Map<string, { number: number; url: string; headOid: string }>();
  const admit = (url: unknown, headOid: unknown) => {
    if (typeof url !== "string" || typeof headOid !== "string" || !/^[a-f0-9]{40,64}$/iu.test(headOid)) return;
    const request = linkedChangeRequest(url);
    if (request?.provider !== "github" || request.project.toLowerCase() !== project.toLowerCase()) return;
    if (candidates.size < CONTAINING_PULL_REQUEST_CANDIDATES && !candidates.has(url)) {
      candidates.set(url, { number: request.number, url, headOid: headOid.toLowerCase() });
    }
  };
  if (options.linkedPullRequest) admit(options.linkedPullRequest.url, options.linkedPullRequest.headOid);
  let incomplete = false;
  try {
    const result = await (options.runForgeCommand ?? runContextCommand)(
      context,
      "gh",
      [
        "pr", "list", "--repo", `github.com/${project}`, "--search", head, "--state", "merged",
        "--limit", "20", "--json", "url,state,headRefOid",
      ],
      { cwd: worktreePath, timeoutMs: 30_000, maxBuffer: 1024 * 1024 },
    );
    const listed = JSON.parse(result.stdout) as unknown;
    if (!Array.isArray(listed)) throw new Error("unexpected pull request listing");
    for (const value of listed) {
      if (!value || typeof value !== "object") continue;
      const item = value as Record<string, unknown>;
      if (item.state === "MERGED") admit(item.url, item.headRefOid);
    }
  } catch (error) {
    if (!candidates.size) {
      return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "ineligible" : "unavailable" };
    }
    incomplete = true;
  }

  for (const candidate of candidates.values()) {
    try {
      // No destination ref: the objects land in the shared store and only this worktree's private
      // FETCH_HEAD is written, so nothing a session could later move records the result.
      await runContextCommand(
        context,
        "git",
        [
          ...CONTAINMENT_FETCH_GIT_CONFIG,
          ...(options.forgeFetchRepository ? ["-c", "protocol.file.allow=always"] : []),
          "fetch", "--no-tags", "--no-recurse-submodules", "--quiet", "--",
          fetchUrl, `refs/pull/${candidate.number}/head`,
        ],
        { cwd: worktreePath, timeoutMs: 60_000, env: { ...CONTAINMENT_FETCH_GIT_ENV } },
      );
      if (await historyContains(context, worktreePath, candidate.headOid, head)) {
        return { state: "contained", url: candidate.url, headOid: candidate.headOid };
      }
    } catch {
      incomplete = true;
    }
  }
  return { state: incomplete ? "unavailable" : "not_contained" };
}

export type SafeWorktreeDiscardResult =
  | { removed: true }
  | {
      removed: false;
      reason: "branch_changed";
      checkedOutBranch: string;
    }
  | {
      removed: false;
      reason: "detached_head" | "not_runner_owned" | "dirty" | "no_upstream" | "unpushed" | "not_delivered" | "unavailable";
      dirtyPathsReason?: string;
    };

export type RetainedWorktreeRefReclaimResult =
  | {
      state: "pending";
      reason: RetainedWorktreeRefPendingReason;
      identityProof?: RetainedWorktreeRefIdentityProof;
      /** Updated generation token proven to belong to the runner's own restored ref. */
      restoredIdentityToken?: string;
      /** True when post-delete restore or restore-identity verification must be retried. */
      restorePending?: boolean;
      /** Nonce bound to the runner's restore reflog entry while `restorePending` remains set. */
      restoreNonce?: string;
    }
  | { state: "completed"; reason: "deleted" | "already_missing"; identityProof?: RetainedWorktreeRefIdentityProof }
  | {
      state: "retained";
      reason: "default_branch" | "default_unproved_at_handoff" | "ref_changed_or_recreated" |
        "identity_unproved" | "delivery_unproved";
      identityProof?: RetainedWorktreeRefIdentityProof;
    };

export type ReleaseUnchangedBranchResult =
  | { state: "deleted" }
  | { state: "kept" }
  | { state: "busy" }
  | { state: "restore_pending" };

export type PendingBranchRestoreResult = "restored" | "exists" | "unattached" | "failed";

async function localBranchOid(
  context: AgentContext,
  repoPath: string,
  ref: string,
): Promise<string | undefined> {
  const refs = await command(
    context,
    repoPath,
    ["for-each-ref", "--format=%(refname)%09%(objectname)", ref],
  );
  const oid = refs.split(/\r?\n/u).map((line) => line.split("\t", 2))
    .find(([candidate]) => candidate === ref)?.[1]?.trim();
  if (!oid) return undefined;
  if (!/^[a-f0-9]{40,64}$/u.test(oid)) throw new Error("local branch has an invalid object id");
  return oid;
}

async function localBranchIdentity(
  context: AgentContext,
  repoPath: string,
  ref: string,
): Promise<{
  oid: string;
  identityToken?: string;
  identityProof: RetainedWorktreeRefIdentityProof;
} | undefined> {
  const oid = await localBranchOid(context, repoPath, ref);
  if (!oid) return undefined;
  let identityToken: string | undefined;
  let identityProof: RetainedWorktreeRefIdentityProof = {
    stage: "capture",
    status: "unavailable",
    reason: "metadata_read_failed",
  };
  try {
    const refFormat = (await command(context, repoPath, ["rev-parse", "--show-ref-format"])).trim();
    // Git versions before ref-storage selection echo the unknown option. Those versions support
    // only loose/packed files, so the reflog-file proof below remains valid. Any recognized or
    // future non-files backend is unsupported until it has an equally strong generation proof.
    if (refFormat !== "files" && refFormat !== "--show-ref-format") {
      identityProof = { stage: "capture", status: "unavailable", reason: "unsupported_ref_storage" };
    } else {
      const { stdout: reflog } = await runWorktreeHistoryGit(context, [
        "reflog", "show", "--max-count=1", "--date=raw",
        "--format=%H%x00%gD%x00%gs",
        ref,
      ], { cwd: repoPath });
      if (!reflog) {
        identityProof = { stage: "capture", status: "unavailable", reason: "reflogs_disabled" };
      } else {
        const commonDir = (await command(
          context,
          repoPath,
          ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )).trim().replace(/[\\/]+$/u, "");
        const reflogPath = context.kind === "wsl"
          ? `${commonDir}/logs/${ref}`
          : join(commonDir, "logs", ...ref.split("/"));
        const fileIdentity = context.kind === "wsl"
          ? (await runContextCommand(
              context,
              "stat",
              ["-c", "%d:%i:%w:%z:%s", "--", reflogPath],
              { cwd: "/", timeoutMs: 8_000 },
            )).stdout.trim()
          : (() => {
              const stat = statSync(reflogPath);
              return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.ctimeMs}:${stat.size}`;
            })();
        if (fileIdentity) {
          identityToken = createHash("sha256").update(reflog).update("\0").update(fileIdentity).digest("hex");
          identityProof = { stage: "capture", status: "proved", reason: "proof_recorded" };
        }
      }
    }
  } catch {
    // Raw Git/stat diagnostics may contain paths or repository data. Persist only the fixed
    // classification and let reclamation retain the OID-only row.
  }
  const confirmedOid = await localBranchOid(context, repoPath, ref);
  if (confirmedOid !== oid) throw new Error("local branch changed while its identity was captured");
  return { oid, ...(identityToken ? { identityToken } : {}), identityProof };
}

async function retainedRefDeliveryProven(
  record: RetainedWorktreeRefRecord,
  context: AgentContext,
  defaultBranch: string,
): Promise<boolean> {
  if (record.verifiedMergedHead === record.expectedOid) return true;
  if (record.patchDelivery && await patchDeliveryContains(record.repoPath, context, record.patchDelivery, record.expectedOid)) return true;
  if (record.containingMergedHead && /^[a-f0-9]{40,64}$/u.test(record.containingMergedHead)) {
    try {
      if (await historyContains(context, record.repoPath, record.containingMergedHead, record.expectedOid)) return true;
    } catch {
      // A head object that is no longer available cannot prove delivery; try the other proofs.
    }
  }
  try {
    if (await historyContains(context, record.repoPath, `${record.branch}@{upstream}`, record.expectedOid)) return true;
  } catch {
    // A missing or unreadable upstream may still be replaced by default-branch containment.
  }
  try {
    const validatedDefault = await validateBranch(context, record.repoPath, defaultBranch);
    const defaultRef = `refs/remotes/origin/${validatedDefault}`;
    return await historyContains(context, record.repoPath, defaultRef, record.expectedOid);
  } catch {
    return false;
  }
}

async function isBranchListedInWorktrees(
  context: AgentContext,
  repoPath: string,
  branch: string,
): Promise<boolean> {
  return parseWorktreePorcelain(
    await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]),
  ).some((entry) => entry.branch === branch);
}

const RESTORE_REFLOG_PREFIX = "wollipog-restore:";

/** Capture a local branch's generation token when it currently points at `expectedOid`. */
export async function captureLocalBranchIdentityToken(
  repoPath: string,
  branch: string,
  expectedOid: string,
  options: WorktreeOptions = {},
): Promise<string | undefined> {
  const context = options.context ?? nativeContext;
  if (!/^[a-f0-9]{40,64}$/u.test(expectedOid)) return undefined;
  try {
    const validatedBranch = await validateBranch(context, repoPath, branch);
    const identity = await localBranchIdentity(context, repoPath, `refs/heads/${validatedBranch}`);
    if (identity?.oid === expectedOid && identity.identityToken) return identity.identityToken;
  } catch {
    // Callers fail closed when a deferred retry cannot prove generation identity.
  }
  return undefined;
}

/** Restore a deleted branch only when it is still absent, never clobbering a concurrent creation. */
const SAFE_REF_TX_CONFIG = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
] as const;

async function restoreBranchRef(
  context: AgentContext,
  repoPath: string,
  ref: string,
  expectedOid: string,
  options: { lockTimeoutMs?: number; reflogMessage?: string } = {},
): Promise<"restored" | "exists" | "failed"> {
  if (!/^[a-f0-9]{40,64}$/u.test(expectedOid)) return "failed";
  const zeroOid = "0".repeat(expectedOid.length);
  const timeoutMs = options.lockTimeoutMs ?? 500;
  try {
    await command(context, repoPath, [
      ...SAFE_REF_TX_CONFIG,
      "-c", `core.filesRefLockTimeout=${timeoutMs}`,
      "-c", `core.packedRefsTimeout=${timeoutMs}`,
      "update-ref",
      ...(options.reflogMessage ? ["-m", options.reflogMessage] : []),
      "--no-deref", ref, expectedOid, zeroOid,
    ]);
    return "restored";
  } catch {
    const existing = await localBranchOid(context, repoPath, ref).catch(() => undefined);
    if (existing) return "exists";
    return "failed";
  }
}

/** Verify that `ref` currently holds `expectedOid` with a single reflog entry written by this
 * runner's own `restoreBranchRef` (`wollipog-restore:<nonce>`), and return its `identityToken`.
 * Distinguishes a proven runner restore (`matched`), an external replacement (`mismatch`), and a
 * transient read failure (`unavailable`). */
async function verifyRestoredBranchIdentity(
  context: AgentContext,
  repoPath: string,
  ref: string,
  expectedOid: string,
  restoreNonce: string,
): Promise<
  | { status: "matched"; identityToken: string }
  | { status: "mismatch"; reason: "ref_oid_changed" | "identity_rotated" }
  | { status: "unavailable" }
> {
  const expectedMessage = `${RESTORE_REFLOG_PREFIX}${restoreNonce}`;
  const readSingleReflog = async (): Promise<
    | { status: "ok"; oid: string; subject: string }
    | { status: "mismatch" }
    | { status: "unavailable" }
  > => {
    try {
      const { stdout } = await runWorktreeHistoryGit(
        context,
        ["reflog", "show", "--max-count=2", "--format=%H%x00%gs", ref],
        { cwd: repoPath },
      );
      const lines = stdout.split(/\r?\n/u).filter(Boolean);
      if (lines.length === 0) {
        // Git exits 0 with empty stdout when the reflog file exists but is unreadable (e.g. EACCES);
        // distinguish an unreadable reflog (transient) from a genuinely empty/missing reflog.
        if (context.kind === "native") {
          const commonGitDir = await resolveNativeCommonGitDir(context, repoPath);
          if (!commonGitDir) return { status: "unavailable" };
          const reflogPath = join(commonGitDir, "logs", ...ref.split("/"));
          try {
            readFileSync(reflogPath, "utf8");
          } catch (error) {
            if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") return { status: "unavailable" };
          }
        }
        return { status: "mismatch" };
      }
      if (lines.length !== 1) return { status: "mismatch" };
      const [oid, subject] = lines[0]!.split("\0", 2);
      if (!oid || subject === undefined) return { status: "mismatch" };
      return { status: "ok", oid, subject };
    } catch {
      return { status: "unavailable" };
    }
  };

  let currentOid: string | undefined;
  try {
    currentOid = await localBranchOid(context, repoPath, ref);
  } catch {
    return { status: "unavailable" };
  }
  if (!currentOid) return { status: "unavailable" };
  if (currentOid !== expectedOid) return { status: "mismatch", reason: "ref_oid_changed" };

  const first = await readSingleReflog();
  if (first.status === "unavailable") return { status: "unavailable" };
  if (first.status === "mismatch" || first.oid !== expectedOid || first.subject !== expectedMessage) {
    return { status: "mismatch", reason: "identity_rotated" };
  }

  let identity: Awaited<ReturnType<typeof localBranchIdentity>>;
  try {
    identity = await localBranchIdentity(context, repoPath, ref);
  } catch {
    return { status: "unavailable" };
  }
  if (!identity) return { status: "unavailable" };
  if (identity.oid !== expectedOid) return { status: "mismatch", reason: "ref_oid_changed" };
  if (!identity.identityToken) return { status: "unavailable" };

  // Re-verify the single reflog entry after capturing file identity so an independent writer
  // replacing the branch at the same OID between the reflog check and stat cannot be adopted.
  const confirmed = await readSingleReflog();
  if (confirmed.status === "unavailable") return { status: "unavailable" };
  if (confirmed.status === "mismatch" || confirmed.oid !== expectedOid || confirmed.subject !== expectedMessage) {
    return { status: "mismatch", reason: "identity_rotated" };
  }
  return { status: "matched", identityToken: identity.identityToken };
}

async function resolveNativeCommonGitDir(context: AgentContext, repoPath: string): Promise<string | null> {
  if (context.kind !== "native") return null;
  const commonDir = (await command(
    context,
    repoPath,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  )).trim().replace(/[\\/]+$/u, "");
  return commonDir || null;
}

/**
 * Two-phase Git `update-ref --no-deref --stdin` deletion for native repositories:
 * 1. Runs Git with `SAFE_REF_TX_CONFIG` (no repository hooks, fsmonitor, or auto-gc) and bounded
 *    ref-lock timeouts, sends `start` + `delete <ref> <expectedOid>` + `prepare`, and waits for
 *    `prepare: ok`. At that point Git holds `<ref>.lock` (and `packed-refs.lock` if packed),
 *    blocking external writers from replacing `<ref>`. If the runner dies before `commit\n` is
 *    written, stdin EOF causes Git to abort automatically without deleting `<ref>`.
 * 2. Invokes `onPrepared(tx)` while `<ref>.lock` is held so generation verification and durable
 *    repair-intent persistence happen under the ref lock. Returning `"abort"`, throwing, or
 *    timing out aborts the transaction cleanly and waits for Git to release its locks.
 * 3. Clears the pre-commit timer, writes `commit\n`, and waits for Git to exit so the surrounding
 *    worktree checkout guard and durable repair intent stay active until the queued commit settles.
 */
async function deleteBranchRefTransaction(
  context: AgentContext,
  repoPath: string,
  ref: string,
  expectedOid: string,
  options: {
    timeoutMs?: number;
    onPrepared?: (tx: { isAborted(): boolean }) => Promise<"commit" | "abort">;
    onTransactionPid?: (pid: number) => void;
  } = {},
): Promise<"committed" | "aborted"> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const lockTimeoutMs = Math.min(timeoutMs, 1_000);
  const spec = contextCommandSpec(
    context,
    "git",
    [
      ...SAFE_REF_TX_CONFIG,
      "-c", `core.filesRefLockTimeout=${lockTimeoutMs}`,
      "-c", `core.packedRefsTimeout=${lockTimeoutMs}`,
      "update-ref",
      "--no-deref",
      "--stdin",
    ],
    { cwd: repoPath },
  );
  const child = spawn(spec.file, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true, argv0: spec.argv0 } : {}),
  });
  if (child.pid !== undefined) options.onTransactionPid?.(child.pid);
  child.stdin.on("error", () => undefined);
  let stdout = "";
  let stderr = "";
  let settled = false;
  let transactionAborted = false;
  let phase: "prepare" | "onPrepared" | "commit" | "abort" = "prepare";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onPreparedLine: (() => void) | undefined;
  let onPreparedTimedOut: (() => void) | undefined;
  let onExitResolve!: (result: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolveExit) => {
    onExitResolve = resolveExit;
  });
  const finishExit = (result: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    onExitResolve(result);
    onPreparedLine?.();
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    if (/^prepare: ok\r?$/mu.test(stdout)) onPreparedLine?.();
  });
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  child.once("error", (error) => finishExit({ code: null, signal: null, error }));
  child.once("exit", (code, signal) => finishExit({ code, signal }));

  const detachUnsettledChild = () => {
    if (settled) return;
    // Never forcibly kill a live Git ref transaction (especially on Windows, where SIGTERM maps
    // to TerminateProcess and skips Git's lock cleanup). For uncommitted phases, `abort\n` + EOF
    // is already queued on stdin so Git cannot commit and removes `<ref>.lock` / `packed-refs.lock`
    // itself once it finishes; unref keeps runner shutdown unblocked.
    child.unref();
    (child.stdin as { unref?: () => void }).unref?.();
    (child.stdout as { unref?: () => void }).unref?.();
    (child.stderr as { unref?: () => void }).unref?.();
  };

  let abortSent = false;
  const sendAbort = () => {
    transactionAborted = true;
    if (settled || abortSent) return;
    abortSent = true;
    try {
      if (!child.stdin.writableEnded && !child.stdin.destroyed) {
        child.stdin.write("abort\n");
        child.stdin.end();
      }
    } catch {
      /* stdin already closed; EOF aborts the uncommitted transaction */
    }
  };

  let timedOut = false;
  const abortAndWait = async (waitMs = 5_000): Promise<void> => {
    phase = "abort";
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    sendAbort();
    if (!settled) {
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exited,
        new Promise<void>((resolveWait) => {
          waitTimer = setTimeout(resolveWait, waitMs);
          waitTimer.unref?.();
        }),
      ]);
      if (waitTimer) clearTimeout(waitTimer);
      if (!settled) detachUnsettledChild();
    }
  };

  timer = setTimeout(() => {
    timedOut = true;
    if (phase === "prepare") {
      sendAbort();
      onPreparedLine?.();
      return;
    }
    if (phase === "onPrepared") {
      sendAbort();
      onPreparedTimedOut?.();
    }
  }, timeoutMs);
  timer.unref?.();

  const tx = { isAborted: () => transactionAborted };

  try {
    child.stdin.write(`start\ndelete ${ref} ${expectedOid}\nprepare\n`);
    await new Promise<void>((resolvePrepared) => {
      if (settled || timedOut || /^prepare: ok\r?$/mu.test(stdout)) {
        resolvePrepared();
        return;
      }
      onPreparedLine = () => {
        onPreparedLine = undefined;
        resolvePrepared();
      };
    });
    if (timedOut) {
      await abortAndWait();
      throw new Error("git update-ref prepare timed out");
    }
    if (settled || !/^prepare: ok\r?$/mu.test(stdout)) {
      const result = await exited;
      throw result.error ?? new Error(stderr.trim() || `git update-ref prepare failed (${result.code ?? result.signal})`);
    }

    if (options.onPrepared) {
      phase = "onPrepared";
      let decision: "commit" | "abort";
      try {
        const preparedPromise = Promise.resolve().then(() => options.onPrepared!(tx));
        // Prevent unhandled rejection if a timed-out callback rejects after Promise.race settles.
        preparedPromise.catch(() => undefined);
        decision = await Promise.race([
          preparedPromise,
          new Promise<never>((_, reject) => {
            if (timedOut) {
              reject(new Error("git update-ref prepared callback timed out"));
              return;
            }
            onPreparedTimedOut = () => reject(new Error("git update-ref prepared callback timed out"));
          }),
        ]);
      } catch (error) {
        await abortAndWait();
        throw error;
      } finally {
        onPreparedTimedOut = undefined;
      }
      if (timedOut) {
        await abortAndWait();
        throw new Error("git update-ref prepared callback timed out");
      }
      if (decision === "abort") {
        await abortAndWait();
        return "aborted";
      }
    }

    if (timedOut) {
      await abortAndWait();
      throw new Error("git update-ref prepare timed out");
    }

    // Once `commit\n` is queued, keep the surrounding worktree checkout guard and durable repair
    // intent active until Git actually exits so a delayed commit can never delete the ref after
    // the runner released its locks (CR-7.1). Hooks and auto-gc are disabled by SAFE_REF_TX_CONFIG.
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    phase = "commit";
    child.stdin.write("commit\n");
    child.stdin.end();
    const result = await exited;
    if (result.error) throw result.error;
    if (result.code !== 0) {
      throw new Error(stderr.trim() || `git update-ref commit failed (${result.code ?? result.signal})`);
    }
    return "committed";
  } finally {
    if (timer) clearTimeout(timer);
    if (!settled) {
      if (phase !== "commit") sendAbort();
      detachUnsettledChild();
    }
  }
}

/** Return true if a ref transaction (such as a crashed runner's still-running `update-ref -d`)
 * currently holds a lock on `ref` or `packed-refs`, without mutating refs, reflogs, or hooks. */
async function isRefTransactionLocked(
  context: AgentContext,
  repoPath: string,
  commonGitDir: string | null,
  ref: string,
  existingOid: string,
): Promise<boolean> {
  if (commonGitDir) {
    if (existsSync(join(commonGitDir, "packed-refs.lock"))) return true;
    if (existsSync(`${join(commonGitDir, ...ref.split("/"))}.lock`)) return true;
  }
  try {
    await runContextCommand(
      context,
      "git",
      [
        "-c", "core.hooksPath=/dev/null",
        "-c", "core.filesRefLockTimeout=0",
        "-c", "core.packedRefsTimeout=0",
        "update-ref", "--no-deref", "--stdin",
      ],
      {
        cwd: repoPath,
        timeoutMs: 10_000,
        stdin: `start\nupdate ${ref} ${existingOid} ${existingOid}\nprepare\nabort\n`,
      },
    );
    return false;
  } catch {
    return true;
  }
}

/** Retry a failed or crash-interrupted post-delete compare-and-create restoration without ever
 * overwriting a branch created by a third writer. Returns `unattached` when no worktree references
 * the branch anymore, and `failed` while an earlier ref transaction still holds a ref lock. */
export async function retryPendingBranchRestore(
  repoPath: string,
  branch: string,
  expectedCommit: string,
  options: WorktreeOptions & { restoreLockTimeoutMs?: number } = {},
): Promise<PendingBranchRestoreResult> {
  const context = options.context ?? nativeContext;
  if (!/^[a-f0-9]{40,64}$/u.test(expectedCommit)) return "failed";
  try {
    if (options.refDeletionLocks) await options.refDeletionLocks.recover();
    const validatedBranch = await validateBranch(context, repoPath, branch);
    const ref = `refs/heads/${validatedBranch}`;
    const commonGitDir = await resolveNativeCommonGitDir(context, repoPath);
    const existing = await localBranchOid(context, repoPath, ref);
    if (existing) {
      if (await isRefTransactionLocked(context, repoPath, commonGitDir, ref, existing)) return "failed";
      return "exists";
    }
    const attached = (commonGitDir ? await isBranchInUseInWorktreeAdminDirs(commonGitDir, validatedBranch) : false) ||
      await isBranchListedInWorktrees(context, repoPath, validatedBranch);
    if (!attached) return "unattached";
    return await restoreBranchRef(context, repoPath, ref, expectedCommit, {
      ...(options.restoreLockTimeoutMs !== undefined ? { lockTimeoutMs: options.restoreLockTimeoutMs } : {}),
    });
  } catch {
    return "failed";
  }
}

/** Reclaim one retained local branch only after re-proving every safety property. The final
 * update-ref is compare-and-delete against the captured object id after a generation check, so an
 * advance or same-OID recreation is retained. On native repositories the final occupancy check and
 * compare-and-delete run under journaled worktree HEAD.lock/index.lock coordination so a concurrent
 * checkout cannot land between scan and deletion. A crash after deletion is idempotent: the next
 * pass observes an already-missing ref. */
export async function reclaimRetainedWorktreeRef(
  record: RetainedWorktreeRefRecord,
  options: WorktreeOptions & {
    beforeDelete?: () => Promise<void>;
    /** Called immediately before `update-ref -d` so callers can persist crash-recoverable repair intent
     * and any newly verified restored identity token atomically before rotating the repair nonce. */
    onBeforeDelete?: (restoreNonce: string, verifiedIdentityToken?: string) => Promise<void> | void;
    /** Test-only seam running inside the native worktree-lock scope, right before `update-ref -d`. */
    beforeLockedDelete?: () => Promise<void>;
    /** Test-only seam running inside `onPrepared` immediately after identity read, before `onBeforeDelete`. */
    afterPreparedRead?: () => Promise<void> | void;
    /** Test-only seam running right before post-delete `restoreBranchRef` after a detected attachment. */
    beforeRestore?: () => Promise<void>;
    /** Test-only seam running immediately after `restoreBranchRef` succeeds, before identity verification. */
    afterRestore?: () => Promise<void>;
    /** Override Git's ref-lock wait timeout during compare-and-create restore (for deterministic tests). */
    restoreLockTimeoutMs?: number;
    /** Override timeout for `update-ref -d` (for deterministic tests of prepare/onPrepared timeouts). */
    deleteTimeoutMs?: number;
    /** Test-only seam observing the native `git update-ref --stdin` transaction child PID. */
    onTransactionPid?: (pid: number) => void;
  } = {},
): Promise<RetainedWorktreeRefReclaimResult> {
  let deleteIntentPersisted: { restoreNonce: string } | undefined;
  const preserveRestorePending = () => (record.restorePending || deleteIntentPersisted
    ? {
        restorePending: true as const,
        ...((deleteIntentPersisted?.restoreNonce ?? record.restoreNonce)
          ? { restoreNonce: deleteIntentPersisted?.restoreNonce ?? record.restoreNonce }
          : {}),
      }
    : {});
  const context = options.context ?? record.context;
  if (JSON.stringify(context) !== JSON.stringify(record.context) ||
      !/^[a-f0-9]{40,64}$/u.test(record.expectedOid)) {
    return { state: "pending", reason: "git_unavailable", ...preserveRestorePending() };
  }
  let branch: string;
  try {
    if (record.restorePending && options.refDeletionLocks) await options.refDeletionLocks.recover();
    branch = await validateBranch(context, record.repoPath, record.branch);
  } catch {
    return { state: "pending", reason: "git_unavailable", ...preserveRestorePending() };
  }
  const ref = `refs/heads/${branch}`;
  let effectiveIdentityToken = record.identityToken;
  let adoptedRestoredToken: string | undefined;
  const attachAdoptedToken = (result: RetainedWorktreeRefReclaimResult): RetainedWorktreeRefReclaimResult => (
    adoptedRestoredToken && result.state === "pending" && !result.restoredIdentityToken
      ? { ...result, restoredIdentityToken: adoptedRestoredToken }
      : result
  );
  try {
    if (record.restorePending) {
      const commonGitDir = await resolveNativeCommonGitDir(context, record.repoPath);
      const existingOid = await localBranchOid(context, record.repoPath, ref);
      if (existingOid) {
        if (await isRefTransactionLocked(context, record.repoPath, commonGitDir, ref, existingOid)) {
          return { state: "pending", reason: "git_unavailable", ...preserveRestorePending() };
        }
        if (existingOid !== record.expectedOid) {
          return {
            state: "retained",
            reason: "ref_changed_or_recreated",
            identityProof: { stage: "reclaim", status: "changed", reason: "ref_oid_changed" },
          };
        }
        const identity = await localBranchIdentity(context, record.repoPath, ref);
        if (identity && record.identityToken && identity.identityToken === record.identityToken) {
          // Runner crashed after persisting repair intent but before `update-ref -d` deleted the
          // original branch generation; continue through normal reclamation.
        } else if (record.restoreNonce) {
          // Verify whether this ref is the runner's own unmodified restoration (e.g. after a
          // transient identity-read failure on the previous attempt).
          const verified = await verifyRestoredBranchIdentity(
            context,
            record.repoPath,
            ref,
            record.expectedOid,
            record.restoreNonce,
          );
          if (verified.status === "unavailable") {
            return { state: "pending", reason: "git_unavailable", restorePending: true, restoreNonce: record.restoreNonce };
          }
          if (verified.status === "mismatch") {
            return {
              state: "retained",
              reason: "ref_changed_or_recreated",
              identityProof: { stage: "reclaim", status: "changed", reason: verified.reason },
            };
          }
          const commonGitDir = await resolveNativeCommonGitDir(context, record.repoPath);
          const attached = (commonGitDir ? await isBranchInUseInWorktreeAdminDirs(commonGitDir, branch) : false) ||
            await isBranchListedInWorktrees(context, record.repoPath, branch);
          if (attached) {
            return {
              state: "pending",
              reason: "checked_out",
              restoredIdentityToken: verified.identityToken,
            };
          }
          effectiveIdentityToken = verified.identityToken;
          adoptedRestoredToken = verified.identityToken;
        } else {
          return {
            state: "retained",
            reason: "ref_changed_or_recreated",
            identityProof: identity?.identityToken
              ? { stage: "reclaim", status: "changed", reason: "identity_rotated" }
              : { ...(identity?.identityProof ?? { stage: "reclaim", status: "unavailable", reason: "metadata_read_failed" }), stage: "reclaim" },
          };
        }
      } else {
        const commonGitDir = await resolveNativeCommonGitDir(context, record.repoPath);
        const attached = (commonGitDir ? await isBranchInUseInWorktreeAdminDirs(commonGitDir, branch) : false) ||
          await isBranchListedInWorktrees(context, record.repoPath, branch);
        if (!attached) return { state: "completed", reason: "already_missing" };
        const restoreNonce = record.restoreNonce ?? randomUUID();
        await options.beforeRestore?.();
        const outcome = await restoreBranchRef(context, record.repoPath, ref, record.expectedOid, {
          ...(options.restoreLockTimeoutMs !== undefined ? { lockTimeoutMs: options.restoreLockTimeoutMs } : {}),
          reflogMessage: `${RESTORE_REFLOG_PREFIX}${restoreNonce}`,
        });
        if (outcome === "restored") {
          await options.afterRestore?.();
          const verified = await verifyRestoredBranchIdentity(
            context,
            record.repoPath,
            ref,
            record.expectedOid,
            restoreNonce,
          );
          if (verified.status === "matched") {
            return {
              state: "pending",
              reason: "checked_out",
              restoredIdentityToken: verified.identityToken,
            };
          }
          if (verified.status === "mismatch") {
            return {
              state: "retained",
              reason: "ref_changed_or_recreated",
              identityProof: { stage: "reclaim", status: "changed", reason: verified.reason },
            };
          }
          return { state: "pending", reason: "git_unavailable", restorePending: true, restoreNonce };
        }
        if (outcome === "exists") {
          const after = await localBranchOid(context, record.repoPath, ref).catch(() => undefined);
          return {
            state: "retained",
            reason: "ref_changed_or_recreated",
            identityProof: {
              stage: "reclaim",
              status: "changed",
              reason: after && after !== record.expectedOid ? "ref_oid_changed" : "identity_rotated",
            },
          };
        }
        return { state: "pending", reason: "git_unavailable", restorePending: true, restoreNonce };
      }
    }

    if (record.reasons.includes("default_branch")) {
      return { state: "retained", reason: "default_branch" };
    }
    if (record.reasons.includes("default_unknown")) {
      return { state: "retained", reason: "default_unproved_at_handoff" };
    }
    const defaultBranch = await readRepositoryDefaultBranch(record.repoPath, { ...options, context });
    if (!defaultBranch) return { state: "pending", reason: "default_unknown" };
    if (defaultBranch === branch) return { state: "retained", reason: "default_branch" };

    if (await isBranchListedInWorktrees(context, record.repoPath, branch)) {
      return { state: "pending", reason: "checked_out" };
    }

    const currentIdentity = await localBranchIdentity(context, record.repoPath, ref);
    if (!currentIdentity) return { state: "completed", reason: "already_missing" };
    if (currentIdentity.oid !== record.expectedOid) {
      return {
        state: "retained",
        reason: "ref_changed_or_recreated",
        identityProof: { stage: "reclaim", status: "changed", reason: "ref_oid_changed" },
      };
    }
    if (!effectiveIdentityToken) {
      return {
        state: "retained",
        reason: "identity_unproved",
        identityProof: record.identityProof ?? {
          stage: "capture", status: "unavailable", reason: "legacy_unclassified",
        },
      };
    }
    if (!currentIdentity.identityToken) {
      return {
        state: "retained",
        reason: "identity_unproved",
        identityProof: { ...currentIdentity.identityProof, stage: "reclaim" },
      };
    }
    if (currentIdentity.identityToken !== effectiveIdentityToken) {
      return {
        state: "retained",
        reason: "ref_changed_or_recreated",
        identityProof: { stage: "reclaim", status: "changed", reason: "identity_rotated" },
      };
    }
    if (!await retainedRefDeliveryProven(record, context, defaultBranch)) {
      return { state: "retained", reason: "delivery_unproved" };
    }

    await options.beforeDelete?.();

    // Re-read the mutable global facts immediately before taking worktree locks so HEAD.lock /
    // index.lock stay held only across the minimal critical section (well under Git's default
    // 100 ms core.filesRefLockTimeout) and already-checked-out branches return without locking.
    const finalDefault = await readRepositoryDefaultBranch(record.repoPath, { ...options, context });
    if (!finalDefault) return attachAdoptedToken({ state: "pending", reason: "default_unknown" });
    if (finalDefault === branch) return { state: "retained", reason: "default_branch" };
    if (await isBranchListedInWorktrees(context, record.repoPath, branch)) {
      return attachAdoptedToken({ state: "pending", reason: "checked_out" });
    }
    const finalIdentity = await localBranchIdentity(context, record.repoPath, ref);
    if (!finalIdentity) return { state: "completed", reason: "already_missing" };
    if (finalIdentity.oid !== record.expectedOid) {
      return {
        state: "retained",
        reason: "ref_changed_or_recreated",
        identityProof: { stage: "reclaim", status: "changed", reason: "ref_oid_changed" },
      };
    }
    if (finalIdentity.identityToken !== effectiveIdentityToken) {
      return {
        state: "retained",
        reason: "ref_changed_or_recreated",
        identityProof: finalIdentity.identityToken
          ? { stage: "reclaim", status: "changed", reason: "identity_rotated" }
          : { ...finalIdentity.identityProof, stage: "reclaim" },
      };
    }

    const executeFinalDelete = async (
      locked?: {
        keeper: { assertActive(): void };
        syncLockedAdminDirs(): Promise<boolean>;
        isBranchInUse(targetBranch: string): Promise<boolean>;
      },
    ): Promise<RetainedWorktreeRefReclaimResult> => {
      locked?.keeper.assertActive();
      if (locked && await locked.isBranchInUse(branch)) {
        return { state: "pending", reason: "checked_out" };
      }
      if (locked) {
        await options.beforeLockedDelete?.();
        if (await locked.syncLockedAdminDirs() && await locked.isBranchInUse(branch)) {
          return { state: "pending", reason: "checked_out" };
        }
        locked.keeper.assertActive();
      }
      const restoreNonce = randomUUID();
      let abortedResult: RetainedWorktreeRefReclaimResult | undefined;
      let deletedByErrorPath = false;
      try {
        if (locked) {
          const txOutcome = await deleteBranchRefTransaction(
            context,
            record.repoPath,
            ref,
            record.expectedOid,
            {
              timeoutMs: options.deleteTimeoutMs,
              onTransactionPid: options.onTransactionPid,
              onPrepared: async (tx) => {
                // Verify generation WHILE Git holds `<ref>.lock` so no concurrent Git writer can
                // delete and recreate `<ref>` at the same OID between check and commit.
                const preparedIdentity = await localBranchIdentity(context, record.repoPath, ref);
                await options.afterPreparedRead?.();
                if (tx.isAborted()) return "abort";
                if (!preparedIdentity) {
                  abortedResult = { state: "completed", reason: "already_missing" };
                  return "abort";
                }
                if (preparedIdentity.oid !== record.expectedOid) {
                  abortedResult = {
                    state: "retained",
                    reason: "ref_changed_or_recreated",
                    identityProof: { stage: "reclaim", status: "changed", reason: "ref_oid_changed" },
                  };
                  return "abort";
                }
                if (preparedIdentity.identityToken !== effectiveIdentityToken) {
                  abortedResult = {
                    state: "retained",
                    reason: "ref_changed_or_recreated",
                    identityProof: preparedIdentity.identityToken
                      ? { stage: "reclaim", status: "changed", reason: "identity_rotated" }
                      : { ...preparedIdentity.identityProof, stage: "reclaim" },
                  };
                  return "abort";
                }
                locked.keeper.assertActive();
                if (tx.isAborted()) return "abort";
                // Persist repair intent only after `prepare: ok` proves `<ref>.lock` is held: a
                // crash before `commit\n` causes Git to abort on stdin EOF without deleting `<ref>`.
                await options.onBeforeDelete?.(restoreNonce, adoptedRestoredToken);
                if (tx.isAborted()) return "abort";
                deleteIntentPersisted = { restoreNonce };
                return "commit";
              },
            },
          );
          if (txOutcome === "aborted" && abortedResult) return abortedResult;
        } else {
          await command(
            context,
            record.repoPath,
            ["update-ref", "--no-deref", "-d", ref, record.expectedOid],
            options.deleteTimeoutMs,
          );
        }
      } catch (error) {
        if (error instanceof WorktreeRefDeletionRefusal) throw error;
        const after = await localBranchOid(context, record.repoPath, ref);
        if (after) {
          if (after !== record.expectedOid) {
            return {
              state: "retained",
              reason: "ref_changed_or_recreated",
              identityProof: { stage: "reclaim", status: "changed", reason: "ref_oid_changed" },
            };
          }
          return { state: "pending", reason: "git_unavailable" };
        }
        // The ref is now absent even though Git returned an error (for example a committed
        // reference-transaction hook timed out). Continue into the native post-delete occupancy
        // check so an attached sibling worktree still gets the branch restored.
        deletedByErrorPath = true;
      }
      if (locked) {
        // Always runs whenever the ref is absent after compare-and-delete, even if Git errored
        // after committing or shutdown cancelled the operation. Uses direct admin-dir reads (same
        // as deleteOwnedWorktreeRefs) to release HEAD.lock/index.lock within milliseconds.
        let usedAfterDelete: boolean | "unavailable";
        try {
          usedAfterDelete = await locked.isBranchInUse(branch);
        } catch {
          usedAfterDelete = "unavailable";
        }
        if (usedAfterDelete !== false) {
          await options.beforeRestore?.();
          const outcome = await restoreBranchRef(context, record.repoPath, ref, record.expectedOid, {
            ...(options.restoreLockTimeoutMs !== undefined ? { lockTimeoutMs: options.restoreLockTimeoutMs } : {}),
            reflogMessage: `${RESTORE_REFLOG_PREFIX}${restoreNonce}`,
          });
          if (outcome === "restored") {
            await options.afterRestore?.();
            // Verify that the reflog carries this runner's exact restore nonce before adopting the
            // new generation token; an external replacement at the same OID is never adopted.
            const verified = await verifyRestoredBranchIdentity(
              context,
              record.repoPath,
              ref,
              record.expectedOid,
              restoreNonce,
            );
            if (verified.status === "matched") {
              return {
                state: "pending",
                reason: usedAfterDelete === true ? "checked_out" : "git_unavailable",
                restoredIdentityToken: verified.identityToken,
              };
            }
            if (verified.status === "mismatch") {
              return {
                state: "retained",
                reason: "ref_changed_or_recreated",
                identityProof: { stage: "reclaim", status: "changed", reason: verified.reason },
              };
            }
            return { state: "pending", reason: "git_unavailable", restorePending: true, restoreNonce };
          }
          if (outcome === "exists") {
            const after = await localBranchOid(context, record.repoPath, ref).catch(() => undefined);
            return {
              state: "retained",
              reason: "ref_changed_or_recreated",
              identityProof: {
                stage: "reclaim",
                status: "changed",
                reason: after && after !== record.expectedOid ? "ref_oid_changed" : "identity_rotated",
              },
            };
          }
          return { state: "pending", reason: "git_unavailable", restorePending: true, restoreNonce };
        }
      }
      if (deletedByErrorPath) return { state: "completed", reason: "already_missing" };
      return {
        state: "completed",
        reason: "deleted",
        identityProof: { stage: "reclaim", status: "proved", reason: "proof_recorded" },
      };
    };

    if (context.kind === "native") {
      const commonGitDir = await resolveNativeCommonGitDir(context, record.repoPath);
      if (!commonGitDir) return attachAdoptedToken({ state: "pending", reason: "git_unavailable", ...preserveRestorePending() });
      return attachAdoptedToken(await withLockedWorktrees(commonGitDir, executeFinalDelete, options.refDeletionLocks, "replay"));
    }
    return attachAdoptedToken(await executeFinalDelete());
  } catch {
    return attachAdoptedToken({ state: "pending", reason: "git_unavailable", ...preserveRestorePending() });
  }
}

/** Inspect the real checkout, never the cached branch in session metadata. No state is changed. */
export async function inspectWorktreeRetirement(
  repoPath: string,
  sessionId: string,
  handle: WorktreeHandle & { id: string; source: "legacy" | "created" },
  options: WorktreeOptions = {},
): Promise<import("@wollipog/protocol").CampaignWorktreeRetirementState> {
  const context = options.context ?? nativeContext;
  const boundary = await requestedWorktreeBoundaryPath(repoPath, sessionId, options, false);
  const legacy = await sessionPath(repoPath, sessionId, options, false);
  const owned = handle.source === "created"
    ? pathWithin(context, handle.path, boundary) && !sameWorktreePath(context, handle.path, boundary)
    : sameWorktreePath(context, handle.path, legacy);
  if (!owned) throw new Error("runner ownership could not be proven");
  const identity = await removalPathIdentity(context, handle.path);
  if (!identity) throw new Error("the worktree path is absent; refresh cleanup instead");
  const linked = await revalidateWorktreeRemovalIdentity(repoPath, handle.path, options, identity);
  if (!linked?.worktree.branch) throw new Error("the checkout identity is unavailable or detached");
  const dirty = await dirtyWorktreeReason(context, handle.path);
  if (dirty) throw new Error(dirty);
  const head = (await command(context, handle.path, ["rev-parse", "--verify", "HEAD"])).trim();
  if (head !== linked.worktree.head || !/^[a-f0-9]{40,64}$/u.test(head)) throw new Error("the worktree changed during inspection");
  return { worktreeId: handle.id, path: handle.path, registeredBranch: handle.branch,
    branch: linked.worktree.branch, headSha: head, clean: true, pathIdentity: `${identity.dev}:${identity.ino}` };
}

/** Remove one inactive runner-owned worktree only after proving it has no uncommitted state and
 * either proving delivery or matching a person's exact confirmation. Removal is non-force.
 * Confirmed retirement keeps all refs; ordinary cleanup reclaims only its proven ref generation. */
export async function discardWorktreeIfSafe(
  repoPath: string,
  sessionId: string,
  handle: WorktreeHandle & { source: "legacy" | "created" },
  options: WorktreeOptions & {
    verifiedMergedHead?: string;
    /** A merged pull request head that may contain a tip without an upstream (#4068). */
    containingMergedHead?: string;
    patchDelivery?: WorktreePatchDeliveryProof;
    ownerConfirmedState?: import("@wollipog/protocol").CampaignWorktreeRetirementState;
    requireDelivered?: boolean;
    beforeRemove?: () => Promise<void>;
    /** Fault-injection boundary after Git removes the worktree but before branch cleanup. */
    afterRemove?: () => Promise<void>;
    retainRefs?: (refs: RetainedWorktreeRefCandidate[]) => Promise<void>;
  } = {},
): Promise<SafeWorktreeDiscardResult> {
  const context = options.context ?? nativeContext;
  const recordedBranch = await validateBranch(context, repoPath, handle.branch);
  const requestedBoundary = await requestedWorktreeBoundaryPath(repoPath, sessionId, options, false);
  const currentLegacyPath = await sessionPath(repoPath, sessionId, options, false);
  const legacyPaths = [currentLegacyPath];
  if (context.kind === "wsl") {
    legacyPaths.push(await sessionPath(repoPath, sessionId, { ...options, legacyWslRoot: true }, false));
  }
  const runnerOwned = handle.source === "created"
    ? pathWithin(context, handle.path, requestedBoundary) && !sameWorktreePath(context, handle.path, requestedBoundary)
    : legacyPaths.some((path) => sameWorktreePath(context, handle.path, path));
  if (!runnerOwned) {
    return { removed: false, reason: "not_runner_owned" };
  }

  try {
    const listed = parseWorktreePorcelain(
      await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]),
    );
    const registered = listed.find((entry) => sameWorktreePath(context, entry.path, handle.path));
    // The runner-owned path remains the ownership boundary after an issue workflow switches its
    // branch. Use the checkout's real branch for safety and deletion, never the stale recorded ref.
    let branch = recordedBranch;
    let branchChanged = false;
    if (registered && registered.branch !== recordedBranch) {
      if (!registered.branch) {
        return { removed: false, reason: "detached_head" };
      }
      branch = await validateBranch(context, repoPath, registered.branch);
      branchChanged = true;
    }
    const branchCheckedOutElsewhere = listed.some((entry) =>
      !sameWorktreePath(context, entry.path, handle.path) && entry.branch === branch);
    const ref = `refs/heads/${branch}`;
    if (!registered) {
      // A missing registration is not proof that the on-disk directory is disposable. Native can
      // distinguish a missing leaf below the already-attested root; WSL transport errors cannot
      // distinguish absence from an unavailable distro, so retain there.
      if (context.kind === "wsl") return { removed: false, reason: "unavailable" };
      try {
        statSync(handle.path);
        return { removed: false, reason: "unavailable" };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          return { removed: false, reason: "unavailable" };
        }
      }
      // Once Git no longer registers the worktree, no current branch identity links an arbitrary
      // local ref to this cleanup occurrence. Treat removal as complete and let any candidate
      // durably captured by the original pass flow through the retained-ref reclaimer. Process
      // retirement and teardown still run: the missing directory does not prove its descendants
      // exited, and their port allocation must not be released while they remain live.
      await options.beforeRemove?.();
      return { removed: true };
    }

    const initialPathIdentity = await removalPathIdentity(context, handle.path);
    if (!initialPathIdentity) return { removed: false, reason: "unavailable" };

    const initialDirty = await dirtyWorktreeReason(context, handle.path);
    if (initialDirty) {
      return { removed: false, reason: "dirty", dirtyPathsReason: initialDirty };
    }
    const head = (await command(context, handle.path, ["rev-parse", "--verify", "HEAD"])).trim();
    if (!/^[a-f0-9]{40,64}$/u.test(head)) return { removed: false, reason: "unavailable" };
    const confirmation = options.ownerConfirmedState;
    if (confirmation && (confirmation.clean !== true || confirmation.path !== handle.path ||
        confirmation.registeredBranch !== recordedBranch || confirmation.branch !== branch || confirmation.headSha !== head ||
        confirmation.pathIdentity !== `${initialPathIdentity.dev}:${initialPathIdentity.ino}`)) {
      return { removed: false, reason: "unavailable" };
    }
    const patchDelivered = !branchChanged && !!options.patchDelivery &&
      await patchDeliveryContains(repoPath, context, options.patchDelivery, head);
    // An accepted proof pins immutable objects and this exact tip. Failure to repeat it means
    // unavailable/corrupt Git evidence, not newly unmatched work; keep cleanup retryable.
    if (!branchChanged && options.patchDelivery?.tipOid === head && !patchDelivered) {
      return { removed: false, reason: "unavailable" };
    }

    // Git permits another worktree to deliberately share this branch via
    // --ignore-other-worktrees. Removing this worktree must not detach that sibling from its ref,
    // whether this checkout still uses the recorded branch or switched to a replacement.
    let preserveCheckedOutRef = branchCheckedOutElsewhere || !!confirmation;
    const checkedOutRefReasons: RetainedWorktreeRefReason[] = branchCheckedOutElsewhere
      ? ["shared_checkout"]
      : [];
    let checkedOutVerifiedMergedHead: string | undefined;
    let checkedOutContainingMergedHead: string | undefined;
    if (confirmation) {
      // The person retires only this clean checkout. Unique committed work remains reachable from
      // its unchanged local branch; confirmation is never counterfeit delivery evidence.
    } else if (branchChanged) {
      // A pushed-but-unmerged replacement is not enough: unlike the recorded branch, its upstream
      // was never part of the ownership record. Require delivery proof or no work beyond default.
      const mergedHead = options.verifiedMergedHead;
      let safeChangedHead = typeof mergedHead === "string" && /^[a-f0-9]{40,64}$/u.test(mergedHead) &&
        mergedHead === head;
      if (safeChangedHead) checkedOutVerifiedMergedHead = mergedHead;
      const defaultBranch = await readRepositoryDefaultBranch(repoPath, options);
      // Removing a runner-owned worktree must not remove the repository's conventional local base
      // ref when an agent temporarily checked it out for inspection. An unknown default cannot
      // prove the checked-out ref is disposable, and another worktree may deliberately share the
      // ref via --ignore-other-worktrees, so retain the ref while still removing this tree.
      if (!defaultBranch) checkedOutRefReasons.push("default_unknown");
      else if (defaultBranch === branch) checkedOutRefReasons.push("default_branch");
      preserveCheckedOutRef ||= !defaultBranch || defaultBranch === branch;
      if (!safeChangedHead) {
        if (defaultBranch) {
          try {
            const defaultRef = `refs/remotes/origin/${await validateBranch(context, repoPath, defaultBranch)}`;
            safeChangedHead = await historyContains(context, repoPath, defaultRef, head);
          } catch {
            // An unreadable default cannot replace exact merged-head proof.
          }
        }
      }
      if (!safeChangedHead) {
        return { removed: false, reason: "branch_changed", checkedOutBranch: branch };
      }
    } else {
      let hasUpstream = true;
      try {
        await command(context, repoPath, ["rev-parse", "--verify", `${branch}@{upstream}`]);
      } catch {
        hasUpstream = false;
      }
      if (hasUpstream) {
        if (!await historyContains(context, repoPath, `${branch}@{upstream}`, head)) {
          return { removed: false, reason: "unpushed" };
        }
      } else {
        const mergedHead = options.verifiedMergedHead;
        const validMergedHead = typeof mergedHead === "string" && /^[a-f0-9]{40,64}$/u.test(mergedHead);
        let safeUntrackedHead = validMergedHead && mergedHead === head;
        if (safeUntrackedHead) checkedOutVerifiedMergedHead = mergedHead;
        let defaultBranch: string | undefined;
        if (!safeUntrackedHead) {
          defaultBranch = await readRepositoryDefaultBranch(repoPath, options);
        }
        if (defaultBranch) {
          try {
            const defaultRef = `refs/remotes/origin/${await validateBranch(context, repoPath, defaultBranch)}`;
            safeUntrackedHead = await historyContains(context, repoPath, defaultRef, head);
          } catch {
            // Missing or unreadable default-branch state cannot replace upstream or merge proof.
          }
        }
        const containingHead = options.containingMergedHead;
        if (!safeUntrackedHead && typeof containingHead === "string" && /^[a-f0-9]{40,64}$/u.test(containingHead)) {
          // Every commit of this exact head must be in the merged pull request's history (#4068).
          try {
            if (await historyContains(context, repoPath, containingHead, head)) {
              safeUntrackedHead = true;
              checkedOutContainingMergedHead = containingHead;
            }
          } catch {
            // An unavailable head object cannot prove containment.
          }
        }
        if (!safeUntrackedHead && patchDelivered) safeUntrackedHead = true;
        if (!safeUntrackedHead) {
          return { removed: false, reason: validMergedHead ? "unpushed" : "no_upstream" };
        }
        // A legacy runner-owned record should not normally name the default branch, but if it does,
        // removal may retire the worktree while the repository's conventional local base ref stays.
        if (defaultBranch === branch) {
          preserveCheckedOutRef = true;
          checkedOutRefReasons.push("default_branch");
        }
      }
    }

    if (!confirmation && options.requireDelivered && options.verifiedMergedHead !== head && !checkedOutContainingMergedHead &&
        !patchDelivered) {
      const defaultBranch = await readRepositoryDefaultBranch(repoPath, options);
      let delivered = false;
      if (defaultBranch) {
        try {
          const defaultRef = `refs/remotes/origin/${await validateBranch(context, repoPath, defaultBranch)}`;
          delivered = await historyContains(context, repoPath, defaultRef, head);
        } catch {
          // An unavailable default branch cannot prove delivery.
        }
      }
      if (!delivered) return { removed: false, reason: "not_delivered" };
    }

    const retainedRefs: RetainedWorktreeRefCandidate[] = [];
    if (branchChanged && !confirmation) {
      const recordedRef = `refs/heads/${recordedBranch}`;
      const recordedIdentity = await localBranchIdentity(context, repoPath, recordedRef);
      if (recordedIdentity) {
        retainedRefs.push({
          branch: recordedBranch,
          expectedOid: recordedIdentity.oid,
          ...(recordedIdentity.identityToken ? { identityToken: recordedIdentity.identityToken } : {}),
          identityProof: recordedIdentity.identityProof,
          reasons: ["recorded_branch"],
        });
      }
    }
    const checkedOutIdentity = await localBranchIdentity(context, repoPath, ref);
    if (!checkedOutIdentity || checkedOutIdentity.oid !== head) {
      return { removed: false, reason: "unavailable" };
    }
    const checkedOutCandidate: RetainedWorktreeRefCandidate = {
      branch,
      expectedOid: head,
      ...(checkedOutIdentity.identityToken ? { identityToken: checkedOutIdentity.identityToken } : {}),
      identityProof: checkedOutIdentity.identityProof,
      reasons: preserveCheckedOutRef ? checkedOutRefReasons : ["deletion_intent"],
      ...(checkedOutVerifiedMergedHead ? { verifiedMergedHead: checkedOutVerifiedMergedHead } : {}),
      ...(checkedOutContainingMergedHead ? { containingMergedHead: checkedOutContainingMergedHead } : {}),
      ...(patchDelivered ? { patchDelivery: options.patchDelivery } : {}),
    };
    if (!confirmation) retainedRefs.push(checkedOutCandidate);
    if (retainedRefs.length) await options.retainRefs?.(retainedRefs);

    // Hooks/process retirement are intentionally after the first complete safety proof and before
    // the final race-closing status/head checks. A failure here retains the worktree.
    await options.beforeRemove?.();

    // Close the widest observable race before the non-force removal. Git independently rejects
    // a dirty tree, and update-ref below rejects a branch that advanced after this comparison.
    const finalDirty = await dirtyWorktreeReason(context, handle.path);
    if (finalDirty) {
      return { removed: false, reason: "dirty", dirtyPathsReason: finalDirty };
    }
    const finalHead = (await command(context, handle.path, ["rev-parse", "--verify", "HEAD"])).trim();
    if (finalHead !== head) return { removed: false, reason: "unpushed" };
    // Process retirement and teardown can await arbitrary provider-owned work. Re-prove the exact
    // repository and directory identity after those awaits and make this the final probe before
    // asking Git to remove anything at the persisted path.
    const removalIdentity = await revalidateWorktreeRemovalIdentity(
      repoPath,
      handle.path,
      options,
      initialPathIdentity,
    );
    if (!removalIdentity) return { removed: false, reason: "unavailable" };
    const removalBranch = removalIdentity.worktree.branch;
    if (!removalBranch) return { removed: false, reason: "unavailable" };
    if (removalBranch !== branch) {
      return {
        removed: false,
        reason: "branch_changed",
        checkedOutBranch: removalBranch,
      };
    }
    if (removalIdentity.worktree.head !== finalHead) {
      return { removed: false, reason: "unpushed" };
    }
    await runWorktreeHistoryGit(context, ["worktree", "remove", handle.path], { cwd: repoPath, timeoutMs: 120_000 });
    await options.afterRemove?.();
    // Production supplies retainRefs, so branch cleanup is replayed only after the caller durably
    // records successful worktree removal and arms this cleanup generation. Keep the standalone
    // helper synchronous for callers without a journal, but use the same fail-closed reclaimer
    // rather than the old OID-only update-ref. A preserved ref is deliberately left alone.
    if (!options.retainRefs && !preserveCheckedOutRef) {
      await reclaimRetainedWorktreeRef({
        sessionId,
        repoPath,
        context,
        branch: checkedOutCandidate.branch,
        expectedOid: checkedOutCandidate.expectedOid,
        ...(checkedOutCandidate.identityToken ? { identityToken: checkedOutCandidate.identityToken } : {}),
        identityProof: checkedOutCandidate.identityProof,
        reasons: checkedOutCandidate.reasons,
        ...(checkedOutCandidate.verifiedMergedHead
          ? { verifiedMergedHead: checkedOutCandidate.verifiedMergedHead }
          : {}),
        ...(checkedOutCandidate.containingMergedHead
          ? { containingMergedHead: checkedOutCandidate.containingMergedHead }
          : {}),
        ...(checkedOutCandidate.patchDelivery ? { patchDelivery: checkedOutCandidate.patchDelivery } : {}),
        state: "pending",
        armedAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }, { context, refDeletionLocks: options.refDeletionLocks });
    }
    await pruneOwnRegistration(context, repoPath, handle.path);
    return { removed: true };
  } catch {
    return { removed: false, reason: "unavailable" };
  }
}

/** An external operation has removed either the directory or its Git registration. This is
 * inventory evidence only: callers must preserve all files, refs and administrative records.
 * Symlinks, inaccessible parents/repositories and non-native contexts fail closed. */
export async function worktreeExternalRemovalState(
  repoPath: string, path: string, options: WorktreeOptions = {},
): Promise<"missing" | "unregistered" | null> {
  const context = options.context ?? nativeContext;
  if (context.kind !== "native") return null;
  try {
    const directoryState = (): "missing" | "directory" | null => {
      if (!statSync(dirname(path)).isDirectory()) return null;
      try {
        return lstatSync(path).isDirectory() ? "directory" : null;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
      }
    };
    const before = directoryState();
    if (!before) return null;
    const listed = parseWorktreePorcelain(
      await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]),
    );
    if (directoryState() !== before) return null;
    if (before === "missing") return "missing";
    return listed.some(entry => sameWorktreePath(context, entry.path, path)) ? null : "unregistered";
  } catch {
    return null;
  }
}

/** Read-only inventory proof. Missing registration alone does not prove files are absent.
 * Dangling symlinks, unavailable parents/repositories and remote contexts retain the record. */
export async function worktreeIsAbsent(
  repoPath: string, path: string, options: WorktreeOptions = {},
): Promise<boolean> {
  const context = options.context ?? nativeContext;
  if (context.kind !== "native") return false;
  try {
    const absent = () => {
      if (!statSync(dirname(path)).isDirectory()) return false;
      try {
        lstatSync(path);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
    };
    // Most inventory paths are present; do not spawn Git for those on every periodic pass.
    if (!absent()) return false;
    const listed = parseWorktreePorcelain(
      await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]),
    );
    if (listed.some((entry) => sameWorktreePath(context, entry.path, path))) return false;
    return absent();
  } catch {
    return false;
  }
}

/** Remove a worktree this runner just checked out on an existing branch, keeping the branch. Git
 * refuses (and the worktree stays) if anything in it changed, unless `force` says those changes are
 * the runner's own: a setup that ran there before the worktree was given back (#4209). Either way
 * the path is first proved again to be the worktree its repository registered there, as
 * `removeWorktree` proves it: Git removes a worktree it cannot answer from inside, a configuration
 * that no longer parses say, and that may be anyone's. A release may be replaying a reservation
 * whose checkout never happened, so an absent path only needs its own registration dropped. */
export async function releaseRecoveredWorktree(
  repoPath: string,
  path: string,
  options: WorktreeOptions = {},
  { force = false }: { force?: boolean } = {},
): Promise<void> {
  const context = options.context ?? nativeContext;
  let identity: WorktreeRemovalIdentity | null;
  try {
    identity = await revalidateWorktreeRemovalIdentity(repoPath, path, options);
  } catch (error) {
    throw new Error(`worktree cleanup identity could not be revalidated: ${(error as Error).message}`);
  }
  if (!identity) {
    await pruneOwnRegistration(context, repoPath, path);
    return;
  }
  await runWorktreeHistoryGit(context,
    ["worktree", "remove", ...(force ? ["--force"] : []), safeGitArgument(path, "worktree path")],
    { cwd: repoPath, timeoutMs: 120_000 });
}

/** Remove the linked worktree, its branch, and stale administrative records. */
export async function removeWorktree(repoPath: string, handle: WorktreeHandle, options: WorktreeOptions = {}): Promise<void> {
  const context = options.context ?? nativeContext;
  const failures: string[] = [];
  let repositoryUnavailable = false;
  let removalConfirmed = false;
  let removalIdentity: WorktreeRemovalIdentity | null;
  try {
    removalIdentity = await revalidateWorktreeRemovalIdentity(repoPath, handle.path, options);
  } catch (error) {
    throw new Error(`worktree cleanup identity could not be revalidated: ${(error as Error).message}`);
  }
  if (removalIdentity) {
    try {
      await command(context, repoPath, ["worktree", "remove", "--force", handle.path], 120_000);
      removalConfirmed = true;
    } catch (error) {
      repositoryUnavailable = nativeRepositoryPathIsUnavailable(context, repoPath) ||
        isMissingGitRepositoryError(error);
      if (repositoryUnavailable) {
        failures.push(`remove: ${(error as Error).message}`);
      } else {
        // Git can fail after removing either the directory or its registration. Accept only a
        // genuinely absent path; a present unregistered path has lost the identity just proved and
        // must be retained for a later retry or operator inspection.
        await pruneOwnRegistration(context, repoPath, handle.path).catch(() => {});
        try {
          const listed = parseWorktreePorcelain(
            await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]),
          );
          const stillRegistered = listed.some((entry) => sameWorktreePath(context, entry.path, handle.path));
          const currentPath = context.kind === "native" ? nativeRemovalPathIdentity(handle.path) : undefined;
          if (!stillRegistered && currentPath === null) removalConfirmed = true;
          else failures.push(`remove: ${(error as Error).message}`);
        } catch (verifyError) {
          failures.push(`remove verification: ${(verifyError as Error).message}`);
        }
      }
    }
  } else {
    // An already-absent native path needs only administrative convergence. Never call `worktree
    // remove` with a missing pathname: another process could recreate it between this proof and
    // Git's recursive removal.
    try {
      await pruneOwnRegistration(context, repoPath, handle.path);
      const listed = parseWorktreePorcelain(
        await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]),
      );
      if (listed.some((entry) => sameWorktreePath(context, entry.path, handle.path))) {
        failures.push("remove: absent worktree path remains registered");
      } else {
        removalConfirmed = true;
      }
    } catch (error) {
      repositoryUnavailable = nativeRepositoryPathIsUnavailable(context, repoPath) ||
        isMissingGitRepositoryError(error);
      if (!repositoryUnavailable) failures.push(`remove verification: ${(error as Error).message}`);
      else removalConfirmed = true;
    }
  }
  if (removalConfirmed && !repositoryUnavailable) {
    if (!handle.branchPreexisted) {
      try { await command(context, repoPath, ["branch", "-D", handle.branch]); }
      catch { /* branch may already be absent */ }
    }
    try { await pruneOwnRegistration(context, repoPath, handle.path); }
    catch (error) { failures.push(`prune: ${(error as Error).message}`); }
  }
  if (failures.length) throw new Error(`worktree cleanup incomplete (${failures.join("; ")})`);
}

const ROLLBACK_PROOF_REF_PREFIX = "refs/worktree/wollipog-rollback";

/** Tie a creation rollback to the exact worktree it made (#4209), in that worktree's own Git admin
 * directory: a per-worktree ref exists only there, and goes with the registration. A worktree made
 * later on the same path is a new registration without it, whatever its branch or inode. */
export async function stampWorktreeRollbackProof(path: string, proof: string, options: WorktreeOptions = {}): Promise<void> {
  await command(options.context ?? nativeContext, path, ["update-ref", `${ROLLBACK_PROOF_REF_PREFIX}/${proof}`, "HEAD"]);
}

/** Best effort: a proof left behind names a rollback that no longer exists, so it proves nothing. */
export async function clearWorktreeRollbackProof(path: string, proof: string, options: WorktreeOptions = {}): Promise<void> {
  await command(options.context ?? nativeContext, path, ["update-ref", "-d", `${ROLLBACK_PROOF_REF_PREFIX}/${proof}`]);
}

/** What a creation rollback finds at its path:
 * - `proved`: the worktree it made;
 * - `absent`: nothing;
 * - `unpopulated`: no proof, but the branch it reserved registered here with no file at all, which
 *   is what an attempt leaves when it stops before its proof. There is nothing in it to lose;
 * - `mismatch`: something it did not make, on the repository's own word. Never removed;
 * - `unregistered`: a directory the repository does not list as a worktree at all. Never removed
 *   either, and the next attempt at that path refuses it, saying what to do, until it is gone;
 * - `unavailable`: nothing can be concluded yet. */
export type WorktreeRollbackProofState = "proved" | "absent" | "unpopulated" | "mismatch" | "unregistered" | "unavailable";

export async function worktreeRollbackProofState(
  repoPath: string,
  path: string,
  proof: string | undefined,
  options: WorktreeOptions = {},
  reservedBranch?: string,
): Promise<WorktreeRollbackProofState> {
  const context = options.context ?? nativeContext;
  try {
    if (await removalPathIdentity(context, path) === null) return "absent";
  } catch {
    return "unavailable";
  }
  if (nativeRepositoryPathIsUnavailable(context, repoPath)) return "unavailable";
  // A read that fails is no answer, and neither is one through a refs directory Git could not read:
  // Git then reports no ref, and succeeds. Either way the proof may well be there.
  let proofUnread = false;
  if (proof) {
    const ref = `${ROLLBACK_PROOF_REF_PREFIX}/${proof}`;
    const found = await command(context, path, ["for-each-ref", "--format=%(refname)", ref]).then((value) => value, () => {
      proofUnread = true;
      return "";
    });
    if (found.trim() === ref) return "proved";
  }
  // No proof here. That alone means little: a refusal may be a passing failure in a worktree setup
  // ran in, and with its `.git` gone a directory inside another repository answers for that one,
  // with nothing. The repository has to say what this path is before a rollback can end on it.
  try {
    const entry = parseWorktreePorcelain(await command(context, repoPath, ["worktree", "list", "--porcelain", "-z"]))
      .find((item) => sameWorktreePath(context, item.path, path));
    if (!entry) return "unregistered";
    const toplevel = (await command(context, path, ["rev-parse", "--path-format=absolute", "--show-toplevel"])).trim();
    if (!sameWorktreePath(context, toplevel, path)) return "unavailable";
    if (proof && (proofUnread || !await worktreeRefsReadable(context, path))) return "unavailable";
    if (!proof && reservedBranch && entry.branch === reservedBranch && await worktreeHoldsNoFiles(path, options)) return "unpopulated";
    return "mismatch";
  } catch {
    return "unavailable";
  }
}

/** Whether every directory under a worktree's own refs can be read, so that Git saying it holds no ref
 * means it holds none. A refs directory that is missing altogether is readable: it holds none. */
async function worktreeRefsReadable(context: AgentContext, path: string): Promise<boolean> {
  const gitDir = (await command(context, path, ["rev-parse", "--absolute-git-dir"])).trim();
  if (context.kind === "wsl") {
    return runContextCommand(context, "sh", ["-c", 'test ! -e "$1/refs" || find "$1/refs" >/dev/null', "sh", gitDir],
      { cwd: "/", timeoutMs: 8_000 }).then(() => true, () => false);
  }
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(directory, entry.name));
    }
  };
  try {
    walk(join(gitDir, "refs"));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(join(gitDir, "refs"));
  }
}

/** Whether a worktree holds no file at all, tracked, untracked or ignored, which is what a checkout
 * that never began leaves. */
export async function worktreeHoldsNoFiles(path: string, options: WorktreeOptions = {}): Promise<boolean> {
  const context = options.context ?? nativeContext;
  return (await command(context, path, ["ls-files", "--cached", "--others"])).trim() === "";
}

/** Whether a commit with files in it has an index that was never written: a checkout that never
 * finished. Such a tree is partial, and looks like every file being deleted. */
export async function worktreeCheckoutNeverFinished(path: string, options: WorktreeOptions = {}): Promise<boolean> {
  const context = options.context ?? nativeContext;
  return (await command(context, path, ["ls-files", "--cached"])).trim() === "" &&
    (await command(context, path, ["ls-tree", "--name-only", "HEAD"])).trim() !== "";
}

/** For a context with no Node of its own. Each `find` exits non-zero if it cannot read a directory or
 * a file, so nothing is ever left out of the listing unnoticed. Exported for tests. */
export const ADMIN_DIGEST_LISTING = 'cd "$1" && find . -type f -exec sha256sum -- {} + && find . ! -type f ! -type d -printf "other %p\\n"';

/** Exported for tests. */
export function digestAdminListing(listing: string): string {
  const lines = listing.split("\n").filter(Boolean).sort();
  if (lines.some((line) => line.startsWith("other "))) throw new Error("the admin directory holds something that cannot be read as a file");
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

const ADMIN_DIGEST_HASH_CONCURRENCY = 8;

async function hashFileStreaming(full: string): Promise<string> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(full, flags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error("the admin directory holds something that cannot be read as a file");
    }
    const fileHash = createHash("sha256");
    await new Promise<void>((resolveHash, rejectHash) => {
      const stream = handle.createReadStream({ highWaterMark: 64 * 1024, autoClose: false });
      stream.on("data", (chunk) => {
        fileHash.update(chunk);
      });
      stream.on("end", () => resolveHash());
      stream.on("error", (error) => rejectHash(error));
    });
    return fileHash.digest("hex");
  } finally {
    await handle.close().catch(() => {});
  }
}

/** A digest of everything in a worktree's own Git admin directory: each file's path and its own hash,
 * so one file's bytes cannot stand in for another's name. Throws if any of it cannot be read, or is
 * anything but a file or directory, like a link. Git puts none there, and describing one exactly is
 * more rule than it is worth: part of a directory proves nothing about the whole, so that worktree is
 * kept. Uses asynchronous directory traversal and streaming SHA-256 so large `.git/index` files do
 * not stall the Node event loop. */
async function adminDirectoryDigest(context: AgentContext, gitDir: string): Promise<string> {
  if (context.kind === "wsl") {
    return digestAdminListing((await runContextCommand(context, "sh", ["-c", ADMIN_DIGEST_LISTING, "sh", gitDir], { cwd: "/", timeoutMs: 30_000 })).stdout);
  }
  const files: Array<{ relative: string; full: string }> = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    const entries = (await readdir(directory, { withFileTypes: true }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const relative = `${prefix}${entry.name}`;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full, `${relative}/`);
      } else if (entry.isFile()) {
        files.push({ relative, full });
      } else if (!entry.isSymbolicLink() && !entry.isFIFO() && !entry.isSocket() &&
          !entry.isCharacterDevice() && !entry.isBlockDevice()) {
        // Filesystems returning DT_UNKNOWN need lstat to distinguish regular files/dirs from links.
        const st = await lstat(full);
        if (st.isDirectory()) await walk(full, `${relative}/`);
        else if (st.isFile()) files.push({ relative, full });
        else throw new Error("the admin directory holds something that cannot be read as a file");
      } else {
        throw new Error("the admin directory holds something that cannot be read as a file");
      }
    }
  };
  await walk(gitDir, "");

  const digests = new Array<string>(files.length);
  let nextIndex = 0;
  let firstError: unknown;
  let failed = false;
  const workerCount = Math.min(ADMIN_DIGEST_HASH_CONCURRENCY, files.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!failed) {
      const index = nextIndex++;
      if (index >= files.length) return;
      try {
        digests[index] = await hashFileStreaming(files[index]!.full);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  }));
  if (failed) throw firstError;

  const hash = createHash("sha256");
  for (let i = 0; i < files.length; i++) {
    hash.update(`${files[i]!.relative}\0${digests[i]!}\0`);
  }
  return hash.digest("hex");
}

function parseRevParseGitDirAndHead(raw: string): { gitDir: string; head: string } {
  const lines = raw.replace(/\r?\n$/u, "").split(/\r?\n/u);
  if (lines.length < 2) throw new Error("git rev-parse did not return gitDir and HEAD");
  const head = lines.pop()!.trim();
  const gitDir = lines.join("\n").trim();
  if (!gitDir || !/^[a-f0-9]{40,64}$/u.test(head)) {
    throw new Error("git rev-parse returned invalid rollback snapshot coordinates");
  }
  return { gitDir, head };
}

export interface RollbackSnapshotDetails {
  snapshot: string;
  head: string;
  tree: string;
  gitDir: string;
}

export interface ExpectedWorktreeCheckout {
  gitDir: string;
  head: string;
  branch: string;
  rollbackProof?: string;
}

/** Read a regular UTF-8 file without blocking on FIFOs or following symlinks (including on
 * Windows, where `O_NOFOLLOW` is unavailable). Returns `null` on ENOENT, and throws on symlinks,
 * FIFOs, directories, concurrent path swaps, or unreadable entries. */
async function readRegularTextFile(filePath: string): Promise<string | null> {
  let linkStat: Awaited<ReturnType<typeof lstat>>;
  try {
    linkStat = await lstat(filePath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!linkStat.isFile()) {
    throw new Error(`${filePath} cannot be read as a regular file`);
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile() || st.dev !== linkStat.dev || st.ino !== linkStat.ino) {
      throw new Error(`${filePath} cannot be read as a regular file`);
    }
    // Re-check the path with `lstat` while the handle stays open so a platform without `O_NOFOLLOW`
    // (Windows) rejects a rename-and-symlink swap targeting the same inode between `lstat` and `open`.
    const postLinkStat = await lstat(filePath, { bigint: true });
    if (!postLinkStat.isFile() || postLinkStat.dev !== st.dev || postLinkStat.ino !== st.ino) {
      throw new Error(`${filePath} cannot be read as a regular file`);
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close().catch(() => {});
  }
}

async function verifyWorktreeCheckoutWithGit(
  context: AgentContext,
  path: string,
  expected: ExpectedWorktreeCheckout,
  expectedBranchRef: string,
  proofRef: string | undefined,
): Promise<void> {
  // Always settle all read-only probes before returning or throwing so a failing probe never
  // leaves a sibling subprocess running into activation rollback. Use exact `for-each-ref` for the
  // per-worktree proof ref so `rev-parse` ref-name expansion can never match a shared tag/branch.
  const [symbolicResult, headResult, proofResult] = await Promise.allSettled([
    command(context, path, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--symbolic-full-name", "HEAD"]),
    command(context, path, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]),
    proofRef
      ? command(context, path, ["for-each-ref", "--format=%(refname)", proofRef])
      : Promise.resolve(""),
  ]);
  if (symbolicResult.status === "rejected") throw symbolicResult.reason;
  if (headResult.status === "rejected") throw headResult.reason;
  if (proofResult.status === "rejected") throw proofResult.reason;
  const symbolicLines = symbolicResult.value.replace(/\r?\n$/u, "").split(/\r?\n/u);
  const toplevel = symbolicLines[0]?.trim() ?? "";
  const actualGitDir = symbolicLines[1]?.trim() ?? "";
  const headRef = symbolicLines[2]?.trim() ?? "";
  const headOid = headResult.value.trim();
  const proofFound = proofRef
    ? proofResult.value.split(/\r?\n/u).some((line) => line.trim() === proofRef)
    : true;
  if (!toplevel || !sameWorktreePath(context, toplevel, path) ||
      !actualGitDir || !sameWorktreePath(context, actualGitDir, expected.gitDir) ||
      headRef !== expectedBranchRef || headOid !== expected.head ||
      !proofFound) {
    throw new Error(`worktree checkout at ${path} changed before activation`);
  }
}

/** Verify that the exact linked worktree checkout and Git admin registration that produced a
 * pre-captured tree OID are still intact at `path` before activation commits it. Avoids spawning a
 * git subprocess on native hosts with the standard files ref backend, while falling back to Git
 * verification for reftable, packed refs, and Direct WSL. */
export async function verifyWorktreeCheckoutPresent(
  path: string,
  expected: ExpectedWorktreeCheckout,
  options: WorktreeOptions = {},
): Promise<void> {
  const context = options.context ?? nativeContext;
  const expectedBranchRef = `refs/heads/${expected.branch}`;
  const proofRef = expected.rollbackProof ? `${ROLLBACK_PROOF_REF_PREFIX}/${expected.rollbackProof}` : undefined;
  if (context.kind === "wsl") {
    await verifyWorktreeCheckoutWithGit(context, path, expected, expectedBranchRef, proofRef);
    return;
  }
  const markerPath = join(path, ".git");
  const markerContent = await readRegularTextFile(markerPath);
  if (markerContent === null) {
    throw new Error(`worktree checkout at ${path} is missing its linked Git marker`);
  }
  const match = /^gitdir:\s*(.+)\s*$/mu.exec(markerContent);
  if (!match) {
    throw new Error(`worktree checkout at ${path} has an unrecognized Git marker`);
  }
  const gitDir = resolve(path, match[1]!);
  if (!sameWorktreePath(context, gitDir, expected.gitDir)) {
    throw new Error(`worktree checkout at ${path} was replaced before activation`);
  }
  const backPointerRaw = await readRegularTextFile(join(gitDir, "gitdir"));
  const backPointer = backPointerRaw?.replace(/\r?\n$/u, "") ?? "";
  if (!backPointer || !sameWorktreePath(context, resolve(gitDir, backPointer), markerPath)) {
    throw new Error(`worktree admin directory for ${path} no longer points back to this checkout`);
  }
  const headRaw = await readRegularTextFile(join(gitDir, "HEAD"));
  if (headRaw === null) {
    throw new Error(`worktree admin directory for ${path} is missing HEAD`);
  }
  const headContents = headRaw.trim();
  // Git's reftable backend writes a placeholder HEAD file (`ref: refs/heads/.invalid`) and stores
  // the real symbolic HEAD and refs in binary tables; verify through Git directly in that case.
  if (headContents === "ref: refs/heads/.invalid") {
    await verifyWorktreeCheckoutWithGit(context, path, expected, expectedBranchRef, proofRef);
    return;
  }
  if (headContents !== `ref: ${expectedBranchRef}`) {
    throw new Error(`worktree checkout at ${path} moved off branch ${expected.branch} before activation`);
  }
  // Verify the branch tip still equals `expected.head` via the loose ref file on the files backend.
  // Only absent loose files (`ENOENT`, e.g., packed into `packed-refs`) fall back to Git: any
  // non-regular file (FIFO/symlink) throws immediately from `readRegularTextFile`, and any
  // non-OID loose ref (such as a symbolic branch alias, which `git rev-parse --symbolic-full-name
  // HEAD` also rejects and which could target a FIFO) is rejected directly.
  const commonDirRaw = (await readRegularTextFile(join(gitDir, "commondir")))?.trim() ?? "";
  if (!commonDirRaw) {
    await verifyWorktreeCheckoutWithGit(context, path, expected, expectedBranchRef, proofRef);
    return;
  }
  const commonDir = resolve(gitDir, commonDirRaw);
  const looseBranchRaw = await readRegularTextFile(join(commonDir, ...expectedBranchRef.split("/")));
  if (looseBranchRaw === null) {
    await verifyWorktreeCheckoutWithGit(context, path, expected, expectedBranchRef, proofRef);
    return;
  }
  const looseBranchOid = looseBranchRaw.trim();
  if (!/^[a-f0-9]{40,64}$/u.test(looseBranchOid)) {
    throw new Error(`worktree checkout at ${path} changed branch ${expected.branch} to a non-direct ref before activation`);
  }
  if (looseBranchOid !== expected.head) {
    throw new Error(`worktree checkout at ${path} moved HEAD before activation`);
  }
  if (proofRef) {
    const looseProofRaw = await readRegularTextFile(join(gitDir, ...proofRef.split("/")));
    if (looseProofRaw === null) {
      await verifyWorktreeCheckoutWithGit(context, path, expected, expectedBranchRef, proofRef);
      return;
    }
    if (!/^[a-f0-9]{40,64}$/u.test(looseProofRaw.trim())) {
      throw new Error(`worktree checkout at ${path} has an invalid rollback proof ref before activation`);
    }
  }
}

async function resolveNativeGitDirFast(path: string): Promise<string | null> {
  const dotGit = join(path, ".git");
  try {
    const st = await lstat(dotGit);
    if (st.isDirectory()) return dotGit;
    if (!st.isFile()) return null;
    const content = await readRegularTextFile(dotGit);
    const match = content ? /^gitdir:\s*(.+)\s*$/mu.exec(content) : null;
    return match ? resolve(path, match[1]!) : null;
  } catch {
    return null;
  }
}

/** Re-read the command's own checkout each time: neither a configured repository path nor a
 * previous command's directory is an identity for a checkout whose Git marker was replaced.
 * Use the existing native filesystem resolver so coordination adds no Git subprocesses. */
export async function resolveNativeCommonGitDirFast(path: string): Promise<string | null> {
  let directory = resolve(path);
  let gitDir: string | null;
  for (;;) {
    gitDir = await resolveNativeGitDirFast(directory);
    if (gitDir) break;
    try {
      // An unreadable/unsupported marker belongs to this repository. Do not accidentally
      // coordinate its Git against a parent repository instead; preserve the Git fallback.
      await lstat(join(directory, ".git"));
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    // Bare repositories have no .git marker and must not inherit a parent's identity either.
    if (await lstat(join(directory, "HEAD")).then(() => true, () => false) &&
        await lstat(join(directory, "objects")).then(() => true, () => false)) return null;
    const parent = resolve(directory, "..");
    if (parent === directory) return null;
    directory = parent;
  }
  if (!gitDir) return null;
  try {
    const common = await readRegularTextFile(join(gitDir, "commondir"));
    if (common === null) return gitDir;
    return common.trim() ? resolve(gitDir, common.trim()) : null;
  } catch {
    return null;
  }
}

function parseStatusV2Result(stdout: string): { branchOid: string | null; clean: boolean } {
  let branchOid: string | null = null;
  let clean = true;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (!rawLine) continue;
    if (rawLine.startsWith("# ")) {
      if (rawLine.startsWith("# branch.oid ")) {
        const candidate = rawLine.slice("# branch.oid ".length).trim();
        if (/^[a-f0-9]{40,64}$/u.test(candidate)) branchOid = candidate;
      }
      continue;
    }
    clean = false;
  }
  return { branchOid, clean };
}

/** Capture both the full rollback proof snapshot and the captured worktree tree OID in one pass so
 * callers activating the worktree immediately afterward can reuse `tree` without a duplicate
 * `captureWorktreeTree()` invocation. */
export async function captureRollbackSnapshotDetails(
  path: string,
  options: WorktreeOptions = {},
): Promise<RollbackSnapshotDetails | null> {
  const context = options.context ?? nativeContext;
  // Bracket the entire read-only observation (`ls-files -v`, `status`, and any dirty
  // `captureWorktreeTree`) with before/after admin-directory digests so a staged-only index or
  // admin-dir edit landing at any point during capture causes fail-closed (`null`) rather than
  // being absorbed into a baseline or missed during rollback verification.
  const fastGitDir = context.kind === "native" ? await resolveNativeGitDirFast(path) : null;
  let bracketedGitDir = fastGitDir;
  if (!bracketedGitDir) {
    // WSL, subdirectory, or non-standard `.git` layout: ask Git for the admin directory first so
    // `digestBefore` still precedes `status` and tree capture.
    bracketedGitDir = (await command(context, path, ["rev-parse", "--absolute-git-dir"])).trim();
  }
  const digestBeforeResult = await adminDirectoryDigest(context, bracketedGitDir).then(
    (digest) => ({ ok: true as const, digest }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  // Launch the three independent read-only Git queries in parallel via `Promise.allSettled` so
  // every rejection is handled cleanly and no subprocess outlives this call. Use porcelain v2 with
  // `--branch` so `status` atomically reports the exact `HEAD` OID it evaluated against.
  const [flaggedResult, revParseResult, statusResult] = await Promise.allSettled([
    command(context, path, ["ls-files", "-v"]),
    command(context, path, ["rev-parse", "--absolute-git-dir", "HEAD"]),
    command(
      context,
      path,
      ["--no-optional-locks", "--no-replace-objects", "status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=none", "--no-renames"],
      120_000,
    ),
  ]);
  if (flaggedResult.status === "rejected") throw flaggedResult.reason;
  if (flaggedResult.value.split("\n").some((line) => /^[a-zS]/u.test(line))) {
    return null;
  }
  if (revParseResult.status === "rejected") throw revParseResult.reason;
  const { gitDir, head } = parseRevParseGitDirAndHead(revParseResult.value);
  if (!digestBeforeResult.ok) throw digestBeforeResult.error;
  if (!sameWorktreePath(context, bracketedGitDir, gitDir)) {
    return null;
  }
  const parsedStatus = statusResult.status === "fulfilled"
    ? parseStatusV2Result(statusResult.value)
    : null;
  // If `status` observed a different `HEAD` commit than `rev-parse` (for example a concurrent
  // `git update-ref` on the shared branch ref in `commonDir`), fail closed rather than pairing
  // clean status from one commit with the tree of another.
  if (parsedStatus?.branchOid && parsedStatus.branchOid !== head) {
    return null;
  }
  let tree: string;
  if (parsedStatus?.clean && parsedStatus.branchOid === head) {
    // Resolve the tree from the immutable commit OID `head` with replacement refs disabled (never
    // mutable `HEAD^{tree}`) so neither a concurrent branch update nor a `git replace` ref can pair
    // commit A's clean status with commit B's tree.
    const commitTree = (await command(context, path, ["--no-replace-objects", "rev-parse", "--verify", "--end-of-options", `${head}^{tree}`])).trim();
    if (!/^[a-f0-9]{40,64}$/u.test(commitTree)) {
      throw new Error("git rev-parse did not return a valid commit tree OID");
    }
    tree = commitTree;
  } else {
    tree = await withGitExecutionContext(context, () => captureWorktreeTree(path, { gitDir, skipCleanFastPath: true }));
  }
  const digestAfter = await adminDirectoryDigest(context, gitDir);
  if (digestBeforeResult.digest !== digestAfter) {
    return null;
  }
  return {
    snapshot: `${head}:${tree}:${digestAfter}`,
    head,
    tree,
    gitDir,
  };
}

/** One value for everything in a worktree that a forced removal would destroy, apart from what Git
 * ignores: its commit, the tree of its working files, and every file in its own Git admin directory.
 * That directory holds the index and its flags, HEAD and its reflog, private refs and any operation
 * in progress, so none of them has to be named here (#4209). The rule that uses this has no cases: a
 * rollback force-removes a worktree only while this still equals what it recorded when the runner
 * finished with it. Anything else, including no record at all, keeps the worktree. A leaked worktree
 * with a notice is an acceptable cost, and a rule with cases has been wrong once per case.
 *
 * Null when contents cannot be proved at all: an index flag makes Git take a file's contents on trust,
 * so the tree below would not see an edit to it. */
export async function captureRollbackSnapshot(path: string, options: WorktreeOptions = {}): Promise<string | null> {
  return (await captureRollbackSnapshotDetails(path, options))?.snapshot ?? null;
}

/** Fast rollback snapshot immediately after `git worktree add` when no setup commands ran (`setup === "none"`).
 * Computes the exact `${head}:${tree}:${adminDigest}` format using the checked-out commit tree and
 * admin-directory digest without paying a 240ms+ racy-git full working-tree SHA-1 re-hash. If an
 * external process modified any file in that window, `worktreeRollbackWork` compares against its
 * full live `captureRollbackSnapshot`, observes a tree mismatch, and fails closed (keeps the tree). */
export async function captureCleanCheckoutRollbackSnapshot(
  path: string,
  options: WorktreeOptions = {},
): Promise<string | null> {
  const context = options.context ?? nativeContext;
  const output = await command(
    context,
    path,
    ["--no-replace-objects", "rev-parse", "--absolute-git-dir", "HEAD", "HEAD^{tree}"],
  );
  const lines = output.trim().split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 3) return null;
  const gitDir = lines[0]!;
  const head = lines[1]!;
  const tree = lines[2]!;
  if (!/^[a-f0-9]{40,64}$/u.test(head) || !/^[a-f0-9]{40,64}$/u.test(tree)) return null;
  const digest = await adminDirectoryDigest(context, gitDir);
  return `${head}:${tree}:${digest}`;
}

/** Whether a worktree may hold work that exists nowhere else: anything Git sees as changed or
 * untracked, or a commit since `baseCommit` that no remote branch has. With no base, every commit no
 * remote has counts. An answer Git cannot give counts as yes, and a directory that has gone as no.
 * Ignored files are not looked at. */
export async function worktreeHoldsUnsharedWork(
  path: string,
  baseCommit: string | undefined,
  options: WorktreeOptions = {},
): Promise<boolean> {
  const context = options.context ?? nativeContext;
  try {
    if (await removalPathIdentity(context, path) === null) return false;
  } catch {
    return true;
  }
  try {
    if (await dirtyWorktreeReason(context, path)) return true;
    const { stdout: unshared } = await runWorktreeHistoryGit(context,
      ["rev-list", "--count", "HEAD", "--not", "--remotes", ...(baseCommit ? [safeGitArgument(baseCommit, "base commit")] : [])],
      { cwd: path });
    return unshared.trim() !== "0";
  } catch {
    return true;
  }
}

export type WorktreeRollbackWork = { state: "unchanged" } | { state: "changed"; reason: string } | { state: "unavailable" };

/** Whether a proved worktree is still exactly what the runner left. The proof says which worktree
 * this is, not what has happened in it since. No answer is not a change, so a passing Git failure
 * leaves the rollback waiting rather than ending it. */
export async function worktreeRollbackWork(
  path: string,
  recorded: string | undefined,
  options: WorktreeOptions = {},
): Promise<WorktreeRollbackWork> {
  if (!recorded) return { state: "changed", reason: "nothing proves what is in it is only what the runner left" };
  try {
    return await captureRollbackSnapshot(path, options) === recorded
      ? { state: "unchanged" }
      : { state: "changed", reason: "it is no longer exactly what the runner left" };
  } catch {
    return { state: "unavailable" };
  }
}

/** Detailed variant of `releaseUnchangedBranch` distinguishing terminal keep (`kept`) from
 * transient lock contention (`busy`) and transient post-delete restore failure (`restore_pending`),
 * so callers can retry busy releases and pending restores without stranding branches or leaving
 * concurrently attached worktree HEADs unresolved. */
export async function releaseUnchangedBranchDetailed(
  repoPath: string,
  branch: string,
  expectedCommit: string,
  options: WorktreeOptions & {
    /** Generation token previously captured for this branch; when `requireIdentityToken` is set,
     * a missing or rotated token keeps the branch so deferred rollbacks never delete a same-OID
     * branch recreated by another writer. */
    expectedIdentityToken?: string;
    requireIdentityToken?: boolean;
    /** Only cleanup-journal callers with durable replay may defer to checkout activity. */
    deferForCheckout?: boolean;
    /** Called immediately before `update-ref -d` so callers can persist crash-recoverable repair intent. */
    onBeforeDelete?: () => Promise<void> | void;
    /** Test-only seam running inside the native worktree-lock scope, right before `update-ref -d`. */
    beforeLockedDelete?: () => Promise<void>;
    /** Test-only seam running inside `onPrepared` immediately after reflog/generation reads, before `onBeforeDelete`. */
    afterPreparedRead?: () => Promise<void> | void;
    /** Test-only seam running right before post-delete `restoreBranchRef` after a detected attachment. */
    beforeRestore?: () => Promise<void>;
    /** Override Git's ref-lock wait timeout during compare-and-create restore (for deterministic tests). */
    restoreLockTimeoutMs?: number;
    /** Override timeout for `update-ref -d` (for deterministic tests of prepare/onPrepared timeouts). */
    deleteTimeoutMs?: number;
    /** Test-only seam observing the native `git update-ref --stdin` transaction child PID. */
    onTransactionPid?: (pid: number) => void;
    /** Optional command runner override for deterministic unit tests (e.g. WSL and lookup-error paths). */
    runGitCommand?: typeof runContextCommand;
  } = {},
): Promise<ReleaseUnchangedBranchResult> {
  const context = options.context ?? nativeContext;
  if (!/^[a-f0-9]{40,64}$/u.test(expectedCommit)) return { state: "kept" };
  const runGit = async (args: string[], timeoutMs = 30_000): Promise<string> => (
    options.runGitCommand
      ? (await options.runGitCommand(context, "git", args, { cwd: repoPath, timeoutMs })).stdout
      : command(context, repoPath, args, timeoutMs)
  );
  const readBranchOid = async (ref: string): Promise<string | undefined> => {
    const refs = await runGit(["for-each-ref", "--format=%(refname)%09%(objectname)", ref]);
    const oid = refs.split(/\r?\n/u).map((line) => line.split("\t", 2))
      .find(([candidate]) => candidate === ref)?.[1]?.trim();
    if (!oid) return undefined;
    if (!/^[a-f0-9]{40,64}$/u.test(oid)) throw new Error("local branch has an invalid object id");
    return oid;
  };
  try {
    const validatedBranch = options.runGitCommand
      ? (() => {
        safeGitArgument(branch, "worktree branch");
        return runGit(["check-ref-format", "--branch", branch]).then((out) => {
          if (out.trim() !== branch) throw new Error("worktree branch did not round-trip through Git validation");
          return branch;
        });
      })()
      : validateBranch(context, repoPath, branch);
    const resolvedBranch = await validatedBranch;
    const ref = `refs/heads/${resolvedBranch}`;
    const isListed = async (): Promise<boolean> => (
      parseWorktreePorcelain(await runGit(["worktree", "list", "--porcelain", "-z"]))
        .some((entry) => entry.branch === resolvedBranch)
    );
    const readReflog = async (): Promise<string> => (
      options.runGitCommand
        ? runGit(["reflog", "show", "--format=%H", ref])
        : (await runWorktreeHistoryGit(context, ["reflog", "show", "--format=%H", ref], { cwd: repoPath })).stdout
    );
    const verifyRollbackGeneration = async (): Promise<"ok" | "missing" | "mismatch"> => {
      if (!options.requireIdentityToken && !options.expectedIdentityToken) return "ok";
      if (!options.expectedIdentityToken) return "mismatch";
      const currentIdentity = await localBranchIdentity(context, repoPath, ref);
      if (!currentIdentity) return "missing";
      if (currentIdentity.oid !== expectedCommit ||
          !currentIdentity.identityToken ||
          currentIdentity.identityToken !== options.expectedIdentityToken) {
        return "mismatch";
      }
      return "ok";
    };

    // Pre-check occupancy, reflog, and generation BEFORE acquiring worktree locks:
    // 1. An already-checked-out branch (including a kept partial worktree holding a crashed
    //    index.lock) returns terminal `kept` immediately instead of contending as `busy`.
    // 2. Keeps HEAD.lock/index.lock held only across the minimal locked critical section.
    // No prune: that would also drop other worktrees whose directories are only away for now. A
    // stale registration that still names this branch just keeps the branch.
    if (await isListed()) return { state: "kept" };
    const initialHistory = await readReflog();
    if (initialHistory.split("\n").filter(Boolean).length > 1) return { state: "kept" };
    const initialGeneration = await verifyRollbackGeneration();
    if (initialGeneration === "missing") return { state: "deleted" };
    if (initialGeneration === "mismatch") return { state: "kept" };

    const executeRelease = async (
      locked?: {
        keeper: { assertActive(): void };
        syncLockedAdminDirs(): Promise<boolean>;
        isBranchInUse(targetBranch: string): Promise<boolean>;
      },
    ): Promise<ReleaseUnchangedBranchResult> => {
      locked?.keeper.assertActive();
      if (locked && await locked.isBranchInUse(resolvedBranch)) {
        return { state: "kept" };
      }
      if (locked) {
        await options.beforeLockedDelete?.();
        if (await locked.syncLockedAdminDirs() && await locked.isBranchInUse(resolvedBranch)) {
          return { state: "kept" };
        }
        locked.keeper.assertActive();
      }
      let abortedResult: ReleaseUnchangedBranchResult | undefined;
      try {
        if (locked && !options.runGitCommand) {
          const txOutcome = await deleteBranchRefTransaction(
            context,
            repoPath,
            ref,
            expectedCommit,
            {
              timeoutMs: options.deleteTimeoutMs,
              onTransactionPid: options.onTransactionPid,
              onPrepared: async (tx) => {
                // Re-verify reflog length and generation WHILE Git holds `<ref>.lock` so no
                // concurrent Git writer can advance, reset, or replace `<ref>` before commit.
                const preparedHistory = await readReflog();
                if (tx.isAborted()) return "abort";
                if (preparedHistory.split("\n").filter(Boolean).length > 1) {
                  abortedResult = { state: "kept" };
                  return "abort";
                }
                const preparedGeneration = await verifyRollbackGeneration();
                await options.afterPreparedRead?.();
                if (tx.isAborted()) return "abort";
                if (preparedGeneration === "missing") {
                  abortedResult = { state: "deleted" };
                  return "abort";
                }
                if (preparedGeneration === "mismatch") {
                  abortedResult = { state: "kept" };
                  return "abort";
                }
                locked.keeper.assertActive();
                if (tx.isAborted()) return "abort";
                // Persist repair intent only after `prepare: ok` proves `<ref>.lock` is held.
                await options.onBeforeDelete?.();
                return "commit";
              },
            },
          );
          if (txOutcome === "aborted" && abortedResult) return abortedResult;
        } else {
          if (locked) await options.onBeforeDelete?.();
          await runGit(["update-ref", "--no-deref", "-d", ref, expectedCommit], options.deleteTimeoutMs);
        }
      } catch (error) {
        if (error instanceof WorktreeRefDeletionRefusal) throw error;
        let after: string | undefined;
        try {
          after = await readBranchOid(ref);
        } catch {
          // Git failed during deletion AND could not confirm whether the ref is absent:
          // keep repair intent pending on native; stay conservative (`kept`) on non-native.
          return locked ? { state: "restore_pending" } : { state: "kept" };
        }
        if (after) {
          return after === expectedCommit ? { state: "busy" } : { state: "kept" };
        }
        // Ref is confirmed absent despite Git erroring (for example a committed hook timed out):
        // native falls through to post-delete occupancy check/restore; non-native returns `deleted`.
      }
      if (locked) {
        // Always runs whenever the ref is absent after compare-and-delete, even if Git errored
        // after committing or shutdown cancelled the operation. Uses direct admin-dir reads so
        // HEAD.lock/index.lock release within milliseconds.
        let usedAfterDelete: boolean;
        try {
          usedAfterDelete = await locked.isBranchInUse(resolvedBranch);
        } catch {
          usedAfterDelete = true;
        }
        if (usedAfterDelete) {
          await options.beforeRestore?.();
          const outcome = await restoreBranchRef(context, repoPath, ref, expectedCommit, {
            ...(options.restoreLockTimeoutMs !== undefined ? { lockTimeoutMs: options.restoreLockTimeoutMs } : {}),
          });
          return outcome === "failed" ? { state: "restore_pending" } : { state: "kept" };
        }
      }
      return { state: "deleted" };
    };

    if (context.kind === "native") {
      const commonGitDir = await resolveNativeCommonGitDir(context, repoPath);
      if (!commonGitDir) return { state: "busy" };
      try {
        return await withLockedWorktrees(commonGitDir, executeRelease, options.refDeletionLocks,
          options.deferForCheckout ? "replay" : "deletion");
      } catch (error) {
        if (error instanceof WorktreeRefDeletionRefusal && await isListed().catch(() => false)) {
          return { state: "kept" };
        }
        throw error;
      }
    }
    return await executeRelease();
  } catch (error) {
    if (error instanceof WorktreeRefDeletionRefusal) return { state: "busy" };
    return { state: "kept" };
  }
}

/** Give back a branch an attempt made, only while it is still exactly where the attempt made it, no
 * worktree has it, and its reflog holds nothing beyond its creation, since deleting a branch deletes
 * that too. On native repositories, journaled worktree HEAD.lock/index.lock coordination guards the
 * occupancy scan through compare-and-delete and restores the ref if a lock-bypassing checkout lands
 * concurrently. Returns whether the branch is gone. */
export async function releaseUnchangedBranch(
  repoPath: string,
  branch: string,
  expectedCommit: string,
  options: WorktreeOptions & {
    /** Test-only seam running inside the native worktree-lock scope, right before `update-ref -d`. */
    beforeLockedDelete?: () => Promise<void>;
    /** Test-only seam running right before post-delete `restoreBranchRef` after a detected attachment. */
    beforeRestore?: () => Promise<void>;
    /** Override Git's ref-lock wait timeout during compare-and-create restore (for deterministic tests). */
    restoreLockTimeoutMs?: number;
  } = {},
): Promise<boolean> {
  return (await releaseUnchangedBranchDetailed(repoPath, branch, expectedCommit, options)).state === "deleted";
}

/** A linked worktree's directory outlived its Git registration: `git worktree prune` ran while a
 * volume was away, say. Nothing distinguishes what is in it from a person's uncommitted work. */
function staleWorktreeRefusal(path: string): Error {
  return new Error("a Git worktree that is no longer registered, perhaps with uncommitted work, was left as it is. Move anything you " +
    `want to keep out of it, delete the directory, then try again: ${path}`);
}

async function removeExternalDirectory(
  context: AgentContext,
  repoPath: string,
  path: string,
  options: WorktreeOptions,
): Promise<void> {
  const root = await worktreeRootPath(options);
  if (context.kind === "wsl") {
    const prefix = root.replace(/\/$/, "") + "/";
    if (!path.startsWith(prefix) || path === root) throw new Error("refusing to remove a path outside the WSL worktree root");
    const commonDir = (await command(
      context,
      repoPath,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )).trim().replace(/\/$/u, "");
    const marker = await runContextCommand(
      context,
      "sh",
      [
        "-c",
        'marker="$1/.git"; if [ ! -e "$1" ] && [ ! -L "$1" ]; then printf absent; ' +
          'elif [ -d "$marker" ] || [ -L "$marker" ]; then printf registered; ' +
          'elif [ -f "$marker" ]; then gitdir=$(sed -n "s/^gitdir: //p" "$marker"); ' +
          'if [ -z "$gitdir" ]; then printf registered; else case "$gitdir" in /*) ;; *) gitdir="$1/$gitdir" ;; esac; ' +
          'if [ -e "$gitdir" ] || [ -L "$gitdir" ]; then printf registered; ' +
          'else case "$gitdir" in "$2"/worktrees/*) if [ "$(ls -A "$1")" = ".git" ]; then printf stale; else printf stale-content; fi ;; ' +
          '*) printf registered ;; esac; fi; fi; fi',
        "sh",
        path,
        commonDir,
      ],
      { cwd: "/", timeoutMs: 8_000 },
    );
    if (marker.stdout === "registered") {
      throw new Error("refusing to recursively remove a path that may still be a registered worktree");
    }
    if (marker.stdout === "absent") return;
    if (marker.stdout === "stale-content") throw staleWorktreeRefusal(path);
    if (marker.stdout === "stale") {
      await runContextCommand(context, "rm", ["-rf", "--", path], { cwd: "/", timeoutMs: 120_000 });
    } else {
      // With no stale Git marker there is no evidence that arbitrary contents belong to a failed
      // materialization. Remove only an empty runner-owned slot.
      await runContextCommand(context, "rmdir", ["--", path], { cwd: "/", timeoutMs: 8_000 });
    }
    return;
  }
  const absoluteRoot = canonicalNativePath(root);
  const absolutePath = canonicalNativePath(path);
  if (!absolutePath.startsWith(absoluteRoot + sep) || absolutePath === absoluteRoot) {
    throw new Error("refusing to remove a path outside the native worktree root");
  }
  const markerPath = join(absolutePath, ".git");
  let staleMarker = false;
  try {
    const marker = lstatSync(markerPath);
    if (!marker.isFile() || marker.isSymbolicLink()) {
      throw new Error("refusing to recursively remove a path that may still be a registered worktree");
    }
    const match = /^gitdir:\s*(.+)\s*$/mu.exec(readFileSync(markerPath, "utf8"));
    if (!match) throw new Error("refusing to recursively remove a path with an unrecognized Git marker");
    const gitDir = resolve(absolutePath, match[1]!);
    try {
      lstatSync(gitDir);
      throw new Error("refusing to recursively remove a path that may still be a registered worktree");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const commonDir = (await command(
      context,
      repoPath,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )).trim();
    if (!pathWithin(context, gitDir, join(commonDir, "worktrees"))) {
      throw new Error("refusing to recursively remove a path with a foreign stale Git marker");
    }
    staleMarker = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (staleMarker) {
    // Only the marker itself is proof of nothing to lose. Anything beside it may be someone's work,
    // whichever caller asked and whether or not its branch still exists (#4209).
    if (readdirSync(absolutePath).some((name) => name !== ".git")) throw staleWorktreeRefusal(path);
    await rm(absolutePath, { recursive: true, force: true });
    return;
  }
  try {
    await rmdir(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(
        // The error names the path. The instruction comes first, since a failure reason is bounded.
        "refusing to recursively remove an unproved runner-owned path. Move or delete it if it is not needed, " +
        `then try again: ${(error as Error).message}`,
      );
    }
  }
}

export async function worktreeDiff(worktreePath: string, options: WorktreeOptions = {}): Promise<string> {
  const context = options.context ?? nativeContext;
  try {
    const tree = await withGitExecutionContext(context, () => captureWorktreeTree(worktreePath));
    return await command(context, worktreePath, ["diff", "HEAD", tree, "--"]);
  } catch {
    return "";
  }
}

export async function captureTurnDiff(
  worktreePath: string,
  baseTree: string,
  options: WorktreeOptions = {},
  readMaxBytes = TURN_DIFF_READ_MAX_BYTES,
): Promise<{ diff: string; tree: string } | null> {
  const context = options.context ?? nativeContext;
  let tree: string;
  try {
    tree = await withGitExecutionContext(context, () => captureWorktreeTree(worktreePath));
  } catch {
    return null;
  }
  try {
    const diff = await runContextCommand(context, "git", ["diff", baseTree, tree, "--"],
      { cwd: worktreePath, timeoutMs: 30_000, maxBuffer: readMaxBytes });
    return { diff: diff.stdout, tree };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return null;
  }
  // Too large to read at all (#4288). The turn still advances to this tree, so the next turn's diff
  // does not repeat the same range; history keeps a summary naming the size and file count.
  try {
    const names = await command(context, worktreePath, ["diff", "--name-only", "-z", baseTree, tree, "--"]);
    const files = names.split("\0").filter(Boolean).length;
    return {
      diff: oversizedTurnDiffSummary({ bytes: readMaxBytes, atLeast: true, files, shownFiles: 0 }),
      tree,
    };
  } catch {
    return null;
  }
}
