# Campaign Work Ledger

The campaign work ledger is the durable, issue-level record of an Orchestrator campaign: what it
set out to do, who worked on each item and when, what was verified as delivered, and which
recommendations were accepted. It backs the Campaign Status panel (#2417) and the Orchestrator's own
bookkeeping. The wire types live in `packages/protocol/src/campaign-work-ledger.ts`; this document
is the normative description, and any later change to the contract changes this document in the
same pull request.

Protocol v196 introduces the contract. The `campaignWorkLedger` entry in
`RUNNER_CAPABILITY_MIN_PROTOCOL` gates the runner's ledger tools and CLI commands against the
connected **control plane** (as `sessionArtifactFileAttach` does), not against a runner.

## Principles

- **Recording work never grants authority.** Recording a plan, assigning an item, adjudicating a
  recommendation, or recording a publication state does not publish an issue, dispatch a child,
  merge a pull request, resolve or consume a typed workflow decision, widen the campaign's issue
  scope, or change its policy. Every existing gate is evaluated exactly as before.
- **Root-keyed.** Every row belongs to the root campaign. Each read and write first resolves the
  caller's campaign through `resolvedCampaignSessionId` (the same walk the projection uses, see
  #1462), so a nested Orchestrator records into the campaign it is counted in.
- **Observed and reported are different things.** Server-observed facts carry an observation time
  and a freshness. Orchestrator-reported stages carry their source session and report time. Neither
  is presented as the other.
- **Unavailable is not zero.** A measurement that was not collected is `unavailable` with a reason.
  A known zero is a known value.

## Entities

### Work Item (`cwi_…`)

One unit of committed or proposed campaign work, with or without an issue or a session.

| Field | Meaning |
| --- | --- |
| `key` | Stable Orchestrator-chosen identity, unique per campaign, used for idempotent upsert (`picoduck/wollipog#2417`, `plan:read-api`). |
| `issue` | Optional repository-qualified issue `{repository, number}`. `repository` is a GitHub `owner/repo`, or a GitLab project with its host and full namespace, `<gitlab-host>/group[/subgroup…]/project` (#3539). A bare nested path is refused rather than guessed to be gitlab.com, and a GitHub repository is never host-qualified. Pull request refs use the same form; a GitLab merge request's `number` is its IID. |
| `title` | Optional display title. |
| `origin` | `original` (initial scope, issue or not) or `follow_up` (accepted from a recommendation). |
| `generation` | `0` for original scope; for a follow-up, one more than the highest generation among its origin items, or `1` when the recommendation names no origin item (for example, one recorded before the ledger existed). |
| `dispatchState` | Orchestrator record for undispatched work: `planned` (known, not ready) or `queued` (ready, waiting for capacity or dependencies). |
| `queuePosition` | Optional recorded queue order. Lower is earlier. |
| `dependsOn` | Work item ids in the same campaign, in any of its repositories. A dependency on an item in another repository is a merge dependency (#4120, see [Merge Dependencies](#merge-dependencies-4120)). |
| `repository` | Derived, never recorded (#4120): where the latest attempt's child is placed (a Location of a campaign repository, #4119), else the repository of the first pull request the item names, else its issue's. Null when none is known. |
| `commitment` | `committed`, `cancelled`, or `scope_removed`, with a reason (required for the latter two), time, and recording session. |
| `stage` | The latest reported stage, see below. |
| `blocker` | An optional recorded blocker: reason, responsible actor (`human`, `orchestrator`, `child`, `external`), and optional Request occurrence id. |
| `nextAction` | Optional Orchestrator note on what happens next. |

Cancelled and removed items stay in the ledger and the work list. They are never counted as
committed or delivered and are never silently erased.

### Recommendation

A recommendation extends the existing `orchestrator_campaign_follow_ups` row and keeps its id
(`followup_…`) and its server-side normalized repository/title deduplication. It gains:

- `originWorkItemIds`: one or more items it came from (consolidated recommendations may name
  several);
- `disposition`: `awaiting_adjudication`, `accepted`, `rejected`, `deferred`, or `duplicate`,
  with a reason, time, and adjudicating session. A row the server already deduplicated starts as
  `duplicate`; every other row starts as `awaiting_adjudication`;
- `publication`: `not_required`, `awaiting_publication`, or `published` — a record of whether an
  issue still has to be published, never a grant to publish one;
- `resultingIssue` and `resultingWorkItemId`.

### Attempt (`catt_…`)

One work item executed by one session. It records the start and end time, the end reason, the
history boundary (`eventEpoch`, `runnerHistoryEpoch`, `seq`) at each end, and a snapshot of the
session's title, harness, agent name, model, and effort taken at assignment.

- A session has at most one open attempt, and a work item has at most one open attempt.
- Assigning a session to another item closes the session's open attempt as `reassigned`.
- Assigning an item to another session closes the item's open attempt as `superseded`.
- A delivered work-item verification closes its attempt as `delivered`.
- The Orchestrator may close an attempt explicitly as `abandoned` or `failed`. Cancelling or
  removing an item closes its open attempt as `abandoned`.
- Repeating an assignment that is already open is a no-op and creates nothing.

### Work-Item Verification (`cwv_…`)

Records the work item, attempt, child, the exact report (seq, event epoch, digest, timestamp), the
verifying Orchestrator session (which may be nested), the outcome (`delivered` or `incomplete`), and
the time. It is recorded through `verify_campaign_child`'s optional `workItem`, after every existing
session-level verification check passes, against the child's open attempt on that item.

Unlike session-level child verification, a later execution of the same child does **not**
invalidate it: reassigning a child to item B leaves item A's verification, attempt, and accounting
intact.

### Recorded Delivery (`cwd_…`, v275, #4070)

`record_campaign_work_item_delivery` records delivery that `verify_campaign_child` cannot, such as an
item whose child was reassigned before it was verified for it. The control plane checks the evidence
itself and inspects no worktree:

- **Pull requests:** each must be in the campaign repository (the issue scope's, else the item's
  issue's), be named by the item's reported stage, and be read from the forge at that moment as
  merged into the repository's default branch. GitHub only: GitLab merge requests are refused, and
  so is a runner that does not report the default branch.
- **A report:** the exact completed top-level response of one of the caller's campaign children,
  inside that child's attempt on this item (after its start boundary and, for a closed attempt, at or
  before its end boundary, in the same event epoch). An attempt closed as `reassigned`,
  `superseded`, or `delivered` counts; one the Orchestrator ended as `abandoned` or `failed` does
  not. An open attempt's report counts only once that child's turn has finished. A report also adds
  an ordinary `delivered` work-item verification of that attempt, so issue-closure proof reads it as
  before.

Either or both may be given, and everything given is checked. A later attempt on the item whose
session is still working refuses the delivery, even when it is the same child's. Every check runs
again after the forge answers, in the same turn as the write, so a change while the forge was being
read cannot be recorded over. The record keeps the pull requests'
merge commits and base branch, the report's child, attempt and sequence, a note, the recording
Orchestrator, and the time. Recording closes the item's open attempt: as `delivered` when it is the
report's attempt, else as `superseded`. The record holds while no attempt is opened on the item after
it. It never closes an issue, merges, publishes, verifies or archives a child.

### Handoff (v275, #4070)

`update_campaign_work_item {handoff: {responsibleActor, reason, nextAction}}` records that the agent
work on an item is done and who acts next; `null` withdraws it, and assigning the item again deletes
it. An unfinished committed item handed to `human` or `external` no longer holds the campaign open
(see Campaign Completion). A handoff to `orchestrator` or `child` still counts as agent work.

### Reported Stage

`implementing`, `in_review`, `awaiting_checks`, `awaiting_approval`, `merge_queued`, `merged`, or
`cleanup`, with a note, pull-request references, the source session, and `reportedAt`. A reported
stage is display information. It never changes the primary state: `merged` does not make an item
delivered.

### Observed Facts

A server-observed fact is `fresh`, `stale` (last value with its observation time), or
`unavailable{reason}`. An unavailable fact never implies a favourable value; it may carry the last
value seen for display only.

- **Session status** of the latest attempt's session: status, archived, held, and pending request
  count. A deleted session is `unavailable{session_deleted}`; the attempt snapshot remains.
- **Cleanup** (slice 5) of the latest attempt's session: each worktree as `pending`, `deferred`,
  `refused` (the existing campaign cleanup vocabulary, with its reason) or `retired`.
- Read API, Observed Facts in Details, describes freshness.
- **Forge facts** (slice 8): see Forge Status.

## Derived Primary State

Each item has exactly one primary state, derived on read by a pure function of the item record, its
attempts, the observed status of the open attempt's session, its dependencies' derived states, and
its verifications. The state is never stored. The first matching rule wins:

1. `commitment` is `cancelled` → **cancelled**; `scope_removed` → **removed**.
2. The item's latest attempt has a `delivered` verification, or its latest recorded delivery
   postdates every attempt → **delivered**. Opening a new attempt on a delivered item reopens it
   visibly.
3. The item has an open attempt:
   1. a recorded blocker → **blocked** (`recorded_blocker`); otherwise a failed merge dependency
      (#4120) → **blocked** (`dependency_blocked`);
   2. the session is deleted → **blocked** (`attempt_session_unavailable`);
   3. the session is held, failed, stopped, or archived (without a delivered verification, by
      rule 2) → **blocked** (`attempt_session_held`, `attempt_session_failed`,
      `attempt_session_stopped`, `attempt_session_archived`, checked in that order);
   4. the session is `input_required` or has a pending request → **waiting**
      (`attempt_session_input_required`, `attempt_session_pending_decision`);
   5. the session is `idle` or `completed` → **waiting** (`attempt_awaiting_verification`): the
      Orchestrator owes a verification. While a merge dependency is unmerged, `dependency_unmerged`
      (Waiting for Prerequisite Merge) comes first (#4120);
   6. otherwise (`queued`, `starting`, `running`) → **running**.
4. The item has no open attempt:
   1. a recorded blocker → **blocked** (`recorded_blocker`);
   2. a dependency is `blocked`, `cancelled`, or `removed`, or a merge dependency failed →
      **blocked** (`dependency_blocked`); a dependency cycle is treated the same way;
   3. `dispatchState` is `queued` → **queued**;
   4. otherwise → **planned**.

   In both of the last two cases the item also carries the cause `dependency_unfinished` while any
   dependency is unfinished, so a planned item says what it is waiting on just as a queued one does.

`delivered` therefore requires a work-item verification with outcome `delivered` or a recorded
delivery the control plane checked. An idle session, a closed issue, a successful command, a reported
`merged` stage, or a pull request in the merge queue never sets it.

The unfinished states are `planned`, `queued`, `running`, `waiting`, and `blocked`. Accepted work
waiting on dependencies or approvals stays unfinished.

### Merge Dependencies (#4120)

Forges have no atomic cross-repository merge, so a change that needs another repository's change
must land after it. `dependsOn` may name items in any of the campaign's repositories. An item works
in every repository it is known to touch: its child's placement and each pull request it names
(`campaignItemRepositories`). Its issue's repository counts only when neither is known, since a
feature issue in one repository is often delivered by work in another: two items placed in owner/api
under an owner/app issue are in one repository. Only a campaign of several repositories has merge
dependencies. A campaign of one repository, or one that records none (from before #4117), keeps every
dependency display-only, as before, whatever repository an item names; adding a second repository to
its boundary makes them merge dependencies. In a campaign of several, a dependency is a **merge
dependency** when any repository the prerequisite works in differs from any its dependent works in,
and it fails closed (`isCampaignMergeDependency`): an item whose repository is not yet known might
work in any of them, so a dependency on or from it is a merge dependency. At the merge gate the
dependent's only repository is that of the pull request being merged, so there it is any prerequisite
working outside that repository.

A merge dependency is met only when every pull request the prerequisite names, by its reported stage
and its recorded deliveries, is freshly observed MERGED on its forge.
`delivered` doesn't meet it (delivery is the Orchestrator's verification), nor does an enqueued pull
request (a merge queue can still eject it), a stale or unavailable fact (only once a merge is armed
does a stale MERGED still meet it; see the armed window below), a prerequisite that names no pull
request yet, or a
pull request in a repository outside the campaign's repositories (state `outside`: no Location of
the campaign can observe it, and a fact read through the root's login never stands in for one). A
dependency within one repository keeps its earlier, display-only meaning; holding those too is
possible later work.

- **What is held.** A merge of a pull request is held by the prerequisites of every work item that
  names that pull request, by its stage or a recorded delivery, and of the requester's own open
  attempt (`mergePrerequisitesForMerge`). The requester may be any campaign session: a child whose
  attempt has ended, a descendant worker with no attempt of its own, or the root Orchestrator merging
  itself. The dependent's repository at the gate is the repository of the pull request being merged.
- **Merge holds.** When a campaign session consumes an approved `pr_merge` to arm it, or asks
  Wollipog to perform an armed one, the server reads the prerequisites' pull requests now, through a
  Location of their repository ([Forge Status](#forge-status-slice-8), #4119), and refuses while one
  is unmet. The refusal is a fixed sentence (`campaignMergeHoldReason`) naming the prerequisite and
  its pull request. Nothing is armed, no forge-action attempt is spent, and the approval stays
  approved: once the prerequisite merges, the same approval is consumed again. A hold defers an
  operation already approved; it never grants or revokes one. A read that doesn't answer for every
  pull request (a Location offline, the read queue full, a timeout) holds the merge as not freshly
  observed, even over a fresh MERGED already stored. The hold is evaluated again from what is stored,
  with nothing awaited, immediately before arming and before Wollipog dispatches an enqueue, so a
  dependency added or a prerequisite cancelled during the merge's own forge reads still holds it; an
  enqueue stopped that late records its attempt as refused with `merge_held`, and the approval stands.
  These checks before arming and enqueueing need a fresh MERGED, so a prerequisite added during the
  read, which the read never covered, holds whatever is stored. Once a merge is armed, the
  permission and policy-hook checks below count a stored MERGED as met as it ages: the arming read
  proved each prerequisite MERGED afresh, the ledger refuses new ones while it is armed, and a forge
  never un-merges a pull request. A fact whose latest read failed holds the merge and is read again
  in the background, so the hold lifts by itself once a Location answers.
- **The armed window.** A provider may run an armed enqueue without asking the control plane again,
  so while a `pr_merge` is armed and unconsumed the ledger refuses (409), and rolls back, any change
  that would alter what holds that merge: a new dependency, a new item naming the pull request, a
  prerequisite cancelled, a pull request named on a prerequisite's stage or delivery, or a
  prerequisite moved into another repository. Make the change after the merge settles. When the
  provider does ask (a permission request for the armed command), the stored hold is checked once
  more, before automatic admission, a policy or a person could allow it, and a held merge is
  rejected there; the approval stays armed and the requester is parked on the prerequisite. A card
  for that command asked before the hold formed can't be allowed while it holds; it can still be
  rejected.
- **Claude's policy hook.** The hook never carries a command (raw tool input doesn't cross that
  boundary), so it can't tell the armed command from another shell command. While a session's armed
  merge is held, the hook denies every use of a tool that can run a command (Bash, PowerShell,
  Monitor) by that session and parks it on the prerequisite, and a policy-hook card for one can't be
  allowed; other tools are unaffected, and those tools pass again once the hold lifts. The denial
  stays session-wide even if the hook could see the command: denying only the armed command is a
  deny-list, and a rewritten or compound form of it would pass under a mode that asks nobody.
- **What can't be intercepted.** A provider running the armed command with neither a permission
  request nor a policy-hook evaluation reports it only afterwards, so the guard above is the only
  fence on that path. A person merging on the forge, and a raw `gh pr merge` that was never armed,
  are outside Wollipog's gate; agents are told never to run one.
- **Wake.** A refusal while the prerequisite is still to merge parks the requester on that pull
  request with #4071's watch, which the control plane keeps itself (`PREREQUISITE_MERGE_WATCH_RUNNER`):
  the requester's runner may not be able to read that repository. The watch appears in
  `parkedChildren` and `get_session` like any other, the child's turn may end without owing its
  Orchestrator a continuation, and the campaign's forge observation settles it: MERGED fires its wake
  (outcome `merged`), and closed without merging fires `closed`. A prerequisite cancelled or removed,
  or a dependency removed, so that no approved merge of the requester still waits on that pull
  request, ends the watch as lost with a reason. Each wake is one durable prompt that grants nothing.
- **Never attempted.** A prerequisite pull request closed without merging, or a prerequisite cancelled
  or removed, makes the merge dependency **failed**: the dependent is blocked
  (`dependency_blocked`), its merge is refused, and the Orchestrator reports it as blocked work. A
  replacement pull request named on the prerequisite's stage replaces the closed one and lifts the
  failure; that is accepted, since the replacement must itself be observed MERGED.
- **Verified but unmerged.** A delivered verification is the Orchestrator's check of a report, not a
  merge. While a dependent with merge dependencies has its own pull requests unmerged, a verified
  report doesn't make it delivered: it reads **waiting** with `dependency_unmerged` while a
  prerequisite has yet to merge, and **blocked** with `dependency_blocked` once one can never merge.
  Either way it stays unfinished, so campaign completion and its dependents wait for it; the
  completion loop keeps such an item unfinished rather than judging it from one repository's merges.
  Once its own merge happened it is delivered whatever its prerequisites do, as is an item with a
  recorded delivery (#4070), which is itself a merge. Its own merge is judged as closure proof judges
  delivery: the candidates are the pull requests it names and those a delivered attempt merged
  through a consumed `pr_merge` gate (at a head the gate approved); one closed without merging is set
  aside, every other must have merged, and at least one must have. Unlike the proof it needs no fresh
  read: a stored MERGED counts as it ages, and a later read that failed doesn't undo it. Holds still
  fail closed on a stale or unreadable prerequisite.
- **An armed merge held for good.** An armed `pr_merge` can't be withdrawn, since its command may
  already have run; one whose prerequisite can never merge keeps the session's command tools denied
  at Claude's policy hook. A new `pr_merge` request for the same pull request supersedes it, which
  restores them; the new request is decided like any other. The hold reason and the policy hook's
  denial both name that way out, through the `request_workflow_decision` tool, since the CLI form
  needs the denied shell.
- **Display.** Each item lists its merge dependencies (`mergeDependencies`) with their repository
  (null when unknown, shown as Unknown Repository), status (`merged`, `unmerged`, `failed`) and pull
  requests. A merge already observed stays merged as its observation ages, since a forge never
  un-merges a pull request; the gate itself always reads fresh. A dependent whose child is idle while
  a merge dependency is unmerged reads **waiting** with `dependency_unmerged` first. Pull-request
  states follow forge-fact visibility: a reader without access to the runner whose login supplied a
  fact sees its state as `unknown`, and the status as `unknown` unless it is decided without forge
  facts (a cancelled prerequisite). The item's derived state is the campaign's and is shown to every
  reader, as its reported stage is.
- **Reading.** The background pass also reads the pull requests of every unfinished dependent's
  prerequisites, so a delivered prerequisite keeps being read until it merges or closes, and every
  prerequisite pull request a held merge is parked on, whatever state its items are in (a merge of a
  finished item's pull request is held too); a pull request outside the campaign's repositories is
  never read, nor is one a closure's on-demand refresh would otherwise read through the root's login
  (the proof still names it, as `pull_request_outside_repository`). With no Location of the
  prerequisite's repository online, its facts read `unavailable` and the hold stays.

The Orchestrator states "not safe to land alone" by recording the dependency; items without one
merge independently, in any order.

### Campaign Completion (#4070)

`campaignTerminalStatus` in `db.ts` is the one place the end state is decided, once every child is
verified (and, under Stop and Archive, archived and cleaned up) and nothing is pending:

1. Original scoped work with eligible recovery keeps the campaign going; without eligible recovery
   it is **blocked**, as before. Items handed to `human` or `external` are left out of this check.
2. With no such handoff the campaign is **Verified Complete**, except that under Full Control any
   unfinished committed item an agent still owns (an unhanded follow-up, or one whose handoff was
   withdrawn or given to an agent) leaves it **blocked**. A Custom campaign reads its children alone,
   as before.
3. With one, it is **Complete with Handoffs** (`complete_with_handoffs`) only while every unfinished
   committed item is handed to `human` or `external`; any other unfinished committed item, handed to
   `orchestrator` or `child` or not handed at all, leaves it **blocked**.

Both terminal statuses stop continuations, end Campaign Elapsed, and read the campaign's recovery
records as resolved. A handed-off item that is assigned again, delivered, or joined by new unfinished
work reopens the campaign on the next read. The projection's `handoffs` lists the handed-off items
for the owner, and Campaign Status shows them under Handed Off. Dashboards older than v275 receive
`complete_with_handoffs` as `waiting_human`.

## Orchestrator Operations

All operations are available only to the Orchestrator role through MCP tools (`ORCHESTRATOR_TOOLS`
and `PARENT_CONTROL_TOOLS`), the `wollipog` CLI, and routes listed in `ORCHESTRATOR_API_ROUTES`. Each
resolves the root campaign. Each mutating operation that changes the ledger refreshes the root and
the caller's session and increments the ledger `revision` exactly once; a no-op repeat changes
nothing. Reads, including `get_campaign_work_items`, never increment the revision, so they cannot
invalidate another reader's cursor. Requests over the bounds in `CAMPAIGN_WORK_LEDGER_LIMITS` are
refused, not truncated.

| Operation | Effect |
| --- | --- |
| `record_campaign_plan {items[], planComplete}` | Idempotent upsert by `key`, at most 100 items per call. Supplied fields replace; omitted fields are unchanged. Dependencies are named by key, within the call or already recorded. It never changes commitment, attempts, or verification. |
| `update_campaign_work_item {workItemId, …}` | Title, issue, dispatch state, queue position, dependencies, commitment, stage, blocker, next action, `handoff` (v275), and `endAttempt {reason: abandoned \| failed}`. `null` clears. |
| `record_campaign_work_item_delivery {workItemId, pullRequests?, report?, note?}` | v275. Records delivery from checked evidence; see Recorded Delivery. |
| `assign_campaign_work_item {workItemId, childSessionId}` | Opens an attempt; closes earlier open attempts as described above. The child must be a descendant of the calling Orchestrator (the same scope `verify_campaign_child` uses) and visible to it. Cancelled or removed items cannot be assigned until recommitted. |
| `create_session {…, campaignWorkItemId}` | Protocol v220 (#3106). The Orchestrator names the child's work item when it creates the child. The item is checked before anything is written, and the child's attempt opens under the `assign_campaign_work_item` rules before the launch is sent, so the creation result already carries the open attempt in `campaignMembership`. If the attempt cannot be recorded (unknown item, an item in another campaign, a cancelled or removed item, or a caller that is not a campaign Orchestrator), no session is created, and the error names the reason. The session row, its campaign reservation and parent charges, and the attempt are written in one transaction, so a refused or failed recording leaves none of them behind. Pre-staged creation and creation with prompt images refuse the field. The runner's tool and CLI (`session create --work-item`) refuse it against a pre-v220 control plane, which would otherwise ignore it. Omitting it leaves the child unattributed until assigned, as before. |
| `verify_campaign_child {…, workItem?: {id, outcome}}` | Existing verification, plus a work-item verification for the child's open attempt on that item. Without `workItem`, no item becomes delivered. |
| `record_campaign_follow_up {…, originWorkItemIds?}` | Existing deduplicated recording, plus origin items. |
| `adjudicate_campaign_recommendation {recommendationId, disposition, reason, resultingWorkItemKey?, resultingIssue?, publicationRequired?}` | Records a disposition. `accepted` creates or links a `follow_up` work item. `duplicate` may link the existing item it duplicates. Re-adjudication replaces the previous disposition; it does not cancel a previously created item, which the Orchestrator does explicitly. |
| `get_campaign_work_items` | The Orchestrator's paginated read of its own campaign: summary, a page or one item's detail, and optionally recommendations. |

None of these operations admits a child, sends a prompt, publishes or closes an issue, merges,
deletes a branch, approves or consumes a workflow decision, or changes a policy, owner, budget,
guardrail, or issue scope. Tests assert that typed gates behave identically with and without
ledger records.

### Storage

The storage slice adds `campaign_work_ledgers` (revision and plan state), `campaign_work_items`,
`campaign_work_item_dependencies`, `campaign_work_attempts`, `campaign_work_verifications`,
`campaign_recommendation_origins`, and `campaign_recommendation_dispositions`
(`apps/control-plane/src/campaign-work-ledger-store.ts`). Partial unique indexes enforce one open
attempt per item and per session. Dependency cycles are refused at write time; the derivation still
treats a cycle or a missing dependency as blocking. The derived-state function lives in
`apps/control-plane/src/campaign-work-state.ts` for the Read API to reuse.

Orchestrator routes, all limited to the matching Orchestrator credential and listed in
`ORCHESTRATOR_API_ROUTES`:

- `POST /api/sessions/:id/orchestrator-campaign/plan`
- `GET /api/sessions/:id/orchestrator-campaign/work-items[?cursor&limit&origin&state&sort&includeRecommendations]`
- `GET /api/sessions/:id/orchestrator-campaign/work-items/:itemId`
- `POST /api/sessions/:id/orchestrator-campaign/work-items/:itemId` (update)
- `POST /api/sessions/:id/orchestrator-campaign/work-items/:itemId/assign`
- `POST /api/sessions/:id/orchestrator-campaign/recommendations/:recommendationId/adjudicate`

The `wollipog campaign plan|update-item|assign|adjudicate|work-items` commands call the same tools.
Recording a follow-up and recording a work-item verification are ledger writes and increment the
revision. Observed changes increment it too, as Observed Invalidation describes. The `cost` sort
orders by measured item cost, highest first; items with nothing measured yet follow in queue order.
That order moves without a ledger revision, both as usage arrives and as the reader's cost
visibility changes. A `cost`-sorted cursor is therefore also bound, by a keyed digest, to the exact
order its reader saw, and is refused with `409 revision_changed` once that order differs. The
`elapsed` sort also moves without a revision, because every open item keeps growing and overtakes
finished ones. An `elapsed`-sorted cursor therefore carries the time its first page was ordered at,
and every later page of it is ordered at that same time. Within one revision every item's elapsed
bounds are fixed, so the walk keeps the first page's order exactly: it neither skips nor repeats an
item, however long the reader takes. A fresh first page orders at the current time. An `elapsed`
cursor without that time (minted before it was bound) is refused with `409 revision_changed`, so
the client restarts.

## Read API

- **Summary** (`OrchestratorCampaignProjection.work`, `CampaignWorkSummary`): `revision`,
  `planState`, coverage, committed/delivered/original/follow-up/cancelled/removed counts,
  per-state counts, recommendation counts by disposition, outstanding verification, adjudication,
  publication, and cleanup obligations, campaign `elapsed`, and (slice 6) `cost`. It stays small
  enough to ride on existing session updates. Any ledger write re-sends the root session. Only the
  root's own view carries it: a nested Orchestrator's projection omits `work`, because a reader of
  the nested session may not be allowed the root; that session reads the summary as a member, through
  the root-authorized routes.
- **Plan state**: `not_recorded` until the first `record_campaign_plan`; `partial` while the latest
  plan call said `planComplete: false`; `recorded` after `planComplete: true`. Coverage separately
  counts campaign children that have no attempt on any item and flags campaigns whose history
  predates the ledger.
- **Membership** (`SessionView.campaignMembership`): for a campaign descendant, the root
  `campaignSessionId` and the current work item and attempt, or null. A nested Orchestrator is a
  member of the root campaign; the root itself carries no membership. The current item and attempt
  are the session's open attempt in the root's ledger.
- **Endpoints** (slice 5), where `:id` may be the root or any member:
  - `GET /api/sessions/:id/campaign/summary` returns a `CampaignWorkSummaryResponse`
    (`{campaignSessionId, summary}`).
  - `GET /api/sessions/:id/campaign/work-items?cursor&limit&origin&state&sort` returns a
    `CampaignWorkItemsPage`. The default filter is `unfinished`, the default sort is `queue`
    (queue position, then creation). The cursor is opaque and bound to the filter, sort, and
    revision, and, for the `cost` and `elapsed` sorts, to the order its first page saw (see the
    Orchestrator routes above). A cursor from another revision returns
    `409 {code: "revision_changed", revision}` and the client restarts from the first page.
    `repository` (#4120) lists only items whose derived `repository` is that one, compared
    case-insensitively; the cursor is bound to it too. Every page also carries `repositories`: each
    repository's item counts by state over all its items, whatever the filters, in the order its
    first item was recorded, with an unknown repository last. Campaign Status groups the loaded rows
    under one header per repository and offers a **Repository** filter only when there are two or
    more; a single-repository campaign's list, and any list from an older control plane, stays
    ungrouped. A row shows **Depends On** `owner/repo: Title` for each merge dependency, and a held
    item shows **Waiting for Prerequisite Merge** with the pull request it waits on.
  - `GET /api/sessions/:id/campaign/work-items/:itemId` returns a `CampaignWorkItemDetailResponse`.
  - `GET /api/sessions/:id/campaign/recommendations?cursor&limit&disposition` returns a
    `CampaignRecommendationsPage`: recommendations awaiting adjudication or publication, and
    accepted, rejected, deferred, and duplicate proposals. The default filter is `all`, ordered
    awaiting adjudication first, then newest first. Cursor and `revision_changed` rules match the
    work-item list.

### Summary Cost

The summary is built inside the root's campaign projection, so it is recomputed on every upsert of
the root. It is therefore cached per campaign under a key made of
the ledger revision and the observed status of every open attempt's session, which together
determine everything the ledger part of the summary derives. Checking the key costs one query plus
one observation per open attempt (bounded by the live-child limit); only a changed key reads the
whole ledger. Coverage and completion are read fresh in a few indexed queries. A campaign with no
ledger row (every campaign from before the ledger, until its first write) has no items or attempts,
so its summary costs one lookup and one follow-up count: all children are untracked, their history
predates the ledger, and earlier follow-ups count as awaiting adjudication or duplicate. Nothing is cached
inside a transaction, because a rolled-back write could otherwise leave a cached summary under a
revision number a later write reuses.

### Observed Invalidation

A work item's state reads the observed status of its open attempt's session, so a child going idle,
failing, being held, archived, or raising a request moves an item without any ledger write. Readers
bind cursors and reloads to the revision, so such a change must produce a new revision. The chosen
mechanism (`apps/control-plane/src/campaign-work-observation.ts`):

- Every session upsert the hub broadcasts is checked with one indexed lookup for an open attempt.
  Sessions without one cost nothing more.
- For an attempt session, the observation (status, archived, held, pending request count) is
  compared with what this process last observed for that attempt. An unchanged observation does
  nothing. An attempt not yet observed by this process counts as changed once, since it may have
  changed after assignment or across a restart.
- Changes are coalesced per campaign for one second: a burst of child status changes costs one
  revision increment and one refresh of the root, the only view that carries the summary.
  Re-sending it does not feed back into another increment.
- Deleting an attempt's session (open or closed) increments the revision in the database itself (a
  trigger on the foreign key's `SET NULL`), whichever deletion path ran, and queues the campaign in
  `campaign_work_deleted_attempt_sessions`. Every session removal the hub broadcasts drains that
  queue, so the root is refreshed even when this process never observed the attempt and the
  deleted session's ancestry is gone.
- A ledger write, or a delivered verification, that opens, closes, or replaces a session's open
  attempt also re-sends that session, whose `campaignMembership` names it.
- Startup settlement stops every mid-flight session without the hub seeing it, so right after it
  every campaign with an open attempt gets one new revision; no cursor from before a restart stays
  valid.
- A campaign that has never recorded ledger state has no revision to move and no cursor to
  invalidate.
- A stored forge fact (slice 8) whose value or availability changes schedules the same coalesced
  revision and root refresh. A read that only renews the observation time moves nothing.
- Usage attributed to a campaign (see Usage Attribution) schedules the same coalesced root refresh
  **without** a revision increment. Cost is not part of the revision: the summary reads it fresh
  outside the cached ledger part, and the `cost` sort binds its own cursors. Moving the revision
  would restart every reader's paging each window for as long as any child streams tokens. The
  attribution observer runs inside the usage transaction and only schedules, so a rolled-back delta
  costs at most one needless refresh and a failing observer never fails the usage write. A token
  stream therefore costs at most one root refresh per campaign per window. The re-sent root carries
  the new summary cost under the root audience's masking. When a re-sent root carries a changed
  summary cost at the same revision, the panel (`useCampaignStatus`) re-reads the open item's details
  and, quietly, the shown rows through the same routes, so each reader still sees only the cost its
  own access allows. The quiet row re-read neither shows a reload nor blocks Show More. While a
  reload or a page is in flight it waits, and it runs once the list settles, since a page only
  appends. Neither cost re-read cancels one already in flight: changes that arrive meanwhile are
  gathered into one more read when it lands. A quiet row walk refused partway with
  `revision_changed` restarts a bounded number of times, since in the `cost` sort usage itself can
  reorder rows between pages. A failure with changes gathered behind it is tried once more, and a
  panel that closes starts no gathered read. Detail outcomes, including a missing item or an
  error, apply in the order their reads were issued. The first change re-reads at once, and later
  changes within the window are gathered into one re-read when it closes, so a token stream costs
  each panel at most one re-read per second. A new revision reloads everything anyway.

The revision therefore counts ledger writes and observed changes; reads still never move it. The
alternative of leaving observations out of the revision was rejected because a list stitched across
an observed change could show one item in two states.

### Observed Facts in Details

Details observe the **latest** attempt's session, open or closed, so a delivered item still shows
that its child was archived and whether its worktrees were retired. The derived state still reads
only the open attempt.

- **Freshness**: a fact is `fresh` (observed now) while the session's runner is connected, and
  `stale` with the session row's last update time otherwise. A deleted session is
  `unavailable{session_deleted}` for both facts.
- **Session**: status, archived, held (the existing holds), and pending requests (typed workflow
  decisions plus provider requests).
- **Cleanup**: each worktree the session holds, in the existing campaign cleanup vocabulary
  (`pending` with the existing reason, or a recorded `deferred` or `refused`), plus `retired` for a
  worktree the cleanup records name but the session no longer holds. A live session's worktrees read
  `pending` with "the session archive is still pending".
- **Forge facts** (slice 8): `observed.pullRequests`, one fact per pull request the item's reported
  stage names, in that order, or an empty list when it names none. See Forge Status.
- Time and cost fields stay omitted until slice 6.

## Authorization and Cost Visibility

- A human principal needs `canAccessSession(root)` to read the summary, list, or details. A human
  who cannot access `:id` itself receives `404`; one who can access a member but not its root
  receives `403`. A session outside every campaign receives `404`.
- An Orchestrator agent may read and write only its own resolved campaign: the browser routes are
  in `ORCHESTRATOR_API_ROUTES` and refuse with `403` unless the credential's session resolves to the
  same root as `:id`. A nested Orchestrator's campaign is the root. Children and other agents have
  no ledger access (the routes are not in the general agent allowlist).
- The summary on the root's own view follows the same rule wherever that view is served: session
  reads, lists, and live upserts (through `withSessionCommandPermissions`, whose shared-payload key
  includes whether the summary is present), and every other agent-bound API body, such as the view a
  session command returns, through the same response hook that narrows held children. An agent sees
  `work` only when its credential is an Orchestrator resolving to that campaign; every other agent,
  including an ordinary session that is the root's parent, receives the projection without it.
- Cost follows the existing session-cost rule, which is session access. A per-attempt cost is shown
  only when the principal can access that attempt's session (or the session was deleted and the
  principal can access the root). A campaign bucket is `unavailable{not_authorized}` when the
  principal cannot access every session contributing to it.
- **Forge facts** (slice 8) need more than campaign access. Each is read through the forge login of
  one runner: the root campaign's for the launch repository, a Location's for another campaign
  repository (#4119). A human also needs access to the runner whose login supplied the fact
  (`canAccessRunner`), or, before any value is stored, to the runner that would read it; a shared
  campaign never extends a personal runner owner's forge visibility.
  Everyone else receives each fact as `unavailable{not_authorized}`, with no last value, while the
  pull-request references and the reported stage stay visible to every campaign reader. An agent
  reads them only as the campaign's own Orchestrator (the credential rule above). The on-demand
  refresh route follows the same rule and refuses with `403` before any forge read, so a reader who
  may not see the facts cannot cause one. Forge facts are never part of a session view or the
  summary, so no shared hub payload, cached summary, or command response carries them.
- The browser routes apply this rule to whatever cost the ledger carries
  (`apps/control-plane/src/campaign-status-routes.ts`). Until slice 6 fills cost in there is none to
  hide. The summary that rides on the root's session view is broadcast to everyone who can access
  the root, so when slice 6 adds `cost` there it must either keep that cost to buckets every reader
  of the root may see or move it to the summary route; and the `cost` sort must not order by a cost
  the reader cannot see.

## Retention

- Ledger rows are keyed by the root campaign with `ON DELETE CASCADE`: deleting the root deletes
  its ledger, as the existing explicit-deletion behaviour does.
- Child-session references (attempt session, verification child, recording or verifying
  Orchestrator, recommendation origin) are `ON DELETE SET NULL` and keep the snapshots described
  above, so archiving or deleting a child preserves item history, verification, and accounting.
- The existing follow-up rows' cascade on origin-session delete changes to `SET NULL` (table
  rebuild) so a recommendation outlives the child that made it.
- Event pruning does not touch the ledger: attempts store history boundaries, not events, and usage
  attribution (slice 6) is persisted as usage arrives.
- Usage attribution rows are cumulative per attempt and per contributing session, with no time
  buckets, so the hourly and daily retention policy does not apply to them. Like session totals,
  they are kept for the ledger's lifetime: they cascade with the root campaign (and an attempt or
  item row, which cascade only with the root) and set the contributing session to null when it is
  deleted.

## Time Metrics

| Metric | Definition |
| --- | --- |
| Campaign Elapsed | Root creation to verified campaign completion, or now while unfinished. Never a sum of item durations: two concurrent ten-minute items take about ten minutes. |
| Item Elapsed | First attempt start to the delivered verification, or now while unfinished, including intervening waits. Planned items without an attempt show their recorded age instead. |
| Queue Time | Recorded intervals in which the item was `queued`. |
| Waiting Time | Recorded intervals in which the item was `waiting` or `blocked`. A verified item held on a merge dependency (#4120) counts from its verification until the hold ends, which is the first of its own merge and its last prerequisite's merge. Merge times are the forge's, see below. |
| Active Time | Recorded intervals within an attempt while its session was running. |

Queue, Waiting, and Active Time come from durable intervals recorded by slice 6, kept independent
of the event cache (`apps/control-plane/src/campaign-work-accounting.ts`):

- **Work-item intervals** (`campaign_work_item_transitions`): a trigger records every change of an
  item's dispatch state, commitment, and recorded blocker, stamped with the mutation time. Attempts
  already record when they open and close, and verifications when they deliver, so the waits from
  `planned` to `queued` to the first attempt are measurable even though no session exists yet.
- **Session status intervals** (`campaign_attempt_status_transitions`): keyed by attempt, so they
  outlive the session. A trigger records the session's status and archive state when the attempt
  opens and at every change while it stays open; deleting the session records a null status.

Reads replay these intervals through the derived-state function (`campaign-work-times.ts`), so each
metric counts exactly the spans in which the item's primary state was `queued`, `waiting` or
`blocked`, and `running`. Two simplifications: holds and pending decisions that do not change the
session's status are not recorded, which only matters for telling `waiting` from `blocked` and
Waiting Time counts both; and dependencies use their current edges for the whole replay. A
dependency without recorded history at an instant counts as unfinished, never as blocking.

A hold's end comes from `mergedAt` on the stored forge fact, the time GitHub or GitLab reports. It is
not a recorded interval and no gate or state reads it. An ended hold adds Waiting Time to the held
item only: it replays as waiting even over a failed prerequisite, so an unassigned dependent keeps
its Queue Time. The time is unknown when a pull request's fact came
from a runner that doesn't report it, or was stored before runners did (the background pass doesn't
read a merged pull request again). A merge that happened with an unknown time leaves the item
delivered from its verification, so that hold counts nothing: Waiting Time can undercount there, and
never counts a hold past its end. An item with a recorded delivery (#4070) counts no hold either,
since the replay doesn't read recorded deliveries. A pull request closed without merging is set
aside, so when it closes after the item's last merge, the hold is measured as ending at that merge.

Recording begins once per database (`campaign_work_accounting_meta.started_at`). At that moment
every existing item and open attempt receives one interval stamped with the start time. Time before
recording is `unavailable{history_unavailable}` when the item has no recorded unfinished span, or
`partial{history_unavailable}` when it has some, never zero. Active Time of an item that has never
had an attempt is `unavailable{not_started}`.

The three durations do not partition Item Elapsed and need not fit inside it. Item Elapsed starts at
the first attempt, while Queue and Waiting Time count from the item's creation: an item blocked or
queued before it was first assigned can show more Waiting or Queue Time than Item Elapsed. The
durations are also measured on the server up to `times.asOf`, while a reader computes an open Item
Elapsed against its own clock, so the two can differ by the age of the response.

**Campaign Elapsed** ends at the time the campaign projection first observed a terminal status,
`verified_complete` or `complete_with_handoffs` (`campaign_work_completion`). Completion is derived on read rather than written by any operation,
so the projection records the observation, and an observation of an unfinished campaign deletes it:
a reopened campaign runs again until it next completes. A campaign created before recording began
whose first observation is already complete finished before anything could see it, so it uses its
latest child or work-item verification time instead; every later completion is stamped when it is
observed.

## Usage Attribution (Slice 6)

Attribution is written in the same transaction as `recordUsageDeltaInTransaction`, so each usage
record is counted exactly once and survives replay, epoch replacement, and event pruning: a replayed
or replaced record is refused by the usage watermark before any delta, and so before attribution.
A delta goes to:

1. the session's open attempt at the moment the delta is recorded;
2. otherwise **coordination**, when the session is the root or a nested Orchestrator (a session
   whose own campaign resolves, as `resolvedCampaignSessionId` does);
3. otherwise **unattributed**, when the nearest Orchestrator ancestor resolves to a campaign.

A session outside every campaign, or under an ancestry the projection refuses, contributes nothing.
Snapshot residuals go to the attempt open at observation time, because the residual is recorded
then. Provider-subagent usage stays excluded, as session totals already exclude it: it never
becomes a ledger delta. Usage a runner marks `independentUsage` (a Codex child thread that bills on
its own, #2455) does reach the session ledger, so it is attributed like any other delta. Rows (`campaign_usage_attribution`) hold integer micro-USD and record counts
per attempt and per contributing session, so `total = workItems + coordination + unattributed`
equals the members' usage ledger deltas since attribution began, exactly.

Cost provenance keeps `providerReported`, `modelPriced`, `unpriced`, and `unpricedRecords`; the
weakest provenance among the summed records wins. `records` counts the summed usage records: a
bucket with `records: 0` is a known zero, not missing data, and its `source` carries no provenance.
Labels distinguish provider-reported amounts, estimated API cost, partially priced usage, a known
zero, and unavailable data. A bucket with unpriced records is `partial{unpriced_usage}`.

`attributedSince` is the later of the root's creation and the start of recording. A campaign
created before recording began has unsplit usage, so all four buckets are
`partial{history_unavailable}`; an attempt that started before recording is a partial attempt cost,
and so is its item's. An item with no attempt has cost `unavailable{not_started}`.

Every ledger read takes the reader's session-cost visibility, so a bucket, item, or attempt with a
contributing session the reader may not see is `unavailable{not_authorized}`, and the `cost` sort
ranks it as unmeasured rather than by its hidden amount. A deleted contributor's share stays visible
to whoever can read the root. The Campaign Status routes pass the requesting principal's access; the
Orchestrator's own read passes its credential's. The summary embedded in the root's view travels to
everyone who can read the root, so there a contributor counts as visible only when the root's whole
audience is contained in that contributor's (`scopeAudienceContainedWithMembership`). Every
agent-bound API response passes one hook that recomputes cost under the agent's own access, since a
delegated credential may read less than the root's human audience. That covers a session view and
a bare projection alike, such as the ones `get_campaign` and `verify_campaign_child` return. An
agent with no campaign of its own, or a hook without the cost check, receives no cost bucket.

Budgets show their actual scope: `OrchestratorCampaignProjection.limits.costBudgetUsd` is the
Orchestrator session's own budget, and the panel and the `get_campaign` tool say so. There is no
campaign-wide budget for Custom campaigns. A human-minted Full Control `budgetAuthority` adds a separate
root-wide admission allowance, described in [campaign limits](campaign-limits.md). Forecasts and ETA are out of scope.

## Forge Status (Slice 8)

Server-observed review, check, and merge-queue facts for the pull requests a campaign's work items
name. The implementation is `apps/control-plane/src/campaign-forge-observations.ts` (storage,
derivation, refresh) and `apps/runner/src/campaign-forge-status.ts` (the read).

- **Supported forges:** GitHub (github.com) and, since #3600, GitLab. Any other repository is
  `unavailable{forge_unsupported}` and is never put in a query. See GitLab Merge Requests below.
- **Credentials:** the control plane stores no forge credential and never sees a token. It asks the
  runner hosting the **root campaign session** to read, and that runner runs `gh api graphql
  --hostname github.com` in the root Orchestrator's own repository context: its agent context,
  repository path, and the runner-local environment its agent is launched with (the agent's
  configured environment, which is never persisted), as the Orchestrator itself would run `gh`. The
  credential is therefore wherever that `gh` keeps its login (`gh auth status`; `GH_TOKEN`,
  `GITHUB_TOKEN`, `GH_CONFIG_DIR`, or `HOME` in that environment, or `gh`'s own configuration). A
  root whose repository is not runner-local is `forge_unsupported`.
- **Another campaign repository (#4119):** its pull requests are read by the runner of one of its
  Locations, with that runner's own login, in that Location's path, and never with the root's. A
  read names one repository's pull requests and a runner refuses any other's. With no such runner
  online, or only one below v326, nothing is read and the fact says why. A stored value names the
  one runner whose login supplied it, and another runner's failure removes it rather than keeping it
  as a last value. A person needs access to that runner to see the fact, and to the runner that
  would read next to cause a read. The background pass runs while the root's runner is online;
  on-demand reads don't need it.
- **What is read:** only the pull requests named by work items' reported stages
  (`stage.pullRequests`), never a search. For each: state, draft, head SHA, base branch, review
  decision, the check rollup of every check on the head (from GitHub's own rollup state, with
  counts), the rollup of only the checks the base branch requires for that pull request, the
  merge-queue entry (state and position), and the merge commit. One GraphQL call reads a batch of up
  to `refsPerRequest` (16). Only these status fields cross from the runner; a failure crosses as a
  fixed reason, never as `gh` output.
- **Fail closed:** a check counts as passing only on GitHub's known-good results. No required check
  reported is `none` (GitHub's ambiguous "no required checks reported"), never passing. A required
  check that has not reported yet has no entry at all, and branch rulesets are not readable through
  this query, so the required checks seen read `passing` only when GitHub's own `mergeStateStatus`
  is `CLEAN`, `HAS_HOOKS`, or `UNSTABLE` (nothing required is missing); otherwise, including while
  GitHub still computes it, they read `unknown`. A seen failure or pending check is reported as
  such. When more checks exist than one read covers (100) and none of those seen failed, the
  required rollup is `unknown` too.
- **Latest run per check (#4263):** a head can carry several runs of one check, such as a cancelled
  run from a closed pull request and the replacement pull request's passing run. Only each check's
  most recent run counts, by check run id (creation order) and otherwise by start or creation time;
  runs that cannot be ordered keep the worse result. Check runs and status contexts are
  de-duplicated separately, and a check run's workflow keeps same-named jobs of two workflows
  apart. GitHub's own rollup state counts superseded runs too, so when every context was read, a
  `FAILURE` or `ERROR` state that superseded failures explain is set aside, but only when each is
  a status context or a check run whose workflow is known (another app's run, or a login that
  cannot read workflow runs, leaves it unknown). Past a truncated read it still reads `failing`.
  The session Git panel's checks summary de-duplicates the same way.
- **Refresh:** on demand, `POST /api/sessions/:id/campaign/work-items/:itemId/forge-refresh`, which
  the panel sends when an item's details open and every 60 seconds while they stay open; it waits
  at most 20 seconds and returns the item's facts (`CampaignForgeRefreshResponse`). The panel does
  not apply that answer: it reloads the details, because a reply can arrive after newer details
  even at the same revision (the revision bump is coalesced after the store write). In the
  background, every `backgroundTickMs` (1 minute) the control plane reads the pull requests of
  **unfinished** items whose last read, successful or not (a timed-out or rejected read included),
  finished more than `backgroundIntervalMs` (5 minutes) ago,
  oldest first, at most `backgroundRefsPerTick` (32) per pass, skipping a pull request last seen
  merged or closed (on-demand reads still refresh it) and campaigns whose root is archived. A
  merged pull request whose branch cleanup is still owed (#4067) is not skipped. That includes one
  read before its runner reported head branches, until that runner, now v284, reads it once (#4145).
- **Bounds:** one pull request is read at most once per `minIntervalMs` (30 seconds, counted from
  when the previous read finished) whoever asks;
  a read already in flight is shared; at most `concurrentRequests` (2) runner requests run at once,
  a bounded queue sits behind them, and past it new reads are dropped (their facts keep aging).
  Reads run off the session-update path: a slow or hung `gh` (30-second runner timeout,
  `requestTimeoutMs` 45 seconds) never delays a session update.
- **Freshness:** each pull request stores its last successful value with its observation time and,
  separately, the latest failure. A fact is `fresh` until it is `staleAfterMs` (10 minutes) old,
  then `stale` with that value and time. The browser applies the same age, so a page that has not
  refetched never shows an old answer as current, and every stale value reads "Last Seen …".
- **Unavailable:** the latest read failed, or nothing can be read. A stored last value travels only
  as `lastValue`/`lastObservedAt` for history; the panel shows its time, never its values.

| Reason | Meaning |
| --- | --- |
| `not_observed` | The runner is reachable but this pull request has not been read yet. |
| `runner_disconnected` | Nothing was ever read and the runner that reads this repository is disconnected: the root's for the launch repository, or every Location's for another. |
| `runner_unsupported` | That runner predates `campaignForgeStatus` (protocol v198), or for a Location `locationForgeObservation` (v326), and is never asked. |
| `forge_cli_missing` | The runner has no `gh` executable. |
| `forge_unauthenticated` | `gh` is not signed in to github.com, or GitHub refused its credentials. |
| `forge_unreachable` | GitHub could not be reached (offline, DNS, proxy, or timeout). |
| `forge_unsupported` | Not a GitHub repository, or the reading checkout is not runner-local. |
| `forge_not_found` | The repository or pull request does not exist, or the runner's `gh` login cannot see it. |
| `forge_rate_limited` | GitHub's API rate limit for that login is exhausted. |
| `forge_error` | Any other failure, or an answer that does not validate. |
| `not_authorized` | The reader may read the campaign but not the observing runner (see Authorization). |

A read that never completes (the runner disconnected or timed out mid-request) changes nothing: the
facts keep their last state and age into `stale`. Unavailable and stale data never imply passing,
approved, or merged, and no observed fact changes the primary state: an observed merged pull request
does not make an item delivered.

**Retention:** observations are keyed by the root campaign with `ON DELETE CASCADE` and hold status
data only.

### GitLab Merge Requests (#3600)

A host-qualified GitLab ref (`<gitlab-host>/group[/subgroup…]/project`, see Work Item) is read
through the same runner, in the same context and environment, with its `glab` login. The control
plane marks each observe request `gitlab: true`; an older control plane omits it and would reject a
GitLab answer, so the runner then keeps GitLab refs `forge_unsupported`, as an older runner does.

- **Hosts:** gitlab.com, or a host global `glab` configuration names (`glab config get api_protocol
  --host <host> --global`, the forge summary's own non-secret check). Any other host is
  `forge_unsupported` and never contacted. Every API call names `--hostname`; a bare project path is
  never given to `glab`.
- **What is read, in GitLab's terms** (`CampaignForgeGitLabMergeRequestObservation`): state (`locked`
  reads `open`), draft, head SHA, target branch, approvals (whether the project's rules are
  satisfied, how many approved, how many more are needed), the head pipeline (its id and status,
  which is the merged-results pipeline where the project runs them), the merge-train car (status and
  1-based position for an open merge request; null when it is not on a train or the project has no
  trains), and the merge or squash commit. GitHub's review decision, required checks, and merge queue
  are not imitated.
- **Address:** a merged merge request also reports `webUrl`, its address as GitLab states it. Merge
  settlement claims that address, so one merge settles one `pr_merge` decision however the host was
  written (#1450). An older runner omits it; settlement then uses the written name, and refuses a
  redundantly written port such as `:443` until the runner is updated.
- **Calls and bounds:** per merge request, its detail and approvals, then for an open one its train
  car and, when on a train, the train's order (100 cars). At most four merge requests are read at
  once, each `glab` call has a 15-second timeout, and a host's first call runs alone: when it fails
  as a whole (not signed in, unreachable, rate limited, or no `glab`), that host's other merge
  requests take the same reason without another call. All GitLab reads of one runner request stop
  after 35 seconds, inside the control plane's 45-second `requestTimeoutMs`; a merge request not
  finished by then is `forge_unreachable`, and every other result still arrives.
- **Approvals:** `left` is GitLab's remaining rule count (an Enterprise Edition field). Without it,
  an unapproved merge request reads "Not Approved", never "Approval Required", because Community
  Edition's `approved` only says whether anyone approved.
- **Fail closed:** only a `success` pipeline reads as passed. Skipped, manual, canceled, running,
  pending, and unknown statuses never do, and no pipeline at all is not passing.
- **Isolation:** GitHub and GitLab refs in one request are read side by side, and a GitHub batch
  failure then fails only the GitHub refs, so neither forge makes the other's refs unavailable.
- **Recovery:** a fresh failed pipeline on an open merge request raises the same `repair_checks`
  observation as failing GitHub checks. GitLab has no "changes requested" decision, so nothing maps to
  `rereview`.
- **Reasons** keep the table above, read for GitLab: `forge_cli_missing` is no `glab`,
  `forge_unauthenticated` is `glab` not signed in to that host, `forge_unsupported` is a host `glab`
  is not configured for (or a runner or control plane that predates GitLab status), and
  `forge_not_found` is a merge request the login cannot see.

## Compatibility

- Control planes before v196 omit `OrchestratorCampaignProjection.work` and
  `SessionView.campaignMembership`. Clients present that absence as an availability explanation,
  never as an empty or unrecorded plan. A control plane with the Read API always sends `work` on a
  root campaign Orchestrator's own view, with `planState: "not_recorded"` when nothing was recorded,
  and `campaignMembership` on every descendant, nested Orchestrators included.
- The browser needs no separate UI protocol constant: the presence of `work` is the capability
  signal, and the control plane accepts every browser version.
- Optional fields owned by later slices (`cost`, `times`, `attemptCosts`, `observed.pullRequests`)
  mean "not collected here" when omitted.
- Protocol v198 adds `campaign_forge_observe` / `campaign_forge_observe_result` behind the
  `campaignForgeStatus` capability. The control plane never sends it to an older runner; that
  campaign's facts read `unavailable{runner_unsupported}`. An older control plane omits
  `observed.pullRequests`, which the panel shows as "This server does not observe it", and has no
  refresh route.

## Deviations From the Posted Plan

The [campaign plan](https://github.com/picoduck/wollipog/issues/2417#issuecomment-5961353699) is the
starting contract. This document refines it as follows:

1. **`dispatchState`** (`planned` | `queued`) is an explicit recorded field. The plan derived both
   states from "the Orchestrator's record" without naming the field.
2. **Queued versus blocked dependencies.** The plan listed unmet dependencies both under `queued`
   and under `blocked`. Here an unfinished dependency leaves the item `queued` (or `planned`), and
   only a `blocked`, `cancelled`, `removed`, or cyclic dependency makes it `blocked`.
3. **`endAttempt`** on `update_campaign_work_item` lets the Orchestrator close an attempt as
   `abandoned` or `failed`; the plan named those end reasons but no operation produced them.
   Cancelling or removing an item closes its open attempt as `abandoned`.
4. **`superseded`** means the item moved to another session; **`reassigned`** means the session
   moved to another item.
5. **Delivered requires the latest attempt's verification**, so reassigning a delivered item
   reopens it visibly instead of leaving it delivered.
6. **Plan dependencies use keys** (`dependsOnKeys`), because ids do not exist before the first
   upsert; `update_campaign_work_item.dependsOn` uses ids.
7. **Recommendation publication** defaults to `awaiting_publication` for accepted work until an
   issue is recorded, unless the adjudication says `publicationRequired: false`.
8. **Metrics carry availability** (`CampaignMetric`: `known`, `partial`, `unavailable`) per bucket,
   rather than one `coverage` field for the whole cost summary.
9. **`publication` obligations** are counted in the summary alongside verification, adjudication,
   and cleanup.
10. **No UI protocol constant**: see Compatibility. Reads never increment the revision.
11. **Capability ordering.** v196 is assigned with the contract, before the operations land. A
    control plane built between the contract and the storage slice advertises v196 without the
    operations, so the runner's ledger tools receive `404` from it. If a release ships in that
    state, the storage slice bumps the version again and moves the capability to it.
12. **Additions requested at contract review**: an item-level `observed.cleanup` fact, a browser
    `campaign/recommendations` page, and per-item work-item intervals as the Queue Time source.
13. **Assignment scope** is the calling Orchestrator's own descendants, matching verification,
    rather than any descendant of the root campaign.
14. **A server-deduplicated recommendation** can only be adjudicated as `duplicate`; the canonical
    recommendation it duplicates carries the decision.
15. **Accepted linkage** may name only a `follow_up` item, and never one that already tracks a
    different issue; an original-scope match is adjudicated as `duplicate`.
16. **Repeated verification** of the same child, report, and outcome on an item's latest attempt
    returns the existing record without a write, so a retried `verify_campaign_child` is a no-op.
17. **Stale cursors** return `409 {error, code: "revision_changed", revision}` on the Orchestrator
    route as well, through the shared refusal body.
18. **Observed changes move the revision** (slice 5), coalesced per campaign; see Observed
    Invalidation. The posted plan said only that ledger writes bump it.
19. **Details observe the latest attempt**, not only an open one, so delivered items keep showing
    their child's archive and cleanup state.
20. **The summary route** returns `{campaignSessionId, summary}` (`CampaignWorkSummaryResponse`), so
    a member's reader learns the root it resolved to.
21. **No new protocol version for slice 5.** The browser detects the Read API by the presence of
    `work` on the projection, and no runner consumes these routes.
22. **Only the root's view carries `work`.** The posted plan put the summary on the projection
    every campaign view embeds; a nested Orchestrator's reader may not be allowed the root, so its
    view omits the summary and reaches it through membership.
23. **Forge facts follow the stage's pull requests** (slice 8). The plan said "PR refs recorded with
    reported stages and work-item links"; the ledger records pull requests only on the reported
    stage, so those are the ones observed.
24. **Forge visibility needs runner access** (slice 8, an implementation decision at claim time):
    campaign access plus access to the runner whose `gh` reads the facts; see Authorization.
25. **Check rollups are objects** (slice 8): `checks` and `requiredChecks` carry a state (`passing`,
    `failing`, `pending`, `none`, `unknown`) and counts, replacing the contract's single `checks`
    string, and the merge-queue state is GitHub's own vocabulary.
26. **More unavailable reasons** (slice 8): `not_authorized`, `not_observed`, `runner_disconnected`,
    `runner_unsupported`, `forge_cli_missing`, `forge_not_found`, and `forge_rate_limited` join the
    contract's forge reasons.
27. **Time and cost (slice 6).** `CampaignCostValue.records` is added so a known zero is
    distinguishable from missing data. Attribution rows are cumulative rather than time-bucketed and
    are retained with the ledger, not by the usage retention policy. Holds and pending decisions are
    not part of the recorded intervals. Campaign completion time is the projection's first
    observation of `verified_complete`.
28. **Elapsed cursors carry their evaluation time.** The contract bound cursors to the revision
    only. An `elapsed` order moves with the clock, so its cursor also binds the time its first page
    was ordered at, instead of being refused whenever the clock moves. The cursor stays opaque, and
    no protocol version changes.
29. **Usage refreshes the root without a revision.** Member usage re-sends the root, coalesced per
    campaign with the observed changes, so the embedded summary and the panel follow cost within one
    window. The panel then re-reads the open details and the shown rows at the same revision (slice
    10b), so they match the summary. No ledger write and no protocol change are involved.
