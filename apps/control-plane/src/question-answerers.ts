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

/** One logged question, and which asking of its occurrence it is. */
interface Asked { seq: number; occurrenceId: string; requestId: string; questions: unknown; asking: number }

interface AnswerRecord {
  id: number;
  asking: number;
  request_id: string;
  question_digest: string;
  user_id: string;
  settled: number;
  settled_digest: string;
  exact: number;
}

/** Who answered each question, as the control plane sent it (#2605). The runner's `question_resolved`
 * repeats that member, and the transcript names them, so the control plane keeps its own record and
 * shows a member only where the two agree. The runner's value is never a fallback: a resolution names
 * nobody unless every answer that could have settled it came from that member.
 *
 * A record is placed by what the history held when its answer was sent, which a reload reproduces:
 * - `asking`: how many times the occurrence had been logged. A runner asks again after an undelivered
 *   answer, and each asking needs its own.
 * - `settled` and `settled_digest`: the resolutions that asking already had. The answer cannot have
 *   settled those, and it proves nothing in a replaced history that changes them.
 * With the question's digest, neither a reused request id, a later asking, nor other content under a
 * copied occurrence id can inherit a member, and live events and a reload get the same verdict.
 *
 * A record that is not `exact` was sent while the stored history was incomplete. What was stored is
 * then only the earliest place it can have, so it proves nobody and contests everything after. */
export class QuestionAnswerers {
  constructor(private readonly db: DatabaseSync) {}

  /** Creating the tables marks the upgrade: members stored before it rest on the runner's word alone,
   * so the same transaction removes them. Every later write is checked. */
  static install(db: DatabaseSync): void {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_answerers'").get()) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      // user_id is '' for an answer no member submitted, and settled is null until the answer is sent.
      // question_askings_pruned counts the askings that history retention removed.
      db.exec(`
        CREATE TABLE question_answerers (
          id INTEGER PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          command_id TEXT NOT NULL,
          occurrence_id TEXT NOT NULL,
          asking INTEGER NOT NULL,
          request_id TEXT NOT NULL,
          question_digest TEXT NOT NULL,
          user_id TEXT NOT NULL,
          settled INTEGER,
          settled_digest TEXT,
          exact INTEGER NOT NULL
        );
        CREATE INDEX idx_question_answerers_occurrence ON question_answerers(session_id, occurrence_id);
        CREATE TABLE question_askings_pruned (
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
    this.db.prepare(
      `INSERT INTO question_answerers
         (session_id, command_id, occurrence_id, asking, request_id, question_digest, user_id, exact)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(answer.sessionId, commandId, answer.occurrenceId, this.askings(answer.sessionId, answer.occurrenceId),
      answer.requestId, digestOf(answer.questions), answer.userId ?? "", this.historyComplete(answer.sessionId) ? 1 : 0);
  }

  /** Place the command's answer in the history, durably before the send. Returns a function that takes
   * that back when the send is refused. */
  markSent(sessionId: string, commandId: string): () => void {
    // A command id can be used again once the outbox has pruned its first use.
    const row = this.db.prepare(
      "SELECT id, occurrence_id, asking, settled, exact FROM question_answerers WHERE session_id=? AND command_id=? ORDER BY id DESC",
    ).get(sessionId, commandId) as
      { id: number; occurrence_id: string; asking: number; settled: number | null; exact: number } | undefined;
    if (!row || row.settled !== null) return () => {};
    // The history may have been cleared, or have started to load again, since the answer was queued.
    const answered = row.exact && this.historyComplete(sessionId) ? this.asked(sessionId, row.occurrence_id, row.asking) : undefined;
    const latest = this.askings(sessionId, row.occurrence_id);
    const asked = answered ?? this.asked(sessionId, row.occurrence_id, latest);
    const settled = asked ? this.landed(sessionId, asked) : [];
    this.db.prepare("UPDATE question_answerers SET asking=?, settled=?, settled_digest=?, exact=? WHERE id=?")
      .run(asked?.asking ?? latest, settled.length, digestOf(settled), answered ? 1 : 0, row.id);
    return () => {
      this.db.prepare("UPDATE question_answerers SET asking=?, settled=NULL, exact=? WHERE id=?").run(row.asking, row.exact, row.id);
    };
  }

  /** A fork repeats its source's history through one turn's checkpoint, so it inherits every answer
   * that could have settled a resolution there, and none sent later. */
  copyToFork(sourceSessionId: string, sourceTurn: number, targetSessionId: string): void {
    const { cutoff } = this.db.prepare(
      `SELECT MIN(seq) AS cutoff FROM session_events
        WHERE session_id=? AND kind='conversation_checkpoint' AND json_extract(payload, '$.turn')=?`,
    ).get(sourceSessionId, sourceTurn) as { cutoff: number | null };
    if (cutoff === null || !this.db.prepare("SELECT 1 FROM question_answerers WHERE session_id=?").get(sourceSessionId)) return;
    const resolved = this.db.prepare(
      "SELECT seq, payload FROM session_events WHERE session_id=? AND seq<? AND kind='question_resolved'",
    ).all(sourceSessionId, cutoff) as Array<{ seq: number; payload: string }>;
    const inherited = new Set<number>();
    for (const { seq, payload } of resolved) {
      const asked = this.resolvedQuestion(sourceSessionId, JSON.parse(payload) as QuestionResolution, seq);
      if (!asked) continue;
      for (const answer of this.couldSettle(sourceSessionId, asked, this.landed(sourceSessionId, asked, seq))) inherited.add(answer.id);
    }
    const copy = this.db.prepare(
      `INSERT INTO question_answerers
         (session_id, command_id, occurrence_id, asking, request_id, question_digest, user_id, settled, settled_digest, exact)
       SELECT ?, command_id, occurrence_id, asking, request_id, question_digest, user_id, settled, settled_digest, exact
         FROM question_answerers WHERE id=?`,
    );
    for (const id of inherited) copy.run(targetSessionId, id);
  }

  /** Keep the asking numbers right when retention removes these events. It removes every question it
   * reads past, so a stored question still has all of its resolutions. */
  countPruned(eventIds: readonly number[]): void {
    this.db.prepare(
      `INSERT INTO question_askings_pruned (session_id, occurrence_id, n)
       SELECT session_id, json_extract(payload, '$.occurrenceId') AS occurrence, COUNT(*) FROM session_events
        WHERE id IN (SELECT value FROM json_each(?)) AND kind='question_request'
          AND json_type(payload, '$.occurrenceId')='text'
        GROUP BY session_id, occurrence
       ON CONFLICT DO UPDATE SET n=n+excluded.n`,
    ).run(JSON.stringify(eventIds));
  }

  /** The stored history was dropped to be read again from its start, removed events included. */
  historyReset(sessionId: string): void {
    this.db.prepare("DELETE FROM question_askings_pruned WHERE session_id=?").run(sessionId);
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
    if (!this.db.prepare("SELECT 1 FROM question_answerers WHERE session_id=? AND request_id=? AND user_id=? AND settled IS NOT NULL")
      .get(sessionId, resolution.requestId, resolution.answeredByUserId)) return false;
    const asked = this.resolvedQuestion(sessionId, resolution);
    if (!asked) return false;
    const landed = this.landed(sessionId, asked);
    const answers = this.couldSettle(sessionId, asked, landed);
    const question = digestOf(asked.questions);
    return answers.every((answer) => answer.user_id === resolution.answeredByUserId &&
        answer.request_id === resolution.requestId && answer.question_digest === question) &&
      answers.some((answer) => answer.exact && answer.settled_digest === digestOf(landed.slice(0, answer.settled)));
  }

  /** The sent answers that could have settled the asking's next resolution, after those landed. */
  private couldSettle(sessionId: string, asked: Asked, landed: readonly string[]): AnswerRecord[] {
    const sent = this.db.prepare(
      `SELECT id, asking, request_id, question_digest, user_id, settled, settled_digest, exact
         FROM question_answerers WHERE session_id=? AND occurrence_id=? AND settled IS NOT NULL`,
    ).all(sessionId, asked.occurrenceId) as unknown as AnswerRecord[];
    return sent.filter((answer) => answer.asking === asked.asking
      ? answer.settled <= landed.length
      : !answer.exact && answer.asking < asked.asking);
  }

  private historyComplete(sessionId: string): boolean {
    return this.db.prepare("SELECT 1 FROM sessions WHERE id=? AND hydrated_seq>=runner_history_tail_seq")
      .get(sessionId) !== undefined;
  }

  private askingsPruned(sessionId: string, occurrenceId: string): number {
    return (this.db.prepare("SELECT n FROM question_askings_pruned WHERE session_id=? AND occurrence_id=?")
      .get(sessionId, occurrenceId) as { n: number } | undefined)?.n ?? 0;
  }

  /** How many times the history has asked this occurrence, up to one event. */
  private askings(sessionId: string, occurrenceId: string, throughSeq = Number.MAX_SAFE_INTEGER): number {
    return this.askingsPruned(sessionId, occurrenceId) + (this.db.prepare(
      `SELECT COUNT(*) AS n FROM session_events WHERE session_id=? AND seq<=? AND kind='question_request'
          AND json_extract(payload, '$.occurrenceId')=?`,
    ).get(sessionId, throughSeq, occurrenceId) as { n: number }).n;
  }

  /** One asking of an occurrence, if it is stored. */
  private asked(sessionId: string, occurrenceId: string, asking: number): Asked | undefined {
    const offset = asking - this.askingsPruned(sessionId, occurrenceId) - 1;
    const row = offset < 0 ? undefined : this.db.prepare(
      `SELECT seq, payload FROM session_events WHERE session_id=? AND kind='question_request'
          AND json_extract(payload, '$.occurrenceId')=? ORDER BY seq LIMIT 1 OFFSET ?`,
    ).get(sessionId, occurrenceId, offset) as { seq: number; payload: string } | undefined;
    if (!row) return undefined;
    const { requestId, questions } = JSON.parse(row.payload) as QuestionRequest;
    return { seq: row.seq, occurrenceId, requestId, questions, asking };
  }

  /** The stored question a resolution lands on, when it logged an occurrence. */
  private resolvedQuestion(
    sessionId: string, resolution: QuestionResolution, beforeSeq = Number.MAX_SAFE_INTEGER,
  ): Asked | undefined {
    const rows = this.db.prepare(
      `SELECT seq, payload FROM session_events
        WHERE session_id=? AND seq<? AND kind='question_request' AND json_extract(payload, '$.requestId')=?
        ORDER BY seq DESC`,
    ).iterate(sessionId, beforeSeq, resolution.requestId) as IterableIterator<{ seq: number; payload: string }>;
    for (const row of rows) {
      const question = JSON.parse(row.payload) as QuestionRequest;
      if (!resolves(resolution, question)) continue;
      const { occurrenceId, requestId, questions } = question;
      if (typeof occurrenceId !== "string" || !occurrenceId) return undefined;
      return { seq: row.seq, occurrenceId, requestId, questions, asking: this.askings(sessionId, occurrenceId, row.seq) };
    }
    return undefined;
  }

  /** What identifies each stored resolution that landed on this question, in order. The member is left
   * out: it is what is being decided. */
  private landed(sessionId: string, asked: Asked, beforeSeq = Number.MAX_SAFE_INTEGER): string[] {
    const rows = this.db.prepare(
      `SELECT seq, payload FROM session_events WHERE session_id=? AND seq>? AND seq<? AND kind='question_resolved'
          AND json_extract(payload, '$.requestId')=? ORDER BY seq`,
    ).all(sessionId, asked.seq, beforeSeq, asked.requestId) as Array<{ seq: number; payload: string }>;
    return rows.flatMap((row) => {
      const resolution = JSON.parse(row.payload) as QuestionResolution;
      if (this.resolvedQuestion(sessionId, resolution, row.seq)?.seq !== asked.seq) return [];
      const { occurrenceId, answered, resolutionReason, commandId, startsTurn, resolvedByParentSessionId } = resolution;
      return [JSON.stringify([occurrenceId, answered, resolutionReason, commandId, startsTurn, resolvedByParentSessionId])];
    });
  }
}
