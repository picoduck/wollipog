import { createHash } from "node:crypto";
import {
  isTerminal, pendingRequests, removePendingRequest,
  type AnswerQuestionMessage, type PendingApproval, type ResolvePermissionMessage,
  type SessionEventPayload, type SessionSnapshot, type SessionView,
} from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import type { Hub } from "./hub.js";

type Answer = AnswerQuestionMessage | ResolvePermissionMessage;
type ProbeRequests = Map<string, { occurrence: string; epoch: number; seq: number }>;

// Exclude control-plane annotations such as requestedAt, but bind the actual
// question, tool input and every choice. A changed request needs a fresh decision.
function subject(request: PendingApproval): string {
  return createHash("sha256").update(JSON.stringify([request.kind ?? "permission", request.title,
    request.options, request.context, request.questions, request.ownerToolUseId])).digest("hex");
}

/** Bind a dismiss-only card to the original request so its answer can be
 * reconciled even though the visible choices and explanation have changed. */
export function requireHistoryForPermission(request: PendingApproval): void {
  const optionId = "dismiss-unverified:" + subject(request);
  request.humanRequired = true;
  request.options = [{ optionId, name: "Dismiss", kind: "reject_once" }];
  request.title = "Session history unavailable. Dismiss this request and retry when history is available. " + request.title;
}

export function historyDismissalSubject(request: PendingApproval): string | undefined {
  const [option] = request.options;
  if (!request.humanRequired || request.options.length !== 1 || option?.kind !== "reject_once") return;
  return /^dismiss-unverified:([a-f0-9]{64})$/.exec(option.optionId)?.[1];
}

/** The provider owns the request. A successful socket write is not proof that it
 * received the answer. Keep the intent until a runner inventory no longer names
 * the occurrence. A reused provider request id alone must never authorize delivery. */
export class BackgroundAnswers {
  constructor(private readonly db: ControlPlaneDb, private readonly hub: Hub) {}

  // A forced history probe bypasses the frame queue and can win the race with
  // a live request. Remember only its coordinates, never the question or tool
  // input. Authority still comes from the matching frame on this connection.
  private readonly ahead = new WeakMap<object, Map<string, ProbeRequests>>();

  noteProbeEvent(connection: object, id: string, payload: SessionEventPayload, epoch: number, seq: number): void {
    if (payload.kind === "permission_resolved" || payload.kind === "question_resolved") {
      const pending = this.ahead.get(connection)?.get(id);
      if (pending && (pending.get(payload.requestId)?.seq ?? Infinity) < seq) pending.delete(payload.requestId);
      return;
    }
    if ((payload.kind !== "permission_request" && payload.kind !== "question_request") || !payload.occurrenceId) return;
    const sessions = this.ahead.get(connection) ?? new Map<string, ProbeRequests>();
    const pending: ProbeRequests = sessions.get(id) ?? new Map();
    pending.set(payload.requestId, { occurrence: payload.occurrenceId, epoch, seq });
    sessions.set(id, pending);
    this.ahead.set(connection, sessions);
  }

  takeProbedRequest(runnerId: string, id: string, request: PendingApproval, epoch: number | null, seq: number): boolean {
    const connection = this.hub.runnerConnection(runnerId);
    const pending = connection && this.ahead.get(connection)?.get(id);
    const match = pending?.get(request.requestId);
    if (!pending || !match || match.epoch !== epoch || match.seq !== seq || match.occurrence !== request.occurrenceId) return false;
    return pending.delete(request.requestId);
  }

  forgetProbe(runnerId: string, id: string, snapshot: SessionSnapshot): void {
    if (snapshot.historyEpoch == null) return;
    const connection = this.hub.runnerConnection(runnerId);
    const sessions = connection && this.ahead.get(connection);
    const pending = sessions?.get(id);
    if (!sessions || !pending) return;
    // An earlier paced snapshot may be queued in front of the live frame too.
    for (const [key, request] of pending) {
      if (request.epoch !== snapshot.historyEpoch || request.seq <= snapshot.seq) pending.delete(key);
    }
    if (!pending.size) sessions.delete(id);
  }

  send(session: SessionView, pending: PendingApproval, answer: Answer, retry = true): boolean {
    const occurrence = pending.occurrenceId;
    if (!occurrence || pending.recoveryReason || !this.hub.isRunnerOnline(session.runnerId)) {
      return this.hub.sendToRunner(session.runnerId, answer);
    }
    const dismissal = answer.type === "resolve_permission" ? historyDismissalSubject(pending) : undefined;
    const message = dismissal && answer.type === "resolve_permission"
      ? { ...answer, occurrenceId: occurrence, optionId: null } : { ...answer, occurrenceId: occurrence };
    // Never persist secret input or retry a consumed one-shot admission. A null payload still masks older in-flight snapshots
    // until the next connection can establish whether the runner received the answer.
    const payload = !retry || pending.questions?.some(q => q.secret) ? null : JSON.stringify(message);
    const inserted = this.db.raw().prepare(
      "INSERT OR IGNORE INTO background_answers(session_id, runner_id, occurrence_id, request_id, subject, payload) VALUES (?,?,?,?,?,?)",
    ).run(session.id, session.runnerId, occurrence, pending.requestId, dismissal ?? subject(pending), payload);
    if (!inserted.changes) return false;
    if (this.hub.sendToRunner(session.runnerId, message)) return true;
    this.clear(session.id, occurrence);
    return false;
  }

  private clear(id: string, occurrence: string): void {
    this.db.raw().prepare("DELETE FROM background_answers WHERE session_id=? AND occurrence_id=?").run(id, occurrence);
  }

  /** An HTTP answer sent during policy replay already targets the new socket. */
  pending(runnerId: string): ReadonlySet<string> {
    const rows = this.db.raw().prepare("SELECT session_id, occurrence_id FROM background_answers WHERE runner_id=?")
      .all(runnerId) as Array<{ session_id: string; occurrence_id: string }>;
    return new Set(rows.map(row => JSON.stringify([row.session_id, row.occurrence_id])));
  }

  /** At most once per registration, for answers sent on earlier connections.
   * Never carry an answer across a restart recovery, stop, deletion or ownership change. */
  rejoin(runnerId: string, snapshots: readonly SessionSnapshot[], priorAnswers?: ReadonlySet<string>): void {
    const due = this.db.raw().prepare(
      "SELECT session_id, request_id, occurrence_id, subject, payload FROM background_answers WHERE runner_id=?",
    ).all(runnerId) as Array<{ session_id: string; request_id: string; occurrence_id: string; subject: string; payload: string | null }>;
    if (!due.length) return;
    const inventory = new Map(snapshots.map(s => [s.id, s]));
    for (const row of due) {
      const id = row.session_id;
      if (priorAnswers && !priorAnswers.has(JSON.stringify([id, row.occurrence_id]))) continue;
      const current = pendingRequests(inventory.get(id)?.pendingApproval).find(p =>
        p.occurrenceId === row.occurrence_id && p.requestId === row.request_id);
      const session = this.db.getSession(id);
      if (!current || current.recoveryReason || !row.payload || subject(current) !== row.subject ||
          session?.runnerId !== runnerId || session.archived || isTerminal(session.status) ||
          isTerminal(inventory.get(id)!.status) || (current.expiresAt != null && current.expiresAt <= Date.now()) ||
          this.db.hasSessionStopIntent(id) || this.db.isTombstoned(id)) {
        this.clear(id, row.occurrence_id);
        continue;
      }
      const answer = JSON.parse(row.payload) as Answer;
      // An offline hook now owns the turn. Never retry a prior allow through
      // that barrier. The ordinary recovery path must reject this permission.
      if (session.pendingApproval?.kind === "policy_hook" && answer.type === "resolve_permission" &&
          answer.optionId !== null && !current.options.some(o => o.optionId === answer.optionId && o.kind === "reject_once")) {
        this.clear(id, row.occurrence_id);
        continue;
      }
      this.hub.sendToRunner(runnerId, answer);
    }
  }

  /** A paced snapshot can already be in flight when the user answers. */
  project(runnerId: string, snapshot: SessionSnapshot): SessionSnapshot {
    let pending = snapshot.pendingApproval;
    for (const request of pendingRequests(pending)) {
      if (request.occurrenceId && this.db.raw().prepare(
        "SELECT 1 FROM background_answers WHERE session_id=? AND runner_id=? AND occurrence_id=? AND request_id=?",
      ).get(snapshot.id, runnerId, request.occurrenceId, request.requestId)) {
        pending = removePendingRequest(pending, request.requestId);
      }
    }
    if (pending === snapshot.pendingApproval) return snapshot;
    return { ...snapshot, pendingApproval: pending,
      status: snapshot.status === "input_required" && !pendingRequests(pending).some(p => !p.async)
        ? "running" : snapshot.status };
  }
}
