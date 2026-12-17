import { CAMPAIGN_EVIDENCE_RETENTION_DISCLOSURE, type AssistantAutomationEdit } from "@wollipog/protocol";
import { AutomationDecisionFacts, formatTokenLabel } from "./AutomationDecisionFacts.js";

const occurrence = (time: number | null) => time === null ? "Paused" : new Date(time).toISOString();
const calls = (count: number) => `${count} tool ${count === 1 ? "call" : "calls"}`;

function fields(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Walk nested campaign settings so a single changed decision isn't buried in a whole action.
function changes(before: unknown, after: unknown, path = ""): {path: string; from: string; to: string}[] {
  if (fields(before) && fields(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(key =>
      changes(before[key], after[key], path ? `${path}.${key}` : key));
  }
  const from = JSON.stringify(before) ?? "Unset", to = JSON.stringify(after) ?? "Unset";
  return from === to ? [] : [{path, from, to}];
}

function fieldLabel(path: string) {
  return path.replace(/^action\.request\./, "").split(".").map(part =>
    formatTokenLabel(part.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()).replace(/\bUsd\b/g, "USD")).join(" / ");
}

function ScheduleReview({ edit }: { edit: AssistantAutomationEdit }) {
  const { before, after, beforeCampaign, campaign } = edit;
  return <>
    <dl className="facts">
      <div><dt>Automation ID</dt><dd>{edit.automationId} · Revision {edit.expectedRevision}</dd></div>
      <div><dt>Next Occurrence</dt><dd>{edit.beforeNextFireAt === edit.nextFireAt
        ? occurrence(edit.nextFireAt)
        : <><div>Before · {occurrence(edit.beforeNextFireAt)}</div><strong>After · {occurrence(edit.nextFireAt)}</strong></>}</dd></div>
      {changes(before, after).map(({path, from, to}) => <div key={path}>
        <dt>{fieldLabel(path)}</dt>
        <dd><div>Before · {from}</div><strong>After · {to}</strong></dd>
      </div>)}
      <div><dt>Proposed Schedule</dt><dd>{after.cron} · {after.timezone} · {after.enabled ? "Enabled" : "Paused"}</dd></div>
      <div><dt>Limits per Run</dt><dd>${after.limits.maxCostUsd} USD · {calls(after.limits.maxToolCalls)}</dd></div>
      {edit.effectiveTargets.map((target, index) => <div key={index}><dt>Effective Target</dt>
        <dd>{target.runnerId} / {target.workspaceId} / {target.agentId} · {target.config.model ?? "Provider Default"} · {target.config.permissionMode ?? "Provider Default"}</dd>
      </div>)}
      {campaign && <>
        <div><dt>Proposed Control</dt><dd>{formatTokenLabel(campaign.controlMode)} · {formatTokenLabel(campaign.parentControl)}</dd></div>
        {campaign.followUps && <div><dt>Follow-Ups</dt><dd>{formatTokenLabel(campaign.followUps)}</dd></div>}
        <div><dt>Campaign Allowance</dt><dd>
          ${campaign.budget.costUsd} USD · {calls(campaign.budget.toolCalls)} · {campaign.budget.concurrency} concurrent {campaign.budget.concurrency === 1 ? "child" : "children"} · {campaign.budget.acceptedFollowUps} accepted {campaign.budget.acceptedFollowUps === 1 ? "follow-up" : "follow-ups"}
        </dd></div>
        {campaign.decisionOwners && <AutomationDecisionFacts preview={campaign} />}
      </>}
    </dl>
    <details>
      <summary>Current Configuration</summary>
      {beforeCampaign && ("error" in beforeCampaign || beforeCampaign.decisionOwners) &&
        <dl className="facts"><AutomationDecisionFacts preview={beforeCampaign} /></dl>}
      <pre>{JSON.stringify(before, null, 2)}</pre>
    </details>
    <details>
      <summary>Proposed Configuration</summary>
      <pre>{JSON.stringify(after, null, 2)}</pre>
    </details>
  </>;
}

export function AutomationEditSummary({ updates, summary }: { updates: AssistantAutomationEdit[]; summary: string }) {
  return <section className="automation-edit-summary" aria-label="Automation Changes">
    <p>{summary} Unspecified settings inherit defaults at run time.</p>
    {updates.some(edit => edit.campaign?.controlMode === "full_control") && <p>{CAMPAIGN_EVIDENCE_RETENTION_DISCLOSURE}</p>}
    {updates.map((edit, index) => <details key={edit.automationId} open={index === 0}>
      <summary>{`${index + 1} of ${updates.length} · ${edit.before.name}`}
        <span>{edit.after.enabled ? "Enabled" : "Paused"} · ${edit.after.limits.maxCostUsd} USD · {calls(edit.after.limits.maxToolCalls)}
          {edit.campaign ? ` · ${formatTokenLabel(edit.campaign.controlMode)} · ${formatTokenLabel(edit.campaign.followUps ?? "inherited")}`
            : edit.effectiveTargets.map(target => ` · ${target.config.permissionMode ?? "Provider Default"}`).join("")}
        </span>
        <span>Changes · {changes(edit.before, edit.after).map(change => fieldLabel(change.path)).join(", ")}</span>
      </summary>
      <ScheduleReview edit={edit} />
    </details>)}
  </section>;
}
