import type { AutomationSchedule, AutomationSpec } from "@wollipog/protocol";
import type { HumanPrincipal } from "./identity.js";
import type { ScheduledCampaignRuntime } from "./scheduled-campaigns.js";
import { AssistantRefusal } from "./assistant-connections.js";
import { validateAutomationSpec } from "./automations.js";

/** Both creation and replacement bind the same reviewed, configured authority.
 * Never copy effective decision owners back into the writable policy. */
export function pinReviewedCampaign(spec: AutomationSpec, human: HumanPrincipal,
  campaigns?: ScheduledCampaignRuntime, previous?: AutomationSchedule) {
  const campaignDecisionsRaw = spec.action.kind === "create_session" && spec.action.request.campaign
    ? (campaigns ? campaigns.previewSpec(spec, human) : { error: "Scheduled campaigns are unavailable on this server" })
    : null;
  if (campaignDecisionsRaw && "error" in campaignDecisionsRaw) {
    throw new AssistantRefusal(campaignDecisionsRaw.error);
  }
  const campaignDecisions = campaignDecisionsRaw ?? undefined;
  // Pin the exact reviewed delegation policy and allowance settings into the saved spec so
  // later changes to the owner's general Orchestrator defaults cannot grant decisions,
  // concurrency or follow-up authority that were not approved in this review (#4976).
  if (campaignDecisions && spec.action.kind === "create_session" && spec.action.request.campaign) {
    spec.action.request.orchestrator = {
      ...spec.action.request.orchestrator,
      behavior: {
        ...spec.action.request.orchestrator?.behavior,
        ...(campaignDecisions.maximumConcurrentChildren !== undefined
          ? { maximumConcurrentChildren: campaignDecisions.maximumConcurrentChildren } : {}),
        ...(campaignDecisions.followUps !== undefined ? { followUps: campaignDecisions.followUps } : {}),
      },
      delegation: {
        parentControl: campaignDecisions.parentControl,
        decisions: { ...campaignDecisions.decisions },
      },
    };
    if (campaignDecisions.controlMode === "full_control" && campaignDecisions.fullControlOperations) {
      spec.action.request.campaign.fullControl = {
        ...spec.action.request.campaign.fullControl,
        operations: [...campaignDecisions.fullControlOperations],
        budget: {
          ...spec.action.request.campaign.fullControl?.budget,
          costUsd: campaignDecisions.budget.costUsd,
          toolCalls: campaignDecisions.budget.toolCalls,
          concurrency: campaignDecisions.budget.concurrency,
          acceptedFollowUps: campaignDecisions.budget.acceptedFollowUps,
        },
      };
    }
    const pinnedCampaignSpec = validateAutomationSpec(spec, previous);
    if (!pinnedCampaignSpec.ok) {
      throw new AssistantRefusal(pinnedCampaignSpec.error ?? "Prepared campaign automation configuration is invalid.");
    }
  }
  return campaignDecisions;
}
