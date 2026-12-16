# Wollipog Assistant Threads

A thread is an owner's conversation with the built-in Wollipog Assistant (#4662). Each thread is
backed by one Claude Code or Codex session in the `assistant` role. The thread's transcript and
composer are that session's own routes and events; the thread record adds the lifecycle, the
harness choice and, later, its thread-scoped Assistant connection.

## Owner API

Every route requires an authenticated organization owner and only ever reads or changes that
owner's own threads; another owner gets 404. Responses never carry a credential value or hash.

| Route | Result |
| --- | --- |
| `GET /api/assistant-threads` | `{ threads }`, newest activity first. Archived threads appear only with `?includeArchived=true`. |
| `GET /api/assistant-threads/defaults` | The saved launch defaults and the harness and account choices currently available. |
| `PUT /api/assistant-threads/defaults/launch` | Saves `{ harness, providerAccount }` for new threads. A null account uses Machine Policy. |
| `POST /api/assistant-threads` | Body `{ harness?, title?, runnerId?, workspaceId?, providerAccountRef? }`, result `{ thread }`. |
| `GET /api/assistant-threads/:threadId` | `{ thread }` |
| `GET /api/assistant-threads/:threadId/harness` | Eligible target harness and account choices on the thread's current Machine. |
| `POST /api/assistant-threads/:threadId/harness` | Body `{ expectedSessionId, harness, providerAccountRef }`, result `{ thread }`. Confirms a fresh conversation on the selected provider and account. |
| `PATCH /api/assistant-threads/:threadId` | Body `{ title }`, result `{ thread }`. |
| `PUT /api/assistant-threads/:threadId/delegation` | Body `{ revision, grant }`, result `{ thread }`. Use the current `decisionDelegation.revision` and set `grant` to null to revoke. |
| `GET /api/assistant-decision-history` | The owner's delegated decisions. Accepts `threadId`, `campaignId` and the previous page's `nextBefore` as `before`. |
| `POST /api/assistant-threads/:threadId/archive` | `{ thread }`. Archives the backing session through the ordinary session archive. |
| `POST /api/assistant-threads/:threadId/confirmations/:confirmationId/approve` | `{ confirmation, thread }`. Approve Once: runs the bound command, then answers with how it ended. See Owner Confirmations. |
| `POST /api/assistant-threads/:threadId/confirmations/:confirmationId/deny` | `{ confirmation, thread }`. Refuses the bound command. |

`harness` uses the owner's Assistant default. On upgrade, it starts with the former effective
choice. New owners start with Claude Code. A saved provider account is tied to its Machine and
harness. An explicit null account uses Machine Policy. Without a saved account or selected Machine,
Wollipog chooses the first online Machine the owner can use that supports the role, has the harness
installed natively and has a Location. Without `workspaceId`, it uses that Machine's first Location.
A Machine whose runner predates protocol v383, or one without the harness, is refused with HTTP 409
and guidance.
If the saved account's Machine is unavailable, choose an account on another Machine or explicitly
use Machine Policy for that thread.

Without a `title`, the thread shows "New Thread" until its session is named by the first message.

`status` is `needs_you` while the backing session waits for its owner or one of the thread's owner
confirmations is pending (listed in `confirmations`), `working` while it is
queued, starting or running, `done` when it is idle or finished, and `archived` once the thread is
archived or its session is archived or deleted outside it.

Each change is published to the owner's dashboards as the `assistant_thread_upsert` web event
(`{ type, userId, thread }`), including every published change of the backing session.

### Changing Harnesses

**Change Harness** in Thread Settings requires a compatible control plane, runner protocol v402,
and an eligible native harness and account on the thread's Machine. The owner reviews the target
provider and account before confirming. The thread keeps its links, grant scope, usage and limits.
Each **Earlier Conversation** opens its original transcript from the thread. Future prompts start
a fresh provider conversation with no transfer of prior messages or credentials.

Migration requires an idle conversation and fences prompts and Assistant commands during staging.
The new credential becomes valid in the same database transaction that switches the backing session.
A failed staging attempt preserves the old credential and backing session. Cancel closes the picker
before staging begins. Work already launched by the thread continues. The new backing session only
receives the budget left after prior spend and the work it holds. UI Evidence Approval requires
confirmation of the new provider disclosure in Decision Delegation before evidence can be shared.

## The Assistant Role

- Only thread creation and harness migration make an `assistant`-role session. `role: "assistant"` in session request
  JSON is refused, and the role is never converted to another one.
- The control plane sends `SessionLaunchSpec.assistant` (`{ threadId }`) on every start and
  restart. The runner (capability `assistantRole`) launches it with the role instructions and
  without the general Wollipog agent-control MCP server, CLI or credential, so the session cannot
  launch or steer sessions outside its thread's grant and limits. The runner keeps the marker on
  every relaunch and refuses it for any harness other than Claude Code and Codex.
- The control plane refuses every agent-control route for an `assistant`-role session regardless.
- The session is owned by the thread's owner alone and never joins a Project, even when its
  Location belongs to one. Only that owner can read, list, prompt or steer it: organization owners
  and admins, who otherwise reach every session in the organization, and agents are refused, since
  the session acts with its owner's Assistant authority.
- The `sessions.session_role` column keeps `normal` for these sessions; `assistant_thread_id`
  carries the role, because widening that column's CHECK would mean rebuilding the sessions table.

## Thread Limits

Owners can set a default harness, provider account, cost budget, and session launch limit under
**Settings → Assistant → Thread Defaults**. The starting limits are $25 and 10 launches. Each
thread keeps the limits it starts with, including threads created before limits were editable.
The same section manages Assistant Connections.

To edit an existing thread, open **Thread Settings** from its header. The settings show what the
thread has spent and launched. Choose **No Limit** to remove either limit, or set the launch limit
to zero to pause new launches. A budget below spend and outstanding commitments is refused. Setting a
finite budget again requires that any work launched without a cap and its descendants have been
deleted. These settings are owner-only.

- The backing session's **Guardrails** editor reads and updates the same thread budget. Its
  enforcement threshold is calculated from that budget after subtracting reservations for work
  the thread has launched.
- On upgrade, a previously set backing-session cost ceiling folds into the thread budget. The
  smaller finite value wins. Existing work keeps its reservations, so an already committed thread
  can require an explicit budget increase before another launch.
- While a thread's Assistant call executes, every session it creates counts as a launch of that
  thread. This covers `session_launch`, side chats and every other operation that passes through
  session creation inside the call. A launch is refused with a message to the
  assistant when the thread reaches its launch limit or its remaining budget is spent or held.
  - With a budget, each launch is capped at the remaining budget the backing assistant can use,
    rounded down to whole cents. The launch result tells the assistant what cap was applied when
    the request did not set one or set a higher one.
  - Without a thread budget, the launch keeps any explicit session cap. If none was requested it
    has no cost cap, and the launch result tells the assistant why.
  - The backing session's own cap is lowered by the same amount once every other check has passed,
    just before the session is created. The launch is refused if the cap cannot be lowered. All
    of the thread's caps together therefore never exceed its budget.
  - Each admission first settles the backing cap to what launched work holds. A reservation whose
    launch then failed, or the unspent cap of a deleted launch, goes back to the assistant.
  - Each launched tree holds the larger of its spend and its root's launch cap (or its current cap,
    if the owner raised it), even after the root's own cap is carved down for its children. A tree
    is the launched session and its children at every depth, recorded when each is created.
    Cross-model reviews have display ancestry only and contribute no spend or held budget to the
    thread. Delegated image reviewers are created as children of the session that requests them
    and count when that session belongs to a launched tree.
  - A child created anywhere in a launched tree is carved out of its creator's own cap (#4671).
    The creator's allowance is the cap it was launched or created with. Its own cap is that
    allowance less what its children hold, settled at each child creation and restart, so a
    finished child's unspent cap comes back. Every session in the tree together therefore stays
    within the launched cap, and so within the thread's budget. A cap the owner changed is only
    ever lowered.
  - A creator shares what it has not spent across its open child slots plus one share it keeps
    for itself, in whole cents. Once no share reaches one cent, child creation is refused with a
    message naming the shared thread budget.
  - A session in a launched tree cannot start runs. An agent may lower a tree member's
    cost budget but never raise or clear it.
  - Deleting a session never refunds its spend, whether one at a time or with its Machine: the
    thread keeps the deleted session's final cost inside its own tree.
- An ordinary thread launch cannot select the Orchestrator role, including from a saved default.
  To propose an independent campaign, use `campaign_start` with a Project Location, a first
  message and explicit Custom or Full Control mode. Only the thread's owner can start it from
  the **Start Campaign** confirmation card. The root counts as one launch against the thread's
  launch limit. The root and its workers spend from their own campaign allowance.
- A thread cannot start scheduled runs directly. Its connection excludes `auto_create`,
  `auto_update`, `auto_enable`, `auto_test`, `session_role`, `session_adopt` and `session_fork`
  from thread discovery and authorization, since standing scheduled work, a converted role, an
  adopted session or a fork (materialized on the runner without that session creation) would run
  outside these limits. To propose a recurring automation (standalone session or scheduled
  Orchestrator campaign), use `auto_propose` for owner approval in Wollipog. Use `auto_edit` to
  change existing schedules. The owner can still do any of these directly.
- `usage` on the thread view reports both limits and what the thread has used of them.
  `launchedSessionIds` lists the thread-budgeted work, and `launchedCampaignIds` lists its
  independent campaign roots.

## The Shared `wollipog` Skill

Every thread's session receives the shared `wollipog` assistant skill with its role instructions,
through `SessionLaunchSpec.assistant.guide`. It covers discovery, command IDs and receipts,
reporting, and when to use a thread's explicit Decision Delegation grant. Outside assistants read the
same text from `assistant_discover` (`skill`). It is not a Skill Library entry: it guides an
assistant acting through Assistant tools, not coding agents in ordinary sessions.

## Decision Delegation

Open **Decision Delegation** from **Thread Settings** or **Thread Actions** to grant categories to one
thread. **Settings → Assistant → Delegation** lists saved grants, including expired ones, and opens
the same editor. New and existing
threads start without a grant. Select all or specific projects and campaigns, and optionally set
an expiry in your device's local time. When both scopes are limited, the decision must match both.
All Campaigns includes future campaigns, including those the owner confirms from this thread.
**Revoke Grant** immediately stops later resolutions. An already recorded decision still follows
the ordinary, exact-snapshot checks when the requester acts on it.
Archiving a thread or its backing session clears the grant.

A grant covers Owner Questions from campaigns, PR merges, typed CI reruns, release tags, release
publications, merged branch deletions,
follow-up issue publication, issue closure, review round extensions, and separate UI Evidence Denial
and UI Evidence Approval categories. Existing denial grants still permit denial. Generic provider
permissions and Assistant command confirmations stay with the owner.
Credentials, sign-in, governance or policy changes, budgets, persistent permissions, connection
and delegation changes, and occurrences explicitly kept for a person stay human-only. Campaign
boundaries and Human Required rules continue to apply. Wollipog's own handoff and forge recovery
reports require the owner's direct acknowledgement.

The Assistant lists decisions for a session with `assistant_decisions_list`, reads the exact
occurrence with `assistant_decision_get`, then supplies that occurrence and its `resourceDigest`
to `assistant_decision_resolve`, with a reason. For an Owner Question it can select an offered
option, give a free-text answer, or dismiss it. Wollipog reads the live grant immediately before
resolving and uses the normal owner decision path to wake the requester. The Assistant cannot
change the pending request through a resolution. Its connection restrictions still apply.

UI Evidence Approval requires control plane and runner protocol 397 and a thread whose harness and
model support image tool results. The owner sees the thread's provider, model and retention disclosure
when opting in. A provider, model or account change requires a new grant. A capable thread uses
`assistant_evidence_inspect` to inspect each of the requesting Session's screenshot artifacts.
Wollipog hashes the exact bytes and counts a receipt after the runner verifies and acknowledges
delivery. Direct inspection is part of the thread's ordinary usage. Videos and external-only
evidence continue through the original owner route.

On native Claude Code, a thread can use `assistant_evidence_prepare` to launch a restricted
reviewer using the same provider, model and account. The reviewer uses the target campaign's
managed allowance and must acknowledge every image before submitting its verdict. For an
owner-confirmed Custom campaign or Custom schedule, the thread must run on the campaign root's
Machine and workspace. If that Location, allowance or exact provider is unavailable, the thread
can inspect the screenshots directly.
Use `assistant_evidence_get` to read the result, then pass its exact `delegatedImageReview`
reference when approving. Both paths require current proof for every item and bind it to the
thread, grant revision and exact occurrence. Replacing a grant or decision requires fresh evidence
review. The decision history and connection activity store references and digests. Providers may
retain delivered images under the selected account's terms.

The decision record identifies the Assistant thread, grant revision and reason. Open
**Delegated Decisions** from the thread menu, Inbox's **More Actions** menu or Campaign Status to
see the outcome, thread and reason. The control plane advertises `assistantDecisionHistory` in
the dashboard snapshot for the authenticated owner. The grant and resolution tools are absent on
older control planes. Outside Assistant connections cannot use a thread grant.

### CI Reruns

Typed GitHub Actions reruns require control-plane and runner protocol 399 or later. Start from a
session in the repository's registered Project Location. Read the workflow run's ID, head SHA
and current attempt in GitHub before requesting a decision. Include the job ID to rerun a job and
its dependent jobs. Omitting the job ID reruns the entire workflow.

Use `request_workflow_decision` (CLI `wollipog decision request`) with a unique request ID, the
resource key `ci_rerun:owner/repo:runId:attempt` using a lowercase repository, and the snapshot
`{ "category": "ci_rerun", "repository": "owner/repo", "runId": 123, "headSha": "<40 hex characters>", "attempt": 2, "jobId": 456 }`.
In a Full Control campaign whose current boundary authorizes `ci_rerun`, the controlling
Orchestrator owns the decision for its repository's sessions. Otherwise the decision belongs to the
owner, and an Assistant thread with the **CI Rerun** grant can resolve it within the grant's scope.

The requesting session calls `execute_workflow_decision` (CLI `wollipog decision execute`) with
the approved occurrence ID and resource digest. Wollipog rechecks the repository, run, commit,
current attempt and optional job before asking GitHub to rerun it. An accepted rerun consumes the
approval. If the target changed, request a new approval for the updated target. If the outcome
is uncertain, inspect the GitHub run before proceeding. Wollipog blocks another typed write for
the same attempt across sessions on the installation. If GitHub confirms it never started,
the owner can rerun it manually. GitHub's rerun API accepts a run or job ID and has no attempt precondition, so an
external rerun racing the final check can still affect the result. Older peers keep the manual
owner approval path.

### Release Tags and Publications

Typed release decisions require control plane and runner protocol 401 or later and a registered
GitHub Project Location. The **Release Tag** and **Release Publication** categories are separate
grants. Tagging creates an absent stable `vX.Y.Z` tag on the approved commit. Publication updates
the exact approved draft to become the latest stable release. Generic shell and tool permissions
remain owner-held. Older peers can use the manual release procedure.

To use the typed path with the release script, run
`node scripts/release.mjs resume --state /path/to/checkpoint.json --typed-decisions`. At the
tag or publication gate the script prints its `resourceKey` and `resourceSnapshot`. Request
that snapshot with `request_workflow_decision` or `wollipog decision request`. Once approved,
resume with `--typed-decisions --reviewed-head <sha>` and either `--tag-decision <occurrence>`
or `--publish-decision <occurrence>`, as appropriate. The script refreshes its release
checks before executing the approval and keeps decision IDs out of the checkpoint. The release
certification, workflow, signed-asset and latest-stable checks apply.

The requester executes with `execute_workflow_decision` or `wollipog decision execute`, using
the approved occurrence and its resource digest. Wollipog checks the exact repository, commit,
tag, draft metadata and asset identities and digests immediately before the write. A stale
target requires a new approval. After an uncertain write, check GitHub before doing anything
else. Wollipog will not replay it. GitHub does not offer a conditional release update, so
manual writes to the same tag or draft should wait until the typed action finishes.

## Thread Credential and Runner Proxy

Each thread has its own Assistant connection (v384), listed in the owner's Assistant Connections
with its `threadId`. Its grant is Full Access with destructive confirmation required. The owner
can narrow it or revoke it there, but cannot rotate it, because its proxy owns the credential.

- **Minting.** At every launch of the backing session, the runner's proxy mints a fresh
  `wollipoga_…` credential in its own memory and sends only its SHA-256 (`assistant_credential`).
  The control plane binds it to the thread's connection for one hour
  (`ASSISTANT_THREAD_CREDENTIAL_TTL_MS`) only when the sender is the runner of the thread's live
  backing session, the thread is active and its owner is still an active owner. A new credential
  replaces the old one at once. The proxy registers a fresh one before half its lifetime has
  passed, and once more if the control plane refuses one as expired.
- **Where the credential is not.** It is never written to a file, environment variable, process
  argument, the session's worktree or its transcript. The session's harness launches the stdio
  adapter `--assistant-mcp` as the `wollipog_assistant` MCP server. The adapter holds only a
  per-session relay endpoint and key, a new one at every launch. They forward MCP requests for
  that one session to `/assistant/mcp` and nothing else, and the runner adds the credential.
  - Claude Code reads them from a runner-written `--mcp-config` file in the runner's hook state
    directory. Every sandboxed launch hides that directory and gives each session back only its
    own entries, so one session cannot read another thread's relay key.
  - Codex reads them by name from its own environment (`env_vars`), never from process arguments.
  - The file is removed when the proxy closes, and its key dies with the proxy.
- **Authorization.** Every call is authorized live by `/assistant/mcp` against the thread
  connection's current grant and owner, and recorded in that connection's activity.
- **Revocation.** Each of these revokes the connection: archiving the thread, archiving or
  deleting its backing session, or the owner revoking the connection. The control plane then
  refuses the credential and any new one. It also sends `assistant_credential_revoked`, so the
  runner forgets the credential and closes the proxy. The runner also closes it when the
  session's provider ends.
- **Limit of the boundary.** The proxy runs as the runner's OS user, as the agent does. The
  credential lives only in the runner's memory.
  - The runner installs a `SIGUSR1` listener, so a same-user process cannot make Node open its
    inspector and read that memory. Otherwise only inspecting another process's memory would
    reach it, which the kernel's ptrace restrictions normally refuse.
  - Under `provider` isolation nothing hides the runner's data directory from a session. There,
    as for every other runner-held secret, sessions on one runner account are separated only by
    the sandboxed isolation modes.

## Owner Confirmations

An outside Assistant connection with destructive confirmation answers a destructive command with a
preview and a short-lived `confirmationId`, which the assistant repeats once a person in its chat
agrees. A thread's assistant could repeat it alone, so a thread's connection never receives one
(#4665). Its destructive command asks the owner instead:

- **Request.** The command answers `ownerConfirmationRequired` with its preview and nothing runs.
  Wollipog records an owner confirmation bound to the exact connection, operation, target (with
  the preview the binding covers), arguments and grant revision, with the arguments it will run
  with. Asking again for the same command while it waits returns the same request. A thread holds
  at most 10 pending requests, and each expires after an hour
  (`ASSISTANT_OWNER_CONFIRMATION_TTL_MS`). The request's id is shown only to the owner.
- **Where it appears.** The thread's `confirmations` lists its pending requests, and the thread's
  status is `needs_you` while any is listed. The web app shows each as a card in the thread and in
  the Inbox, with the action, its exact target, impact and arguments, and **Approve Once** and
  **Deny**.
- **Approve Once.** The approval is recorded first. Then the control plane runs the stored command
  through `AssistantOperations.callOwnerApproved`: authorized live against the thread connection's
  current grant and owner and audited in its activity, like any call, but without the thread's
  credential. The operation computes its binding again and spends the request inside its own
  receipt reservation, so the command runs once through its ordinary receipt path, or not at all.
  A repeated or concurrent Approve waits for the same run, and an Approve after the command ran
  returns it unchanged. An approval interrupted by a restart finishes once at startup; one whose
  reservation had already committed never runs again.
- **Refused.** A changed target, arguments or grant refuses the approval, as do Deny, expiry, and
  the thread's connection being revoked (archiving or deleting the thread, or the owner revoking
  it). Nothing runs.
- **The assistant hears.** However a request ends, its outcome reaches the thread's conversation as
  a `[Wollipog Owner Confirmation]` message, queued if the assistant is busy, and the assistant
  resumes from it. Delivery is recorded per request: a session that cannot admit it now (its
  runner is offline) is retried every 15 seconds for up to a day, and a restart delivers what it
  missed, including the outcome of a run that spent its request just before the restart. A
  thread that ended has nobody to tell.
- **Nothing the assistant holds confirms.** Only the control plane's run of an approval, marked in
  `assistantCallContext`, can spend a request. A `confirmationId` from a thread's assistant is
  refused whatever its value, and a thread connection's `destructiveConfirmation` cannot be set to
  `none`.

External Assistant connections keep the preview-and-confirm behavior above, unchanged.

### Starting a Campaign

1. The thread uses `project_list` and `runner_list` to select a Location and an Orchestrator
   installation, then calls `campaign_start`. It can propose the root and child model and effort,
   and name explicit issue numbers in Full Control. It cannot set a budget, supply a delegation
   policy, or approve a request.
2. On the **Start Campaign** card, select **Review Campaign**. You can open it from the thread
   or from **Inbox → Assistant Approvals → Review**. The review shows the first message,
   Location, mode, root and child settings, budget and scope.
   Full Control uses the same inspected boundary as New Session, including delegated operations
   and human-required gates. A Custom campaign uses normal Custom issue admission.
3. The card starts with the owner's saved campaign budget. If there is no saved budget, choose
   **Set Budget**. To replace the displayed budget for this launch, choose **Change Budget**.
   Enter **Cost Budget (USD)** and **Tool Call Limit**, then select **Update Preview**.
   The revised preview does not change the saved defaults.
4. **Approve Once** approves those exact settings. If the Location, inspected scope, effective
   settings or Assistant grant changed, the launch is refused. **Deny** and expiry also leave
   no campaign. The thread hears the outcome and can read the campaign Session ID in its
   `command_get` receipt. Open the work card marked **Campaign** for live status and
   campaign questions. Answering on the owner's behalf requires a separate Decision Delegation grant.

An older control plane has no `campaign_start` operation. The command refuses a Location on a
runner below protocol v391. An older web client cannot approve a campaign through the legacy
confirmation endpoint.

### Creating an Automation

1. The thread inspects available Machines, Locations, agents and projects (`project_list`,
   `runner_list`), then calls `auto_propose` with a caller-generated `commandId` and complete
   `payload` (`AutomationSpec`, for a standalone session or scheduled Orchestrator campaign).
   The server validates the configuration using the same preparation path as agent-requested
   automation creation, pins advertised agent installations, resolves exact Project placement and
   computes the next occurrence preview without saving a schedule or firing a test run.
2. On the **Create Automation** card, select **Review Automation** from the thread or from
   **Inbox → Assistant Approvals → Review**. The review displays the exact Project and execution
   Location, Machine, workspace, schedule, next occurrence, enabled state, prompts, per-run cost
   and tool-call limits, effective target defaults, and for scheduled campaigns the control mode,
   repository, recurring child tasks, effective allowance and delegated decisions.
3. **Approve Once** sends the exact review digest to `/approve-automation`. The control plane
   re-validates live owner authority, connection grant, targets, installations and effective
   settings, then atomically consumes the approval, reserves and settles the command receipt, and
   saves the exact configuration as an owner-authorized schedule (`actor: human`). Because the
   schedule is owner-authorized rather than bound to the thread's connection, it can continue to
   run after the originating thread closes, subject to its own limits and the owner's current
   authority.
4. **Deny**, expiry, revocation or any material drift in targets, settings or grant leaves no
   schedule. Retrying `auto_propose` with the same `commandId` reconciles the pending card or
   durable receipt instead of creating a duplicate. Once approved, the thread receives a
   `[Wollipog Owner Confirmation]` message with the Automation ID and can verify the saved
   configuration and next occurrence with `command_get` and `auto_get` without firing a test run.
   An older web client cannot approve an automation through the legacy confirmation endpoint.

### Editing Existing Automations

Call `auto_get` for each schedule. Use its ID and revision with `auto_edit`. Each entry
replaces only the named top-level fields. Supply nested fields such as `action` in full,
starting with the saved configuration. For campaigns, use the configured delegation and
Full Control operations. Copying effective decision owners into delegation can change authority.

```json
{
  "commandId": "weekly-review-1",
  "updates": [
    {"automationId": "auto_example1", "expectedRevision": 3, "changes": {"cron": "0 8 * * 1"}},
    {"automationId": "auto_example2", "expectedRevision": 7, "changes": {"enabled": false}}
  ]
}
```

A thread can change names and notification routing under its standing grant. Execution changes
require the owner's **Approve Once** on **Update Automations**. Select **Review Automation** in
the thread or Inbox to compare settings, targets, permissions, decision owners and upcoming runs.
The review covers every member of the batch (up to ten distinct schedules, subject to the
confirmation size limit). A newer proposal in the thread for any member supersedes the pending batch.

Approval applies all edits in place together. Scheduled campaigns still require a single trusted
author. Pausing rejects pending trigger deliveries. Running campaigns keep their original settings.
A denied, expired or superseded proposal, a changed revision or a change to the reviewed authorization
leaves the whole batch unapplied. Use a new command ID for a revised proposal.

After an interruption, reconcile the same command ID with `command_get`. A successful receipt
lists the saved IDs and revisions in `automationRevisions`. Use `auto_get` to compare each revision,
`automation.nextFireAt` (absent while paused) and `effectiveCampaign` without launching work.
