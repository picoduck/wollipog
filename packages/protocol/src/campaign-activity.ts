/**
 * Campaign activity (#4146, protocol v297). A campaign's status answers two questions for its
 * owner: is anything happening, and must they act. It follows facts the server already tracks,
 * checked in this order, the first that applies winning:
 *
 * 1. `waiting_human` (Waiting for You): a request, decision or recovery item waits on the owner.
 * 2. `active` (Campaign Active): at least one kind of `CampaignLiveWorkKind` is live. An idle root,
 *    idle children and nothing scheduled never read Active.
 * 3. `complete_needs_cleanup` (Complete, Needs Cleanup): all delivery is verified, nothing is live,
 *    and housekeeping remains (`cleanup`). Terminal, informational.
 * 4. `verified_complete` (Campaign Complete): all delivery is verified and nothing is owed.
 * 5. `stuck` (Campaign Stuck): committed work is undelivered, nothing is live, and nothing is
 *    scheduled to wake anyone (`stuck`). A warning: the campaign needs a person. It is derived
 *    from facts, unlike the time-based Stalled warning.
 *
 * Before a campaign reads Complete, Needs Cleanup or Campaign Stuck the server tries, once for each
 * distinct set of leftovers, to settle them itself within existing authority (`activity.repair`):
 * it re-reads the forge, performs approved merged-branch deletions, and wakes the root Orchestrator
 * once with a campaign continuation naming what is left. The campaign reads Active while that runs.
 *
 * Dashboards older than `campaignActivityStatus` receive `complete_needs_cleanup` as
 * `complete_with_handoffs` (and, below `campaignHandoffs`, as `waiting_human`), and `stuck` as
 * `blocked`: existing values, none of which reads as active work.
 */

/** What can make a campaign Campaign Active, in the order the projection lists them. */
export type CampaignLiveWorkKind =
  /** The root Orchestrator's turn is running, starting or queued. */
  | "root_turn"
  /** A campaign child's turn is running, starting or queued. */
  | "child_turn"
  /** An unfinished managed background job belongs to the root or a child, within the stall bound. */
  | "background_job"
  /** A campaign continuation is pending or running. */
  | "continuation"
  /** A pull request waits in a merge queue or on its required checks with a wake registered for the
   * outcome (a parked enqueue, #4071), or such a wake is still owed to its session. */
  | "merge_queue_wait"
  /** The server is settling leftovers itself: its automatic repair, or a Wollipog-performed
   * merged-branch deletion in flight. */
  | "server_repair";

export const CAMPAIGN_LIVE_WORK_KINDS: readonly CampaignLiveWorkKind[] = [
  "root_turn", "child_turn", "background_job", "continuation", "merge_queue_wait", "server_repair",
];

/** The server's automatic attempt to settle an idle campaign's leftovers. One attempt is made for
 * each distinct set of leftovers; `attempted` means it finished and the set has not changed since. */
export interface CampaignRepairView {
  state: "running" | "attempted";
  startedAt: number;
  finishedAt?: number;
  /** The attempt woke the root Orchestrator with a campaign continuation naming what is left. */
  continuation: boolean;
}

export interface CampaignActivityView {
  /** The kinds of live work, in CAMPAIGN_LIVE_WORK_KINDS order; empty when nothing is live. */
  live: CampaignLiveWorkKind[];
  repair?: CampaignRepairView;
}

/** What settles one cleanup item. `delete_merged_branches`: Wollipog can perform an approved
 * `merged_branch_deletion` itself through the existing forge action, so Campaign Status offers
 * **Delete Merged Branches**. `command`: the exact command a person runs, then `then`, the step
 * that settles the item, when the command only inspects. A command never runs inside an
 * agent-managed worktree: a refused worktree's action is `person` (`worktreeRefusalAction`), and
 * Campaign Status shows no command for a worktree item. `automatic`: nothing is needed from
 * anyone; Wollipog settles it when the named condition clears. `person`: the next action a handoff
 * names, in its own words. */
export type CampaignCleanupAction =
  | { kind: "delete_merged_branches"; occurrenceId: string }
  | { kind: "command"; command: string; then?: string }
  | { kind: "automatic"; text: string }
  | { kind: "person"; text: string };

/** v442: Completed unsuccessful checks of the same retained worktree. Times are Unix ms.
 * The schedule is a lower bound. A disconnected runner resumes on reconnect. */
export interface CampaignWorktreeRetry {
  attempts: number;
  lastCheckAt: number;
  nextCheckAt: number;
  delayMs: number;
  action: { kind: "automatic" | "person"; text: string };
}

export type CampaignCleanupItem =
  | { kind: "image_reviewer"; sessionId: string; reason: string; action: CampaignCleanupAction }
  | {
    kind: "merged_branch";
    /** The child whose approved merge landed it. */
    sessionId: string;
    repository: string;
    pullRequest: number;
    /** Null until the forge has been read for it. */
    branch: string | null;
    state: "pending" | "retained";
    reason: string;
    action: CampaignCleanupAction;
  }
  | {
    kind: "worktree";
    retry?: CampaignWorktreeRetry;
    sessionId: string;
    path: string;
    status: "pending" | "deferred" | "refused";
    reason: string;
    action: CampaignCleanupAction;
  }
  | {
    kind: "handoff";
    workItemId: string;
    title: string | null;
    issue: import("./campaign-work-ledger.js").CampaignIssueRef | null;
    responsibleActor: import("./campaign-work-ledger.js").CampaignResponsibleActor;
    reason: string;
    action: CampaignCleanupAction;
  };

/** Cleanup items the projection lists at most; `total` keeps the full count. */
export const CAMPAIGN_CLEANUP_ITEMS_LIMIT = 50;

/** One piece of undelivered committed work behind Campaign Stuck. */
export type CampaignStuckItem =
  | { kind: "unverified_child"; sessionId: string; status: string; reason: string }
  | { kind: "orchestrator_request"; sessionId: string; occurrenceId: string; reason: string }
  | {
    kind: "work_item";
    workItemId: string;
    issue: import("./campaign-work-ledger.js").CampaignIssueRef | null;
    reason: string;
  }
  /** Original scoped work the ledger cannot name item by item: no child was started for issues in
   * scope, or the recovery check found scoped work undelivered. */
  | { kind: "scope"; reason: string }
  | { kind: "continuation"; state: "failed" | "missing_result" | "held"; reason: string };

/** Stuck items the projection lists at most; `total` keeps the full count. */
export const CAMPAIGN_STUCK_ITEMS_LIMIT = 50;

/** The exact command that deletes one merged branch from GitHub. Branch names are validated by
 * `forgeActionBranchName` before they are tracked; the name is still single-quoted for the shell. */
export function mergedBranchDeletionCommand(repository: string, branch: string | null, pullRequest: number): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  if (branch !== null) return `gh api -X DELETE ${quote(`repos/${repository}/git/refs/heads/${branch}`)}`;
  // The forge has not reported the branch yet: name it from the pull request in the same command.
  return `gh api -X DELETE "repos/${repository}/git/refs/heads/$(gh pr view ${pullRequest} -R ${quote(repository)} ` +
    `--json headRefName -q .headRefName)"`;
}

/**
 * What settles a child worktree whose retirement the runner refused, by the refusal's reason: the
 * next step for the person, in words. Campaign Status already shows the facts Wollipog holds (the
 * path, the refusal reason with whatever the runner reported, such as the dirty paths, and a link to
 * the child's session), so this names no shell command: an agent-managed worktree is reviewed through
 * the child's session in Wollipog, and the work worth keeping is committed and pushed by its session
 * or the Orchestrator, not by tools the person runs inside it. It never removes, resets, cleans or
 * discards anything: the refused worktree may hold work Wollipog must preserve, so the person
 * decides what to keep, and the retirement itself goes through Wollipog.
 */
/** Presentation only: the runner independently verifies ownership before any action. */
export function worktreeRefusalAllowsInspection(reason: string): boolean {
  const normalized = reason.trim().toLowerCase();
  return !normalized.startsWith("runner ownership could not be proven") && !normalized.startsWith("attached operator-owned worktrees");
}

export function worktreeRefusalAction(reason: string): { kind: "person"; text: string } {
  const review = "Review the child's work from its session in Wollipog.";
  const retire = "Choose Inspect Worktree in Campaign Status to review a clean checkout and confirm retirement yourself. Local branch refs are kept.";
  const has = (text: string) => reason.trim().toLowerCase().startsWith(text);
  const person = (text: string) => ({ kind: "person" as const, text });
  if (has("runner ownership could not be proven")) {
    return person("Wollipog cannot prove it owns this path, so retirement is unavailable and its contents are kept. " +
      "Review the child's session to identify the checkout and preserve its work. A verified runner-owned checkout is required before retirement can be retried.");
  }
  if (has("the worktree has uncommitted changes")) {
    return person(`${review} Ask its session to save the changes you want to keep. Retirement refuses uncommitted changes. ${retire}`);
  }
  if (has("the branch has unpushed commits")) {
    return person(`${review} Ask its session or the Orchestrator to push the commits you want to keep, or confirm they are not needed. ${retire}`);
  }
  if (has("the branch has no upstream")) {
    return person(`${review} Ask its session or the Orchestrator to push the branch if its commits are needed, or confirm they are not. ${retire}`);
  }
  if (has("attached operator-owned worktrees")) {
    return person("This worktree is yours, not Wollipog's, so Wollipog leaves it in place. Keep it, or remove it yourself once you no longer need it.");
  }
  if (has("the linked pull request is not verified as merged")) {
    return person("Check that its pull request merged. Wollipog retires the worktree once the forge reports the merge; until then it stays in place.");
  }
  return person(`${review} Decide what to keep. ${retire}`);
}

/** A stored reason as Campaign Status shows it: a sentence, capitalized and ending in a period. */
export function cleanupReasonSentence(reason: string): string {
  const text = reason.trim();
  if (!text) return text;
  const capitalized = text[0]!.toUpperCase() + text.slice(1);
  return /[.!?]$/u.test(capitalized) ? capitalized : `${capitalized}.`;
}
