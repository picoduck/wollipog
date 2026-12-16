import {
  campaignOperationLabel, FULL_CONTROL_LAUNCH_OPERATIONS, runnerSupportsProtocol, scheduledOperations,
  WORKFLOW_DECISION_CATEGORIES, type AutomationSpec, type AutomationCampaign, type CampaignAuthorityOperation,
} from "@wollipog/protocol";
import type { FormState } from "../automation-form.js";
import { ORCHESTRATOR_DECISION_LABELS, PARENT_CONTROL_OPTIONS } from "../orchestrator-policy.js";
import type { ConfirmationOptions } from "./FeedbackProvider.js";
import { Checkbox } from "./ui/ChoiceControls.js";

export function operationSummary(operations: CampaignAuthorityOperation[]) {
  return operations.length === FULL_CONTROL_LAUNCH_OPERATIONS.length
    ? "All Operations" : `Restricted (${operations.length} of ${FULL_CONTROL_LAUNCH_OPERATIONS.length})`;
}

function addedOperations(previous: AutomationCampaign | undefined, next: AutomationCampaign) {
  const before = previous?.controlMode === "full_control" ? scheduledOperations(previous) : [];
  return scheduledOperations(next).filter(operation => !before.includes(operation));
}

/** Compare with persisted authority, even after several policy applications or role changes. */
export function authorityConfirmation(baseline: FormState, spec: AutomationSpec): ConfirmationOptions | null {
  const request = spec.action.kind === "create_session" ? spec.action.request : undefined;
  const campaign = request?.campaign;
  const previous = baseline.campaign;
  let title: string, message: string, confirmLabel: string, labels: string[];
  if (campaign?.controlMode === "full_control") {
    labels = addedOperations(previous, campaign).map(campaignOperationLabel);
    if (previous?.controlMode === "full_control") {
      const before = previous.fullControl;
      const next = campaign.fullControl;
      const execute = request?.orchestrator?.behavior?.followUps === "execute_approved";
      if (execute && baseline.orchestrator?.behavior?.followUps !== "execute_approved") labels.push("Execute Approved Follow-Ups");
      // Schedules start with an empty issue scope and a fixed follow-up budget. They never
      // derive a larger allowance from the first message of an interactive launch.
      const previousLimit = before?.budget?.acceptedFollowUps ?? (baseline.orchestrator?.behavior?.followUps === "execute_approved" ? 1 : 0);
      const limit = next?.budget?.acceptedFollowUps ?? (execute ? 1 : 0);
      if (limit > previousLimit) labels.push("Follow-Ups Without Approval · " + limit);
      const previousMax = before?.issues?.maxIssues ?? Math.min(100, Math.max(1, previousLimit));
      const max = next?.issues?.maxIssues ?? Math.min(100, Math.max(1, limit));
      if (max > previousMax) labels.push("Maximum Issues · " + max);
    }
    if (!labels.length) return null;
    title = "Save Expanded Authority";
    message = "Review the additional authority for the Orchestrator on future runs. Human-only rules still apply.";
    confirmLabel = "Save Authority";
  } else if (previous?.controlMode === "full_control") {
    title = confirmLabel = "Remove Full Control";
    const delegation = request?.orchestrator?.delegation;
    labels = campaign ? WORKFLOW_DECISION_CATEGORIES
      .filter(category => delegation?.decisions?.[category] === "orchestrator")
      .map(category => ORCHESTRATOR_DECISION_LABELS[category]) : [];
    const parent = PARENT_CONTROL_OPTIONS.find(option => option.value === delegation?.parentControl);
    if (campaign && parent && parent.value !== "off") labels.push(parent.label);
    message = "Saving removes all Full Control operations, objective, policy and limit overrides. " +
      (!campaign ? "Future runs will no longer launch this campaign." : labels.length
        ? "Custom requests delegation for the items below." : "Custom keeps decisions with you.");
  } else return null;
  return { title, message, confirmLabel, detailRows: labels.map(label => ({ label })), showAllDetailRows: true,
    messageContent: <span className="automation-authority-message">{message}</span> };
}

function followUpRestrictions(campaign: AutomationCampaign) {
  const operations = scheduledOperations(campaign);
  const { issues, budget } = campaign.fullControl ?? {};
  const steps = [];
  if (!operations.includes("follow_up_issue_publication") || issues?.relatedFollowUps === false) steps.push("publishing issues");
  if (!operations.includes("campaign_issue_scope") || issues?.relatedFollowUps === false || budget?.acceptedFollowUps === 0)
    steps.push("admitting follow-ups for implementation");
  if (!operations.includes("implementation_question")) steps.push("answering implementation questions");
  if (!operations.includes("ui_evidence_approval")) steps.push("reviewing UI evidence");
  if (!operations.includes("pr_merge")) steps.push("merging PRs");
  if (!operations.includes("merged_branch_deletion")) steps.push("deleting merged branches");
  if (!operations.includes("issue_closure") || (issues?.closureReasons && !issues.closureReasons.includes("completed")))
    steps.push("closing completed issues");
  return steps.length ? `You may need to step in for ${steps.join(", ")}.` : "";
}

export function AutomationOperations({ campaign, saved, operations, protocol, execute, onChange }: {
  campaign: AutomationCampaign;
  saved?: AutomationCampaign;
  operations: CampaignAuthorityOperation[];
  protocol: number | null | undefined;
  execute: boolean;
  onChange: (operations: CampaignAuthorityOperation[]) => void;
}) {
  const ci = runnerSupportsProtocol(protocol, "fullControlCiRerun");
  const current = { ...campaign, fullControl: { ...campaign.fullControl, operations } };
  const added = addedOperations(saved, current);
  return <div className="automation-operations">
    <strong>Delegated Operations · {operationSummary(operations)}</strong>
    <p>The Orchestrator handles checked operations when eligible. You handle unchecked ones. This overrides Custom owners.
      {" "}Human-only rules still apply. Extra review rounds follow separate limits.</p>
    <div className="automation-operation-list">
      {FULL_CONTROL_LAUNCH_OPERATIONS.map(operation => <Checkbox key={operation} label={campaignOperationLabel(operation)}
        checked={operations.includes(operation)} disabled={operation === "ci_rerun" && !ci && !operations.includes(operation)}
        onChange={checked => onChange(checked ? [...operations, operation] : operations.filter(item => item !== operation))} />)}
    </div>
    <button type="button" className="btn" disabled={!ci || operations.length === FULL_CONTROL_LAUNCH_OPERATIONS.length}
      onClick={() => onChange([...FULL_CONTROL_LAUNCH_OPERATIONS])}>Restore All Operations</button>
    {operations.includes("policy_ask") && !campaign.fullControl?.delegatablePolicyIds?.length &&
      <p>No policies are named for delegation, so policy asks stay with you.</p>}
    {!ci && <p>CI reruns require a machine running protocol v414 or later. A run requesting them cannot start here.</p>}
    {!operations.length && <p role="alert">Select at least one operation or switch to Custom.</p>}
    {added.length > 0 && <p>Saving adds {added.map(campaignOperationLabel).join(", ")}.</p>}
    {execute && <p>{followUpRestrictions(current)} Follow-ups need available issue capacity and approval beyond the automatic limit.
      {campaign.fullControl?.issues?.relatedFollowUps === false && " This schedule excludes related follow-ups."}
      {campaign.fullControl?.budget?.acceptedFollowUps === 0 && " Every follow-up needs approval."}</p>}
  </div>;
}
