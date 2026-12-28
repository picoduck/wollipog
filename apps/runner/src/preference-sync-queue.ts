import { performance } from "node:perf_hooks";
import type {
  AgentQuestionPreference,
  ArtifactUploadPreference,
  ControlPlaneToRunner,
  SessionProjectMemory,
} from "@wollipog/protocol";

export type SessionPreferencePriority = "high" | "medium" | "normal";

export interface SessionPreferenceUpdate {
  artifactUploads?: ArtifactUploadPreference;
  agentQuestions?: AgentQuestionPreference;
  promptSuggestions?: boolean;
  projectMemory?: SessionProjectMemory;
}

export interface SessionPreferenceSyncQueueOptions {
  /** Maximum sessions applied in one event-loop turn. */
  maxSessionsPerSlice?: number;
  /** Maximum wall-clock milliseconds spent applying preferences before yielding to heartbeats/I/O. */
  maxSliceMs?: number;
  now?: () => number;
  /** Optional memory-only classifier ordering live/confirmed-recovery sessions ("high") ahead of
   * pending orphan-discovery sessions ("medium") and archived/stopped replay backlogs ("normal"). */
  getSessionPriority?: (sessionId: string, update?: SessionPreferenceUpdate) => SessionPreferencePriority;
  onError?: (sessionId: string, error: unknown) => void;
}

const DEFAULT_MAX_SESSIONS_PER_SLICE = 32;
const DEFAULT_MAX_SLICE_MS = 8;

/**
 * Coalesces per-session preference replay frames (`set_session_artifact_uploads`,
 * `set_session_agent_questions`, `set_session_prompt_suggestions`, `set_session_project_memory`) and
 * drains them in small time-bounded slices so thousands of retained sessions never starve runner heartbeats (#5219).
 *
 * Priority order: live overwrites and active/confirmed-recovery sessions ("high") drain ahead of
 * sessions with pending startup discovery ("medium"), which drain ahead of archived/stopped
 * replay backlogs ("normal"). `flushSession(id)` provides an O(1) per-session ordering barrier
 * before any subsequent command targeting that session runs.
 */
export class SessionPreferenceSyncQueue {
  private readonly pending = new Map<string, SessionPreferenceUpdate>();
  private readonly highPriority = new Set<string>();
  private readonly mediumPriority = new Set<string>();
  private drainHandle: ReturnType<typeof setImmediate> | null = null;
  private stopped = false;
  private readonly maxSessionsPerSlice: number;
  private readonly maxSliceMs: number;
  private readonly now: () => number;
  private readonly getSessionPriority?: (
    sessionId: string,
    update?: SessionPreferenceUpdate,
  ) => SessionPreferencePriority;
  private readonly onError?: (sessionId: string, error: unknown) => void;

  constructor(
    private readonly apply: (
      sessionId: string,
      update: SessionPreferenceUpdate,
      priority?: SessionPreferencePriority,
    ) => void,
    options: SessionPreferenceSyncQueueOptions = {},
  ) {
    this.maxSessionsPerSlice = Math.max(1, options.maxSessionsPerSlice ?? DEFAULT_MAX_SESSIONS_PER_SLICE);
    this.maxSliceMs = Math.max(1, options.maxSliceMs ?? DEFAULT_MAX_SLICE_MS);
    this.now = options.now ?? (() => performance.now());
    this.getSessionPriority = options.getSessionPriority;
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
      if (update.promptSuggestions !== undefined) {
        if (existing.promptSuggestions !== undefined && existing.promptSuggestions !== update.promptSuggestions) overwrote = true;
        existing.promptSuggestions = update.promptSuggestions;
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
    const current = this.pending.get(sessionId)!;
    const tier: SessionPreferencePriority = overwrote
      ? "high"
      : (this.getSessionPriority?.(sessionId, current) ?? "normal");
    if (tier === "high") {
      this.highPriority.add(sessionId);
      this.mediumPriority.delete(sessionId);
    } else if (tier === "medium" && !this.highPriority.has(sessionId)) {
      this.mediumPriority.add(sessionId);
    }
    this.scheduleDrain();
  }

  /** Apply any queued preference update for `sessionId` immediately, preserving FIFO order before
   * a command targeting that session executes. */
  flushSession(sessionId: string): void {
    const update = this.pending.get(sessionId);
    if (!update) return;
    this.pending.delete(sessionId);
    const isHigh = this.highPriority.delete(sessionId);
    const isMedium = this.mediumPriority.delete(sessionId);
    let priority: SessionPreferencePriority = isHigh ? "high" : isMedium ? "medium" : "normal";
    if (priority !== "high" && this.getSessionPriority) {
      const current = this.getSessionPriority(sessionId, update);
      if (current === "high" || (current === "medium" && priority === "normal")) {
        priority = current;
      }
    }
    this.applySafely(sessionId, update, priority);
  }

  /** Discard any queued preference update for a session that is being deleted. */
  dropSession(sessionId: string): void {
    this.pending.delete(sessionId);
    this.highPriority.delete(sessionId);
    this.mediumPriority.delete(sessionId);
  }

  /** Apply remaining queued entries synchronously up to an optional wall-clock budget (used on
   * graceful shutdown so high-priority live saves and active/resumable sessions reach SessionStore
   * ahead of pending discovery and archived backlogs without exhausting stop deadlines under slow
   * storage). Re-evaluates dynamic session priority once before draining so entries promoted after
   * enqueue (e.g. WSL discovery confirming orphaned work) drain in their upgraded tier. */
  flushAll(budgetMs?: number): void {
    this.reclassifyPending();
    const started = budgetMs !== undefined ? this.now() : 0;
    while (this.pending.size > 0) {
      if (budgetMs !== undefined && this.now() - started >= budgetMs) break;
      const next = this.shiftNext();
      if (!next) break;
      this.applySafely(next[0], next[1], next[2]);
    }
  }

  /** Promote any queued entry whose session priority upgraded since enqueue (e.g. async discovery
   * confirming orphaned work or a pending store write being overwritten). Never demotes an entry
   * already promoted to high priority. */
  private reclassifyPending(): void {
    if (!this.getSessionPriority || this.pending.size === 0) return;
    for (const [id, update] of this.pending) {
      if (this.highPriority.has(id)) continue;
      const tier = this.getSessionPriority(id, update);
      if (tier === "high") {
        this.highPriority.add(id);
        this.mediumPriority.delete(id);
      } else if (tier === "medium") {
        this.mediumPriority.add(id);
      } else {
        this.mediumPriority.delete(id);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.drainHandle) {
      clearImmediate(this.drainHandle);
      this.drainHandle = null;
    }
  }

  private shiftNext(): [string, SessionPreferenceUpdate, SessionPreferencePriority] | undefined {
    while (this.highPriority.size > 0) {
      const id = this.highPriority.values().next().value;
      if (id === undefined) break;
      this.highPriority.delete(id);
      this.mediumPriority.delete(id);
      const update = this.pending.get(id);
      if (update) {
        this.pending.delete(id);
        return [id, update, "high"];
      }
    }
    while (this.mediumPriority.size > 0) {
      const id = this.mediumPriority.values().next().value;
      if (id === undefined) break;
      this.mediumPriority.delete(id);
      const update = this.pending.get(id);
      if (update) {
        this.pending.delete(id);
        return [id, update, "medium"];
      }
    }
    const next = this.pending.entries().next();
    if (next.done) return undefined;
    const [sessionId, update] = next.value;
    this.pending.delete(sessionId);
    return [sessionId, update, "normal"];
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

  private applySafely(
    sessionId: string,
    update: SessionPreferenceUpdate,
    priority: SessionPreferencePriority,
  ): void {
    try {
      this.apply(sessionId, update, priority);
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
    msg.type === "set_session_prompt_suggestions" ||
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
