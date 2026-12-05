import { randomUUID } from "node:crypto";
import type {
  SessionSnapshot,
  SessionWorktreeCreateOperationSummary,
  SessionWorktreeIsolationNotice,
  SessionWorktreeProgressMessage,
  SessionWorktreeProgressPhase,
  SessionWorktreeView,
} from "@wollipog/protocol";

export interface WorktreeCreateCoordinates {
  runnerId: string;
  sessionId: string;
  branch: string;
  baseRef?: string;
  /** Recovery incident current when the create started. Metadata only; not part of the key. */
  recoveryId?: string;
  /** Session credential that started or joined this create while live (#4904). Metadata only;
   * not part of the key. Only recorded sessions may poll this exact operation if they go idle
   * before creation finishes. */
  initiatorSessionId?: string;
}

export interface WorktreeCreateCompletion {
  snapshot: SessionSnapshot;
  worktree?: SessionWorktreeView;
  /** What a live sandbox can write in the new worktree; absent from a pre-v255 runner (#3810). */
  isolation?: SessionWorktreeIsolationNotice;
}

export type WorktreeCreateOperation =
  | { id: string; status: "in_progress"; phase?: SessionWorktreeProgressPhase }
  | ({ id: string; status: "completed" } & WorktreeCreateCompletion)
  | { id: string; status: "failed"; error: string; phase?: SessionWorktreeProgressPhase; outcome?: "unknown" };

/** The control plane could not establish whether the runner applied a dispatched create. */
export class WorktreeCreateOutcomeUnknown extends Error {}

interface Entry extends WorktreeCreateCoordinates {
  key: string;
  operation: WorktreeCreateOperation;
  /** Live agent sessions that started or joined this exact operation and may collect its status
   * even if their turn settles to `idle` before creation completes (#4904). */
  authorizedPollerSessionIds: Set<string>;
  /** Set when a later selection turned a completed create into a failure for its own poller. */
  superseded?: boolean;
  expiry?: ReturnType<typeof setTimeout>;
}

const DEFAULT_TERMINAL_RETENTION_MS = 5 * 60_000;
const WORKTREE_PROGRESS_PHASES = new Set<SessionWorktreeProgressPhase>([
  "resolving_remote",
  "fetching_remote",
  "validating",
  "materializing",
  "reading_setup_config",
  "awaiting_setup_trust",
  "copying_setup_files",
  "running_setup",
  "activating",
]);

/**
 * Coordinates retryable HTTP requests with one exact runner request. Progress and completion stay
 * correlated to the runner, session, and request id that created the entry; terminal state is
 * retained briefly so a polling client can recover after its original connection disappears.
 */
export class WorktreeCreateCoordinator {
  private readonly entriesByKey = new Map<string, Entry>();
  private readonly entriesById = new Map<string, Entry>();

  constructor(
    private readonly terminalRetentionMs = DEFAULT_TERMINAL_RETENTION_MS,
    private readonly createId: () => string = () => `worktree_${randomUUID().slice(0, 8)}`,
  ) {}

  private coordinatesKey(coordinates: Pick<WorktreeCreateCoordinates, "runnerId" | "sessionId" | "baseRef" | "branch">): string {
    return JSON.stringify([
      coordinates.runnerId,
      coordinates.sessionId,
      coordinates.baseRef ?? null,
      coordinates.branch,
    ]);
  }

  private isStaleForIncident(entry: Entry, recoveryId: string | undefined): boolean {
    return entry.operation.status !== "in_progress" &&
      recoveryId !== undefined && entry.recoveryId !== recoveryId;
  }

  startOrJoin(
    coordinates: WorktreeCreateCoordinates,
    start: (requestId: string) => Promise<WorktreeCreateCompletion>,
  ): WorktreeCreateOperation {
    const key = this.coordinatesKey(coordinates);
    const existing = this.entriesByKey.get(key);
    // A running create is always joined, whatever incident started it: a second would duplicate it.
    // A retained result is replaced only for a request made under a different recovery incident.
    // A request under no incident still joins: a successful create clears the incident, so that is
    // exactly how its own poller arrives to collect the result, and restarting would duplicate it.
    const staleForIncident = existing !== undefined && this.isStaleForIncident(existing, coordinates.recoveryId);
    if (existing && !staleForIncident) {
      if (coordinates.initiatorSessionId) existing.authorizedPollerSessionIds.add(coordinates.initiatorSessionId);
      return existing.operation;
    }
    if (existing) this.deleteEntry(existing);

    const id = this.createId();
    const authorizedPollerSessionIds = new Set<string>();
    if (coordinates.initiatorSessionId) authorizedPollerSessionIds.add(coordinates.initiatorSessionId);
    const entry: Entry = {
      ...coordinates,
      key,
      operation: { id, status: "in_progress" },
      authorizedPollerSessionIds,
    };
    this.entriesByKey.set(key, entry);
    this.entriesById.set(id, entry);

    // Defer runner work so the first caller is always acknowledged before a fast completion.
    void Promise.resolve()
      .then(() => start(id))
      .then((completion) => {
        if (this.entriesById.get(id) !== entry) return;
        entry.operation = { id, status: "completed", ...completion };
        this.retainTerminal(entry);
      })
      .catch((error: unknown) => {
        if (this.entriesById.get(id) !== entry) return;
        // Keep the last reported phase so a caller can say where creation stopped, not only why.
        const phase = entry.operation.status === "in_progress" ? entry.operation.phase : undefined;
        entry.operation = {
          id,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
          ...(phase ? { phase } : {}),
          ...(error instanceof WorktreeCreateOutcomeUnknown ? { outcome: "unknown" } : {}),
        };
        this.retainTerminal(entry);
      });

    return entry.operation;
  }

  /** Whether an idle agent session still has at least one in-flight or unconsumed terminal create
   * on `targetSessionId` that it started or joined while live (#4904). Used in pre-body auth. */
  hasJoinableForInitiator(initiatorSessionId: string, targetSessionId: string): boolean {
    for (const entry of this.entriesById.values()) {
      if (entry.sessionId === targetSessionId && entry.authorizedPollerSessionIds.has(initiatorSessionId)) {
        return true;
      }
    }
    return false;
  }

  /** Join an already-started operation that `initiatorSessionId` started or joined while live.
   * Never starts new work, so an idle session can only collect status for its own in-flight
   * create (#4904). */
  joinExisting(
    coordinates: WorktreeCreateCoordinates & { initiatorSessionId: string },
  ): WorktreeCreateOperation | null {
    const existing = this.entriesByKey.get(this.coordinatesKey(coordinates));
    if (!existing || this.isStaleForIncident(existing, coordinates.recoveryId)) return null;
    if (!existing.authorizedPollerSessionIds.has(coordinates.initiatorSessionId)) return null;
    return existing.operation;
  }

  hasJoinableOperation(
    coordinates: WorktreeCreateCoordinates & { initiatorSessionId: string },
  ): boolean {
    return this.joinExisting(coordinates) !== null;
  }

  recordProgress(runnerId: string, message: SessionWorktreeProgressMessage): boolean {
    const entry = this.entriesById.get(message.requestId);
    if (!entry || entry.operation.status !== "in_progress") return false;
    if (entry.runnerId !== runnerId || entry.sessionId !== message.sessionId) return false;
    if (!WORKTREE_PROGRESS_PHASES.has(message.phase)) return false;
    entry.operation = { id: message.requestId, status: "in_progress", phase: message.phase };
    return true;
  }

  /**
   * Running and unconsumed terminal operations for one session. Completion omits its snapshot: the
   * session record already holds the result. Reading never starts, retries, or releases work, so a
   * polling client cannot turn a finished create into a second one.
   */
  listForSession(sessionId: string): SessionWorktreeCreateOperationSummary[] {
    const result: SessionWorktreeCreateOperationSummary[] = [];
    for (const entry of this.entriesById.values()) {
      if (entry.sessionId !== sessionId || entry.superseded) continue;
      const { operation } = entry;
      result.push({
        ...(operation.status === "completed" ? { id: operation.id, status: "completed" as const } : operation),
        branch: entry.branch,
        ...(entry.baseRef ? { baseRef: entry.baseRef } : {}),
        ...(entry.recoveryId ? { recoveryId: entry.recoveryId } : {}),
      });
    }
    return result;
  }

  releaseTerminal(id: string): void {
    const entry = this.entriesById.get(id);
    if (!entry || entry.operation.status === "in_progress") return;
    this.deleteEntry(entry);
  }

  invalidateSession(sessionId: string): void {
    for (const entry of this.entriesById.values()) {
      if (entry.sessionId !== sessionId || entry.operation.status !== "completed") continue;
      // A later attach/select/discard has superseded the create-and-select result. Preserve a
      // terminal acknowledgement for its polling caller instead of deleting the entry: deletion
      // would make that poll start a new create and silently undo the newer operator choice.
      entry.superseded = true;
      entry.operation = {
        id: entry.operation.id,
        status: "failed",
        error: "session worktree selection changed after creation completed",
      };
    }
  }

  private retainTerminal(entry: Entry): void {
    entry.expiry = setTimeout(() => this.deleteEntry(entry), this.terminalRetentionMs);
    entry.expiry.unref?.();
  }

  private deleteEntry(entry: Entry): void {
    if (entry.expiry) clearTimeout(entry.expiry);
    if (this.entriesById.get(entry.operation.id) === entry) this.entriesById.delete(entry.operation.id);
    if (this.entriesByKey.get(entry.key) === entry) this.entriesByKey.delete(entry.key);
  }
}
