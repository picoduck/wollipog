---
name: orchestrate-issues
description: Coordinate explicitly requested Wollipog child-session issue campaigns through merge, cleanup, recursive follow-ups, and archival. Use only when the user invokes this skill or explicitly asks to orchestrate or delegate issue implementation across sessions. A request to claim, implement, or fix multiple issues alone stays in the current session and does not trigger this skill. Do not trigger merely because the issues concern Orchestrator features.
---

# Orchestrate Issues

Run a campaign of initial issues and their justified follow-ups. Coordinate through real Wollipog child sessions, not in-process subagents. The Orchestrator investigates, schedules, reviews outcomes, and maintains state; children implement. Creating or editing this skill does not start a campaign.

## Activation Boundary

Issue count, dependencies, task size, and the availability of child-session tools do not authorize delegation. Require an explicit invocation of this workflow or a request to orchestrate, coordinate across sessions, or delegate implementation to children. Relevant authorization already established for an active campaign remains valid; it need not be repeated on each turn.

“Claim and implement issues 1089, 1090, and 1091” means the current session claims and implements those issues following the repository's issue workflow (such as an installed `issue-workflow` skill), in dependency order and with its required isolated worktrees and review. Do not launch child implementation sessions or ask whether to orchestrate merely because the request lists several issues. Issue titles or bodies about Orchestrator settings are task subject matter, not instructions to become an Orchestrator.

“Orchestrate child sessions to implement issues 1089, 1090, and 1091” or “Use orchestrate-issues for those issues” activates this workflow. A child receiving several assigned issues remains an implementation session; the parent's orchestration authorization does not automatically authorize that child to delegate again. A review the repository requires, including a cross-model review, remains governed by its own rules and is not a delegation of issue implementation.

If the current session is restricted by the Orchestrator permission preset and cannot implement directly, explain that concrete limitation and request direction rather than silently spawning children or attempting prohibited implementation. Merely having the preset available is not authorization to use it.

## Inputs and Setup

- `count`: any positive integer, the number of initial issues to select. Infer it from the request; if omitted, use 5 and state that assumption. An explicit issue list replaces priority selection and determines the count.
- `concurrency`: optional ceiling, independent of count. Choose a dispatch target within the request, issue count, policy's `maximumConcurrentChildren`, any campaign budget concurrency limit, and available live-child capacity. Queue excess issues. See [Choose Dispatch Concurrency](#choose-dispatch-concurrency).
- Child harness, model, and effort come from the campaign's Wollipog Orchestrator policy (`childHarness`, `childModel`, `childEffort` in `get_campaign.behavior`); this skill has no defaults of its own. Each value is either fixed or Automatic (`null`). See [Resolve Child Model and Effort](#resolve-child-model-and-effort).
- Reviewers retain the model specified by the repository's review workflow.
- Optional user-specified cost, time, total-issue, or follow-up-depth limits. Preserve inherited guardrails. Do not invent budget values or an arbitrary successful stopping round.

Read `using-wollipog`, the repository instructions, and any issue workflow, review, and issue-reporting skills or policies the repository or user provides. Only `using-wollipog` is required; when the repository defines no issue workflow, children follow its contribution guidelines and the gates in this skill. Children must have the same skills available in their execution environment. Resolve skill paths from that environment's catalog; do not assume this machine's home paths exist elsewhere. Read the repository's issue-reporting policy before preparing publication payloads.

Discover the current runner, repository/workspace, available worker harnesses and model/effort capabilities, child capacity, and supported session tools. Select a harness advertising the chosen model; do not assume every model belongs to Codex. Inspect the current session and live child list before creating anything. Use only allowed Orchestrator operations; project writes and implementation belong in children. Keep the campaign ledger in persistent session artifacts or permitted scratch, never in the primary checkout. Summarize its latest state in conversation before yielding or compaction.

### Choose Dispatch Concurrency

For subscription-limited accounts, start below the policy maximum when there is room, for example
with two or three children. Use one if the cap is two, or if dependencies or overlap leave only one
issue ready. Increase the dispatch target within the existing limits only while merges are flowing
and usage and reviewer capacity can support more work. Keep the target low when work queues up at
review or merge. Adjust how many slots you fill without changing any caps or settings.

### Resolve Child Model and Effort

Read `childHarness`, `childModel`, and `childEffort` from `get_campaign.behavior` before selecting anything, and read them again before each dispatch: a person can change them while the campaign runs, and only children created afterwards use the new values. Wollipog's Orchestrator settings are the only source of these values. Never fall back to a model or effort written in this skill, remembered from an earlier campaign, or inherited from the parent session.

- **Fixed value:** use it exactly. The server fills in a fixed value when `create_session` omits it and rejects any different value, so do not override it. If the user's prompt asks for a different model or effort than a fixed setting, report the conflict and ask the user to change the Wollipog setting; do not dispatch the affected issue until it is resolved.
- **Fixed harness:** a fixed `childHarness` names a harness, and each machine has its own agent for it. When `get_campaign` returns `childHarnessAgents`, pass the `agentId` listed for the machine you create the child on; a machine listed with `null` cannot run it. Do not derive the agent from `childHarness.agentId`; it need not be an agent on any machine.
- **Fixed model or effort:** when `get_campaign` returns `childModelMachines`, create children only on machines marked `supported`; the others cannot run that model and effort, and creation there is refused.
- **Automatic (`null`):** choose for each assignment from `get_agent_capabilities` (MCP) or `wollipog session capabilities` (CLI). Follow `page.nextOffset` until `truncated` is false. Pick a harness that advertises the chosen model; do not assume every model belongs to one harness. Base the choice on the issue's complexity, uncertainty, consequence of mistakes, context needs, and any cost or latency constraint the user stated. Model or effort preferences in the user's prompt guide an Automatic choice but do not change the Wollipog setting. Prefer an economical capable option for straightforward work and stronger reasoning for complex debugging, architecture, or broad changes. Do not invent model rankings, prices, or effort levels; use advertised capabilities and explain material uncertainty. If a model advertises no configurable effort, record effort as `not applicable`.

If a fixed value is absent from current capability discovery, report the mismatch and request a corrected setting while continuing independent triage. Never silently substitute.

Record each issue's harness, exact model and effort, whether each was fixed or Automatic, and a brief rationale for Automatic choices in the selection table and ledger before dispatch. Automatic mode authorizes these routine choices without asking per child; it does not authorize changing accounts, billing arrangements, permissions, budgets, or the Wollipog settings themselves.

### Verify Model and Effort Before Implementation

Use `create_session` with `useWorktree: true`, the resolved harness, an advertised worker permission mode (not Orchestrator mode), and the resolved `model` and `effort` in the same call, plus `campaignWorkItemId` naming the child's recorded work item. The CLI equivalent is `wollipog session create ... --model <model> --effort <effort> --work-item <id> --worktree`. Omit a dimension only when it is fixed by policy (the server supplies it) or `not applicable`. Explicit values apply before the initial prompt. Prefer structured tool inputs for task text.

Place each child in a Location of the repository its issue belongs to: pass that Location's runner and workspace. Under Full Control the campaign's boundary lists each verified repository of its Project with its Location ids (`control.boundary.repositories` in `get_campaign`); a child must use one of those Locations, or the root's own, and creation refuses any other machine, folder or ad-hoc path with "Full Control children must use a Location of a repository in the campaign's boundary". A child, and every session it starts, works in exactly one repository: its approvals are checked against its own worktree, and its merge, extra review rounds and branch deletion must name pull requests of that repository. Split a task that spans repositories into one child per repository, or into serial assignments.

Plan cross-repository work as one work item per repository with explicit dependencies: when a change in one repository needs a change in another (an app change that needs a new API field), record the prerequisite as its own item and name it in the dependent's `dependsOnKeys`. That dependency is how you state "not safe to land alone", and the server enforces it: a dependency on an item in another repository is a merge dependency, so the dependent's merge is held, with a reason naming the prerequisite's pull request, until every pull request the prerequisite names is observed MERGED on its forge. `delivered` and enqueued don't meet it. The held child keeps its approval, is parked on the prerequisite and is woken when it merges. The hold follows the pull request being merged, through every item that names it, whoever merges it. Dispatch prerequisites first, and record each dependency, and each prerequisite's pull requests, before the dependent's merge is armed: while a merge is armed, a ledger change that would alter what holds it (a new dependency, a pull request named on a prerequisite, a prerequisite cancelled or moved) is refused, because nothing could hold that merge; make it after the merge settles. In a campaign of several repositories an item whose repository isn't known yet counts as another repository's, and a prerequisite pull request in a repository outside the campaign never meets a hold, so name each item's pull requests on its stage. Never ask one child to change two repositories. Items without a cross-repository dependency merge independently, in any order. If a prerequisite's pull request closes without merging, or you cancel or remove the prerequisite, the dependent is blocked and never merged: report it as blocked work. An item works in the repository where its child is placed, so a prerequisite that tracks the dependent's issue still counts as the other repository's once its child runs there; name each item's pull requests on its stage. Repository-specific workflow (check names, merge queue, issue format, contribution gates) comes from the target repository's own instructions, which its child loads from its Location; never apply your own repository's rules to another repository's pull requests.

Read the effective pair back from the creation result or `get_session` and confirm it matches the resolved combination. If it does not, stop that child before it does work, record the mismatch, and report it; do not accept an unverified default. A client and server that do not support explicit effort fail closed; report that blocker rather than retrying without effort.

Inspect the actual creation schema: a runner protocol number alone does not expose an input.
If a Custom host lacks `campaignWorkItemId`, use only a read-only bootstrap assignment at creation,
verify the effective configuration, record the original work-item assignment with the supported
assignment tool, and select a dedicated worktree before releasing implementation. Do not claim
atomic work-item binding on that host or bypass required protected admission. If those operations
are unavailable, report the compatibility blocker; never update the stack hosting the campaign.

Recheck configuration before reusing a child. For an Automatic assignment, reconsider the combination if evidence shows the previous choice was inadequate and record why; apply changes only through a supported configuration operation while idle and verify them before release, or create a replacement with a clear ownership handoff. A normal `prompt_session` message does not change session configuration. Never change a policy-fixed value.

## Authority and Gates

Read the Campaign Authority Preflight reference shipped with `using-wollipog`. Before dispatch,
record effective Custom/Full Control mode, the human-established boundary and revision, allowed
operations, current owners, compatibility, evidence destination/provider disclosure and Human
Required exceptions. Identify unresolved mandatory human rules by their exact instruction source;
never silently rewrite external or user-authored instructions. Full Control applies only to eligible
server-established authority permitted by repository policy. Custom preserves existing approval
requirements. A changed policy must pass its own explicitly authorized contribution workflow.
Under Full Control, which launches with no form or question, the root makes this record visible
after launch in one first report before its first child; the reference says what it names. The
report asks nothing and waits for nobody. When the budget is unlimited or accounting is unpriced,
include the [campaign usage disclosure](../using-wollipog/references/campaign-authority.md#first-report)
in that report. In Custom, put the disclosure in the first selection or status report before dispatch.

Carry forward the user's actual campaign authorization and repository rules. Routine claims, isolated worktrees, testing, pushing, opening PRs, and required reviews need no repeated permission. Repository rules, installed third-party skills and Human Required rules retain their approval requirements. Do not silently convert a request for this workflow into a waiver of those gates.

Read the authoritative current campaign state and server-derived policy with `get_campaign` before dispatch and again before resolving a workflow decision; do not rely on a prompt copy when the server state is available. For typed action decisions such as `pr_merge`, `merged_branch_deletion`, `follow_up_issue_publication`, `ui_evidence_approval`, and `review_round_extension`, the child must use `request_workflow_decision`, `get_workflow_decision`, and `consume_workflow_decision` for the exact occurrence immediately before the matching action. The parent must not create or consume a child's gate on its behalf. Discover pending occurrences with `list_descendant_requests` and resolve only a currently Orchestrator-owned exact occurrence with `resolve_descendant_workflow_decision`. A child's clarification or design choice uses `implementation_question` with `kind: "question"` (protocol v332): a normal question with suggested options and free text, never a consumable action approval. Answer an owned occurrence with `resolve_descendant_workflow_decision`, putting free text in `childMessage`, optionally with `selectedOptionId`; `outcome: "approve"` delivers an answer, not authority. Legacy implementation requests without `kind` retain their fixed-choice approval behavior. Use `answer_descendant_question` and `resolve_descendant_approval` only for applicable non-workflow requests; they never substitute for a typed workflow gate. An ordinary prompt, a stale approval, or Parent Control availability is not authorization for a typed gate.

When you own a `ui_evidence_approval` decision with several images, prefer `prepare_descendant_ui_evidence_review`. It hands every image to a managed reviewer Session with a fresh context, so the images never enter your own conversation. Write its brief from the child's stated claims and the issue's UI acceptance criteria. While the reviewer works, end your turn or wait on its session instead of polling, then read the verdict with `get_descendant_ui_evidence_review`. Approve only with the exact `delegatedImageReview` reference it returns, listing every evidence id in `evidenceReviewed`. On a deny recommendation, deny with a `childMessage` that names the observed defects. Keep `review_descendant_ui_evidence` for a decision with one image, or for a targeted look at one image when the verdict leaves something unclear. Where the reviewer path is unavailable, it refuses with the reason; review directly instead. Wollipog automatically stops and archives the reviewer after its review is consumed or ended; do not verify its report or archive it yourself. Live reviews still block campaign completion. Unconfirmed retirement appears as pending cleanup, and its cost and review record remain available.

Whoever reviews UI evidence, you or a reviewer, check more than the child's tidy screenshot. Require a stress state (many items, long text) for anything that can grow, and a capture of every existing view the change adds content to, at desktop and narrow widths. Deny evidence that shows sideways scrolling, a primary action out of view, or new content crowding out a view's existing primary content. Deny evidence that leaves those states unshown.

Before approving a child's `pr_merge`, GitHub or GitLab, read what it closes: the decision's `closingReferenceCheck` lists every issue the forge would close on merge, and the server created the decision only because they match the snapshot's `intendedClosures`. Approve a closure only when the campaign means that merge to close the issue; deny with a child message otherwise, so the child rewords the reference as "Refs #N". Where the check is absent (the child's runner predates it: v242 for GitHub, v295 for GitLab), run `wollipog pr closures <pr-or-mr-url> --json` yourself before approving. GitLab closes more than GitHub: "closing" and "implements" count, and one keyword closes every reference in a list. Closing keywords bypass a typed `issue_closure` gate, so where the campaign closes issues through that route, a child's merge should normally close none.

Never change campaign control settings, approve a human-owned request, impersonate a human, or bypass a pending approval with a plain prompt. An eligible root Full Control occurrence may use server-recorded standing authorization through its exact typed resolution route; it cannot mint a new grant. UI evidence approval belongs to `get_campaign.uiEvidenceReview.effectiveOwner`: under Custom it goes to the person when the Orchestrator cannot inspect the evidence bytes; under Full Control an Orchestrator-owned gate stays yours even then, so approve only evidence you inspected and otherwise ask for screenshots attached as Session artifacts or deny the claim as unproven. For any human-owned or otherwise undelegated gate, relay the concrete decision through the harness's supported typed question mechanism and keep unrelated children progressing. Under Full Control no person sees the root's questions: the server dismisses them unanswered, so resolve Orchestrator-owned occurrences yourself and report a human-owned gate, which stays visible in Campaign Status, instead of asking. When the owner kept a decision for themselves (a design choice, risk consent to a merge, publication, an epic's closure), give it to them as a typed request rather than in chat: `request_owner_decision` for a new question with explicit options and decision material, or `hand_workflow_decision_to_owner` for a pending occurrence you own, such as a child's `pr_merge`. Neither parks you: keep unrelated children progressing, and act on the owner's choice when it comes back. A handoff is one way, so never resolve that occurrence afterwards (`using-wollipog`, Decisions the Owner Kept). When recorded work needs a Project repository the campaign does not cover, ask its owner with `request_campaign_repository_addition` and carry out only an approval; until then the work is blocked on the owner (`using-wollipog`, Adding a Repository to a Campaign). Identify the exact policy requiring the gate. Do not imply that campaign ownership authorizes external effects beyond the active policy.

For unattended campaigns, explain up front which gates still need the user. A user may explicitly delegate eligible decisions for a campaign, subject to higher-priority and platform restrictions; record the exact scope and exceptions. Do not modify standing policies as part of execution.

## UI Evidence Rubric

Before dispatching UI work, write one versioned rubric in the root's supplementary campaign
notes so it survives turn changes. Set it before the first capture and copy the current text
verbatim into every UI child assignment and every brief for a reviewer evaluating that UI
evidence. Use the repository's requirements and the issue's acceptance criteria to set the
values. Mark criteria that do not apply to a surface.

- List the viewports by width, height and orientation, the surfaces and states to capture,
  and the stress cases above.
- Specify minimum interactive target sizes and gaps, minimum numeral size and contrast ratio,
  and which elements each measurement covers.
- Define how to count, place and space invitation rings and a demonstration hand where present.
  State the fill and centring expectations for the content within its available area and how to
  measure them.
- Include these standard exemptions in every reviewer brief as part of the rubric. A demo
  hand may touch the control it invites. The contrast threshold for enabled controls does not
  apply to disabled controls. A button's normal outline does not count as an extra invitation
  ring. Picture-only cells without an action are exempt from tap-target sizing.
- Set a convention for measured claims in evidence IDs. Identify the surface, viewport and
  state, then name each claimed measurement with its value and unit, for example
  `picker-360x640-dense-target44csspx-gap8csspx`. Give the measurement method in the brief,
  including whether sizes come from layout measurements or image pixels.

Children raise any conflict between the rubric and the task's constraints at claim time through
an `implementation_question` with `kind: "question"`. Settle the conflict before capture. When a
criterion changes, record the new version, what changed and why in the campaign notes, and give
affected children the updated text before their next capture. Apply the change going forward. If
a denial reverses an earlier pass, name the item, its earlier pass and the reason for the
reversal explicitly in the denial.

### Evidence Rounds

Set a per-pull-request evidence round limit in the rubric (default three). Count each submitted
set for review, including preliminary sets staged in a worktree. Track the round and the
rubric version used for each pull request in the campaign notes. Review from the child's stated
claims, the issue's UI acceptance criteria and the verbatim rubric. At the limit, stop the
routine re-file loop. Consolidate all remaining disagreements, the rubric clauses at issue and
the choice to settle into one question to the child, or one typed Owner Question when the owner
kept the decision. Record the resolution and the agreed remaining captures before asking for
another capture. Keep the gate pending or deny it if the disagreement is unresolved.

Have the child submit only changed images as new captures and mark the rest unchanged. When a
successor approval covers the full set, refer to unchanged items with their existing evidence
IDs, artifact IDs and digests so the server can reuse exact-byte receipts. In direct review on
supported peers, inspect only the items for which the server needs fresh delivery. Reuse requires
the same controlling Orchestrator, reviewer Session, child Session, artifact, verified SHA-256
and policy revision, with an acknowledged, unexpired receipt. For revision feedback that does not
require a denial, give the child the defects while the decision is pending so a successor can
supersede it and reuse eligible receipts. If you deny, the next round needs fresh review for items
whose only receipts came from the denied round, even when their bytes did not change. Explicitly
revoked or mismatched receipts also require fresh review. Older peers use per-occurrence review,
and video has its own rules. A delegated review can reuse the original approving verdict for an
identical set and brief with eligible receipts. A changed set or brief needs a fresh delegated
review.

Have children reserve room under their session's artifact count and byte limits for the final
required set. When the remaining allowance is less than about one review round, or another upload
would eat into that reserve, stage preliminary captures privately in the child's worktree with a
manifest of evidence IDs, relative paths and SHA-256 checksums. Use staged captures for local
checks and for preliminary feedback only where the reviewer already has authorized access. Keep
the files out of commits and attach only the final passing set through the normal evidence route,
checking that the returned digests match the staged files. Staging cannot supply exact-byte
delivery receipts or a verdict for a typed approval. If the final set cannot be attached and
reviewed through an authorized route, report the evidence gate as blocked.

## Select and Schedule

1. Read the repository's priority conventions and enough paginated open-issue data to identify the highest priorities. Inspect candidate bodies, acceptance criteria, assignments, linked PRs, and dependencies. Use explicit priority first, then severity/user impact and dependency-unblocking value; break remaining ties by age and issue number. Label inferred priorities as judgments.
2. Publish a concise selection table with issue links, priority rationale, dependencies, and planned order. State the chosen campaign concurrency and why in the table. Record skipped claimed or blocked issues and reasons. If fewer than `count` eligible issues exist, report the shortfall rather than invent work. A specifically requested contested issue requires direction; for open-ended selection, choose the next eligible issue and disclose the substitution.
3. Check active sessions, claims, worktrees, and overlapping open PRs. Assignment to the same GitHub account is not proof that this campaign owns an issue. Let exactly one child claim each issue after rechecking ownership immediately before work.
4. Schedule independent issues concurrently within the available cap. Preserve high-priority selection even when overlapping files require serial execution. Do not duplicate claims or skip a selected blocker merely to fill slots. Start dependents after their prerequisites land unless a deliberate stack is justified.

Maintain a ledger with campaign ID, initial selection, issue lineage, child session IDs, event cursors, worktree/branch, PR/head SHA, review/check state, authorization evidence, merge commit, cleanup state, follow-up decisions, and blockers. Where Wollipog's campaign work ledger is available (below), it is the primary record: keep supplementary notes only for what it cannot hold, such as event cursors and authorization evidence, and update them when they change instead of rewriting a full copy every turn. Record mutations promptly. Before retrying an ambiguous create, publish, merge, or archive result, reconcile remote state; never blindly repeat it.

When the campaign exposes `record_campaign_plan`, also keep Wollipog's campaign work ledger current, because it is what the Campaign Status panel shows. Record the selected scope with `record_campaign_plan` before the first dispatch: one item per issue or planned slice, keyed stably (for example `owner/repo#123`), with `dispatchState` `queued` for work waiting only on capacity or dependencies and `planned` otherwise, recorded queue positions, and dependencies by key. Set `planComplete` once every selected item is listed. Report stages, blockers, next actions, and cancellations or scope removals (with a reason) through `update_campaign_work_item`, and close an attempt that failed or was abandoned with its `endAttempt` so the item returns to the queue; a reported `merged` stage never marks work delivered. Name each item's pull requests in its reported stage (`pullRequests`) so Wollipog can show their observed GitHub review, checks, and merge-queue state beside your report. Read it back with `get_campaign_work_items`. Ledger records grant no authority and never replace a typed decision.

For publication, retain the exact sanitized payload and approval, the child/conversation owning the draft, intent timestamp, and resulting issue URL. If an uncertain response has multiple plausible matches or GitHub is unavailable, keep that draft unresolved and continue independent work. A ledger does not replace the issue-reporting skill's requirement that the publishing session retain its drafting context.

Before the first dispatch, the root may record `fixedBy: [{ issue: { repository, number }, workItemKeys: ["unit:a", "unit:b"] }]` in `record_campaign_plan` for an already in-scope issue delivered by several units. Keys must name items in this campaign or the same plan call. List every required unit together: relationships are immutable and cannot be added after dispatch, even after attempts end. Each cited unit must remain in scope and independently pass delivery, report verification and exact merged-PR checks. A gap keeps closure human-owned with a server-derived reason. Existing requests gain no authority retroactively. Issues without this relationship keep their own-work-item behavior. Only the recorded plan is supported here; epic prose, closure evidence text and other agent-written text cannot establish relationships. This field requires protocol 268; on older servers retain human-owned closure, without updating the hosting stack.

## Dispatch and Supervise

Use [the child assignment](references/child-assignment.md) when releasing each verified child. On hosts exposing work-item binding at creation, pass the work item to `create_session` so the child's attempt is recorded before its first prompt; if creation refuses the item, fix the plan rather than creating the child without it. A Custom host without that input uses only the read-only bootstrap compatibility sequence above, with recorded assignment before implementation. Use `assign_campaign_work_item` whenever a child is reused for another item or an item moves to another child; earlier attempts keep their verification and accounting. Reuse a suitable idle child for related follow-ups when possible; give it a fresh issue worktree based on the current default branch. Create another verified child if the old selected worktree has been retired or the session cannot resume safely. Count all campaign children for final verification and, under Stop and Archive, archival.

Never assign a child to update or restart the Wollipog installation (control plane, runner, or development stack) that hosts the campaign, and never
approve or prompt such an action as post-merge cleanup. A detached helper is not an exception: it
can stop the stack and then fail, leaving the parent and every child unable to recover it. Children
report the merge commit and the currently deployed commit; making them match is an explicit handoff
to a human terminal or another operator proven to be outside the target stack. If the Orchestrator
itself is hosted by that stack, it must make the same handoff rather than executing the restart.

Idle children may still consume live capacity. If one cannot be safely reused, persist and adjudicate its report, verify it has no outstanding work or decisions, and stop it to release its slot before launching a replacement or the next queued issue. Verify the stop completed. Keep its history and include it in final verification, and in archival under Stop and Archive; do not wait for whole-campaign convergence to free an otherwise exhausted pool.

A review run pins its initial round budget. Campaign review-setting changes apply only to future children, and changes to personal or project defaults do not expand an existing run. Never offer a budget setting change as a fix for a running child. A proven mechanical base merge may get a free round or recorded equivalence; ordinary changes still need exact review-round extensions, and the extension cap is unchanged. Report an exhausted cap through its existing owner gate.

After dispatch, supervise through Wollipog's durable campaign continuations where they are available. A host whose campaign accepts `record_campaign_plan` records campaign events (a child becoming ready or blocked, an Orchestrator-owned request becoming actionable or resolved by someone else, a human settling a gate) and delivers them as a `[Wollipog Campaign Continuation]` prompt to the root campaign Orchestrator, a session with no parent session, once it is idle. An Orchestrator that has a parent session, including a nested Orchestrator, receives no continuations of its own. A turn that keeps polling only delays those wake-ups and re-reads the whole conversation on every check. A continuation names each event's request category and title, the child's status, how a resolved request ended and who resolved it, and compact campaign counts, and ends with an `Action needed` line. When it reads `Action needed: no`, nothing in it needs you: end the turn with a short status without calling `get_campaign` or `list_descendant_requests`, unless work you already started needs the turn. Otherwise, or when the line is absent, call `get_campaign` and `list_descendant_requests`, then read incremental events and status only for the children that the continuation or an actionable request names, from each child's recorded cursor. Resolve only currently Orchestrator-owned exact typed decisions with `resolve_descendant_workflow_decision` under the latest `get_campaign` policy, after reading the request itself; the continuation summarizes it but does not replace it. A `request_resolved` event for a decision you just resolved needs no further action; current hosts do not send one. Read complete result messages, not just truncated previews, and record updated cursors and decisions promptly.

Continue safe work in other children while one child waits at a human-owned gate, on a prerequisite, or on CI. Children watch their own branch checks and their own merge-queue entries, parking during long waits as `using-wollipog` describes: they end their turn while something model-free will wake them on the outcome, or make one long blocking wait where nothing can. Do not watch a child's pull request yourself, run a watcher for it, or hold your turn open for it; the child's turn end after the outcome reaches you like any other. A child that parked with `park_on_pull_request` after enqueueing appears in `get_campaign` under `parkedChildren` with its pull request, head and start time; its parking turn end sends no continuation, and Wollipog wakes it on the outcome or tells it the watch was lost. Only when a child reports that it has no way to wait on its queued pull request, watch that one pull request with a single model-free wait (before ending your turn, a background `wollipog pr wait` that wakes you on exit) and prompt the child on `merged`, `queue_ejected`, or `queue_failed`, because campaign continuations do not fire on merges or ejections. Never leave a queued child pull request with nobody watching it. A single empty descendant-request list, one idle child, or a dependent waiting on a prerequisite is not campaign completion. Once dispatch and every currently actionable request are handled, read `get_campaign` before ending the turn. End it with a short status update, and let the next continuation resume the campaign, only when continuations are available, this session is the root campaign Orchestrator (`get_session` reports no `parentSessionId`), the campaign status is `active`, its `continuation` (if present) is neither `held`, `failed`, nor `missing_result`, and no required worktree cleanup is still pending; do not hold the turn open with polling loops. While a Custom campaign is `waiting_human`, continuations stay held for the whole campaign until the human acts (under Full Control they keep coming, for example while an owner decision waits), so keep supervising children that can still progress and end the turn only when nothing else can progress without the human. Cleanup that starts after a child is verified, including a refused worktree retirement, produces no continuation: keep supervising until `get_campaign` reports cleanup settled or report the refused paths that need a human. Wherever continuations are unavailable, held, or stalled, keep supervising within the turn using bounded `wait_session` or CLI waits, including `idle` where supported, rotate fairly among children so one silent, CI-waiting, or blocked child cannot starve the others, keep the user updated during long waits, and report a stall that needs a human. Do not claim background monitoring unless continuations are available or an active wait loop is running. An explicit dispatch-only request remains dispatch-only, and a paused campaign remains paused: do not broaden either scope into continued execution.

`idle`, `completed`, and a successful enqueue are not issue completion. Independently verify the PR is merged into its intended base, the acceptance criteria are delivered, tracker updates are present, and cleanup is accounted for. If a slice leaves acceptance criteria incomplete, schedule the remaining work under that issue; do not hide it as optional follow-up work. Keep the exact review, check, and authorization snapshot rules from the repository's issue workflow.

For failures, inspect evidence and resume from the last verified step. Retry transient provider failures with backoff; stop repeating identical non-transient failures and report the specific blocker. Do not replace children while their ownership or mutation outcome is uncertain. A guardrail or required decision pauses affected work; it is not success or a reason to archive unfinished sessions.

### Report and Bound Usage

Include a usage summary in the root's status after each confirmed merge, after every three
actionable continuations without a merge, and in the final report. Read `get_campaign` for current
limits and budget accounting, and the work ledger (`get_campaign_work_items`) for campaign totals
and attempt costs grouped by child session. Include finished items and prior attempts. Show
campaign cost, cost per child, coordination cost when reported, and the main observed drivers
since the last summary. Distinguish estimates from settled usage and unpriced or unavailable
amounts from zero. For subscription accounts, label any API-equivalent estimates and report
provider quota usage only when the provider supplies it.

Watch for repeated evidence re-captures, reviewer sessions, and review rounds beyond the initial
cap. Use the UI evidence guidance above to keep re-captures focused. Check the evidence or review
brief for completeness before starting a reviewer session. Adjudicate findings together, use a
delta review after material changes, and stop at an upvote on the current head. Extra rounds need
the existing exact extension decision and a concrete unresolved blocker. Preserve mandatory
evidence coverage and review gates.

### Respond to a Provider Usage Limit

If the provider reports a usage limit for the root or any child, stop dispatching new or replacement
work as soon as you can act. Record the dispatch hold in the ledger so it survives continuations.
Report the affected work, the provider's reason, and its reset time with time zone if supplied.
If the provider gives no reset time, say it is unknown. Ask the owner a typed question about whether
to pause the campaign or resume dispatch once the limit clears. In Custom, use the harness's
structured question tool. In Full Control, use
[`request_owner_decision` with `kind: "question"`](../using-wollipog/references/campaign-authority.md#decisions-the-owner-kept)
because ordinary root questions are dismissed. If the typed route is unavailable, record a handoff
with the reason and next action. Keep dispatch stopped pending the owner's direction and available
provider capacity. An answer grants no new authority. Never switch accounts or change caps to
recover from the limit.

## Review and Execute Follow-Ups

After a child's issue reaches verified delivery and branch-cleanup accounting, inspect its Recommended Follow-Ups and the evidence behind each proposal. Collect every proposal in the ledger, including ones later rejected.

Accept only observed defects, unmet requirements, concrete review risks, or deliberately deferred work with testable scope. Independently agree with the evidence and value; do not rubber-stamp the child's list. Reject speculative polish or general refactors with a brief reason. Children must remain candid; never ask them to suppress valid findings to terminate the campaign.

Search open and closed issues, newly created issues, active PRs, and this campaign's pending drafts. Consolidate duplicates across children and record parent-issue lineage. Reuse a matching unresolved issue when appropriate; an already fixed match adds no work. A recurring proposal without new evidence is a convergence warning, not a new issue.

Record each proposal with `record_campaign_follow_up` before acting on it, naming the work items it came from in `originWorkItemIds` when the ledger is available. Then record your adjudication with `adjudicate_campaign_recommendation`: `accepted` (with the resulting work item key and, once published, the issue), `rejected`, `deferred`, or `duplicate`, each with a reason. Accepting records work; it does not authorize publishing or starting it. When the campaign's follow-up policy is Recommend Only, or the disposition is `recommend_only_stop` or `duplicate_stop`, stop at reporting: list the recommendation for the user and do not publish or dispatch it. Only `requires_typed_gates` under Execute Approved continues to the steps below, and that disposition is not itself approval.

For accepted new work, prepare the exact sanitized repository, title, body, and labels following the repository's issue-reporting skill or policy (for example `.github/ISSUE_REPORTING.md`), or GitHub's issue forms when none exists. Obtain the publication authorization required by the active policy. For a draft you wrote yourself, request `follow_up_issue_publication` through the usual typed request, get, and consume workflow; in a Custom campaign that decision is always the campaign owner's, and you never approve it yourself. Include the accepted recommendation's `recommendationId` when there is one, and consume with exactly the snapshot you requested. If authorized parent publication is unavailable in the Orchestrator tool boundary, have the child that owns the draft publish it after the exact authorization; do not escape the boundary. For every GitLab project (target runner v436+) and for GitHub repositories other than the requester’s own, never consume or create the issue by hand. Instead, its requester calls `execute_workflow_decision`, and a Location of that repository creates it with that runner's own login. Recheck duplicates immediately before creation and verify the published issue by reading it back. Then record it on its recommendation with `adjudicate_campaign_recommendation` (`accepted`, a reason, and `resultingIssue`); without `resultingWorkItemKey` this links the work item the acceptance created, and the recommendation stops awaiting publication. Link it from the originating issue.

Queue each accepted, published or existing unresolved follow-up, prioritizing dependencies and impact. Dispatch it through the same claim, fix, review, merge, cleanup, and follow-up cycle. Continue through any number of generations. Do not backfill unrelated tracker issues after the initial selection; descendants of accepted work define the campaign's continuing scope.

If follow-ups continually expand into new product scope, recur after purported fixes, or exceed a user-specified limit, report the lineage and concrete remaining work and seek direction. Do not silently impose a round limit, declare convergence, or discard recommendations.

## Finish and Archive

The campaign converges only when every selected and accepted issue is delivered, every child's latest follow-up report has been adjudicated, no accepted follow-up awaits publication or execution, and no PR, review, approval, or implementation task remains pending. Rejected or already-resolved proposals need recorded reasons; raw recommendations need not be empty if none remain actionable after review.

Before archival, save final child reports and verify remote branches are gone or retained for an explicitly documented dependency. Never delete a branch merely because a PR entered the merge queue. Retained branches or unresolved delivery obligations prevent reporting full completion. Where `get_campaign` reports `mergedBranches`, it lists each merged campaign pull request's head branch as `deleted`, `retained` (with the reason), or `pending`, and a pending or retained one keeps the campaign from `verified_complete`: once nothing is running it reads `complete_needs_cleanup` (older hosts: `active` or `complete_with_handoffs`), and `get_campaign.cleanup` names each item's exact action. Have the child that merged a branch delete it before its final report. When a branch must stay, or its child can no longer delete it, record a handoff to `human` or `external` on the work item naming its pull request, with the reason and the next action; the branch then reads `retained` and is listed for the owner.

When a provider refuses an approved forge command (for example, Claude Code's auto-mode classifier refusing an approved enqueue or branch deletion), neither you nor the child retries it through another shell, wrapper, or permission change, and nobody turns the classifier off. The child calls `execute_workflow_decision` for that exact occurrence instead, and Wollipog performs the one approved action itself: a compare-and-delete pinned to the approved merged head for a `merged_branch_deletion` that names `pullRequest` and `headSha`, or the canonical pinned enqueue for an armed `pr_merge`. Its `forgeAction` records the outcome. A refusal that changed nothing leaves the approval in place for a retry; a stale snapshot revokes it and needs a new request.

Verify each finished child with `verify_campaign_child`, using its exact completed report event sequence, after its follow-ups are recorded. Pass `workItem` with the item and outcome (`delivered` or `incomplete`) so delivery is recorded against that item's attempt; without it no work item counts as delivered. Under the campaign's Retain completion policy, leave verified children unarchived and report them as retained. Only under Stop and Archive, where verification starts the durable stop/archive lifecycle, archive only this campaign's descendants using Wollipog's supported lifecycle operations; archive itself supports stop-before-archive. Verify `archived: true` and absence of pending/failed stop or archive state; an accepted request is not completed archival. Never archive the parent or unrelated sessions.

Retire runner-owned worktrees only through Wollipog discard/reconciliation. Active worktree retention before provider exit is an expected deferral. After children stop, verify reconciliation or use authorized descendant discard; inspect any remaining local branches and remove only verified merged campaign branches through supported cleanup. Preserve dirty or unpushed work and report it. Serialize shared-checkout refreshes and enforce the hosting-stack restriction above; neither the hosted parent nor any child may perform the deployment restart.

Finish with the initial and follow-up issue/PR links, delivered results, rejected/duplicate follow-up reasons, verified archived or retained session counts, and cleanup results. Clearly distinguish convergence from an interrupted or blocked campaign. Do not claim complete cleanup if resources remain unexpectedly retained.

## Closing a GitHub Issue

The root Orchestrator can propose closing an issue in its human-authorized campaign scope with
`request_github_issue_closure` (`requestId`, `issue`, `reason`: `completed` or `not_planned`,
`explanation`, `evidence`, and an optional exact `comment`). In a campaign with several repositories,
also pass `repository` for an issue outside the launch repository: the root still asks, and the
issue is inspected and closed through a Location of that repository, with that runner's own forge
login. A repository that is not one of the campaign's is refused; ask its owner to add it with
`request_campaign_repository_addition`. The runner derives the repository,
current issue, and related open pull requests; the server includes the assignments of active
children whose work can bear on the issue. A child is left out only when its launch prompt is
recorded, it has an open attempt (from `create_session` or `assign_campaign_work_item`), and every
attempt it has ever had is on a work item that has never tracked the issue and has no follow-up
links. Pass each child's work item at creation so unrelated activity does not revoke the approval;
a prompt that mentions the issue does not bind an unassigned child by itself.
Custom campaigns require a human-owned typed decision. Full Control delegates only when the server
confirms a human-established issue boundary, verified delivered report and actual default-branch
merges, or a supported recorded not-planned disposition. Never infer this authority from a prompt.
The closure is created `pending`, and `close_github_issue` refuses a pending closure. The exact
sequence is:

1. `request_github_issue_closure`.
2. Read the exact decision and its effective owner (`authority`) with `get_workflow_decision`.
3. Approve it. When `authority` is `orchestrator` (Full Control's standing authorization), the
   root approves it itself: call `resolve_descendant_workflow_decision` with `sessionId` set to
   its own session ID, the `occurrenceId`, and `outcome: "approve"`. No person will approve it,
   so do not ask one. When `authority` is `human`, a person approves it in Wollipog; wait
   for that, and never approve it yourself.
4. Execute it with `close_github_issue` with its exact `occurrenceId` and `resourceDigest`.

Under Full Control, an in-scope closure that fails the delivery proof is still a person's
decision, but its reason is `closure_proof_incomplete`, not `outside_boundary`. The response then
carries `proofGaps`: each gap names its work item and pull requests and an `action`. Fix what you
can (verify the child with `verify_campaign_child`, record the delivery pull request in the item's
reported stage, or wait for a named open pull request to merge or close) and request the closure
again: a request that passes the proof is Orchestrator-owned and supersedes the person's. An open
pull request that closes the issue or belongs to the campaign keeps blocking until it merges or
closes. On protocol 360+, a bare mention by an outside PR is not a gap; unreadable closing references
or campaign history count it as related. Older runners retain the conservative mention and timeline
rule. Leave a `person_decides` gap to the person, and never ask a person to approve a closure you
could make Orchestrator-owned yourself.

An issue delivered across repositories is proven by every work item that tracks it, wherever each
one's pull requests are: a merged pull request in another of the campaign's repositories counts
once it is named on its item's reported stage, read through a Location of that repository. A gap
about such a pull request names its repository. A pull request in a repository outside the
campaign's boundary never counts (`pull_request_outside_repository`).

An in-scope epic needs no fixed-by plan: when its completed closure has no other proof, the server
has the runner read its members on the forge (sub-issues and the member checklist) and proves it
from them. Every member must be in scope and closed as completed. The epic's own delivery work must
still be delivered. With tracking history on the control plane, server-derived epic tracking items may have ended tracking
attempts, but no open attempts, delivered attempts, verifications, deliveries, PRs or recorded
delivery-stage activity. Titles do not qualify items, and incomplete migrated history retains the
ordinary proof. These items neither block the closure nor, once the epic closes this way, the
campaign's completion or Campaign Status counts. A gap names each member
that is open (close it through its own closure request first), closed another way, outside scope
or unreadable. This needs runner protocol 278 on GitHub; elsewhere the epic's closure stays with
the person. It never applies to a not-planned closure or to an issue with a fixed-by plan.

The CLI equivalents of steps 1, 2 and 4 are:

```text
wollipog issue-closure request --proposal '<json>' --json
wollipog decision get <occurrence-id> --json
wollipog issue-closure execute <occurrence-id> --digest <resource-digest> --json
```

An approved closure does not expire on age alone. Payload, scope, policy revision, authority,
issue-bound child work and freshly read forge evidence must still match; refusals name changed
bindings. On protocol 360+, a bound child moving to unrelated recorded work preserves unchanged
issue work. New issue-bound children or unconsumed decisions still invalidate it; incomplete history
retains strict binding. Human-owned closures stay human-owned. Mid-turn approvals use the durable
steering lane at a safe tool boundary, falling back to the queued continuation on rejection;
uncertain delivery is never replayed. Older runners keep queued delivery.
Never substitute a shell command or generic approval, and never
approve a human-owned request. A root may resolve an eligible Full Control occurrence only from
its server-recorded standing authorization; the server rechecks it when the root resolves. Under
Full Control nobody sees the root's own questions: the server dismisses them unanswered and tells
the root to decide with these typed tools. When the root genuinely needs its owner's input on a
design choice, clarification or preference, it asks an Owner Question with `request_owner_decision`
and `kind: "question"`: the owner answers in their own words and the root keeps working meanwhile.
A root's question to its owner, whatever the topic, always uses that Owner Question route, never
only prose. Never end a turn with a blocker needing the owner without a typed request or a recorded
handoff with the reason and next action. Decide what is yours, including Orchestrator-owned
implementation questions and whether to accept, reject or defer a follow-up. Human handoffs on a
settled Full Control campaign create one Campaign Handoffs status update in the Inbox. The update
includes external handoffs when there is a human handoff. The owner can acknowledge the notice,
and the work items stay recorded in Campaign Status.
Reserve Owner Approvals (`kind: "approval"`, or a typed decision handed over with
`hand_workflow_decision_to_owner`) for exact actions the owner kept. An Owner Approval names one
action, approved or declined; a choice between options is an Owner Question. Read `issueClosureResult`: `closed` and `already_closed`
are verified outcomes. `refused` wrote nothing and used up the approval: its `refusal.reason` and
`refusal.summary` say why and name any pull request that changed, so address that and request a
new closure. `uncertain` means GitHub may have accepted the action. Inspect uncertain outcomes without replaying the comment or closure.
Issue closure does not attest implementation or campaign completion. Unsupported peers, nonlocal
execution targets, or incomplete bounded conflict evidence refuse the operation clearly.


## Inspecting and Changing Campaign Issue Scope

Before delegating an epic, use `get_campaign_issue_scope` (CLI: `wollipog issue-scope get --epic <number>`,
with `--repository <owner/name>` for an epic outside the launch repository).
It returns authorized repository-qualified issues grouped by repository under `repositories` (one entry
per campaign repository, the launch repository first, with whether one of its Locations is online), a
revision, recorded work outside scope, and reviewable umbrella/member candidates. Native GitHub sub-issues and leading checklist entries under Units, Members,
Child Issues, Sub-Issues, or Implementation Issues are candidates; dependencies and incidental references
are not members and never grant authority. Inspect candidates and select the intended members.

To recover or extend an existing campaign, use `request_campaign_issue_scope_change` (CLI:
`wollipog issue-scope request --proposal '<json>'`) with `requestId`, `expectedRevision`, `explanation`,
and exact `additions` and `removals`, each an array of `{ "repository": "owner/repo", "number": 123 }`
in any of the campaign's repositories. The same number in two repositories is two separate issues. Each
repository's part is verified through one of its own online Locations; a repository with none online
refuses the whole request by name. A repository outside the campaign is refused with
`repository_outside_boundary` before any runner call: if the campaign's Project has a Location of it,
ask the owner with `request_campaign_repository_addition`, then retry once it is carried out. Custom requires an authenticated human to approve the exact change. In Full Control with a separate
human-established issue boundary, use `lineage: {kind: "epic", epic: <number>}` for verified intended
members (adding `repository` for an epic outside the launch repository; its members must all be in it) or `{kind: "follow_up", publicationOccurrenceId: <id>}` for an exact authorized publication.
A publication the boundary's author or a campaign owner approved as a person under the current
objective also qualifies.

When the owner's first message started a Full Control campaign, you read that message and propose
its scope; the server reads nothing from it. The campaign starts with an empty scope and dispatches
nothing until your initial proposal is admitted, so proposing it is your first campaign action, after
`get_campaign` and the preflight report. Send the issues as `additions` with `proposal`: for each
issue its `origin`, `owner_named` when its number is in the owner's message or `orchestrator_chosen`,
and a one-line `rationale`; `requestedCount`, the number the owner asked for, `"all"` when they asked for all/every matching issue, or `null`;
`constraints`, each checkable limit you read ("open", "UI only", "skip anything labeled security");
and `withheldOperations`, operations the message rules out ("fix but don't merge" withholds
`pr_merge`). A proposal may add issues in any of the campaign's repositories. A bare `#12` means the
launch repository, so an issue in another repository counts as `owner_named` only when the message
writes `owner/repo#12` or its URL. When the message limits the work to some of the campaign's
repositories, send its own words for each as `repositoryNames` (["the api repo", "web"]): the server
resolves each by full name, name without the owner, or Location name, and refuses an issue outside
them, now or in a later addition. Admission removes every other repository from the campaign; one comes
back only through `request_campaign_repository_addition`, which its owner decides. If the message names
only other repositories, the launch repository gets no campaign work: place every child in a named one.
When recorded work needs the launch repository after all, ask its owner the same way, naming one of its
Locations; only an approval brings it back into the limit.
The constraint check
judges whether the message really limits the work to them, so never send a repository the message only
mentions or excludes, and never leave out one it limits the work to. Any name that matches none or
several decides nothing for the whole list, so the proposal becomes the owner's one approval. Ranking criteria such as "highest priority" are your call: explain them in each
rationale and in `explanation`, never as constraints. A task that needs no issues proposes no
additions. Deterministic checks run first and refuse, naming the issue and condition: an owner-named
number the message doesn't write, an issue outside the campaign's repositories, a pull request, a
closed issue, one already in scope, one another active campaign holds, one past an explicit Maximum
Issues, and one with a label a Human Required rule names; revise and propose again rather than asking.
A proposal of only owner-named issues that the message writes as issue references (`#12`,
`owner/repo#12` or the issue's URL), with no constraint, withheld operation or other count, returns
an Orchestrator-owned scope change that you resolve and apply yourself. Anything else goes to the
Decision Model's constraint check, which checks only what the owner's words allow (the count, which
issues were asked for rather than mentioned, each stated constraint, omissions and withheld
operations), never priority. Its admit also returns an Orchestrator-owned change. Its refusal names
the question and issue: revise and propose again, since the same issues with another rationale get
the same answer. When it is uncertain or fails, the proposal becomes the owner's one approval, asked
as an Owner Question with your proposal and rationale; proposing the same issues again returns that
same request, and an answer in the owner's own words declines it and reaches you as a prompt. A
stated count must be one the message writes. `"all"` requires all/every in that exact message and
the check confirming it means every matching issue; it uses the explicit Maximum Issues, otherwise
the derived ceiling of at most 100. More matches than that ceiling need the owner's approval.
Your chosen issues stay within the count (3 when none is stated), and later additions take the
same route within the numeric ceiling recorded on admission.
For the initial proposal, a literal issue range of at most 100 members (hyphen, en dash, em dash,
`..`, "to", "through" or "thru") spends no choice slots: the server normalizes its members to `owner_named` even if you
propose interiors as `orchestrator_chosen`. Both endpoints must be written together for the same
repository; a bare last endpoint inherits the first one's repository. Every proposed range member
still needs the per-issue intent check, or one owner approval if the check cannot decide. Never
include withheld or context-only members. Explicit Maximum Issues and every other floor still apply.

A Custom campaign's first message gets the same propose-then-check treatment, with the authority it
always had and no new person step. When the first message writes an issue number, `create_session`
refuses with `seed_proposal_required` until you propose: call `request_campaign_issue_scope_change`
with exactly the issues the person's message asks the campaign to work on as `additions`, and a
`proposal` in which every issue is `owner_named` with a one-line `rationale`, plus the count,
constraints and withheld operations you read. Never add an issue the message only mentions (as
background, context, an example or something to avoid), and never one you chose: those go through the
person's ordinary scope approval. Propose no additions when the message asks for no issue work. The
server checks every such proposal against the person's own words, the empty one included. When it is
admitted, one issue with sub-issues or checklist members seeds the epic, which the person still
approves (or they choose Continue Without an Epic); otherwise the issues become the campaign's issue
numbers and you delegate. A refusal names the issue and question: revise and propose again. When the
result says the person now decides, wait for their scope approval without proposing again.

A campaign whose stored Scope Grant predates this keeps it. When that grant failed or was uncertain,
propose the issues you chose without lineage: the proposal goes to the owner as one typed approval,
so put your rationale in `explanation`. When it asked the campaign to select issues, propose the open
issues you chose with `lineage: {kind: "selection"}`, additions only, with your ranking in
`explanation`: the same deterministic checks run (and one past the selection count), then the Decision
Model checks the proposal against the owner's stated constraints, never your ranking; an uncertain or
failed check becomes the owner's one typed approval, and proposing the same issues again returns that
same request. For any other addition,
such as an issue the owner asks for mid-run, propose it without lineage: it becomes the owner's one
typed approval, stating any Maximum Issues increase it needs, and the returned occurrence tells you
what to ask the owner to approve in their Inbox or Campaign Status; proposing the same issues again
returns that same request. Lineage that needs a person becomes the same single, person-owned Scope Approval: epic_not_authorized,
follow_ups_not_authorized, publication_unapproved, publication_authority_changed,
publication_approved_under_earlier_boundary, publication_approver_not_owner and selection_not_granted.
The server derives the cause, explains it in plain words and states any Maximum Issues increase.
Keep published follow-up lineage: only server-verified consumed payloads settle their reserved slots
on approval, so Maximum Issues counts the issue once. Denial changes nothing. Fixable errors
(for example follow_up_not_single, publication_not_consumed, publication_already_admitted,
payload_title_mismatch, payload_body_mismatch, payload_labels_mismatch and epic_members_unverified) remain refusals; correct them and retry. payload_read_failed means the published issue could not be read and verified; retry the read. Only trailing body whitespace is ignored; titles and labels stay exact. Older peers may report the generic payload_mismatch refusal.
Never supply an owner-review cause or a settled publication yourself.

When an automation started your Full Control campaign and an earlier occurrence of that automation
still holds an open issue it stopped working on, accept your matching recommendation as that existing
issue (`publicationRequired: false`, no new publication), then carry it over with
`lineage: {kind: "prior_occurrence", campaignSessionId: <the earlier root>}`, one launch-repository
addition per proposal. The server admits it as your own change only when both occurrences come from
that automation under the same person's boundary and objective, the earlier root is not running and
nothing of it works on the issue, and no other campaign holds it; resolving the change moves the issue
out of the earlier occurrence in the same step, so don't wait for it or ask its owner. Refusals such
as prior_occurrence_active or prior_occurrence_not_authorized are final for that lineage: if the work
is still needed, propose the issue without lineage for the owner's approval. An issue your campaign
carried over to a later occurrence is refused as issue_transferred_out; leave it to that occurrence.
Resolution applies and consumes scope atomically; do not separately consume it. A root can resolve
only an eligible occurrence backed by its standing human authorization: when the effective owner is
`orchestrator`, resolve it with `resolve_descendant_workflow_decision` and its own session ID as
`sessionId`; nobody else will.
Pending, denied, stale and replayed proposals leave scope unchanged. After approval, re-read the scope.
Humans can inspect, resolve epic candidates, and request changes in Campaign Status's Authorized Issue Scope.

Scope changes preserve conversation and work history. Removals display affected assignments and revoke
outstanding action decisions; issue closure retains its separate exact decision. Every active
Orchestrator participant must run in a Location of one of the campaign's repositories, and stores only
its own repository's issues; one outside the launch repository needs protocol v313. Updates require protocol v208
on the control plane and participating runners; unsupported peers must be updated and reconnected.
The authoritative revision is persisted on both sides, delivered on reconnect and restart, and checked
again by closure execution. An offline or unsynchronized runner cannot execute a revised closure.
Ledger recording, assignments, ordinary prompts, and epic links never modify authority.

Under Full Control the issue scope also bounds delivery. You may record a work item for an unscoped
issue, but launching or assigning a child on it, or retargeting dispatched work at it, is refused,
naming the scope route. A merge that would
close an unscoped issue needs the campaign owner: a child's `pr_merge` naming one in `intendedClosures`
is refused with each issue named, so have the child write "Refs #N" or add the issue to the scope first.
A refused scope change is final for this campaign: do not recommit, dispatch, or merge around it. Report
the issue as blocked work for the campaign owner. A merge whose closures cannot be read (a GitHub merge from a runner
older than v242, or a GitLab merge from one older than v295) is human-owned whatever it declares; a
current runner's merge whose closures are all in scope is owned like any other. Merges are evaluated again
against the current scope before approval and arming.

Bounded Full Control issue writes require protocol v217 on every participant. The authorizing human
remains distinct from agent scope dispositions. Related follow-up publication requires a deduplicated,
accepted recommendation with authorized origin work items and exact sanitized repository, title, body
and labels; include `recommendationId` in the workflow request. Review the exact public payload before
resolving. Duplicate/sanitation and lineage checks repeat before one-shot consumption. Read the
published issue back and record it on that recommendation before proposing its scope addition.
Missing issue-boundary authority never turns ledger acceptance or ordinary prose into a grant.
One relatedness refusal is not a precedent for deferring other follow-ups. Record and adjudicate
each independently. A relatedness refusal on one follow-up is not a reason to stop repairing a
campaign pull request's own failing CI within its authorized scope. Include a specific GitHub
Actions job URL (`/actions/runs/RUN/job/JOB`) and
its check's exact forge name in the sanitized title or body: supporting servers verify the job's
failed check in a merge group or required check against the origin work item's recorded PR and
owned head, and compare the payload against the forge-read name. Only that verified link skips
the relatedness model; all other floors remain. This proves the named failure, not causality;
accept/adjudicate and exact-payload publication review remain the semantic gate.
With runner protocol 378, a failed non-required job also qualifies when a required check in the
same pull request run at the owned head failed; admission records both check runs. Passing or
pending required checks do not qualify.
Unverifiable links and older runners retain the ordinary relatedness check.
Record a follow-up with the repository it belongs to, which may differ from its origin's: in a
boundary repository it is reviewed under the same floors, with its duplicate search in that
repository and lineage naming both, and it joins the scope as one repository-qualified addition
with its follow-up lineage. Outside the boundary it is a person's
(`target_outside_boundary`): for a repository of the campaign's Project, request its addition with
`request_campaign_repository_addition` naming the follow-up, and publish only after the addition.


### Personal Instructions in Full Control

For the authenticated, campaign-scoped personal-rule Owner Approval alternative (v364), follow
[Personal Instructions in Full Control](../using-wollipog/references/campaign-authority.md#personal-instructions-in-full-control).
Never infer authorship from a path. Repository rules, installed skills, Human Required rules,
Custom and unverifiable sources retain their human gates. The root first reports every exact
rule set aside, its source/quote, categories and approval occurrence; report later confirmations
before relying on them. Each action still requires its own exact typed approval and consumption.
