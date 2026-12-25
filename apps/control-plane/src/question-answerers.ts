import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentQuestion, SessionEventPayload } from "@wollipog/protocol";

type QuestionRequest = Extract<SessionEventPayload, { kind: "question_request" }>;
type QuestionResolution = Extract<SessionEventPayload, { kind: "question_resolved" }>;

/** One submitted answer, by the question its command targets. `userId` is null when no member
 * submitted it. */
export interface SentQuestionAnswer {
  sessionId: string;
  /** An answer without one contests its whole request id. */
  occurrenceId: string | undefined;
  /** What the command names instead of an occurrence, for a recovered blocking question. */
  recoveryId?: string;
  requestId: string;
  async: boolean;
  questions: readonly AgentQuestion[];
  userId: string | null;
}

/** What a member answered. A blocking and an async question are never the same one, whatever their ids. */
const digestOf = (async: boolean, questions: unknown) =>
  createHash("sha256").update(JSON.stringify([async, questions])).digest("hex");

/** Whether a resolution can land on this question, by the transcript's own rule (web timeline.ts):
 * the latest question with its request id, unless both name an occurrence and the two differ. */
const resolves = (resolution: QuestionResolution, question: QuestionRequest) =>
  question.requestId === resolution.requestId &&
  (!resolution.occurrenceId || !question.occurrenceId || question.occurrenceId === resolution.occurrenceId);

/** The payload without the member a question resolution names. */
export function withoutAnswerer(payload: SessionEventPayload): SessionEventPayload {
  if (payload.kind !== "question_resolved" || payload.answeredByUserId === undefined) return payload;
  const { answeredByUserId: _unproven, ...rest } = payload;
  return rest;
}

/** Whether SQLite stores this id and compares it exactly. It replaces a lone surrogate, and its text
 * functions can stop at a NUL, so either could match an answer to another question's id. */
const storable = (id: string) => !/[\0\p{Cs}]/u.test(id);

interface AnswerRow {
  id: number;
  session_id: string;
  occurrence_id: string;
  request_id: string;
  question_digest: string;
  recovery_id: string | null;
  sent: number;
  question_seq: number | null;
}

/** Who answered each question, as the control plane sent it (#2605). The runner's `question_resolved`
 * repeats that member, and the transcript names them, so the control plane keeps its own record and
 * shows a member only where the two agree. The runner's value is never a fallback.
 *
 * Each resolution is decided once, when it is first stored. Stored events only ever gain later ones, so
 * the answers that could have settled it are among those already sent. It names a member only if they
 * answered the question it lands on, and every answer counted for its occurrence came from them.
 *
 * What holds: a named member sent an answer to that exact question before the resolution was stored, and no
 * other answer counted for that occurrence came from anyone else. Another answer can have been sent without
 * being counted there. Four cases are known, and none of them is handled:
 * 1. A blocking question's answer, a member's or a policy's, reaches a later question with the same request
 *    id that has not arrived here yet: the runner finds a blocking question by its request id alone, but
 *    the answer counts only for the occurrence it was given for.
 * 2. A member answers a runner's async card that carries a blocking question's recovery id. The command
 *    names no kind, so the runner can use it for the blocking question, but it counts only for the card.
 * 3. An answer given before the upgrade has no audit entry, and its question was not stored by then. It may
 *    have gone out before the upgrade, or still have been queued and gone out after it.
 * 4. A policy's answer was given before the upgrade, and its question was no longer stored by then. The
 *    upgrade reads only the audit log's resolutions, and a policy's answer is logged as a policy decision.
 * Cases 1 and 2 need a dishonest runner. In 3 and 4 an honest one names the member only if it used their
 * answer, because it repeats the member that came with it.
 *
 * Nothing shows which logged event a runner produced from an answer, or when it really logged it. A
 * dishonest runner can therefore attach the name of a member who did answer to a resolution of its own for
 * that same question. And when it has asked the same question again without that having arrived yet, an
 * answer counts for the asking the control plane has, so its member can be named on that earlier one. The
 * cost: a question asked again that a second member answers names nobody, even when the first answer failed,
 * because only the runner says that it did.
 *
 * Reading a history again proves nothing: where an earlier answer belongs in it is no longer known. So
 * replacing a stored history drops its names for good, a fork shows none for the answers it inherits,
 * and an answer sent before a replacement only contests later ones. */
export class QuestionAnswerers {
  constructor(private readonly db: DatabaseSync) {}

  /** Creating the table marks the upgrade: members stored before it rest on the runner's word alone,
   * so the same transaction removes them. Every later write is checked. Who answered the questions stored
   * by then is not known either, so each gets one sent answer by nobody, which keeps it neutral. The audit
   * log adds the request ids it shows as answered, other than by a policy. It never supplies a name. */
  static install(db: DatabaseSync): void {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_answerers'").get()) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      // user_id is '' for an answer no member submitted. question_seq is the stored question a sent answer
      // went to, or null when that is unknown: it then contests its occurrence, or its whole request id
      // when the occurrence is unknown ('') or its command named a recovery id instead.
      db.exec(`
        CREATE TABLE question_answerers (
          id INTEGER PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          command_id TEXT NOT NULL,
          occurrence_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          question_digest TEXT NOT NULL,
          user_id TEXT NOT NULL,
          recovery_id TEXT,
          sent INTEGER NOT NULL DEFAULT 0,
          question_seq INTEGER
        );
        CREATE INDEX idx_question_answerers_request ON question_answerers(session_id, request_id);
        CREATE INDEX idx_session_events_question_request ON session_events(session_id, seq) WHERE kind='question_request';
        UPDATE session_events SET payload=json_remove(payload, '$.answeredByUserId')
         WHERE kind='question_resolved'
           AND CASE WHEN json_valid(payload) THEN json_type(payload, '$.answeredByUserId') END IS NOT NULL;
        INSERT INTO question_answerers (session_id, command_id, occurrence_id, request_id, question_digest, user_id, sent)
        SELECT DISTINCT session_id, '', json_extract(payload, '$.occurrenceId'), json_extract(payload, '$.requestId'), '', '', 1
          FROM session_events
         WHERE kind='question_request' AND session_id IN (SELECT id FROM sessions) AND CASE WHEN json_valid(payload)
           THEN json_type(payload, '$.occurrenceId')='text' AND json_type(payload, '$.requestId')='text' END;
        INSERT INTO question_answerers (session_id, command_id, occurrence_id, request_id, question_digest, user_id, sent)
        SELECT DISTINCT session_id, '', '', request_id, '', '', 1 FROM governance_audit
         WHERE approval_kind='question' AND stage='resolution' AND outcome='answered' AND session_id IN (SELECT id FROM sessions);
      `);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Record who an answer is from, under the command that will carry it. It proves nothing until
   * `markSent`: a queued answer can still be cancelled. A recovered answer's command id can be used
   * again after that, so an answer that never went out under this one is dropped first. */
  record(answer: SentQuestionAnswer, commandId: string): void {
    this.db.prepare("DELETE FROM question_answerers WHERE session_id=? AND command_id=? AND sent=0")
      .run(answer.sessionId, commandId);
    if (!storable(answer.requestId)) return;
    this.db.prepare(
      `INSERT INTO question_answerers (session_id, command_id, occurrence_id, request_id, question_digest, user_id, recovery_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(answer.sessionId, commandId, answer.occurrenceId && storable(answer.occurrenceId) ? answer.occurrenceId : "",
      answer.requestId, digestOf(answer.async, answer.questions), answer.userId ?? "", answer.recoveryId ?? null);
  }

  /** `record` and `markSent` for an answer that goes out at once, without a durable command. */
  sendNow(answer: SentQuestionAnswer): (accepted: boolean) => void {
    const commandId = randomUUID();
    this.record(answer, commandId);
    return this.markSent(answer.sessionId, commandId);
  }

  /** Mark the command's answer sent, durably before the send, but bound to no question yet: a crash can
   * leave it unknown whether it went out, and an unbound answer only contests. Call the returned function
   * with the send's outcome in the same synchronous step. It binds an accepted answer to the question
   * it went to, and takes the mark back from a refused one. */
  markSent(sessionId: string, commandId: string): (accepted: boolean) => void {
    // A command id can be used again once the outbox has pruned its first use.
    const row = this.db.prepare(
      "SELECT * FROM question_answerers WHERE session_id=? AND command_id=? ORDER BY id DESC",
    ).get(sessionId, commandId) as AnswerRow | undefined;
    if (!row || row.sent) return () => {};
    const target = this.targetQuestion(row);
    const update = this.db.prepare("UPDATE question_answerers SET sent=?, question_seq=? WHERE id=?");
    update.run(1, null, row.id);
    return (accepted) => {
      if (accepted && target === null) return;
      try {
        update.run(accepted ? 1 : 0, accepted ? target : null, row.id);
      } catch {
        // The answer's own outcome stands. Unbound, it names nobody.
      }
    };
  }

  /** The stored question a command sent now goes to, or null when that is not certain. While the stored
   * history is incomplete, that question, and resolutions logged before this answer, can be missing. */
  private targetQuestion(row: AnswerRow): number | null {
    const history = this.db.prepare(
      "SELECT runner_history_epoch AS epoch FROM sessions WHERE id=? AND hydrated_seq>=runner_history_tail_seq",
    ).get(row.session_id) as { epoch: number | null } | undefined;
    if (!history) return null;
    let found: { seq: number; payload: string } | undefined;
    if (row.recovery_id === null) {
      // The latest question with the occurrence the answer was given for. The runner looks for the request id alone.
      found = this.db.prepare(
        `SELECT seq, payload FROM session_events WHERE session_id=? AND kind='question_request'
            AND json_extract(payload, '$.occurrenceId')=? ORDER BY seq DESC LIMIT 1`,
      ).get(row.session_id, row.occurrence_id) as typeof found;
    } else {
      // The runner's recovery id is the log epoch and sequence of one question. Any other form is not understood.
      const [, epoch, seq] = /^question:(0|[1-9]\d{0,14}):([1-9]\d{0,14})$/u.exec(row.recovery_id) ?? [];
      if (epoch === undefined || Number(epoch) !== history.epoch) return null;
      found = this.db.prepare(
        "SELECT seq, payload FROM session_events WHERE session_id=? AND kind='question_request' AND runner_seq=?",
      ).get(row.session_id, Number(seq)) as typeof found;
    }
    if (!found) return null;
    const question = JSON.parse(found.payload) as QuestionRequest;
    return question.occurrenceId === row.occurrence_id && question.requestId === row.request_id &&
      digestOf(question.async === true, question.questions) === row.question_digest ? found.seq : null;
  }

  /** The stored history was dropped to be read again, so no sent answer can be placed in it. */
  historyReset(sessionId: string): void {
    this.db.prepare("UPDATE question_answerers SET question_seq=NULL WHERE session_id=?").run(sessionId);
  }

  /** The payload to store as the session's next event, in the transaction that stores it. Unchanged
   * unless it names a member this does not prove. */
  verifyNext(sessionId: string, payload: SessionEventPayload): SessionEventPayload {
    if (payload.kind !== "question_resolved" || payload.answeredByUserId === undefined) return payload;
    return this.proves(sessionId, payload) ? payload : withoutAnswerer(payload);
  }

  private proves(sessionId: string, resolution: QuestionResolution): boolean {
    // The runner's payload is untrusted JSON: a value of another type cannot name a member.
    const { answered, answeredByUserId: userId, resolvedByParentSessionId } = resolution;
    if (answered !== true || resolvedByParentSessionId !== undefined || typeof userId !== "string" || !userId) return false;
    // Without an answer to a known question there is nothing to prove, so the history is not searched.
    if (!this.db.prepare("SELECT 1 FROM question_answerers WHERE session_id=? AND user_id=? AND question_seq IS NOT NULL")
      .get(sessionId, userId)) return false;
    const question = this.resolvedQuestion(sessionId, resolution);
    if (!question) return false;
    // Any answer sent for the occurrence could have settled this too: the runner may already have asked
    // again when it went out. So could one whose occurrence is unknown. The class comment lists what this misses.
    const answers = this.db.prepare(
      `SELECT user_id, question_seq FROM question_answerers
        WHERE session_id=? AND request_id=? AND sent=1
          AND (occurrence_id IN ('', ?) OR (recovery_id IS NOT NULL AND question_seq IS NULL))`,
    ).all(sessionId, resolution.requestId, question.occurrenceId) as Array<{ user_id: string; question_seq: number | null }>;
    return answers.every((answer) => answer.user_id === userId) && answers.some((answer) => answer.question_seq === question.seq);
  }

  /** The stored question the session's next resolution lands on, when it logged a usable occurrence. */
  private resolvedQuestion(sessionId: string, resolution: QuestionResolution): { seq: number; occurrenceId: string } | undefined {
    const { requestId, occurrenceId: named } = resolution;
    if (typeof requestId !== "string" || (named !== undefined && typeof named !== "string")) return undefined;
    const rows = this.db.prepare(
      `SELECT seq, payload FROM session_events
        WHERE session_id=? AND kind='question_request' AND json_extract(payload, '$.requestId')=? ORDER BY seq DESC`,
    ).iterate(sessionId, requestId) as IterableIterator<{ seq: number; payload: string }>;
    for (const { seq, payload } of rows) {
      const question = JSON.parse(payload) as QuestionRequest;
      if (!resolves(resolution, question)) continue;
      const { occurrenceId } = question;
      return typeof occurrenceId === "string" && occurrenceId && storable(occurrenceId) && storable(requestId)
        ? { seq, occurrenceId } : undefined;
    }
    return undefined;
  }
}
