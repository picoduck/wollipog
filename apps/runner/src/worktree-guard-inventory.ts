import { isOrchestratorLaunch } from "@wollipog/protocol";
import type { ManagedWorktreeProtection } from "./managed-worktree-protection.js";
import type { SessionMeta } from "./session-store.js";

/** The stored facts that decide what a session's managed-worktree guard protects. */
export type GuardedSession = Pick<SessionMeta,
  "sessionId" | "createdAt" | "repoPath" | "context" | "worktrees" | "worktreePath" | "worktreeBranch" |
  "orchestrator" | "config">;

interface InventoryEntry {
  session: GuardedSession;
  /** Null when the answer can change without a metadata write, or could not be computed: it is then
   * derived on every read, so the reader sees the current answer or the error. */
  protections: ManagedWorktreeProtection[] | null;
}

/** Keeps only what identifies a worktree: setup, port and hook state can be large and decides nothing. */
function guardedSession(meta: SessionMeta): GuardedSession {
  const { sessionId, createdAt, repoPath, context, worktreePath, worktreeBranch, orchestrator } = meta;
  return {
    sessionId, createdAt, repoPath, context, worktreePath, worktreeBranch, orchestrator,
    config: { permissionMode: meta.config?.permissionMode },
    worktrees: meta.worktrees?.map(({ id, path, branch, source, reusedInPlace }) =>
      ({ id, path, branch, source, reusedInPlace })),
  };
}

/** Whether the legacy `worktreePath` is one of the recorded worktrees is a question about real paths
 * unless the two are spelled the same, and a symlink can change that answer at any time. */
function attributionReadsFilesystem(session: GuardedSession): boolean {
  return session.context.kind !== "wsl" && Boolean(session.worktreePath) && Boolean(session.worktrees?.length) &&
    !session.worktrees!.some((worktree) => worktree.path === session.worktreePath);
}

/**
 * What every stored session contributes to the managed-worktree guards, kept in step with the store
 * instead of rescanning it for each protection change (#5371).
 *
 * The runner holds the data-directory lease, so its own store is the only writer, and the store
 * reports each metadata write and each removed session. A session stays until its files are gone: a
 * deleted session's worktrees are still on disk, and still protected, while deletion is in progress.
 */
export class WorktreeGuardInventory {
  private entries: Map<string, InventoryEntry> | null = null;

  constructor(private readonly protectionsOf: (session: GuardedSession) => ManagedWorktreeProtection[]) {}

  get seeded(): boolean {
    return this.entries !== null;
  }

  /** Adopt one whole-store scan. The caller must not yield between the scan and this call. */
  seed(sessions: readonly SessionMeta[]): void {
    this.entries = new Map();
    for (const meta of sessions) this.recordWrite(meta);
  }

  /** Never throws: this runs inside a metadata write. A session that cannot be read here is kept
   * whole, and fails the next guard refresh instead of being left out of it. */
  recordWrite(meta: SessionMeta): void {
    if (!this.entries) return;
    let entry: InventoryEntry = { session: meta, protections: null };
    try {
      const session = guardedSession(meta);
      entry = { session, protections: attributionReadsFilesystem(session) ? null : this.protectionsOf(session) };
    } catch {
      /* derived again, and reported, by the next refresh */
    }
    this.entries.set(meta.sessionId, entry);
  }

  recordRemoval(sessionId: string): void {
    this.entries?.delete(sessionId);
  }

  /** Every session's protections, oldest session first: the first pin on a shared path wins. */
  protections(excludeSessionId?: string): ManagedWorktreeProtection[] {
    return this.oldestFirst()
      .filter((entry) => entry.session.sessionId !== excludeSessionId)
      .flatMap((entry) => entry.protections ?? this.protectionsOf(entry.session));
  }

  orchestrators(): GuardedSession[] {
    return this.oldestFirst().map((entry) => entry.session).filter((session) => isOrchestratorLaunch(session));
  }

  private oldestFirst(): InventoryEntry[] {
    return [...(this.entries?.values() ?? [])].sort((a, b) => a.session.createdAt - b.session.createdAt);
  }
}
