import React from "react";
import { WORKFLOW_DECISION_CATEGORIES, type AutomationDecisionPreview } from "@wollipog/protocol";
import { WORKFLOW_DECISION_LABELS } from "../full-control-readiness.js";

export const formatTokenLabel = (value: string) => value.split("_").map((word) =>
  word === "pr" || word === "ui" || word === "ci" ? word.toUpperCase()
    : word === "and" ? "and"
    : word.charAt(0).toUpperCase() + word.slice(1)).join(" ");

/** Rows shared by the saved schedule and both approval surfaces. */
export function AutomationDecisionFacts({ preview }: {
  preview: (AutomationDecisionPreview & { decisions: Record<string, "human" | "orchestrator"> }) | { error: string };
}) {
  if ("error" in preview) return <div><dt>Decision Preview Unavailable</dt><dd>{preview.error}</dd></div>;
  const { decisionOwners, decisions, decisionReasons, fullControlOperations } = preview;
  return <>
    <div className="automation-decision-owners">
      <dt>Effective Decision Owners</dt>
      <dd>
        {WORKFLOW_DECISION_CATEGORIES.map(category => {
          const configured = decisions[category];
          const owner = decisionOwners[category];
          return <div key={category}>{WORKFLOW_DECISION_LABELS[category]}: <strong>{formatTokenLabel(owner)}</strong>
            {configured && configured !== owner && ` (configured as ${formatTokenLabel(configured)})`}</div>;
        })}
      </dd>
    </div>
    {fullControlOperations ? <>
      <div><dt>Delegated Operations</dt><dd>{fullControlOperations.map(operation => {
        const category = WORKFLOW_DECISION_CATEGORIES.find(key => key === operation);
        return category ? WORKFLOW_DECISION_LABELS[category] : formatTokenLabel(operation);
      }).join(", ")}</dd></div>
      <div><dt>Full Control Rules</dt><dd>The operations list overrides configured owners. A human handles excluded operations.
        {" "}{decisionReasons.review_round_extension ?? "Parent Control determines extra review rounds."}</dd></div>
    </> : decisionReasons.ui_evidence_approval && <div><dt>UI Evidence Review</dt><dd>{decisionReasons.ui_evidence_approval}</dd></div>}
  </>;
}
