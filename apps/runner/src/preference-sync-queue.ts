import { performance } from "node:perf_hooks";
import type {
  AgentQuestionPreference,
  ArtifactUploadPreference,
  ControlPlaneToRunner,
  SessionProjectMemory,
} from "@wollipog/protocol";

export interface SessionPreferenceUpdate {
  artifactUploads?: ArtifactUploadPreference;
  agentQuestions?: AgentQuestionPreference;
  projectMemory?: SessionProjectMemory;
}

export interface SessionPreferenceSyncQueueOptions {
  /** Maximum sessions applied in one event-loop turn. */
  maxSessionsPerSlice?: number;
  /** Maximum wall-clock milliseconds spent applying preferences before yielding to heartbeats/I/O. */
  maxSliceMs?: number;
  now?: () => number;
  /** Optional memory-only predicate identifying active/resumable sessions that should drain ahead
   * of archived/stopped replay backlogs. */
  isPrioritySession?: (sessionId: string) => boolean;
  onError?: (sessionId: string, error: unknown) => void;
}

const DEFAULT_MAX_SESSIONS_PER_SLICE = 32;
const DEFAULT_MAX_SLICE_MS = 8;

/**
 * Coalesces per-session preference replay frames (`set_session_artifact_uploads`,
 * `set_session_agent_questions`, `set_session_project_memory`) and drains them in small
 * time-bounded slices so thousands of retained sessions never starve runner heartbeats (#5219).
 *
 * Active/resumable sessions and live updates that overwrite a queued replay value drain ahead of
 * the archived backlog. `flushSession(id)` provides an O(1) per-session ordering barrier before
 * any subsequent command targeting that session runs.
 */
export class SessionPreferenceSyncQueue {
  private readonly pending = new Map<string, SessionPreferenceUpdate>();
  private readonly priority = new Set<string>();
  private drainHandle: ReturnType<typeof setImmediate> | null = null;
  private stopped = false;
  private readonly maxSessionsPerSlice: number;
  private readonly maxSliceMs: number;
  private readonly now: () => number;
  private readonly isPrioritySession?: (sessionId: string) => boolean;
  private readonly onError?: (sessionId: string, error: unknown) => void;

  constructor(
    private readonly apply: (sessionId: string, update: SessionPreferenceUpdate, prioritized?: boolean) => void,
    options: SessionPreferenceSyncQueueOptions = {},
  ) {
    this.maxSessionsPerSlice = Math.max(1, options.maxSessionsPerSlice ?? DEFAULT_MAX_SESSIONS_PER_SLICE);
    this.maxSliceMs = Math.max(1, options.maxSliceMs ?? DEFAULT_MAX_SLICE_MS);
    this.now = options.now ?? (() => performance.now());
    this.isPrioritySession = options.isPrioritySession;
    this.onError = options.onError;
  }

  get size(): number {
    return this.pending.size;
  }

  enqueue(sessionId: string, update: SessionPreferenceUpdate): void {
    if (this.stopped) return;
    const existing = this.pending.get(sessionId);
    let overwrote = false;
    if (existing) {
      if (update.artifactUploads !== undefined) {
        if (existing.artifactUploads !== undefined && existing.artifactUploads !== update.artifactUploads) overwrote = true;
        existing.artifactUploads = update.artifactUploads;
      }
      if (update.agentQuestions !== undefined) {
        if (existing.agentQuestions !== undefined && existing.agentQuestions !== update.agentQuestions) overwrote = true;
        existing.agentQuestions = update.agentQuestions;
      }
      if (update.projectMemory !== undefined) {
        if (existing.projectMemory !== undefined && JSON.stringify(existing.projectMemory) !== JSON.stringify(update.projectMemory)) {
          overwrote = true;
        }
        existing.projectMemory = update.projectMemory;
      }
    } else {
      this.pending.set(sessionId, { ...update });
    }
    if (overwrote || this.isPrioritySession?.(sessionId)) {
      this.priority.add(sessionId);
    }
    this.scheduleDrain();
  }

  /** Apply any queued preference update for `sessionId` immediately, preserving FIFO order before
   * a command targeting that session executes. */
  flushSession(sessionId: string): void {
    const update = this.pending.get(sessionId);
    if (!update) return;
    this.pending.delete(sessionId);
    const prioritized = this.priority.delete(sessionId);
    this.applySafely(sessionId, update, prioritized);
  }

  /** Discard any queued preference update for a session that is being deleted. */
  dropSession(sessionId: string): void {
    this.pending.delete(sessionId);
    this.priority.delete(sessionId);
  }

  /** Apply remaining queued entries synchronously up to an optional wall-clock budget (used on
   * graceful shutdown so prioritized live saves and active/resumable sessions reach SessionStore
   * ahead of archived backlogs without exhausting stop deadlines under slow storage). */
  flushAll(budgetMs?: number): void {
    const started = budgetMs !== undefined ? this.now() : 0;
    while (this.pending.size > 0) {
      if (budgetMs !== undefined && this.now() - started >= budgetMs) break;
      const next = this.shiftNext();
      if (!next) break;
      this.applySafely(next[0], next[1], next[2]);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.drainHandle) {
      clearImmediate(this.drainHandle);
      this.drainHandle = null;
    }
  }

  private shiftNext(): [string, SessionPreferenceUpdate, boolean] | undefined {
    while (this.priority.size > 0) {
      const id = this.priority.values().next().value;
      if (id === undefined) break;
      this.priority.delete(id);
      const update = this.pending.get(id);
      if (update) {
        this.pending.delete(id);
        return [id, update, true];
      }
    }
    const next = this.pending.entries().next();
    if (next.done) return undefined;
    const [sessionId, update] = next.value;
    this.pending.delete(sessionId);
    return [sessionId, update, false];
  }

  private scheduleDrain(): void {
    if (this.stopped || this.drainHandle || this.pending.size === 0) return;
    this.drainHandle = setImmediate(() => {
      this.drainHandle = null;
      this.drainSlice();
    });
    this.drainHandle.unref?.();
  }

  private drainSlice(): void {
    if (this.stopped) return;
    const started = this.now();
    let processed = 0;
    while (processed < this.maxSessionsPerSlice) {
      const next = this.shiftNext();
      if (!next) break;
      this.applySafely(next[0], next[1], next[2]);
      processed++;
      if (this.now() - started >= this.maxSliceMs) break;
    }
    if (this.pending.size > 0) this.scheduleDrain();
  }

  private applySafely(sessionId: string, update: SessionPreferenceUpdate, prioritized: boolean): void {
    try {
      this.apply(sessionId, update, prioritized);
    } catch (error) {
      if (this.onError) this.onError(sessionId, error);
      else throw error;
    }
  }
}

/** Flush queued preferences for any session referenced by a non-preference control-plane frame so
 * FIFO per-session ordering is preserved before that command runs (#5219). */
export function flushPreferenceSyncBarrier(
  queue: Pick<SessionPreferenceSyncQueue, "flushSession">,
  msg: ControlPlaneToRunner,
): void {
  if (
    msg.type === "set_session_artifact_uploads" ||
    msg.type === "set_session_agent_questions" ||
    msg.type === "set_session_project_memory" ||
    msg.type === "delete_session"
  ) {
    return;
  }
  if (msg.type === "fork_session") {
    if (msg.sourceSessionId) queue.flushSession(msg.sourceSessionId);
    if (msg.targetSessionId) queue.flushSession(msg.targetSessionId);
    return;
  }
  const targetSessionId =
    msg.type === "start_session" ? msg.spec?.sessionId
    : msg.type === "durable_session_command"
      ? (msg.command?.type === "start_session" ? msg.command.spec?.sessionId : msg.command?.sessionId)
    : "sessionId" in msg && typeof msg.sessionId === "string" ? msg.sessionId
    : undefined;
  if (targetSessionId) queue.flushSession(targetSessionId);
}
