import { isOrchestratorLaunch } from "@wollipog/protocol";
import type { ManagedWorktreeProtection } from "./managed-worktree-protection.js";
import { SESSION_HOME_VARIABLES, type WritableSession } from "./review-trust.js";
import type { SessionMeta } from "./session-store.js";

/** The stored facts that decide what a session's managed-worktree guard protects, and which
 * directories and provider homes the session can write. */
export type GuardedSession = WritableSession & Pick<SessionMeta,
  "createdAt" | "context" | "worktrees" | "worktreeBranch" | "orchestrator" | "config">;

interface InventoryEntry {
  session: GuardedSession;
  /** Null when the answer can change without a metadata write, or could not be computed: it is then
   * derived on every read, so the reader sees the current answer or the error. */
  protections: ManagedWorktreeProtection[] | null;
}

/** Keeps only what identifies a worktree or names a writable directory: setup, port and hook state can
 * be large and decides nothing, and no other environment value belongs in a long-lived copy. */
function guardedSession(meta: SessionMeta): GuardedSession {
  const { sessionId, createdAt, repoPath, context, worktreePath, worktreeBranch, orchestrator, workspaceId,
    providerCredentialHome, providerConversationHome, pendingProviderCredentialHome, adoptedProviderState } = meta;
  return {
    sessionId, createdAt, repoPath, context, worktreePath, worktreeBranch, orchestrator, workspaceId,
    providerCredentialHome, providerConversationHome, pendingProviderCredentialHome,
    adoptedProviderState: adoptedProviderState && { sessionDir: adoptedProviderState.sessionDir },
    env: Object.fromEntries(SESSION_HOME_VARIABLES.flatMap((name) =>
      meta.env?.[name] === undefined ? [] : [[name, meta.env[name]]])),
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
 * What every stored session contributes to the managed-worktree guards, which sessions have a worktree
 * at all, and what each can write, kept in step with the store instead of rescanning it for each
 * protection change, pull request reconciliation or launch (#5371).
 *
 * The runner holds the data-directory lease, so its own store is the only writer, and the store
 * reports each metadata write and each removed session. A session stays until its files are gone: a
 * deleted session's worktrees are still on disk, and still protected, while deletion is in progress.
 */
export class WorktreeGuardInventory {
  private entries: Map<string, InventoryEntry> | null = null;
  /** Stored sessions that could not be read into `entries` yet. Null until the store was listed. */
  private unread: Set<string> | null = null;

  constructor(private readonly protectionsOf: (session: GuardedSession) => ManagedWorktreeProtection[]) {}

  get seeded(): boolean {
    return this.entries !== null;
  }

  /** The stored sessions that could not be read when this was filled, and were not written since: the
   * caller reads each again and records it. `missingFrom` lists the store once, because the store
   * reports every later write and removal. Null when that listing fails, so that which sessions are
   * missing is not known; it is made again on the next call. */
  unreadSessions(missingFrom: (known: (sessionId: string) => boolean) => string[] | null): string[] | null {
    if (!this.unread) {
      const missing = missingFrom((sessionId) => this.entries?.has(sessionId) ?? false);
      if (!missing) return null;
      this.unread = new Set(missing);
    }
    return [...this.unread];
  }

  /** Adopt one whole-store scan. The caller must not yield between the scan and this call. */
  seed(sessions: readonly SessionMeta[]): void {
    this.entries = new Map();
    this.unread = null;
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
    this.unread?.delete(meta.sessionId);
  }

  recordRemoval(sessionId: string): void {
    this.entries?.delete(sessionId);
    this.unread?.delete(sessionId);
  }

  /** Every protected worktree once, oldest session first. The oldest session naming a worktree decides
   * its pin; of sessions created in the same millisecond, one that pins it. */
  protections(excludeSessionId?: string): ManagedWorktreeProtection[] {
    const kept = new Map<string, { createdAt: number; protection: ManagedWorktreeProtection }>();
    for (const entry of this.oldestFirst()) {
      const { sessionId, createdAt } = entry.session;
      if (sessionId === excludeSessionId) continue;
      for (const protection of entry.protections ?? this.protectionsOf(entry.session)) {
        const key = `${protection.repoPath}\0${protection.worktreePath}`;
        const prior = kept.get(key);
        if (!prior || (prior.createdAt === createdAt && !prior.protection.pinnedBranch && protection.pinnedBranch)) {
          kept.set(key, { createdAt, protection });
        }
      }
    }
    return [...kept.values()].map(({ protection }) => protection);
  }

  orchestrators(): GuardedSession[] {
    return this.oldestFirst().map((entry) => entry.session).filter((session) => isOrchestratorLaunch(session));
  }

  /** Every session with a selected or recorded worktree, oldest first, whoever created the worktree. A
   * deleted session is included until its files are gone. */
  sessionsWithWorktrees(): GuardedSession[] {
    return this.oldestFirst().map((entry) => entry.session)
      .filter((session) => session.worktreePath != null || (session.worktrees?.length ?? 0) > 0);
  }

  /** Every stored session, oldest first, deleted ones included until their files are gone. */
  sessions(): GuardedSession[] {
    return this.oldestFirst().map((entry) => entry.session);
  }

  /** Session ids break ties, so the order never depends on how the inventory was built. */
  private oldestFirst(): InventoryEntry[] {
    return [...(this.entries?.values() ?? [])].sort(({ session: a }, { session: b }) =>
      a.createdAt - b.createdAt || (a.sessionId < b.sessionId ? -1 : 1));
  }
}
