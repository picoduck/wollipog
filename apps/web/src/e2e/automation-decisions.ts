import type { AutomationDecisionPreview } from "@wollipog/protocol";

export const automationDecisions: AutomationDecisionPreview & { decisions: AutomationDecisionPreview["decisionOwners"] } = {
  decisions: {
    implementation_question: "orchestrator", pr_merge: "orchestrator", merged_branch_deletion: "orchestrator",
    follow_up_issue_publication: "human", ui_evidence_approval: "orchestrator", review_round_extension: "human",
  },
  decisionOwners: {
    implementation_question: "orchestrator", pr_merge: "human", merged_branch_deletion: "human",
    follow_up_issue_publication: "orchestrator", ui_evidence_approval: "human", review_round_extension: "orchestrator",
  },
  decisionReasons: {
    pr_merge: "The Full Control operations list excludes this decision.",
    merged_branch_deletion: "The Full Control operations list excludes this decision.",
    follow_up_issue_publication: "The Full Control operations list includes this decision.",
    ui_evidence_approval: "The Full Control operations list excludes this decision.",
    review_round_extension: "Full Control delegates extra review rounds up to the per-PR limit.",
  },
  fullControlOperations: ["implementation_question", "follow_up_issue_publication"],
};

if (new URLSearchParams(location.search).has("dense")) {
  automationDecisions.fullControlOperations!.push("issue_closure", "campaign_issue_scope", "ci_rerun", "question", "tool_approval", "policy_ask");
}
