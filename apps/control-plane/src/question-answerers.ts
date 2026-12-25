import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentQuestion, SessionEventPayload } from "@wollipog/protocol";

type QuestionRequest = Extract<SessionEventPayload, { kind: "question_request" }>;
type QuestionResolution = Extract<SessionEventPayload, { kind: "question_resolved" }>;

/** One submitted answer, about to be sent. `userId` is null when no member submitted it. */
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

/** Who answered each question occurrence, as the control plane sent it (#2605). The runner's
 * `question_resolved` repeats that member, and the transcript names them, so the control plane keeps
 * its own record and shows a member only where the two agree. The runner's value is never a fallback:
 * without a matching record, or when two members answered one occurrence, the resolution names nobody.
 *
 * A record names the occurrence and a digest of the question that was answered, so neither a reused
 * request id nor other content logged under a copied occurrence id can inherit a member. */
export class QuestionAnswerers {
  constructor(private readonly db: DatabaseSync) {}

  /** Creating the table marks the upgrade: members stored before it rest on the runner's word alone,
   * so the same transaction removes them. Every later write is checked. */
  static install(db: DatabaseSync): void {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_answerers'").get()) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE question_answerers (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          occurrence_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          question_digest TEXT NOT NULL,
          user_id TEXT,
          PRIMARY KEY (session_id, occurrence_id)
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

  /** Record an answer before (or in the transaction that queues) its delivery. A second answer to
   * the same occurrence by anyone else leaves it naming nobody: either could have settled it.
   * Returns a function that takes the record back when the answer turns out not to have been sent. */
  record(answer: SentQuestionAnswer): () => void {
    const { sessionId, occurrenceId, requestId, userId } = answer;
    const digest = questionDigest(answer.questions);
    const prior = this.db.prepare(
      "SELECT request_id, question_digest, user_id FROM question_answerers WHERE session_id=? AND occurrence_id=?",
    ).get(sessionId, occurrenceId) as { request_id: string; question_digest: string; user_id: string | null } | undefined;
    const write = (request: string, question: string, user: string | null) => this.db.prepare(
      `INSERT OR REPLACE INTO question_answerers (session_id, occurrence_id, request_id, question_digest, user_id)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(sessionId, occurrenceId, request, question, user);
    const same = !prior ||
      (prior.request_id === requestId && prior.question_digest === digest && prior.user_id === userId);
    write(requestId, digest, same ? userId : null);
    return () => {
      if (prior) write(prior.request_id, prior.question_digest, prior.user_id);
      else this.db.prepare("DELETE FROM question_answerers WHERE session_id=? AND occurrence_id=?").run(sessionId, occurrenceId);
    };
  }

  /** A fork's history repeats its source's occurrences, so their members stay provable there. */
  copyToFork(sourceSessionId: string, targetSessionId: string): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO question_answerers (session_id, occurrence_id, request_id, question_digest, user_id)
       SELECT ?, occurrence_id, request_id, question_digest, user_id FROM question_answerers WHERE session_id=?`,
    ).run(targetSessionId, sourceSessionId);
  }

  /** The payload to store for the session's next event. Unchanged unless it names a member the
   * record does not prove for the stored question it resolves. */
  verifyNext(sessionId: string, payload: SessionEventPayload): SessionEventPayload {
    return this.verify(sessionId, payload, (resolution) => {
      const occurrenceId = resolution.occurrenceId ?? null;
      const row = this.db.prepare(
        `SELECT payload FROM session_events
          WHERE session_id=? AND kind='question_request' AND json_extract(payload, '$.requestId')=?
            AND (? IS NULL OR json_extract(payload, '$.occurrenceId') IS NULL OR json_extract(payload, '$.occurrenceId')=?)
          ORDER BY seq DESC LIMIT 1`,
      ).get(sessionId, resolution.requestId, occurrenceId, occurrenceId) as { payload: string } | undefined;
      return row && JSON.parse(row.payload) as QuestionRequest;
    });
  }

  /** The same check for a page read straight from the runner. Only a question on the page itself can
   * prove a member: the cache may lack the events between it and the page. */
  verifyPage<E extends { payload: SessionEventPayload }>(sessionId: string, events: readonly E[]): E[] {
    return events.map((event, index) => {
      const payload = this.verify(sessionId, event.payload, (resolution) => {
        for (let at = index - 1; at >= 0; at -= 1) {
          const earlier = events[at]!.payload;
          if (earlier.kind === "question_request" && resolves(resolution, earlier)) return earlier;
        }
        return undefined;
      });
      return payload === event.payload ? event : { ...event, payload };
    });
  }

  private verify(
    sessionId: string,
    payload: SessionEventPayload,
    resolvedQuestion: (resolution: QuestionResolution) => QuestionRequest | undefined,
  ): SessionEventPayload {
    if (payload.kind !== "question_resolved" || payload.answeredByUserId === undefined) return payload;
    if (this.proves(sessionId, payload, resolvedQuestion)) return payload;
    const { answeredByUserId: _unproven, ...rest } = payload;
    return rest;
  }

  private proves(
    sessionId: string,
    resolution: QuestionResolution,
    resolvedQuestion: (resolution: QuestionResolution) => QuestionRequest | undefined,
  ): boolean {
    // The runner's payload is untrusted JSON: a value of another type cannot name a member.
    if (resolution.answered !== true || resolution.resolvedByParentSessionId !== undefined ||
        typeof resolution.answeredByUserId !== "string" || typeof resolution.requestId !== "string" ||
        (resolution.occurrenceId !== undefined && typeof resolution.occurrenceId !== "string")) return false;
    const records = this.db.prepare(
      "SELECT occurrence_id, question_digest FROM question_answerers WHERE session_id=? AND request_id=? AND user_id=?",
    ).all(sessionId, resolution.requestId, resolution.answeredByUserId) as unknown as
      Array<{ occurrence_id: string; question_digest: string }>;
    // Without a record there is nothing to prove, so the history is searched only when one exists.
    const question = records.length ? resolvedQuestion(resolution) : undefined;
    return question !== undefined && records.some((record) =>
      record.occurrence_id === question.occurrenceId && record.question_digest === questionDigest(question.questions));
  }
}
