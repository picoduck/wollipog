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

/** One stored question. `seq` places it in the current stored history, `identity` in any history. */
interface Asked { seq: number; occurrenceId: string; identity: string }

/** Identifies one logged question, wherever a history puts it. */
const questionIdentity = (question: QuestionRequest, ts: number) => digestOf([ts, question]);

/** Identifies one logged resolution. The member is what is being decided, and the answer summary is
 * left out so that no digest of an answer is kept. */
const resolutionIdentity = (resolution: QuestionResolution, ts: number) => {
  const { answeredByUserId: _member, answers: _summary, ...rest } = resolution;
  return digestOf([ts, rest]);
};

/** Who answered each question, as the control plane sent it (#2605). The runner's `question_resolved`
 * repeats that member, and the transcript names them, so the control plane keeps its own record and
 * shows a member only where the two agree. The runner's value is never a fallback.
 *
 * Each resolution is decided once, when it is first stored. Stored events only ever gain later ones, so
 * the answers that could have settled it are those already sent for the question it lands on. It names a
 * member only if all of those came from that member. `question_answerers` holds the answers.
 *
 * A named resolution is remembered in `question_resolutions_named`, so it keeps its member when its
 * history is read again. Reading a history again proves nothing new: where an answer belongs in it is no
 * longer known, so an answer sent before that only contests others. A resolution that named nobody
 * therefore never gains a member, wherever a replaced history puts it. */
export class QuestionAnswerers {
  constructor(private readonly db: DatabaseSync) {}

  /** Creating the tables marks the upgrade: members stored before it rest on the runner's word alone,
   * so the same transaction removes them. Every later write is checked. */
  static install(db: DatabaseSync): void {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_answerers'").get()) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      // user_id is '' for an answer no member submitted. question_seq is the stored question a sent answer
      // went to, or null when that is unknown.
      // through_turn is set on a name a fork took over from its source, until the fork logs it.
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
        CREATE TABLE question_resolutions_named (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          resolution TEXT NOT NULL,
          question TEXT NOT NULL,
          user_id TEXT NOT NULL,
          through_turn INTEGER,
          PRIMARY KEY (session_id, resolution)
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

  /** Bind the command's answer to the question it goes to, durably before the send. Returns a function
   * that takes that back when the send is refused. */
  markSent(sessionId: string, commandId: string): () => void {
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
    const known = question && question.requestId === row.request_id && digestOf(question.questions) === row.question_digest &&
      this.db.prepare("SELECT 1 FROM sessions WHERE id=? AND hydrated_seq>=runner_history_tail_seq").get(sessionId);
    const update = this.db.prepare("UPDATE question_answerers SET sent=?, question_seq=? WHERE id=?");
    update.run(1, known ? latest!.seq : null, row.id);
    return () => { update.run(0, null, row.id); };
  }

  /** The stored history was dropped to be read again, so no sent answer can be placed in it. */
  historyReset(sessionId: string): void {
    this.db.prepare("UPDATE question_answerers SET question_seq=NULL WHERE session_id=?").run(sessionId);
  }

  /** A fork repeats its source's history through one turn's checkpoint, so it takes over the names there,
   * each for that same resolution. The source's answers were not sent for anything the fork logs itself. */
  copyToFork(sourceSessionId: string, sourceTurn: number, targetSessionId: string): void {
    const resolved = this.db.prepare(
      `SELECT ts, payload FROM session_events WHERE session_id=? AND kind='question_resolved'
          AND seq<(SELECT MIN(seq) FROM session_events
            WHERE session_id=? AND kind='conversation_checkpoint' AND json_extract(payload, '$.turn')=?)`,
    ).all(sourceSessionId, sourceSessionId, sourceTurn) as Array<{ ts: number; payload: string }>;
    const copy = this.db.prepare(
      `INSERT OR IGNORE INTO question_resolutions_named (session_id, resolution, question, user_id, through_turn)
       SELECT ?, resolution, question, user_id, ? FROM question_resolutions_named WHERE session_id=? AND resolution=?`,
    );
    for (const { ts, payload } of resolved) {
      copy.run(targetSessionId, sourceTurn, sourceSessionId, resolutionIdentity(JSON.parse(payload) as QuestionResolution, ts));
    }
  }

  /** The payload to store as the session's next event, in the transaction that stores it. Unchanged
   * unless it names a member this does not prove. */
  verifyNext(sessionId: string, payload: SessionEventPayload, ts: number): SessionEventPayload {
    if (payload.kind === "conversation_checkpoint" && Number.isSafeInteger(payload.turn)) {
      // A fork's own history starts here: what it has not repeated by now, it never will.
      this.db.prepare("DELETE FROM question_resolutions_named WHERE session_id=? AND through_turn=?").run(sessionId, payload.turn);
    }
    if (payload.kind !== "question_resolved" || payload.answeredByUserId === undefined) return payload;
    return this.proves(sessionId, payload, ts) ? payload : withoutAnswerer(payload);
  }

  private proves(sessionId: string, resolution: QuestionResolution, ts: number): boolean {
    // The runner's payload is untrusted JSON: a value of another type cannot name a member.
    const { answered, answeredByUserId: userId, resolvedByParentSessionId } = resolution;
    if (answered !== true || resolvedByParentSessionId !== undefined || typeof userId !== "string" || !userId) return false;
    const identity = resolutionIdentity(resolution, ts);
    const named = this.db.prepare(
      "SELECT question, user_id, through_turn FROM question_resolutions_named WHERE session_id=? AND resolution=?",
    ).get(sessionId, identity) as { question: string; user_id: string; through_turn: number | null } | undefined;
    // Without a sent answer there is nothing to prove, so the history is searched only when one exists.
    if (!named && !this.db.prepare("SELECT 1 FROM question_answerers WHERE session_id=? AND user_id=? AND question_seq IS NOT NULL")
      .get(sessionId, userId)) return false;
    const question = this.resolvedQuestion(sessionId, resolution);
    if (!question || this.alreadyStored(sessionId, identity, ts)) return false;
    if (named) {
      if (named.user_id !== userId || named.question !== question.identity) return false;
      if (named.through_turn !== null) {
        this.db.prepare("UPDATE question_resolutions_named SET through_turn=NULL WHERE session_id=? AND resolution=?")
          .run(sessionId, identity);
      }
      return true;
    }
    // An answer whose question is unknown could have settled this resolution too.
    const answers = this.db.prepare(
      `SELECT user_id, question_seq FROM question_answerers
        WHERE session_id=? AND occurrence_id=? AND sent=1 AND (question_seq=? OR question_seq IS NULL)`,
    ).all(sessionId, question.occurrenceId, question.seq) as Array<{ user_id: string; question_seq: number | null }>;
    if (!answers.every((answer) => answer.user_id === userId) || !answers.some((answer) => answer.question_seq !== null)) return false;
    this.db.prepare("INSERT INTO question_resolutions_named (session_id, resolution, question, user_id) VALUES (?, ?, ?, ?)")
      .run(sessionId, identity, question.identity, userId);
    return true;
  }

  /** Whether an identical resolution is stored. A name belongs to one of them only, the first. */
  private alreadyStored(sessionId: string, identity: string, ts: number): boolean {
    const rows = this.db.prepare("SELECT payload FROM session_events WHERE session_id=? AND kind='question_resolved' AND ts=?")
      .all(sessionId, ts) as Array<{ payload: string }>;
    return rows.some(({ payload }) => resolutionIdentity(JSON.parse(payload) as QuestionResolution, ts) === identity);
  }

  /** The stored question the session's next resolution lands on, when it logged an occurrence. */
  private resolvedQuestion(sessionId: string, resolution: QuestionResolution): Asked | undefined {
    const { requestId, occurrenceId: named } = resolution;
    if (typeof requestId !== "string" || (named !== undefined && typeof named !== "string")) return undefined;
    const rows = this.db.prepare(
      `SELECT seq, ts, payload FROM session_events
        WHERE session_id=? AND kind='question_request' AND json_extract(payload, '$.requestId')=? ORDER BY seq DESC`,
    ).iterate(sessionId, requestId) as IterableIterator<{ seq: number; ts: number; payload: string }>;
    for (const { seq, ts, payload } of rows) {
      const question = JSON.parse(payload) as QuestionRequest;
      if (!resolves(resolution, question)) continue;
      const { occurrenceId } = question;
      return typeof occurrenceId === "string" && occurrenceId
        ? { seq, occurrenceId, identity: questionIdentity(question, ts) } : undefined;
    }
    return undefined;
  }
}
