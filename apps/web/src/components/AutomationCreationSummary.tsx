import React from "react";
import type {
  AssistantAutomationCampaignDecisionsPreview,
  AssistantAutomationTargetDisplay,
  AutomationCreationSnapshot,
  CreateSessionRequest,
} from "@wollipog/protocol";
import { CAMPAIGN_EVIDENCE_RETENTION_DISCLOSURE } from "@wollipog/protocol";
import { useHasStore, useStoreSelector } from "../store.js";
import { AccountIdentifier } from "./AccountIdentifier.js";
import { AutomationExpectedProviderAccount, providerAccountPreviewPlacement } from "./ProviderAccountSelection.js";
import { AutomationDecisionFacts, formatTokenLabel } from "./AutomationDecisionFacts.js";

const formatNamedId = (name: string | null | undefined, id: string | null | undefined, fallback?: string) => {
  if (name && id && name !== id) return `${name} (${id})`;
  return name || id || fallback || "";
};

/** The account a scheduled session names, or what Default is expected to resolve to (#4512). Account
 * ids are derived from account labels, so a named one follows Hide Account Emails like its label. */
function ProviderAccountFact({ request }: { request: CreateSessionRequest }) {
  const runner = useStoreSelector((state) => state.runners.get(request.runnerId));
  const projectsSupported = useStoreSelector((state) => state.projectsSupported);
  if (request.providerAccountId) {
    const account = runner?.providerAccounts?.find((candidate) => candidate.id === request.providerAccountId);
    return <AccountIdentifier identity={`${request.runnerId}:${request.providerAccountId}`}
      value={account?.label ?? request.providerAccountId} label="Account Email" />;
  }
  return <>
    Default
    {runner && <AutomationExpectedProviderAccount runner={runner} agentId={request.agentId}
      placement={providerAccountPreviewPlacement({ projectsSupported, projectId: request.projectId, workspaceId: request.workspaceId })} />}
  </>;
}

/** The human reviews the complete saved configuration, not a summary supplied by the agent. */
export function AutomationCreationSummary({ snapshot, targetDisplay, campaignDecisions }: {
  snapshot: AutomationCreationSnapshot;
  targetDisplay?: AssistantAutomationTargetDisplay;
  campaignDecisions?: AssistantAutomationCampaignDecisionsPreview | { error: string };
}) {
  const hasStore = useHasStore();
  const { spec } = snapshot;
  const action = spec.action;
  if (action.kind !== "create_session" && action.kind !== "prompt_session") {
    return <p>This request contains a retired action. Create a campaign automation instead.</p>;
  }
  const prompt = action.kind === "prompt_session" ? action.request.text :
    action.request.prompt;
  return <section aria-label="Create Automation Details">
    <p>Approve creating this automation once. Scheduled runs keep their own permissions, limits and approval requirements.</p>
    <dl className="facts">
      <div><dt>Name</dt><dd>{spec.name}</dd></div>
      <div><dt>Action</dt><dd>{action.kind === "create_session" ? "Create Session" : "Prompt Existing Session"}</dd></div>
      {action.kind === "prompt_session" && action.request.slashCommand && <div><dt>Slash Command</dt><dd><code>{action.request.slashCommand}</code></dd></div>}
      {action.kind === "create_session" && action.request.campaign && <>
        <div><dt>Session Role</dt><dd>Orchestrator</dd></div>
        <div><dt>Orchestrator Control</dt><dd>{action.request.campaign.controlMode === "full_control" ? "Full Control" : "Custom"}</dd></div>
        <div><dt>Campaign Repository</dt><dd>{action.request.campaign.repository}</dd></div>
        {campaignDecisions && ("error" in campaignDecisions ? <AutomationDecisionFacts preview={campaignDecisions} /> : <>
          <div><dt>Parent Control</dt><dd>{formatTokenLabel(campaignDecisions.parentControl)}</dd></div>
          {campaignDecisions.configuredDecisions ? <AutomationDecisionFacts preview={campaignDecisions} /> : <>
            <div><dt>Configured Decision Owners</dt><dd>{Object.entries(campaignDecisions.decisions).map(([key, owner]) =>
              <div key={key}>{formatTokenLabel(key)}: {formatTokenLabel(owner)}</div>)}</dd></div>
            {campaignDecisions.fullControlOperations && <div><dt>Delegated Operations</dt><dd>{campaignDecisions.fullControlOperations.map(formatTokenLabel).join(", ")}</dd></div>}
            <div><dt>Decision Preview Unavailable</dt><dd>Request a new proposal to verify effective owners.</dd></div>
          </>}
          {!!campaignDecisions.delegatablePolicyIds?.length && <div><dt>Delegatable Policy IDs</dt><dd>{campaignDecisions.delegatablePolicyIds.join(", ")}</dd></div>}
          <div><dt>Effective Campaign Allowance</dt><dd>{`$${campaignDecisions.budget.costUsd} USD · ${campaignDecisions.budget.toolCalls} tool calls · ${campaignDecisions.budget.concurrency} concurrent children · ${campaignDecisions.budget.acceptedFollowUps} accepted follow-ups`}</dd></div>
        </>)}
        <div><dt>Campaign Settings</dt><dd><div className="code-well"><pre>{JSON.stringify(action.request.orchestrator ?? {}, null, 2)}</pre></div></dd></div>
        <div><dt>Full Control Overrides</dt><dd><div className="code-well"><pre>{JSON.stringify(action.request.campaign.fullControl ?? {}, null, 2)}</pre></div></dd></div>
        <div><dt>Recurring Child Tasks</dt><dd>{action.request.campaign.tasks.length
          ? action.request.campaign.tasks.map(task => <div key={task.key}>
              <strong>{task.title}</strong><div className="code-well"><pre>{task.prompt}</pre></div>
            </div>)
          : "None"}</dd></div>
      </>}
      <div><dt>Schedule</dt><dd><code>{spec.cron}</code> · {spec.timezone}</dd></div>
      <div><dt>Next Occurrence</dt><dd>{new Date(snapshot.nextFireAt).toISOString()}</dd></div>
      <div><dt>Initial State</dt><dd>{spec.enabled ? "Enabled" : "Paused"}</dd></div>
      {action.kind === "prompt_session" ? <div><dt>Target Session</dt><dd>{formatNamedId(targetDisplay?.sessionTitle, action.sessionId)}</dd></div> : <>
        <div><dt>Project</dt><dd>{formatNamedId(targetDisplay?.projectName, action.request.projectId, "Workspace Assignment")}</dd></div>
        {(targetDisplay?.locationName || action.request.projectLocationId) && <div><dt>Execution Location</dt><dd>
          {formatNamedId(targetDisplay?.locationName, action.request.projectLocationId)}
          {targetDisplay?.locationPath ? ` · ${targetDisplay.locationPath}` : ""}
        </dd></div>}
        <div><dt>Machine</dt><dd>{formatNamedId(targetDisplay?.runnerName, action.request.runnerId)}</dd></div>
        <div><dt>Workspace</dt><dd>
          {formatNamedId(targetDisplay?.workspaceName, action.request.workspaceId)}
          {targetDisplay?.workspacePath ? ` · ${targetDisplay.workspacePath}` : ""}
        </dd></div>
        <div><dt>Execution Target</dt><dd>{action.request.executionTargetId ?? "Host"}</dd></div>
        <div><dt>Workspace Strategy</dt><dd>{action.request.useWorktree ? "Worktree" : "In Place"}</dd></div>
      </>}
      {action.kind === "create_session" && <div><dt>Provider Account</dt><dd>{hasStore
        ? <ProviderAccountFact request={action.request} />
        : action.request.providerAccountId ?? "Default"}</dd></div>}
      <div><dt>Model</dt><dd>{action.request.config?.model ?? "Inherit at Run Time"}</dd></div>
      <div><dt>Reasoning Effort</dt><dd>{action.request.config?.effort ?? "Inherit at Run Time"}</dd></div>
      <div><dt>Permission Mode</dt><dd>{action.request.config?.permissionMode ?? "Inherit at Run Time"}</dd></div>
      <div><dt>Cost Limit per Run</dt><dd>${spec.limits.maxCostUsd}</dd></div>
      <div><dt>Tool-Call Limit per Run</dt><dd>{spec.limits.maxToolCalls}</dd></div>
      <div><dt>Prompt</dt><dd><div className="code-well"><pre>{prompt || "No additional prompt."}</pre></div></dd></div>
      <div><dt>Proposal Expires</dt><dd>{new Date(snapshot.expiresAt).toISOString()}</dd></div>
    </dl>
    {action.kind === "create_session" && action.request.campaign?.controlMode === "full_control" && <p>{CAMPAIGN_EVIDENCE_RETENTION_DISCLOSURE}</p>}
    {snapshot.effectiveTargets.length > 0 && <>
      <p>Unspecified settings are inherited at run time. This preview shows observed target defaults and explicit settings; it does not override future session settings.</p>
      <dl className="facts">{snapshot.effectiveTargets.map((target, index) => <div key={index}>
        <dt>Current Target Preview</dt><dd>{target.runnerId} / {target.workspaceId} / {target.agentId} ({target.role}): {target.config.model ?? "Provider Default"}, {target.config.effort ?? "Provider Default"}, {target.config.permissionMode ?? "Provider Default"}</dd>
      </div>)}</dl>
    </>}
    <details>
      <summary>Full Configuration</summary>
      <p>Includes exact installation bindings, alternate targets, notifications, concurrency and recovery policies.</p>
      <div className="code-well"><pre>{JSON.stringify(spec, null, 2)}</pre></div>
    </details>
    {!spec.enabled && <p>The automation will stay paused until a person enables it.</p>}
  </section>;
}
