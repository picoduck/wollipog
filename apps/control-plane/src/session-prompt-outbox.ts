import { runnerSupportsReviewQuestionPreservation } from "./review-session-capability.js";
import { randomUUID } from "node:crypto";
import { awaitsFirstMessage } from "./campaign-launch-admission.js";
import {
  CODEX_EXEC_RETIRED_REASON,
  campaignStatusTerminal,
  isDurableSessionCommandErrorCode,
  isRetiredCodexExec,
  runnerSupportsProtocol,
  type DurableSessionCommand,
  type DurableSessionCommandMessage,
  type DurableSessionCommandResultMessage,
  type DurableSessionCommandUpdateMessage,
} from "@wollipog/protocol";
import { automationCommandDigest, canonicalAutomationCommandJson } from "./automation-command-outbox.js";
import type { ControlPlaneDb, SessionPromptCommandRecord, WorkflowDecisionResumeState } from "./db.js";
import type { Hub } from "./hub.js";
import type { SentQuestionAnswer } from "./question-answerers.js";

type Receipt = DurableSessionCommandResultMessage | DurableSessionCommandUpdateMessage;
type Logger = { warn: (message: string) => void };
export type RetryablePendingPrompt = {
  command: Extract<DurableSessionCommand, { type: "prompt_session" }>;
  runnerId: string;
  errorCode: "PROVIDER_AUTHENTICATION_REQUIRED" | "WORKTREE_RECOVERY_REQUIRED";
};

export const REVIEW_CONTINUATION_UNSUPPORTED_REASON =
  "runner no longer supports question-preserving review continuations";

const RECEIPT_HORIZON_MS = 30 * 24 * 60 * 60_000;
const MAX_RETRY_MS = 30_000;
const CAMPAIGN_HOLD_RECHECK_MS = 10_000;
const RECEIPT_STATES = new Set(["accepted", "queued", "started", "completed", "failed", "uncertain"]);

function retryDelay(attempt: number): number {
  return Math.min(MAX_RETRY_MS, 250 * (2 ** Math.min(7, Math.max(0, attempt - 1))));
}

/** Durable at-least-once transport for user-submitted prompts and recovered question answers.
 * The runner's command journal deduplicates retries; the control plane retains the exact payload
 * until a terminal receipt. */
export class SessionPromptOutbox {
  constructor(
    private readonly db: ControlPlaneDb,
    private readonly hub: Hub,
    private readonly log: Logger,
    private readonly beforeFlush: (now: number) => void = () => {},
  ) {}

  stage(
    sessionId: string,
    runnerId: string,
    command: DurableSessionCommand,
    now = Date.now(),
    /** A caller-chosen identity, such as a Full Control first message's delivery id (#2940). */
    commandId = `prompt_${randomUUID()}`,
  ): SessionPromptCommandRecord {
    const payloadJson = canonicalAutomationCommandJson(command);
    return this.db.stageSessionPromptCommand({
      commandId,
      sessionId,
      runnerId,
      payloadJson,
      payloadSha256: automationCommandDigest(command),
      expiresAt: now + RECEIPT_HORIZON_MS,
      now,
    });
  }

  /** Stage the command that resumes a child after its workflow decision resolves, bound to that
   * decision in the same transaction (#1650). Throws, staging nothing, when the resume is no
   * longer in the `from` state the caller observed. */
  stageWorkflowDecisionResume(
    occurrenceId: string,
    from: WorkflowDecisionResumeState | null,
    sessionId: string,
    runnerId: string,
    command: DurableSessionCommand,
    now = Date.now(),
  ): SessionPromptCommandRecord {
    return this.db.stageWorkflowDecisionResume({
      occurrenceId,
      from,
      command: {
        commandId: `prompt_${randomUUID()}`,
        sessionId,
        runnerId,
        payloadJson: canonicalAutomationCommandJson(command),
        payloadSha256: automationCommandDigest(command),
        expiresAt: now + RECEIPT_HORIZON_MS,
        now,
      },
    });
  }

  /** Stage the command that carries a restart notice, bound to every occurrence it names in the
   * same transaction (#1861). Throws, staging nothing, unless each is still held. */
  stageRestartNotice(
    occurrenceIds: readonly string[],
    sessionId: string,
    runnerId: string,
    command: DurableSessionCommand,
    now = Date.now(),
  ): SessionPromptCommandRecord {
    return this.db.stageRestartNotice({
      occurrenceIds,
      command: {
        commandId: `prompt_${randomUUID()}`,
        sessionId,
        runnerId,
        payloadJson: canonicalAutomationCommandJson(command),
        payloadSha256: automationCommandDigest(command),
        expiresAt: now + RECEIPT_HORIZON_MS,
        now,
      },
    });
  }

  /** Stage the command that carries a requester's review continuation (#3369), bound to each
   * review it names in the same transaction. Throws, staging nothing, unless each is still held. */
  stageReviewContinuation(
    reviewSessionIds: readonly string[],
    sessionId: string,
    runnerId: string,
    command: DurableSessionCommand,
    now = Date.now(),
  ): SessionPromptCommandRecord {
    return this.db.stageReviewContinuation({
      reviewSessionIds,
      command: {
        commandId: `prompt_${randomUUID()}`,
        sessionId,
        runnerId,
        payloadJson: canonicalAutomationCommandJson(command),
        payloadSha256: automationCommandDigest(command),
        expiresAt: now + RECEIPT_HORIZON_MS,
        now,
      },
    });
  }

  /** Stage the command that carries a parked session's watch wake (#4071), bound to each watch it
   * names in the same transaction. Throws, staging nothing, unless each is still held. */
  stagePullRequestWatchWake(
    watchIds: readonly string[],
    sessionId: string,
    runnerId: string,
    command: DurableSessionCommand,
    now = Date.now(),
  ): SessionPromptCommandRecord {
    return this.db.stagePullRequestWatchWake({
      watchIds,
      command: {
        commandId: `prompt_${randomUUID()}`,
        sessionId,
        runnerId,
        payloadJson: canonicalAutomationCommandJson(command),
        payloadSha256: automationCommandDigest(command),
        expiresAt: now + RECEIPT_HORIZON_MS,
        now,
      },
    });
  }

  stageCampaignContinuation(input: {
    continuationId: string;
    campaignSessionId: string;
    runnerId: string;
    eventFromSeq: number;
    eventThroughSeq: number;
    attemptCount: number;
    command: Extract<DurableSessionCommand, { type: "prompt_session" }>;
    now: number;
  }) {
    const commandId = `campaign_prompt_${input.continuationId}`;
    const payloadJson = canonicalAutomationCommandJson(input.command);
    return this.db.stageCampaignContinuation({
      continuationId: input.continuationId,
      commandId,
      campaignSessionId: input.campaignSessionId,
      runnerId: input.runnerId,
      eventFromSeq: input.eventFromSeq,
      eventThroughSeq: input.eventThroughSeq,
      payloadJson,
      payloadSha256: automationCommandDigest(input.command),
      expiresAt: input.now + RECEIPT_HORIZON_MS,
      attemptCount: input.attemptCount,
      now: input.now,
    });
  }

  stageRecoveredAnswer(
    sessionId: string,
    runnerId: string,
    command: Extract<DurableSessionCommand, { type: "answer_recovered_question" }>,
    now: number,
    baseCommandId: string,
    questionAnswer?: SentQuestionAnswer,
  ) {
    const payloadJson = canonicalAutomationCommandJson(command);
    return this.db.stageRetriableSessionPromptCommand({
      baseCommandId,
      ...(questionAnswer ? { questionAnswer } : {}),
      sessionId,
      runnerId,
      payloadJson,
      payloadSha256: automationCommandDigest(command),
      expiresAt: now + RECEIPT_HORIZON_MS,
      now,
    });
  }

  flush(now = Date.now(), runnerId?: string): number {
    this.beforeFlush(now);
    let sent = 0;
    for (const row of this.db.dueSessionPromptCommands(now, runnerId, 100)) {
      if (!this.hub.isRunnerOnline(row.runnerId) || this.db.campaignPaused(row.sessionId)) continue;
      let command: DurableSessionCommand;
      try {
        command = JSON.parse(row.payloadJson) as DurableSessionCommand;
      } catch {
        this.failMalformed(row, "stored durable prompt payload is malformed", now);
        continue;
      }
      if (automationCommandDigest(command) !== row.payloadSha256) {
        this.failMalformed(row, "stored durable prompt digest does not match", now);
        continue;
      }
      // A prompt or answer queued for a persisted exec session before the retirement (#3259) never
      // reaches a runner that may still resume that driver. One already sent may have landed.
      const target = this.db.getSession(row.sessionId);
      if (row.commandId.startsWith(RECOVERY_PROMPT_PREFIX) &&
          !requesterRecoveryMaySend(this.db, row.commandId, row.sessionId, now)) {
        this.db.deferSessionPromptCommand(row.commandId, now + CAMPAIGN_HOLD_RECHECK_MS, now);
        continue;
      }
      // A campaign resume is a wake-up, never an answer or an interruption of protected work.
      // Its server-owned durable identity keeps the one notification held through reconnects.
      if (row.commandId.startsWith("campaign_resume_") && (!target || target.status !== "idle" || target.pendingApproval ||
          this.db.unconsumedWorkflowDecisionsForSession(row.sessionId).some(decision => decision.actionAdmission))) {
        this.db.deferSessionPromptCommand(row.commandId, now + CAMPAIGN_HOLD_RECHECK_MS, now);
        continue;
      }
      // Retained work never runs before a Full Control campaign's first owner message (#2940); it
      // stays queued and runs once that message is established. The message's own durable command,
      // admitted under its delivery id, is that delivery and runs.
      const first = target?.orchestratorPolicy?.firstMessageScope;
      const ownDelivery = first?.state === "delivering" && first.deliveryId === row.commandId;
      if (awaitsFirstMessage(target?.orchestratorPolicy) && !ownDelivery) {
        this.db.deferSessionPromptCommand(row.commandId, now + CAMPAIGN_HOLD_RECHECK_MS, now);
        continue;
      }
      if (target && isRetiredCodexExec(target)) {
        this.db.recordSessionPromptCommandReceipt({
          commandId: row.commandId,
          runnerId: row.runnerId,
          sessionId: row.sessionId,
          state: row.state === "pending" ? "failed" : "uncertain",
          revision: row.revision + 1,
          error: CODEX_EXEC_RETIRED_REASON,
          now,
        });
        this.hub.sessionChangedById(row.sessionId);
        continue;
      }
      if (command.type === "prompt_session" && command.campaignContinuation) {
        const campaign = this.db.campaignContinuationLifecycle(command.campaignContinuation.campaignSessionId);
        const lifecycleEligible = campaign && !campaign.archived && campaign.status === "idle" &&
          !campaign.hasPendingApproval;
        const projection = lifecycleEligible
          ? this.db.campaignProjection(command.campaignContinuation.campaignSessionId)
          : null;
        // A transport downgrade must still reach the existing receipt classifier below:
        // known non-delivery becomes failed and possibly delivered work becomes uncertain.
        // Holding it here would let a reconnect replay that sent command without reconciliation.
        const transportSupported = runnerSupportsProtocol(this.db.getRunner(row.runnerId)?.protocolVersion, "campaignContinuations");
        if (!lifecycleEligible || !projection || (transportSupported &&
            this.db.campaignContinuationAdmission(row.sessionId).state !== "available") ||
            (projection.status === "waiting_human" &&
            !this.db.campaignMayContinueWhileHumanWaiting(command.campaignContinuation.campaignSessionId)) ||
            campaignStatusTerminal(projection.status)) {
          this.db.deferSessionPromptCommand(row.commandId, now + CAMPAIGN_HOLD_RECHECK_MS, now);
          continue;
        }
      }
      const capability = command.type === "answer_recovered_question"
        ? "resumableQuestionAnswers"
        : command.type === "prompt_session" && command.campaignContinuation
          ? "campaignContinuations"
          : "durablePromptQueueIdentity";
      const runner = this.db.getRunner(row.runnerId);
      if (!runnerSupportsProtocol(runner?.protocolVersion, capability) ||
          (command.type === "prompt_session" && command.reviewContinuation &&
            !runnerSupportsReviewQuestionPreservation(runner))) {
        this.db.recordSessionPromptCommandReceipt({
          commandId: row.commandId,
          runnerId: row.runnerId,
          sessionId: row.sessionId,
          state: row.state === "pending" ? "failed" : "uncertain",
          revision: row.revision + 1,
          error: command.type === "answer_recovered_question"
            ? "runner no longer supports resumable structured-question answers"
            : command.type === "prompt_session" && command.campaignContinuation
              ? "runner no longer supports durable campaign continuations"
              : command.type === "prompt_session" && command.reviewContinuation
                ? REVIEW_CONTINUATION_UNSUPPORTED_REASON
                : "runner no longer supports durable queued prompt identity",
          now,
        });
        this.hub.sessionChangedById(row.sessionId);
        continue;
      }
      const requestId = randomUUID();
      const nextAttemptAt = now + retryDelay(row.attemptCount + 1);
      if (!this.db.markSessionPromptCommandSent(row.commandId, requestId, now, nextAttemptAt)) continue;
      const message: DurableSessionCommandMessage = {
        type: "durable_session_command",
        requestId,
        commandId: row.commandId,
        executionId: `manual-prompt:${row.sessionId}`,
        payloadDigest: row.payloadSha256,
        expiresAt: row.expiresAt,
        command,
      };
      const settle = this.db.questionAnswerers.markSent(row.sessionId, row.commandId);
      const accepted = this.hub.sendToRunner(row.runnerId, message);
      settle(accepted);
      if (!accepted) return sent;
      sent += 1;
    }
    return sent;
  }

  receipt(runnerId: string, message: Receipt, now = Date.now()): boolean {
    if (!validReceipt(message)) {
      this.log.warn(`runner '${runnerId}' sent a malformed durable prompt receipt`);
      return false;
    }
    let applied: ReturnType<ControlPlaneDb["recordSessionPromptCommandReceipt"]>;
    try {
      applied = this.db.recordSessionPromptCommandReceipt({
        commandId: message.commandId,
        runnerId,
        sessionId: message.sessionId,
        state: message.state === "failed" ? "failed" : message.state,
        revision: message.revision,
        ...(message.type === "durable_session_command_result" ? { requestId: message.requestId } : {}),
        ...(message.error ? { error: message.error } : {}),
        ...(message.code ? { code: message.code } : {}),
        ...(message.type === "durable_session_command_update" && message.userEventSeq !== undefined
          ? { userEventSeq: message.userEventSeq }
          : {}),
        now,
      });
    } catch (error) {
      this.log.warn(`durable prompt receipt was ignored: ${(error as Error).message}`);
      return false;
    }
    if (!applied) return false;
    if (applied.advanced) this.hub.sessionChangedById(applied.command.sessionId);
    return true;
  }

  maintain(now = Date.now()): number {
    const sessions = new Set(this.db.expireSessionPromptCommands(now));
    for (const sessionId of this.db.pruneSessionPromptCommands(now)) sessions.add(sessionId);
    for (const sessionId of sessions) this.hub.sessionChangedById(sessionId);
    return sessions.size;
  }

  stopSession(sessionId: string, now = Date.now()): number {
    const changed = this.db.cancelSessionPromptCommands(
      sessionId,
      "session stopped before durable prompt delivery completed",
      now,
    );
    if (changed) this.hub.sessionChangedById(sessionId);
    return changed;
  }

  cancelPending(
    sessionId: string,
    commandId: string,
    now = Date.now(),
  ): "cancelled" | "not_found" | "delivery_started" {
    const result = this.db.cancelPendingSessionPromptCommand(sessionId, commandId, now);
    if (result === "cancelled") this.hub.sessionChangedById(sessionId);
    return result;
  }

  dismissTerminal(
    sessionId: string,
    commandId: string,
    now = Date.now(),
  ): "dismissed" | "not_found" | "not_terminal" {
    const result = this.db.dismissTerminalSessionPromptCommand(sessionId, commandId, now);
    if (result === "dismissed") this.hub.sessionChangedById(sessionId);
    return result;
  }

  retryKnownUndeliveredFailure(
    sessionId: string,
    commandId: string,
    now = Date.now(),
    flush = true,
  ): "retried" | "not_found" | "not_retryable" {
    const candidate = this.retryableKnownUndeliveredPrompt(sessionId, commandId);
    if (typeof candidate === "string") return candidate;
    const prior = this.db.getSessionPromptCommand(commandId);
    if (!prior) return "not_found";
    // Every explicit retry belongs to one stable incident chain. A second authentication failure
    // must advance `.retry-1` to `.retry-2`, rather than creating a nested identity that the
    // bounded retry lookup would no longer recognize.
    const baseCommandId = commandId.replace(/(?:\.retry-\d+)+$/u, "");
    const staged = this.db.stageRetriableSessionPromptCommand({
      baseCommandId,
      dismissCommandId: commandId,
      sessionId,
      runnerId: prior.runnerId,
      payloadJson: prior.payloadJson,
      payloadSha256: prior.payloadSha256,
      expiresAt: now + RECEIPT_HORIZON_MS,
      now,
    });
    if (staged.disposition !== "deliverable") return "not_retryable";
    this.hub.sessionChangedById(sessionId);
    if (flush) {
      try {
        this.flush(now, prior.runnerId);
      } catch (error) {
        this.log.warn(`retried durable prompt flush was deferred: ${(error as Error).message}`);
      }
    }
    return "retried";
  }

  /** Read-only validation used by the service admission gate before it mutates either prompt
   * identity. retryKnownUndeliveredFailure repeats this check at its synchronous commit boundary. */
  retryableKnownUndeliveredPrompt(
    sessionId: string,
    commandId: string,
  ): RetryablePendingPrompt | "not_found" | "not_retryable" {
    const prior = this.db.getSessionPromptCommand(commandId);
    if (!prior || prior.sessionId !== sessionId || prior.dismissedAt !== undefined) return "not_found";
    if (prior.state !== "failed" ||
        (prior.errorCode !== "PROVIDER_AUTHENTICATION_REQUIRED" &&
          prior.errorCode !== "WORKTREE_RECOVERY_REQUIRED") ||
        prior.userEventSeq !== undefined || prior.payloadJson === "null") return "not_retryable";
    let command: DurableSessionCommand;
    try {
      command = JSON.parse(prior.payloadJson) as DurableSessionCommand;
    } catch {
      return "not_retryable";
    }
    if (command.type !== "prompt_session" || command.sessionId !== sessionId || command.campaignContinuation ||
        automationCommandDigest(command) !== prior.payloadSha256) return "not_retryable";
    return { command, runnerId: prior.runnerId, errorCode: prior.errorCode };
  }

  private failMalformed(row: SessionPromptCommandRecord, error: string, now: number): void {
    this.log.warn(`${error} (${row.commandId})`);
    this.db.recordSessionPromptCommandReceipt({
      commandId: row.commandId,
      runnerId: row.runnerId,
      sessionId: row.sessionId,
      state: "failed",
      revision: row.revision + 1,
      error,
      now,
    });
    this.hub.sessionChangedById(row.sessionId);
  }
}

function validReceipt(message: Receipt): boolean {
  if (!message || typeof message !== "object" ||
      (message.type !== "durable_session_command_result" && message.type !== "durable_session_command_update") ||
      typeof message.commandId !== "string" || !message.commandId || message.commandId.length > 256 ||
      typeof message.sessionId !== "string" || !message.sessionId || message.sessionId.length > 256 ||
      !RECEIPT_STATES.has(message.state) || !Number.isSafeInteger(message.revision) || message.revision < 0 ||
      (message.error !== undefined && (typeof message.error !== "string" || message.error.length > 4_096)) ||
      (message.code !== undefined && !isDurableSessionCommandErrorCode(message.code))) return false;
  if (message.type === "durable_session_command_result") {
    return typeof message.requestId === "string" && Boolean(message.requestId) && message.requestId.length <= 256 &&
      typeof message.duplicate === "boolean";
  }
  return message.userEventSeq === undefined ||
    (Number.isSafeInteger(message.userEventSeq) && Number(message.userEventSeq) >= 0);
}
import { RECOVERY_PROMPT_PREFIX, requesterRecoveryMaySend } from "./campaign-recovery-decision.js";
