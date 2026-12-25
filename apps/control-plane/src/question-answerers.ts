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

/** Identifies one logged event. The member is left out: it is what is being decided. */
const fingerprint = (payload: SessionEventPayload, ts: number) => digestOf([ts, withoutAnswerer(payload)]);

/** A trail identifies everything an occurrence logged up to some point: each event extends it. */
const extend = (trail: string, event: string) => digestOf([trail, event]);

interface StoredRow { seq: number; ts: number; payload: string }

/** One stored question of an occurrence. `asking` says which logging of the occurrence it is, and
 * `trails[n]` is the occurrence's trail through this question's nth resolution. */
interface Asked { seq: number; asking: number; requestId: string; questions: unknown; trails: string[] }

/** Who answered each question, as the control plane sent it (#2605). The runner's `question_resolved`
 * repeats that member, and the transcript names them, so the control plane keeps its own record and
 * shows a member only where the two agree. The runner's value is never a fallback: a resolution names
 * nobody unless every answer that could have settled it came from that member.
 *
 * A record is placed by what its occurrence had logged when the answer was sent, which a reload
 * reproduces:
 * - `asking`: how many times the occurrence had been logged. A runner asks again after an undelivered
 *   answer, and each asking needs its own.
 * - `settled`: how many resolutions that asking already had. The answer cannot have settled those.
 * - `trail`: a digest of all of it, so the record proves nothing in a history that changed any of it.
 * Neither a reused request id, a later asking, nor other content under a copied occurrence id can
 * inherit a member, and live events and a reload get the same verdict.
 *
 * A record that is not `exact` was sent while the stored history was incomplete, or for a question
 * other than the one logged. Its place is then only the earliest one it can have, so it proves nobody
 * and contests everything after. */
export class QuestionAnswerers {
  constructor(private readonly db: DatabaseSync) {}

  /** Creating the tables marks the upgrade: members stored before it rest on the runner's word alone,
   * so the same transaction removes them. Every later write is checked. */
  static install(db: DatabaseSync): void {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_answerers'").get()) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      // user_id is '' for an answer no member submitted. The last four columns are set by the send, and
      // settled is null without one.
      // question_answerers_inherited holds the named resolutions a fork took over, each by its trail.
      // question_askings_pruned continues the numbering and trail of askings that retention removed.
      db.exec(`
        CREATE TABLE question_answerers (
          id INTEGER PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          command_id TEXT NOT NULL,
          occurrence_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          question_digest TEXT NOT NULL,
          user_id TEXT NOT NULL,
          asking INTEGER,
          settled INTEGER,
          trail TEXT,
          exact INTEGER
        );
        CREATE INDEX idx_question_answerers_occurrence ON question_answerers(session_id, occurrence_id);
        CREATE TABLE question_answerers_inherited (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          trail TEXT NOT NULL,
          user_id TEXT NOT NULL,
          PRIMARY KEY (session_id, trail)
        ) WITHOUT ROWID;
        CREATE TABLE question_askings_pruned (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          occurrence_id TEXT NOT NULL,
          n INTEGER NOT NULL,
          trail TEXT NOT NULL,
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
    this.db.prepare(
      `INSERT INTO question_answerers (session_id, command_id, occurrence_id, request_id, question_digest, user_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(answer.sessionId, commandId, answer.occurrenceId, answer.requestId, digestOf(answer.questions), answer.userId ?? "");
  }

  /** Place the command's answer in the history, durably before the send. Returns a function that takes
   * that back when the send is refused. */
  markSent(sessionId: string, commandId: string): () => void {
    // A command id can be used again once the outbox has pruned its first use.
    const row = this.db.prepare(
      `SELECT id, occurrence_id, request_id, question_digest, settled
         FROM question_answerers WHERE session_id=? AND command_id=? ORDER BY id DESC`,
    ).get(sessionId, commandId) as
      { id: number; occurrence_id: string; request_id: string; question_digest: string; settled: number | null } | undefined;
    if (!row || row.settled !== null) return () => {};
    // The answer goes to the latest asking, which only a complete history can identify.
    const { count, stored } = this.asked(sessionId, row.occurrence_id);
    const asked = stored.at(-1);
    const exact = asked && this.historyComplete(sessionId) &&
      asked.requestId === row.request_id && digestOf(asked.questions) === row.question_digest;
    this.db.prepare("UPDATE question_answerers SET asking=?, settled=?, trail=?, exact=? WHERE id=?")
      .run(count, asked ? asked.trails.length - 1 : 0, asked?.trails.at(-1) ?? null, exact ? 1 : 0, row.id);
    return () => {
      this.db.prepare("UPDATE question_answerers SET settled=NULL WHERE id=?").run(row.id);
    };
  }

  /** A fork repeats its source's history through one turn's checkpoint, so it inherits the members
   * named there, each for that exact resolution. No answer was sent for anything it logs itself. */
  copyToFork(sourceSessionId: string, sourceTurn: number, targetSessionId: string): void {
    // Stored members are checked ones, so these need no second verdict.
    const named = this.db.prepare(
      `SELECT seq, payload FROM session_events
        WHERE session_id=? AND kind='question_resolved' AND json_type(payload, '$.answeredByUserId') IS NOT NULL
          AND seq<(SELECT MIN(seq) FROM session_events
            WHERE session_id=? AND kind='conversation_checkpoint' AND json_extract(payload, '$.turn')=?)`,
    ).all(sourceSessionId, sourceSessionId, sourceTurn) as Array<{ seq: number; payload: string }>;
    const inherit = this.db.prepare(
      "INSERT OR IGNORE INTO question_answerers_inherited (session_id, trail, user_id) VALUES (?, ?, ?)");
    for (const { seq, payload } of named) {
      const resolution = JSON.parse(payload) as QuestionResolution;
      const question = this.resolvedQuestion(sourceSessionId, resolution, seq);
      const asked = question && this.asked(sourceSessionId, question.occurrenceId, seq + 1).stored.at(-1);
      if (asked && asked.seq === question.seq) inherit.run(targetSessionId, asked.trails.at(-1)!, resolution.answeredByUserId!);
    }
  }

  /** Keep the askings' numbers and trails right when retention removes these events. It removes every
   * question it reads past, so a stored question still has all of its resolutions. */
  countPruned(eventIds: readonly number[]): void {
    const last = this.db.prepare(
      `SELECT session_id AS sessionId, json_extract(payload, '$.occurrenceId') AS occurrenceId, MAX(seq) AS seq FROM session_events
        WHERE id IN (SELECT value FROM json_each(?)) AND kind='question_request'
          AND json_type(payload, '$.occurrenceId')='text'
        GROUP BY session_id, occurrenceId`,
    ).all(JSON.stringify(eventIds)) as Array<{ sessionId: string; occurrenceId: string; seq: number }>;
    for (const { sessionId, occurrenceId, seq } of last) {
      const asked = this.asked(sessionId, occurrenceId).stored.find((question) => question.seq === seq);
      // An occurrence id that SQLite cannot repeat, such as a lone surrogate, matches no answer either.
      if (!asked) continue;
      this.db.prepare("INSERT OR REPLACE INTO question_askings_pruned (session_id, occurrence_id, n, trail) VALUES (?, ?, ?, ?)")
        .run(sessionId, occurrenceId, asked.asking, asked.trails.at(-1)!);
    }
  }

  /** The stored history was dropped to be read again from its start, removed events included. */
  historyReset(sessionId: string): void {
    this.db.prepare("DELETE FROM question_askings_pruned WHERE session_id=?").run(sessionId);
  }

  /** The payload to store for the session's next event. Unchanged unless it names a member the
   * record does not prove for the stored question it resolves. */
  verifyNext(sessionId: string, payload: SessionEventPayload, ts: number): SessionEventPayload {
    if (payload.kind !== "question_resolved" || payload.answeredByUserId === undefined) return payload;
    return this.proves(sessionId, payload, ts) ? payload : withoutAnswerer(payload);
  }

  private proves(sessionId: string, resolution: QuestionResolution, ts: number): boolean {
    // The runner's payload is untrusted JSON: a value of another type cannot name a member.
    const { answered, answeredByUserId: userId, resolvedByParentSessionId } = resolution;
    if (answered !== true || resolvedByParentSessionId !== undefined || typeof userId !== "string" || !userId) return false;
    // Without a record there is nothing to prove, so the history is searched only when one exists.
    if (!this.db.prepare(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM question_answerers WHERE session_id=? AND user_id=? AND settled IS NOT NULL)
          OR EXISTS (SELECT 1 FROM question_answerers_inherited WHERE session_id=?)`,
    ).get(sessionId, userId, sessionId)) return false;
    const question = this.resolvedQuestion(sessionId, resolution);
    const asked = question && this.asked(sessionId, question.occurrenceId).stored.at(-1);
    if (!asked || asked.seq !== question.seq) return false;
    // A fork's copy of a named resolution predates every answer sent for the fork.
    if (this.db.prepare("SELECT 1 FROM question_answerers_inherited WHERE session_id=? AND trail=? AND user_id=?")
      .get(sessionId, extend(asked.trails.at(-1)!, fingerprint(resolution, ts)), userId)) return true;
    // Every sent answer that could have settled this resolution.
    const answers = this.db.prepare(
      `SELECT user_id, settled, trail, exact FROM question_answerers
        WHERE session_id=? AND occurrence_id=? AND ((asking=? AND settled<=?) OR (asking<? AND settled IS NOT NULL AND exact=0))`,
    ).all(sessionId, question.occurrenceId, asked.asking, asked.trails.length - 1, asked.asking) as
      Array<{ user_id: string; settled: number; trail: string | null; exact: number }>;
    return answers.every((answer) => answer.user_id === userId) &&
      answers.some((answer) => answer.exact && answer.trail === asked.trails[answer.settled]);
  }

  private historyComplete(sessionId: string): boolean {
    return this.db.prepare("SELECT 1 FROM sessions WHERE id=? AND hydrated_seq>=runner_history_tail_seq")
      .get(sessionId) !== undefined;
  }

  /** Every time the history asked this occurrence, up to one event: how many, and those stored. */
  private asked(sessionId: string, occurrenceId: string, beforeSeq = Number.MAX_SAFE_INTEGER): { count: number; stored: Asked[] } {
    const pruned = this.db.prepare("SELECT n, trail FROM question_askings_pruned WHERE session_id=? AND occurrence_id=?")
      .get(sessionId, occurrenceId) as { n: number; trail: string } | undefined;
    const rows = this.db.prepare(
      `SELECT seq, ts, payload FROM session_events WHERE session_id=? AND seq<? AND kind='question_request'
          AND json_extract(payload, '$.occurrenceId')=? ORDER BY seq`,
    ).all(sessionId, beforeSeq, occurrenceId) as unknown as StoredRow[];
    const count = pruned?.n ?? 0;
    let trail = pruned?.trail ?? "";
    const stored = rows.map(({ seq, ts, payload }, index) => {
      const question = JSON.parse(payload) as QuestionRequest;
      const trails = [trail = extend(trail, fingerprint(question, ts))];
      for (const resolution of this.landed(sessionId, seq, question.requestId, rows[index + 1]?.seq ?? beforeSeq)) {
        trails.push(trail = extend(trail, resolution));
      }
      return { seq, asking: count + index + 1, requestId: question.requestId, questions: question.questions, trails };
    });
    return { count: count + rows.length, stored };
  }

  /** The stored question a resolution lands on, when it logged an occurrence. */
  private resolvedQuestion(
    sessionId: string, resolution: QuestionResolution, beforeSeq = Number.MAX_SAFE_INTEGER,
  ): { seq: number; occurrenceId: string } | undefined {
    const { requestId, occurrenceId: named } = resolution;
    if (typeof requestId !== "string" || (named !== undefined && typeof named !== "string")) return undefined;
    const rows = this.db.prepare(
      `SELECT seq, payload FROM session_events
        WHERE session_id=? AND seq<? AND kind='question_request' AND json_extract(payload, '$.requestId')=?
        ORDER BY seq DESC`,
    ).iterate(sessionId, beforeSeq, requestId) as IterableIterator<{ seq: number; payload: string }>;
    for (const row of rows) {
      const question = JSON.parse(row.payload) as QuestionRequest;
      if (!resolves(resolution, question)) continue;
      const { occurrenceId } = question;
      return typeof occurrenceId === "string" && occurrenceId ? { seq: row.seq, occurrenceId } : undefined;
    }
    return undefined;
  }

  /** The fingerprints of the stored resolutions that landed on one question, in order. */
  private landed(sessionId: string, questionSeq: number, requestId: unknown, beforeSeq: number): string[] {
    if (typeof requestId !== "string") return [];
    const rows = this.db.prepare(
      `SELECT seq, ts, payload FROM session_events WHERE session_id=? AND seq>? AND seq<? AND kind='question_resolved'
          AND json_extract(payload, '$.requestId')=? ORDER BY seq`,
    ).all(sessionId, questionSeq, beforeSeq, requestId) as unknown as StoredRow[];
    return rows.flatMap(({ seq, ts, payload }) => {
      const resolution = JSON.parse(payload) as QuestionResolution;
      return this.resolvedQuestion(sessionId, resolution, seq)?.seq === questionSeq ? [fingerprint(resolution, ts)] : [];
    });
  }
}
