import type { AssistantAutomationEdit, AutomationSchedule } from "@wollipog/protocol";
import { nextCronFire } from "@wollipog/protocol/cron-schedule";
import { automationManagementTargets, ownerCanAccessAutomation } from "./assistant-automation-authority.js";
import { specOf } from "./assistant-automations.js";
import { AssistantCommandConfirmations } from "./assistant-command-confirmations.js";
import { assistantRequestDigest, type AssistantCommandReceipts } from "./assistant-command-receipts.js";
import { assistantCallContext, AssistantRefusal, type AssistantOperations, type AssistantTarget } from "./assistant-connections.js";
import { automationPayloadSchema } from "./assistant-management-schemas.js";
import { ASSISTANT_AUTOMATION_EDIT as operation } from "./assistant-owner-confirmations.js";
import { prepareAutomationCreationSpec } from "./automation-creation.js";
import { validateAutomationSpec } from "./automations.js";
import type { ControlPlaneDb } from "./db.js";
import type { ScheduledCampaignRuntime } from "./scheduled-campaigns.js";

const maxUpdates = 10;
const schema = {
  type: "object", additionalProperties: false, required: ["commandId", "updates"],
  properties: {
    commandId: { type: "string" },
    updates: { type: "array", minItems: 1, maxItems: maxUpdates, items: {
      type: "object", additionalProperties: false, required: ["automationId", "expectedRevision", "changes"],
      properties: {
        automationId: { type: "string" }, expectedRevision: { type: "integer" },
        changes: { ...automationPayloadSchema, required: [], minProperties: 1, additionalProperties: false },
      },
    } },
  },
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parse(value: unknown) {
  if (!record(value) || Object.keys(value).some(key => !["commandId", "updates", "confirmationId"].includes(key)) ||
    typeof value.commandId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(value.commandId) ||
    !Array.isArray(value.updates) || !value.updates.length || value.updates.length > maxUpdates) {
    throw new AssistantRefusal("Supply a stable commandId and 1–10 automation updates.");
  }
  const seen = new Set<string>();
  const updates = value.updates.map((item: unknown) => {
    if (!record(item) || Object.keys(item).length !== 3 || typeof item.automationId !== "string" ||
      !item.automationId || seen.has(item.automationId) || !Number.isSafeInteger(item.expectedRevision) ||
      !record(item.changes) || !Object.keys(item.changes).length) {
      throw new AssistantRefusal("Give each automationId once with its expectedRevision and changed top-level fields.");
    }
    seen.add(item.automationId);
    return { automationId: item.automationId, expectedRevision: Number(item.expectedRevision), changes: item.changes };
  });
  return { commandId: value.commandId, updates };
}

const conflict = () => new AssistantRefusal("Automation revision changed. Read auto_get again before editing.");

export function registerAssistantAutomationEdit(operations: AssistantOperations, deps: {
  db: ControlPlaneDb; campaigns?: ScheduledCampaignRuntime; receipts: AssistantCommandReceipts; now?: () => number;
}) {
  const { db, campaigns, receipts } = deps;
  const sql = db.raw();
  const confirmations = new AssistantCommandConfirmations(sql, db.assistantOwnerConfirmations);
  const resolveTarget = (value: unknown): AssistantTarget => {
    const id = parse(value).updates[0]!.automationId;
    const current = db.getAutomation(id);
    return { kind: "automation", id, projectId: current ? automationManagementTargets(db, current)[0]?.projectId : undefined };
  };
  operations.register({
    name: operation, threadOnly: true, destructive: true,
    description: "Edit schedules atomically. Copy whole changed fields from auto_get. Name and notifications use standing access. Execution changes require owner approval in Wollipog. Verify with command_get and auto_get.",
    inputSchema: schema, resolveTarget,
    ownerCanAccess: (owner, target) => {
      const current = db.getAutomation(target.id);
      return !!current && ownerCanAccessAutomation(db, owner, current);
    },
    execute: async (value, context) => {
      const args = parse(value);
      const { commandId } = args;
      const approvedId = assistantCallContext.getStore()?.ownerConfirmationId;
      if (!approvedId && record(value) && value.confirmationId !== undefined) {
        throw new AssistantRefusal("Only the owner can approve automation edits in Wollipog.");
      }
      const argumentsDigest = assistantRequestDigest(args);
      const connectionId = context.connection.id;
      await context.recheck();
      // Take the write lock before reading any member. No asynchronous work between
      // revalidating the owner's exact review and committing every revision and receipt.
      sql.exec("BEGIN IMMEDIATE");
      try {
        const now = deps.now?.() ?? Date.now();
        const approval = approvedId ? db.assistantOwnerConfirmations.get(approvedId) : undefined;
        if (approvedId && (approval?.expiresAt ?? 0) <= now) {
          throw new AssistantRefusal("The automation edit approval expired. Request a fresh review.");
        }
        const target = resolveTarget(args);
        const owner = operations.authorize(connectionId, operation, target);
        const live = db.assistantConnections.get(connectionId)!;
        if (!live.threadId || !db.assistantThreads.forConnection(connectionId) ||
          !db.automationCreationHuman(owner.userId, owner.organizationId)) {
          throw new AssistantRefusal("An active owner and Assistant thread are required.");
        }
        const authorize = (spec: Pick<AutomationSchedule, "action" | "runnerPolicy">) => {
          if (!ownerCanAccessAutomation(db, owner, spec) || (live.grant.projects !== "all" &&
            automationManagementTargets(db, spec).some(t => !t.projectId || !live.grant.projects.includes(t.projectId)))) {
            throw new AssistantRefusal("An automation target is outside the owner's access or thread grant.");
          }
        };
        const prior = receipts.get(connectionId, commandId);
        if (prior && (prior.operation !== operation || prior.argumentsDigest !== argumentsDigest)) {
          throw new AssistantRefusal("This commandId belongs to another request. Read command_get.");
        }
        const current = args.updates.map(({ automationId }) => {
          const schedule = db.getAutomation(automationId);
          if (!schedule) throw new AssistantRefusal("Automation not found.");
          authorize(schedule);
          return schedule;
        });
        if (prior) {
          sql.exec("COMMIT");
          return { receipt: prior };
        }
        const updates = args.updates.map(({ automationId, expectedRevision, changes }, index) => {
          const previous = current[index]!;
          if (previous.revision !== expectedRevision) throw conflict();
          const before = specOf(previous);
          const parsed = validateAutomationSpec({ ...before, ...changes }, previous);
          if (!parsed.ok) throw new AssistantRefusal(parsed.error ?? "Invalid automation changes.");
          const after = parsed.data!;
          authorize(after);
          return { automationId, expectedRevision, before, after, beforeNextFireAt: previous.nextFireAt ?? null };
        });
        const metadataOnly = updates.map(({ before, after }) =>
          assistantRequestDigest({ ...before, name: after.name, notifications: after.notifications }) === assistantRequestDigest(after));
        let digest: string | undefined;
        let reviewed: AssistantAutomationEdit[] = [];
        if (!metadataOnly.every(Boolean)) {
          const bindings: string[] = [];
          const priorReview = approval?.automationEdit;
          reviewed = updates.map((update, index) => {
            const { automationId, before, after } = update;
            const isAuthor = db.automationSoleHumanAuthor(automationId, true) === owner.userId;
            const beforeCampaign = before.action.kind === "create_session" && before.action.request.campaign &&
              !isAuthor ? { error: "The schedule does not have the same sole author." } : campaigns?.previewSpec(before, owner);
            // A pure pause cannot start future work. It still requires access and approval,
            // but the owner must be able to stop a schedule whose installation no longer works.
            if (before.enabled && !after.enabled &&
              assistantRequestDigest({ ...before, enabled: false }) === assistantRequestDigest(after)) {
              // A tick advances the clock without editing the schedule. Keep the time
              // shown on the card for the digest. The only approved outcome is paused.
              const prior = priorReview?.updates[index];
              return { ...update, beforeNextFireAt: prior ? prior.beforeNextFireAt : update.beforeNextFireAt,
                beforeCampaign: beforeCampaign ?? undefined, effectiveTargets: [], nextFireAt: null };
            }
            if (after.action.kind === "create_session" && after.action.request.campaign && !isAuthor) {
              throw new AssistantRefusal("This campaign needs a single trusted author. Review its history and recreate it.");
            }
            const result = prepareAutomationCreationSpec(deps, owner, after, undefined, current[index]);
            if (!result.ok) throw new AssistantRefusal(result.error ?? "Invalid automation configuration.");
            const { spec, targetDigest, executionTargetDigest, effectiveTargets } = result.data!;
            authorize(spec);
            bindings.push(targetDigest, executionTargetDigest);
            // Bind effective defaults for approval, but retain the owner's saved inheritance.
            const campaign = campaigns?.previewSpec(spec, owner);
            if (campaign && "error" in campaign) throw new AssistantRefusal(campaign.error);
            const unchangedTargets = assistantRequestDigest([before.action, before.runnerPolicy]) ===
              assistantRequestDigest([after.action, after.runnerPolicy]);
            return { ...update, after: unchangedTargets ? after : spec, effectiveTargets, beforeCampaign: beforeCampaign ?? undefined,
              campaign: campaign ?? undefined, nextFireAt: metadataOnly[index] ? update.beforeNextFireAt : spec.enabled ? nextCronFire(spec.cron, spec.timezone, now) : null };
          });
          if (priorReview && reviewed.some((item, i) => item.nextFireAt !== priorReview.updates[i]?.nextFireAt ||
              item.beforeNextFireAt !== priorReview.updates[i]?.beforeNextFireAt)) {
            throw new AssistantRefusal("The next scheduled occurrence changed. Request a fresh review.");
          }
          digest = assistantRequestDigest({ reviewed, bindings });
        }
        const binding = { connectionId, operation, grantRevision: live.revision, argumentsDigest, targetDigest: digest ?? argumentsDigest };
        if (digest && !approvedId) {
          const preview = confirmations.preview(binding, { commandId, args, target,
            targetLabel: reviewed.length === 1 ? reviewed[0]!.before.name : `${reviewed.length} automations`,
            automationEdit: { digest, updates: reviewed } }, { operation }, now);
          sql.exec("COMMIT");
          return preview;
        }
        if (!digest && sql.prepare("SELECT 1 FROM assistant_owner_confirmations WHERE connection_id=? AND command_id=?")
          .get(connectionId, commandId)) throw new AssistantRefusal("This commandId already belongs to a proposal.");
        const reservation = receipts.reserve({ ...binding, controlPlaneId: db.instanceId(), operationId: commandId, target,
          automationRevisions: updates.map(u => ({ automationId: u.automationId, revision: u.expectedRevision + 1 })) },
          digest ? () => confirmations.consume("", binding, now) : undefined);
        if (!reservation.created) throw conflict();
        for (const [index, update] of updates.entries()) {
          const { automationId, expectedRevision } = update;
          const review = reviewed[index];
          if (review && !metadataOnly[index]) {
            if (!db.updateAutomation({ automationId, expectedRevision, spec: review.after, nextFireAt: review.nextFireAt,
              actor: { kind: "human", id: owner.userId }, now,
              eventDetail: { ownerConfirmationId: approvedId, commandId, targetDigest: digest } })) throw conflict();
          } else {
            if (!db.updateAutomationMetadataInTransaction({ automationId, expectedRevision, spec: update.after,
              connectionId, commandId, now })) throw conflict();
          }
          const saved = db.getAutomation(automationId);
          if (!saved || saved.revision !== expectedRevision + 1 ||
            (saved.nextFireAt ?? null) !== (review ? review.nextFireAt : update.beforeNextFireAt) ||
            assistantRequestDigest(specOf(saved)) !== assistantRequestDigest(review?.after ?? update.after)) throw conflict();
        }
        const receipt = receipts.settle(connectionId, commandId, "succeeded", updates.length === 1 ? target.id : undefined);
        sql.exec("COMMIT");
        return { receipt };
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  });
}
