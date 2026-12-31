import { createHash } from "node:crypto";
import {
  isTerminal, pendingRequests, removePendingRequest,
  type AnswerQuestionMessage, type PendingApproval, type ResolvePermissionMessage,
  type SessionSnapshot, type SessionView,
} from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import type { Hub } from "./hub.js";

type Answer = AnswerQuestionMessage | ResolvePermissionMessage;

// Exclude control-plane annotations such as requestedAt, but bind the actual
// question, tool input and every choice. A changed request needs a fresh decision.
function subject(request: PendingApproval): string {
  return createHash("sha256").update(JSON.stringify([request.kind ?? "permission", request.title,
    request.options, request.context, request.questions, request.ownerToolUseId])).digest("hex");
}

/** The provider owns the request. A successful socket write is not proof that it
 * received the answer. Keep the intent until a runner inventory no longer names
 * the occurrence. A reused provider request id alone must never authorize delivery. */
export class BackgroundAnswers {
  constructor(private readonly db: ControlPlaneDb, private readonly hub: Hub) {}

  send(session: SessionView, pending: PendingApproval, answer: Answer, retry = true): boolean {
    const occurrence = pending.occurrenceId;
    if (!occurrence || pending.recoveryReason || !this.hub.isRunnerOnline(session.runnerId)) {
      return this.hub.sendToRunner(session.runnerId, answer);
    }
    const message = { ...answer, occurrenceId: occurrence };
    // Never persist secret input or retry a consumed one-shot admission. A null payload still masks older in-flight snapshots
    // until the next connection can establish whether the runner received the answer.
    const payload = !retry || pending.questions?.some(q => q.secret) ? null : JSON.stringify(message);
    const inserted = this.db.raw().prepare(
      "INSERT OR IGNORE INTO background_answers(session_id, runner_id, occurrence_id, request_id, subject, payload) VALUES (?,?,?,?,?,?)",
    ).run(session.id, session.runnerId, occurrence, pending.requestId, subject(pending), payload);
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
