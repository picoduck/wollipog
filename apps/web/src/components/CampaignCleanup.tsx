import { CampaignSection } from "./CampaignSections.js";
import React, { useState, type ReactNode } from "react";
import { cleanupReasonSentence, worktreeRefusalAction, worktreeRefusalAllowsInspection, type CampaignCleanupItem, type CampaignStuckItem, type OrchestratorCampaignProjection } from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { issueRefLabel } from "../campaign-status.js";
import { CopyButton } from "./common.js";
import { Notice } from "./Notice.js";
import { BusyButton } from "./ui/BusyButton.js";
import { WorktreeRetirement } from "./WorktreeRetirement.js";

/**
 * Campaign Status's Cleanup and Campaign Stuck sections (#4146). Cleanup lists the housekeeping a
 * delivered campaign still owes, each item with its reason and the exact action that settles it:
 * **Delete Merged Branches** where Wollipog holds an approved deletion it can perform, otherwise the
 * exact command, or what Wollipog is already doing about it. A refused worktree shows its path, the
 * refusal reason and the child's session, with a person-only inspection and confirmation action. Handed-off work items keep their own
 * Handed Off section; Cleanup only counts them. Campaign Stuck names the undelivered work behind the
 * status and why nothing is moving.
 */

/** What settles one cleanup item, in words or as a command a person can copy. A worktree item never
 * shows a command: the worktree is agent-managed, so its next step is reviewed through Wollipog. */
function CleanupAction({ action, subject, worktree, reason }: { action: CampaignCleanupItem["action"]; subject: string; worktree: boolean; reason: string }) {
  switch (action.kind) {
    case "delete_merged_branches":
      return <>Wollipog can delete it with its approved deletion: choose <strong>Delete Merged Branches</strong>.</>;
    case "command":
      if (worktree) return <>{worktreeRefusalAction(reason).text}</>;
      return <>
        <code>{action.command}</code>
        <span className="campaign-status-meta">
          <CopyButton text={action.command} label="Copy Command" ariaLabel={`Copy Command for ${subject}`} className="btn ghost sm" />
        </span>
        {action.then && <span className="campaign-status-note">{action.then}</span>}
      </>;
    case "automatic":
      return <>{action.text}<span className="campaign-status-meta">Nothing is needed from you.</span></>;
    case "person":
      return <>{worktree ? worktreeRefusalAction(reason).text : action.text}</>;
  }
}

type CleanupItem = Exclude<CampaignCleanupItem, { kind: "handoff" }>;

function checkTime(at: number) {
  const iso = new Date(at).toISOString();
  return <time dateTime={iso}>{iso.slice(0, 16).replace("T", " ")} UTC</time>;
}

function cleanupSubject(item: CleanupItem): string {
  return item.kind === "merged_branch" ? item.branch ?? `the branch of ${item.repository}#${item.pullRequest}` : item.kind === "image_reviewer" ? "the image reviewer" : item.path;
}

function CleanupList({ items, onOpenSession, campaignId, canAct }: { items: readonly CleanupItem[];
  onOpenSession: (sessionId: string) => ReactNode; campaignId: string; canAct: boolean }) {
  return (
    <ul className="campaign-detail-list">
      {items.map((item, index) => item.kind === "worktree" && item.status === "pending" && item.retry ? (
        <li className="campaign-retry" key={`${item.sessionId}:${item.path}`}>
          <div><strong>Worktree {index + 1}</strong> · {item.sessionId} · {onOpenSession(item.sessionId)}</div>
          <div>{cleanupReasonSentence(item.reason)}</div>
          <dl className="facts">
            <div><dt>Attempts</dt><dd>{item.retry.attempts}</dd></div>
            <div><dt>Last Check</dt><dd>{checkTime(item.retry.lastCheckAt)}</dd></div>
            <div><dt>Next Check</dt><dd>{checkTime(item.retry.nextCheckAt)}</dd></div>
          </dl>
          <div>{item.retry.action.text}</div>
        </li>
      ) : (
        <li key={item.kind === "merged_branch" ? `${item.repository}#${item.pullRequest}` : `${item.sessionId}:${item.kind === "worktree" ? item.path : item.kind}`}>
          <dl className="facts">
            {item.kind === "merged_branch" ? (
              <div>
                <dt>Merged Branch</dt>
                <dd>
                  {item.branch ? <code>{item.branch}</code> : "Not Read Yet"}
                  <span className="campaign-status-meta">
                    {issueRefLabel({ repository: item.repository, number: item.pullRequest }, "pull")}
                    {item.state === "retained" ? " · Retained" : ""}
                  </span>
                </dd>
              </div>
            ) : item.kind === "image_reviewer" ? (
              <div><dt>Image Reviewer</dt><dd>{onOpenSession(item.sessionId)}</dd></div>
            ) : (
              <div>
                <dt>Worktree</dt>
                <dd>
                  <code>{item.path}</code>
                  <span className="campaign-status-meta">{onOpenSession(item.sessionId)}</span>
                </dd>
              </div>
            )}
            <div><dt>Reason</dt><dd>{item.reason}</dd></div>
            <div><dt>Action</dt><dd><CleanupAction action={item.action} subject={cleanupSubject(item)} worktree={item.kind === "worktree"} reason={item.reason} /></dd></div>
          </dl>
          {item.kind === "worktree" && item.status === "refused" && canAct && worktreeRefusalAllowsInspection(item.reason) &&
            <WorktreeRetirement campaignId={campaignId} sessionId={item.sessionId} path={item.path} />}
        </li>
      ))}
    </ul>
  );
}

export function CampaignCleanup({ campaignId, cleanup, worktrees, canAct, onOpenSession }: {
  campaignId: string;
  cleanup: OrchestratorCampaignProjection["cleanup"];
  worktrees?: OrchestratorCampaignProjection["cleanupWorktrees"];
  /** Whether this view may ask Wollipog to perform approved deletions: the campaign's own view. */
  canAct: boolean;
  onOpenSession: (sessionId: string) => ReactNode;
}) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  // Active campaigns have no terminal cleanup list yet.
  if (!cleanup) {
    const pending = worktrees?.flatMap(item => item.retry
      ? [{ ...item, kind: "worktree" as const, action: item.retry.action }] : []) ?? [];
    return <CampaignSection title="Cleanup" count={pending.length} className="campaign-status-handoffs">
      <CleanupList items={pending} onOpenSession={onOpenSession} campaignId={campaignId} canAct={canAct} />
    </CampaignSection>;
  }
  const items = cleanup.items.filter((item): item is CleanupItem => item.kind !== "handoff");
  // Merged branches first, with Delete Merged Branches right under them, then retained worktrees.
  const branches = items.filter((item) => item.kind === "merged_branch");
  const reviewers = items.filter(item => item.kind === "image_reviewer");
  const trees = items.filter(item => item.kind === "worktree");
  const handoffs = cleanup.items.length - items.length;
  const hidden = cleanup.total - cleanup.items.length;
  const performable = branches.some((item) => item.action.kind === "delete_merged_branches");
  const deleteBranches = async () => {
    if (busy) return;
    setBusy(true); setOutcome(null);
    try {
      const result = await api.deleteCampaignMergedBranches(campaignId);
      setOutcome(result.refused === 0
        ? { tone: "success", text: `Deleted ${result.performed} merged branch${result.performed === 1 ? "" : "es"}.` }
        : { tone: "danger", text: `Deleted ${result.performed}; ${result.refused} could not be deleted. Each keeps its reason below.` });
    } catch (cause) {
      setOutcome({ tone: "danger", text: cause instanceof Error ? cause.message : "Could not delete the merged branches." });
    } finally {
      setBusy(false);
    }
  };
  return (
    <CampaignSection title="Cleanup" count={cleanup.total}
      attention={cleanup.total ? JSON.stringify(cleanup.items, (key, value) => key === "retry" ? undefined : value) : ""}
      className="campaign-status-handoffs">
      <p className="section-note">
        The campaign's work is delivered. {cleanup.total === 1 ? "This item is" : "These items are"} left; each says why and
        what settles it.
      </p>
      {branches.length > 0 && <CleanupList items={branches} onOpenSession={onOpenSession} campaignId={campaignId} canAct={canAct} />}
      {outcome && <Notice tone={outcome.tone} role={outcome.tone === "danger" ? "alert" : "status"}
        title={outcome.tone === "success" ? "Merged Branches Deleted" : "Some Branches Remain"}>{outcome.text}</Notice>}
      {performable && canAct && <div>
        <BusyButton className="btn sm" busy={busy} progress="Deleting merged branches…" onClick={() => void deleteBranches()}>
          Delete Merged Branches
        </BusyButton>
      </div>}
      {reviewers.length > 0 && <CleanupList items={reviewers} onOpenSession={onOpenSession} campaignId={campaignId} canAct={canAct} />}
      {trees.length > 0 && <CleanupList items={trees} onOpenSession={onOpenSession} campaignId={campaignId} canAct={canAct} />}
      {handoffs > 0 && <p className="section-note">
        {handoffs} handed-off item{handoffs === 1 ? " is" : "s are"} listed under Handed Off.
      </p>}
      {hidden > 0 && <p className="section-note">{hidden} more item{hidden === 1 ? " is" : "s are"} listed through the campaign tools.</p>}
    </CampaignSection>
  );
}

const STUCK_LABELS: Record<CampaignStuckItem["kind"], string> = {
  unverified_child: "Unverified Child",
  orchestrator_request: "Orchestrator Request",
  work_item: "Work Item",
  scope: "Scoped Work",
  continuation: "Continuation",
};

export function CampaignStuck({ stuck, repair, onOpenSession }: {
  stuck: NonNullable<OrchestratorCampaignProjection["stuck"]>;
  repair: NonNullable<OrchestratorCampaignProjection["activity"]>["repair"];
  onOpenSession: (sessionId: string) => ReactNode;
}) {
  const hidden = stuck.total - stuck.items.length;
  const tried = repair?.state === "attempted"
    ? repair.continuation ? " Wollipog re-read the forge and woke the Orchestrator once; nothing changed." : " Wollipog re-read the forge; nothing changed."
    : "";
  return (
    <CampaignSection title="Campaign Stuck" count={stuck.total} attention={JSON.stringify(stuck.items)} className="campaign-status-handoffs">
      <p className="section-note">
        Nothing is running and nothing is scheduled to move this campaign.{tried} {stuck.total === 1 ? "This is" : "These are"} still
        unfinished.
      </p>
      <ul className="campaign-detail-list">
        {stuck.items.map((item, index) => (
          <li key={`${item.kind}:${index}`}>
            <dl className="facts">
              <div>
                <dt>{STUCK_LABELS[item.kind]}</dt>
                <dd>
                  {item.kind === "unverified_child" || item.kind === "orchestrator_request" ? onOpenSession(item.sessionId)
                    : item.kind === "work_item" ? (item.issue ? issueRefLabel(item.issue) : "A committed work item")
                    : item.kind === "continuation" ? (item.state === "failed" ? "Failed" : item.state === "held" ? "Held" : "Result Lost")
                    : "Issues in Scope"}
                  <span className="campaign-status-meta">{item.reason}</span>
                </dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
      {hidden > 0 && <p className="section-note">{hidden} more item{hidden === 1 ? " is" : "s are"} listed through the campaign tools.</p>}
    </CampaignSection>
  );
}

