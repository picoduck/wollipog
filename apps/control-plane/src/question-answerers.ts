import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentQuestion, SessionEventPayload } from "@wollipog/protocol";

type QuestionRequest = Extract<SessionEventPayload, { kind: "question_request" }>;
type QuestionResolution = Extract<SessionEventPayload, { kind: "question_resolved" }>;

/** One submitted answer. `userId` is null when no member submitted it. */
export interface SentQuestionAnswer {
  sessionId: string;
  occurrenceId: string;
  requestId: string;
  questions: readonly AgentQuestion[];
  userId: string | null;
}

const questionDigest = (questions: unknown) =>
  createHash("sha256").update(JSON.stringify(questions) ?? "").digest("hex");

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

/** Who answered each question, as the control plane sent it (#2605). The runner's `question_resolved`
 * repeats that member, and the transcript names them, so the control plane keeps its own record and
 * shows a member only where the two agree. The runner's value is never a fallback: a resolution
 * without exactly one matching sent answer names nobody.
 *
 * A record names one asking: the occurrence, how many times the history had logged it (a runner asks
 * again after an undelivered answer), and a digest of the question. So neither a reused request id, a
 * later asking, nor other content under a copied occurrence id can inherit a member. Asking 0 marks an
 * occurrence whose askings cannot be numbered reliably, and leaves all of them unnamed. */
export class QuestionAnswerers {
  constructor(private readonly db: DatabaseSync) {}

  /** Creating the table marks the upgrade: members stored before it rest on the runner's word alone,
   * so the same transaction removes them. Every later write is checked. */
  static install(db: DatabaseSync): void {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_answerers'").get()) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      // user_id is '' for an answer no member submitted.
      db.exec(`
        CREATE TABLE question_answerers (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          occurrence_id TEXT NOT NULL,
          asking INTEGER NOT NULL,
          request_id TEXT NOT NULL,
          question_digest TEXT NOT NULL,
          user_id TEXT NOT NULL,
          command_id TEXT NOT NULL,
          sent INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (session_id, occurrence_id, asking, request_id, question_digest, user_id)
        ) WITHOUT ROWID;
        UPDATE session_events SET payload=json_remove(payload, '$.answeredByUserId')
         WHERE kind='question_resolved'
           AND CASE WHEN json_valid(payload) THEN json_type(payload, '$.answeredByUserId') END IS NOT NULL;
      `);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Record who an answer is from, under the command that will carry it. It proves nothing until
   * `markSent`: a queued answer can still be cancelled. */
  record(answer: SentQuestionAnswer, commandId: string): void {
    // The question on the card is the latest asking, which only a complete history can number.
    const complete = this.db.prepare("SELECT 1 FROM sessions WHERE id=? AND hydrated_seq>=runner_history_tail_seq")
      .get(answer.sessionId) !== undefined;
    const asking = complete ? this.asking(answer.sessionId, answer.occurrenceId) : 0;
    this.db.prepare(
      `INSERT INTO question_answerers
         (session_id, occurrence_id, asking, request_id, question_digest, user_id, command_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET command_id=excluded.command_id`,
    ).run(answer.sessionId, answer.occurrenceId, asking, answer.requestId, questionDigest(answer.questions),
      answer.userId ?? "", commandId);
  }

  /** Let the command's answer prove its member, durably before the send. Returns a function that
   * takes that back when the send is refused. */
  markSent(sessionId: string, commandId: string): () => void {
    const row = this.db.prepare(
      "SELECT occurrence_id, asking FROM question_answerers WHERE session_id=? AND command_id=? AND sent=0",
    ).get(sessionId, commandId) as { occurrence_id: string; asking: number } | undefined;
    if (!row) return () => {};
    // With an earlier answer to the same asking, either could have settled it, so it names nobody
    // from now on, including where a member is already stored. A refused send does not undo that.
    const contested = !row.asking || this.sentAnswers(sessionId, row.occurrence_id, row.asking).length > 0;
    if (contested) this.forgetStoredMembers(sessionId, row.occurrence_id, row.asking);
    const setSent = (sent: 0 | 1) => {
      this.db.prepare("UPDATE question_answerers SET sent=? WHERE session_id=? AND command_id=?").run(sent, sessionId, commandId);
    };
    setSent(1);
    return () => { if (!contested) setSent(0); };
  }

  /** A fork repeats its source's history through one turn's checkpoint. Only the answers whose
   * checked resolution is part of that history are the fork's too. */
  copyToFork(sourceSessionId: string, sourceTurn: number, targetSessionId: string): void {
    const { cutoff } = this.db.prepare(
      `SELECT MIN(seq) AS cutoff FROM session_events
        WHERE session_id=? AND kind='conversation_checkpoint' AND json_extract(payload, '$.turn')=?`,
    ).get(sourceSessionId, sourceTurn) as { cutoff: number | null };
    if (cutoff === null) return;
    const copy = this.db.prepare(
      `INSERT OR IGNORE INTO question_answerers
         (session_id, occurrence_id, asking, request_id, question_digest, user_id, command_id, sent)
       SELECT ?, occurrence_id, asking, request_id, question_digest, user_id, command_id, sent
         FROM question_answerers WHERE session_id=? AND occurrence_id=? AND asking IN (?, 0) AND sent=1`,
    );
    for (const { seq, occurrenceId, asking } of this.namedAskings(sourceSessionId)) {
      if (seq < cutoff) copy.run(targetSessionId, sourceSessionId, occurrenceId, asking);
    }
  }

  /** Events about to leave the stored history for good. The questions among them no longer count
   * towards a later asking, so their occurrences name nobody from here on. */
  forgetAskings(eventIds: readonly number[]): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO question_answerers
         (session_id, occurrence_id, asking, request_id, question_digest, user_id, command_id, sent)
       SELECT session_id, json_extract(payload, '$.occurrenceId'), 0, '', '', '', '', 1 FROM session_events
        WHERE id IN (SELECT value FROM json_each(?)) AND kind='question_request'
          AND json_type(payload, '$.occurrenceId')='text'`,
    ).run(JSON.stringify(eventIds));
  }

  /** The payload to store for the session's next event. Unchanged unless it names a member the
   * record does not prove for the stored question it resolves. */
  verifyNext(sessionId: string, payload: SessionEventPayload): SessionEventPayload {
    if (payload.kind !== "question_resolved" || payload.answeredByUserId === undefined) return payload;
    return this.proves(sessionId, payload) ? payload : withoutAnswerer(payload);
  }

  private proves(sessionId: string, resolution: QuestionResolution): boolean {
    // The runner's payload is untrusted JSON: a value of another type cannot name a member.
    if (resolution.answered !== true || resolution.resolvedByParentSessionId !== undefined ||
        typeof resolution.answeredByUserId !== "string" || !resolution.answeredByUserId ||
        typeof resolution.requestId !== "string" ||
        (resolution.occurrenceId !== undefined && typeof resolution.occurrenceId !== "string")) return false;
    // Without a record there is nothing to prove, so the history is searched only when one exists.
    if (!this.db.prepare("SELECT 1 FROM question_answerers WHERE session_id=? AND request_id=? AND user_id=? AND sent=1")
      .get(sessionId, resolution.requestId, resolution.answeredByUserId)) return false;
    const asked = this.resolvedAsking(sessionId, resolution);
    if (!asked) return false;
    const answers = this.sentAnswers(sessionId, asked.occurrenceId, asked.asking);
    return answers.length === 1 && answers[0]!.asking === asked.asking && answers[0]!.user_id === resolution.answeredByUserId &&
      answers[0]!.request_id === resolution.requestId &&
      answers[0]!.question_digest === questionDigest(asked.questions);
  }

  /** The sent answers that could have settled an asking. */
  private sentAnswers(sessionId: string, occurrenceId: string, asking: number) {
    return this.db.prepare(
      `SELECT asking, request_id, question_digest, user_id FROM question_answerers
        WHERE session_id=? AND occurrence_id=? AND asking IN (?, 0) AND sent=1`,
    ).all(sessionId, occurrenceId, asking) as
      Array<{ asking: number; request_id: string; question_digest: string; user_id: string }>;
  }

  /** How many times the stored history has asked this occurrence, up to one event. A reload counts
   * the same history again, so an asking keeps its number. */
  private asking(sessionId: string, occurrenceId: string, throughSeq = Number.MAX_SAFE_INTEGER): number {
    return (this.db.prepare(
      `SELECT COUNT(*) AS n FROM session_events WHERE session_id=? AND seq<=? AND kind='question_request'
          AND json_extract(payload, '$.occurrenceId')=?`,
    ).get(sessionId, throughSeq, occurrenceId) as { n: number }).n;
  }

  /** The stored question a resolution lands on, when it logged an occurrence. */
  private resolvedAsking(sessionId: string, resolution: QuestionResolution, beforeSeq = Number.MAX_SAFE_INTEGER) {
    const rows = this.db.prepare(
      `SELECT seq, payload FROM session_events
        WHERE session_id=? AND seq<? AND kind='question_request' AND json_extract(payload, '$.requestId')=?
        ORDER BY seq DESC`,
    ).iterate(sessionId, beforeSeq, resolution.requestId) as IterableIterator<{ seq: number; payload: string }>;
    for (const row of rows) {
      const question = JSON.parse(row.payload) as QuestionRequest;
      if (!resolves(resolution, question)) continue;
      const { occurrenceId, questions } = question;
      if (typeof occurrenceId !== "string" || !occurrenceId) return undefined;
      return { occurrenceId, questions, asking: this.asking(sessionId, occurrenceId, row.seq) };
    }
    return undefined;
  }

  /** Every stored resolution that names a member, with the asking it lands on. */
  private namedAskings(sessionId: string): Array<{ seq: number; occurrenceId: string; asking: number }> {
    const rows = this.db.prepare(
      `SELECT seq, payload FROM session_events WHERE session_id=? AND kind='question_resolved'
          AND json_extract(payload, '$.answeredByUserId') IS NOT NULL`,
    ).all(sessionId) as Array<{ seq: number; payload: string }>;
    return rows.flatMap(({ seq, payload }) => {
      const asked = this.resolvedAsking(sessionId, JSON.parse(payload) as QuestionResolution, seq);
      return asked ? [{ seq, occurrenceId: asked.occurrenceId, asking: asked.asking }] : [];
    });
  }

  private forgetStoredMembers(sessionId: string, occurrenceId: string, asking: number): void {
    const forget = this.db.prepare(
      "UPDATE session_events SET payload=json_remove(payload, '$.answeredByUserId') WHERE session_id=? AND seq=?");
    for (const named of this.namedAskings(sessionId)) {
      if (named.occurrenceId === occurrenceId && (!asking || named.asking === asking)) forget.run(sessionId, named.seq);
    }
  }
}
