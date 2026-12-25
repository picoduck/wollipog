import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentQuestion, SessionEventPayload } from "@wollipog/protocol";

type QuestionRequest = Extract<SessionEventPayload, { kind: "question_request" }>;
type QuestionResolution = Extract<SessionEventPayload, { kind: "question_resolved" }>;

/** One submitted answer, with the occurrence its command targets. `userId` is null when no member
 * submitted it. */
export interface SentQuestionAnswer {
  sessionId: string;
  occurrenceId: string;
  requestId: string;
  questions: readonly AgentQuestion[];
  userId: string | null;
}

const digestOf = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex");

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

/** Who answered each question, as the control plane sent it (#2605). The runner's `question_resolved`
 * repeats that member, and the transcript names them, so the control plane keeps its own record and
 * shows a member only where the two agree. The runner's value is never a fallback.
 *
 * Each resolution is decided once, when it is first stored. Stored events only ever gain later ones, so
 * the answers that could have settled it are those already sent for the question it lands on. It names a
 * member only if all of those came from that member.
 *
 * The guarantee: a named member sent an answer to that exact question before the resolution was stored,
 * and no other member did. The limit: nothing shows which logged resolution a runner produced from that
 * answer, or when it really logged it. A dishonest runner can therefore attach the name of a member who
 * did answer to a resolution of its own for that same question.
 *
 * The exception: the command for a blocking question recovered after a provider restart carries the
 * runner's own recovery id, not an occurrence. Which asking that answer belongs to rests on the runner's
 * card, so a dishonest runner could put the name on another asking with the same request id and question.
 *
 * Reading a history again proves nothing: where an earlier answer belongs in it is no longer known. So
 * replacing a stored history drops its names for good, a fork shows none for the answers it inherits,
 * and an answer sent before a replacement only contests later ones. */
export class QuestionAnswerers {
  constructor(private readonly db: DatabaseSync) {}

  /** Creating the table marks the upgrade: members stored before it rest on the runner's word alone,
   * so the same transaction removes them. Every later write is checked. Who answered the questions stored
   * by then is not known either, so each gets one sent answer by nobody, which keeps it neutral. */
  static install(db: DatabaseSync): void {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_answerers'").get()) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      // user_id is '' for an answer no member submitted. question_seq is the stored question a sent answer
      // went to, or null when that is unknown.
      db.exec(`
        CREATE TABLE question_answerers (
          id INTEGER PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          command_id TEXT NOT NULL,
          occurrence_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          question_digest TEXT NOT NULL,
          user_id TEXT NOT NULL,
          sent INTEGER NOT NULL DEFAULT 0,
          question_seq INTEGER
        );
        CREATE INDEX idx_question_answerers_occurrence ON question_answerers(session_id, occurrence_id);
        CREATE INDEX idx_session_events_question_request ON session_events(session_id, seq) WHERE kind='question_request';
        UPDATE session_events SET payload=json_remove(payload, '$.answeredByUserId')
         WHERE kind='question_resolved'
           AND CASE WHEN json_valid(payload) THEN json_type(payload, '$.answeredByUserId') END IS NOT NULL;
        INSERT INTO question_answerers (session_id, command_id, occurrence_id, request_id, question_digest, user_id, sent)
        SELECT DISTINCT session_id, '', json_extract(payload, '$.occurrenceId'), '', '', '', 1 FROM session_events
         WHERE kind='question_request' AND session_id IN (SELECT id FROM sessions)
           AND CASE WHEN json_valid(payload) THEN json_type(payload, '$.occurrenceId') END='text';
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
    if (!storable(answer.occurrenceId) || !storable(answer.requestId)) return;
    this.db.prepare(
      `INSERT INTO question_answerers (session_id, command_id, occurrence_id, request_id, question_digest, user_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(answer.sessionId, commandId, answer.occurrenceId, answer.requestId, digestOf(answer.questions), answer.userId ?? "");
  }

  /** Mark the command's answer sent, durably before the send, but bound to no question yet: a crash can
   * leave it unknown whether it went out, and an unbound answer only contests. Call the returned function
   * with the send's outcome in the same synchronous step. It binds an accepted answer to the question
   * it went to, and takes the mark back from a refused one. */
  markSent(sessionId: string, commandId: string): (accepted: boolean) => void {
    // A command id can be used again once the outbox has pruned its first use.
    const row = this.db.prepare(
      `SELECT id, occurrence_id, request_id, question_digest, sent
         FROM question_answerers WHERE session_id=? AND command_id=? ORDER BY id DESC`,
    ).get(sessionId, commandId) as
      { id: number; occurrence_id: string; request_id: string; question_digest: string; sent: number } | undefined;
    if (!row || row.sent) return () => {};
    // An answer goes to its occurrence's latest question. While the stored history is incomplete that
    // question, and resolutions logged before this answer, can still be missing.
    const latest = this.db.prepare(
      `SELECT seq, payload FROM session_events WHERE session_id=? AND kind='question_request'
          AND json_extract(payload, '$.occurrenceId')=? ORDER BY seq DESC LIMIT 1`,
    ).get(sessionId, row.occurrence_id) as { seq: number; payload: string } | undefined;
    const question = latest && JSON.parse(latest.payload) as QuestionRequest;
    const known = question && question.occurrenceId === row.occurrence_id &&
      question.requestId === row.request_id && digestOf(question.questions) === row.question_digest &&
      this.db.prepare("SELECT 1 FROM sessions WHERE id=? AND hydrated_seq>=runner_history_tail_seq").get(sessionId);
    const update = this.db.prepare("UPDATE question_answerers SET sent=?, question_seq=? WHERE id=?");
    update.run(1, null, row.id);
    return (accepted) => {
      if (accepted && !known) return;
      try {
        update.run(accepted ? 1 : 0, accepted ? latest!.seq : null, row.id);
      } catch {
        // The answer's own outcome stands. Unbound, it names nobody.
      }
    };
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
    // An answer whose question is unknown could have settled this resolution too.
    const answers = this.db.prepare(
      `SELECT user_id, question_seq FROM question_answerers
        WHERE session_id=? AND occurrence_id=? AND sent=1 AND (question_seq=? OR question_seq IS NULL)`,
    ).all(sessionId, question.occurrenceId, question.seq) as Array<{ user_id: string; question_seq: number | null }>;
    return answers.every((answer) => answer.user_id === userId) && answers.some((answer) => answer.question_seq !== null);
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
