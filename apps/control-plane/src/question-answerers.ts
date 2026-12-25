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
 * shows a member only where the two agree. The runner's value is never a fallback: a resolution names
 * nobody unless exactly one answer could have settled it, and that answer matches.
 *
 * A record is placed in the history by counts that a reload reproduces and retention preserves:
 * - `asking`: how many times the history had logged the occurrence, since a runner asks again after an
 *   undelivered answer. 0 when the stored history could not tell.
 * - `sent_after`: how many resolutions the history held when the answer was sent, null until then. An
 *   answer cannot have settled an earlier resolution.
 * With the question's digest, neither a reused request id, a later asking, nor other content under a
 * copied occurrence id can inherit a member, and live events and a reload get the same verdict. */
export class QuestionAnswerers {
  constructor(private readonly db: DatabaseSync) {}

  /** Creating the tables marks the upgrade: members stored before it rest on the runner's word alone,
   * so the same transaction removes them. Every later write is checked. */
  static install(db: DatabaseSync): void {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_answerers'").get()) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      // user_id is '' for an answer no member submitted. A record that is not `exact` was sent while the
      // stored history was incomplete: it proves nobody, but it could have settled what follows.
      // question_counts_pruned holds what retention removed: askings by occurrence, resolutions under ''.
      db.exec(`
        CREATE TABLE question_answerers (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          occurrence_id TEXT NOT NULL,
          asking INTEGER NOT NULL,
          request_id TEXT NOT NULL,
          question_digest TEXT NOT NULL,
          user_id TEXT NOT NULL,
          command_id TEXT NOT NULL,
          sent_after INTEGER,
          exact INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (session_id, occurrence_id, asking, request_id, question_digest, user_id)
        ) WITHOUT ROWID;
        CREATE TABLE question_counts_pruned (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          occurrence_id TEXT NOT NULL,
          n INTEGER NOT NULL,
          PRIMARY KEY (session_id, occurrence_id)
        ) WITHOUT ROWID;
        CREATE INDEX idx_session_events_question_request ON session_events(session_id, seq) WHERE kind='question_request';
        CREATE INDEX idx_session_events_question_resolved ON session_events(session_id, seq) WHERE kind='question_resolved';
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
    const asking = this.historyComplete(answer.sessionId) ? this.asking(answer.sessionId, answer.occurrenceId) : 0;
    this.db.prepare(
      `INSERT INTO question_answerers
         (session_id, occurrence_id, asking, request_id, question_digest, user_id, command_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET command_id=excluded.command_id`,
    ).run(answer.sessionId, answer.occurrenceId, asking, answer.requestId, questionDigest(answer.questions),
      answer.userId ?? "", commandId);
  }

  /** Let the command's answer prove its member for what follows, durably before the send. Returns a
   * function that takes that back when the send is refused. */
  markSent(sessionId: string, commandId: string): () => void {
    const row = this.db.prepare(
      "SELECT occurrence_id, asking FROM question_answerers WHERE session_id=? AND command_id=? AND sent_after IS NULL",
    ).get(sessionId, commandId) as { occurrence_id: string; asking: number } | undefined;
    if (!row) return () => {};
    // A cache cleared since the answer was queued reads as complete until its reload starts, so the
    // stored history must also still hold the asking.
    const exact = row.asking > 0 && this.historyComplete(sessionId) &&
      this.asking(sessionId, row.occurrence_id) >= row.asking;
    const place = (sentAfter: number | null, isExact: boolean) => {
      this.db.prepare("UPDATE question_answerers SET sent_after=?, exact=? WHERE session_id=? AND command_id=?")
        .run(sentAfter, isExact ? 1 : 0, sessionId, commandId);
    };
    place(this.resolutions(sessionId), exact);
    return () => place(null, false);
  }

  /** A fork repeats its source's history through one turn's checkpoint. It inherits the askings whose
   * member that history shows, each with every answer that could have settled a resolution in it. */
  copyToFork(sourceSessionId: string, sourceTurn: number, targetSessionId: string): void {
    const { cutoff } = this.db.prepare(
      `SELECT MIN(seq) AS cutoff FROM session_events
        WHERE session_id=? AND kind='conversation_checkpoint' AND json_extract(payload, '$.turn')=?`,
    ).get(sourceSessionId, sourceTurn) as { cutoff: number | null };
    if (cutoff === null) return;
    const named = this.db.prepare(
      `SELECT seq, payload FROM session_events WHERE session_id=? AND seq<? AND kind='question_resolved'
          AND json_extract(payload, '$.answeredByUserId') IS NOT NULL`,
    ).all(sourceSessionId, cutoff) as Array<{ seq: number; payload: string }>;
    const copy = this.db.prepare(
      `INSERT OR IGNORE INTO question_answerers
         (session_id, occurrence_id, asking, request_id, question_digest, user_id, command_id, sent_after, exact)
       SELECT ?, occurrence_id, asking, request_id, question_digest, user_id, command_id, sent_after, exact
         FROM question_answerers WHERE session_id=? AND occurrence_id=? AND asking IN (?, 0) AND sent_after<?`,
    );
    const inherited = this.resolutions(sourceSessionId, cutoff);
    for (const { seq, payload } of named) {
      const asked = this.resolvedAsking(sourceSessionId, JSON.parse(payload) as QuestionResolution, seq);
      if (asked) copy.run(targetSessionId, sourceSessionId, asked.occurrenceId, asked.asking, inherited);
    }
  }

  /** Keep the counts right when retention removes these events. */
  countPruned(eventIds: readonly number[]): void {
    this.db.prepare(
      `INSERT INTO question_counts_pruned (session_id, occurrence_id, n)
       SELECT session_id, CASE kind WHEN 'question_request' THEN json_extract(payload, '$.occurrenceId') ELSE '' END AS counted,
              COUNT(*)
         FROM session_events
        WHERE id IN (SELECT value FROM json_each(?))
          AND (kind='question_resolved' OR (kind='question_request'
            AND json_type(payload, '$.occurrenceId')='text' AND json_extract(payload, '$.occurrenceId')!=''))
        GROUP BY session_id, counted
       ON CONFLICT DO UPDATE SET n=n+excluded.n`,
    ).run(JSON.stringify(eventIds));
  }

  /** The stored history was dropped to be read again from its start, removed events included. */
  historyReset(sessionId: string): void {
    this.db.prepare("DELETE FROM question_counts_pruned WHERE session_id=?").run(sessionId);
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
    if (!this.db.prepare("SELECT 1 FROM question_answerers WHERE session_id=? AND request_id=? AND user_id=? AND exact=1")
      .get(sessionId, resolution.requestId, resolution.answeredByUserId)) return false;
    const asked = this.resolvedAsking(sessionId, resolution);
    if (!asked) return false;
    const settling = this.db.prepare(
      `SELECT request_id, question_digest, user_id, exact FROM question_answerers
        WHERE session_id=? AND occurrence_id=? AND asking IN (?, 0) AND sent_after<=?`,
    ).all(sessionId, asked.occurrenceId, asked.asking, this.resolutions(sessionId)) as
      Array<{ request_id: string; question_digest: string; user_id: string; exact: number }>;
    const [answer] = settling;
    return settling.length === 1 && answer!.exact === 1 && answer!.user_id === resolution.answeredByUserId &&
      answer!.request_id === resolution.requestId && answer!.question_digest === questionDigest(asked.questions);
  }

  private historyComplete(sessionId: string): boolean {
    return this.db.prepare("SELECT 1 FROM sessions WHERE id=? AND hydrated_seq>=runner_history_tail_seq")
      .get(sessionId) !== undefined;
  }

  /** How many times the history has asked this occurrence, up to one event. */
  private asking(sessionId: string, occurrenceId: string, throughSeq = Number.MAX_SAFE_INTEGER): number {
    return this.pruned(sessionId, occurrenceId) + (this.db.prepare(
      `SELECT COUNT(*) AS n FROM session_events WHERE session_id=? AND seq<=? AND kind='question_request'
          AND json_extract(payload, '$.occurrenceId')=?`,
    ).get(sessionId, throughSeq, occurrenceId) as { n: number }).n;
  }

  /** How many resolutions of any question the history holds before one event. */
  private resolutions(sessionId: string, beforeSeq = Number.MAX_SAFE_INTEGER): number {
    return this.pruned(sessionId, "") + (this.db.prepare(
      "SELECT COUNT(*) AS n FROM session_events WHERE session_id=? AND seq<? AND kind='question_resolved'",
    ).get(sessionId, beforeSeq) as { n: number }).n;
  }

  /** Retention removes every question and resolution it reads past, so what it removed always comes
   * before what is stored. */
  private pruned(sessionId: string, occurrenceId: string): number {
    return (this.db.prepare("SELECT n FROM question_counts_pruned WHERE session_id=? AND occurrence_id=?")
      .get(sessionId, occurrenceId) as { n: number } | undefined)?.n ?? 0;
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
}
