# Campaign Issue Scope

Campaign issue authority is independent of the campaign work ledger. The issues a Custom campaign's
first message names keep their finite authorization (`issueNumbers`), but only the Custom
Orchestrator's checked proposal grants them (#4259, #4282). An epic a Custom campaign's first message
names seeds membership proposals, never automatic authorization. An epic campaign cannot create
delegated sessions until its issue scope is authorized. Custom campaigns require the existing human
approval.

Neither comes from a regular expression, a grammar or a server reading of the text (#4104, #4259,
#4282, see [Custom Epic Seed](decision-model.md#custom-epic-seed-issue_scope_seed-4104)). A first
message that writes a digit string gets a pending seed (`issueScopeSeed`) awaiting the Orchestrator's
proposal, and delegation waits while it is pending (`seed_proposal_required`). The first message is
the launch prompt or, for a campaign launched without one, the person's first prompt; any other first
message is recorded as `none`, so no later message counts as the first. The Orchestrator proposes the
issues the message asks for, deterministic floors bind them to the message, and the typed constraint
check (`scope_check`) against the person's own words then decides it:

| Checked Proposal | Seed | Issue Numbers | Delegation |
|---|---|---|---|
| Admitted: one issue the runner reads members for | `seeded`: the issue is `issueScopeProposalEpic`, and the scope inspection starts from its members | None | Waits for the person's scope approval |
| Admitted: issues (one issue without members included), each one the runner reads as an issue of the campaign repository, from a message the owner wrote | `none` | The proposed issues | Proceeds |
| Admitted: issues with any in another repository of the campaign's list | `owner`, with one scope change of the whole proposal for the person to approve | None until they approve | Waits for that approval |
| Admitted: no issues (the message names none to work on) | `none` | None | Proceeds |
| Refused by a floor or the check | Still `pending`: the Orchestrator revises | None | Waits |
| Uncertain or failed, a fourth distinct check, an older root runner, or issues from a message the owner didn't write | `owner`: no seed | None | Waits for the person's scope approval |

The model may only narrow or confirm. The floors run first, with no model call: a number the message
doesn't write (as digits, inside a `#`-written range, or inside a bare-digit range right after "issue"
or "issues"), a number written only for another repository, an issue in a repository the campaign
doesn't hold, a pull request or an issue the Orchestrator chose is refused, granting no part of the
proposal. The check always runs, so an empty proposal or one that adds every referenced issue can't
skip it.

A message may also name issues in another repository of the campaign's list, such as
`Fix owner/app#12 and owner/api#40`. Each such number must be written qualified by its repository, and
is read through a Location of that repository, never the root's runner. Once admitted, the whole
proposal, its launch-repository issues included, becomes one scope change for the person to approve:
a first-message grant holds only launch-repository numbers, and a person approves every other change to
a Custom scope. The seed is `owner`, so delegation waits for that approval, and **Continue Without an
Epic** stays available. One issue in another repository that has members is an epic, so nothing is
created for it and its scope is the person's. If no Location of a named repository is online, the
proposal is refused by name, nothing changes, and the seed stays `pending`.

`createSession` is synchronous and the proposal comes later, so a campaign is created with no issue
numbers. Until the proposal is admitted, delegation waits and every GitHub write on an issue takes the
person's ordinary approval path. Enabling Full Control waits for a pending seed.

Once an admitted proposal grants issue numbers, the control plane stores them and delivers them to the live
Orchestrator (#4269): it sends the campaign's runner a `campaign_issue_scope` `grant_issue_numbers`
operation naming the campaign session and the granted numbers. The runner sets them on the live
launch policy, which the Claude Code routine-write classifier reads on each ask, and on the stored
launch metadata, which its issue-closure checks read, so neither needs a relaunch. A provider still
launching adopts them before it starts, including a restart (of a stopped session, too) whose spec
predates the grant: the runner remembers a grant only for the launch that was already under way when
it arrived, and only that launch re-applies it when it rebuilds its metadata, and only to a policy
holding no issue numbers, no issue scope and no Full Control. The runner forgets it once that launch
has taken it, when a new launch begins, on any scope synchronization, and when the session stops or
is deleted. Every later launch takes its issue numbers from its own spec: a newer spec without them
(numbers narrowed or revoked, Full Control taking over) is never overridden by an earlier grant.
Only Claude Code classifies issue writes this way; other harnesses ask for each write.

The delivery can only fill an empty grant with numbers this control plane already granted:

- The control plane sends it only to the campaign's own root Orchestrator, only while that session
  holds exactly the granted numbers and no `issueScope`, and never to a stopped, failed, completed or
  archived session, to a member, or to another campaign's session.
- The runner refuses it again (`grantRefusal`) for a session already holding other issue numbers or
  any `issueScope`, a session under Full Control (`issue_scope_held`: its numbers come only from its
  scope), one with no live or launching provider, a grant naming another campaign than the
  addressed session, or malformed numbers. A delivery of the numbers the session already holds is a
  no-op (`unchanged`).
- It names no repository, revision, scope or operation, so it can't widen a scope, raise a ceiling,
  change a repository or grant an operation. An authoritative scope keeps the `synchronize` path.
- Only a v302 runner (`campaignIssueNumberGrant`) is sent it. An older runner, a disconnected one, or
  a failed delivery keeps the earlier behavior: the stored numbers reach the provider at its next
  launch, and its routine writes on them take the person's approval path until then.

Only a message the server knows the campaign's owner wrote grants issues: the owner's create request,
whose issues carry the launch provenance (`issueNumbersSource: "human_launch_request"`) that Full
Control enable trusts, or the owner's first prompt after an empty launch, whose issues don't. Any other
first message is left with the owner when its admitted proposal names issues: a first prompt from
someone else, a staged automation launch, or a recorded transcript message whose author was never
stored (a restart or a pre-upgrade campaign). A proposal for one of those can still seed an epic,
which waits for the owner's scope approval anyway.

A seed awaiting the Orchestrator's proposal survives a control-plane restart: the restarted
Orchestrator proposes as before. Only a pre-#4282 reading left pending with no reading in flight
settles as `owner`, with its reading recorded as failed. A message without digits needs no proposal,
makes no Decision call and grants nothing. Existing campaigns keep the issue numbers they already hold.

A Custom campaign whose first message was recorded before the seed existed has no seed: the build
before #4216 held it by matching that message against a regular expression on every check, and stored
nothing. So that it doesn't lose its hold on upgrade (#4258), its recorded first message gets the seed
it would get now. That happens the first time it tries to delegate, its issue scope is read, or it is
restarted (#4259, in place of the restart's old issue-list backfill), through the same proposal, check
and table. Nothing is matched against the text. A later message never counts as the first.

Approving a scope needs at least one issue, and a campaign whose message names none would otherwise
wait forever. So the owner may also release an `owner` seed: **Continue Without an Epic** on its
Epic Seed row in Campaign Status (the classification route, `orchestrator`). The seed becomes `none`.
Releasing seeds, scopes and grants nothing, and a `seeded` epic cannot be released. Once a scope is
approved, the seed holds nothing: its row reads as approved (`scoped` in the decisions response) and
offers no release.

Campaign Status exposes Authorized Issue Scope, revision, and recorded work outside authority. A campaign
owner can inspect an epic's umbrella and members, select candidates, and request exact additions/removals.
Native GitHub sub-issues and leading checklist issues in explicitly named member sections are candidates.
Dependencies, cross-repository members, and incidental references never grant authority. An incomplete or
oversized inspection fails closed; use an explicit set of up to 100 repository-qualified issues instead.
Under Full Control, recorded work outside authority is never dispatched, and a merge that would close
an unscoped issue needs the campaign owner (see [What the Scope Bounds Under Full Control](#what-the-scope-bounds-under-full-control)).

While the campaign runner is disconnected, Campaign Status shows the saved membership and revision
without a runner call, offers **Refresh Scope**, and checks again every ten seconds while the tab is
visible, so a mounted panel recovers after reconnection at the same revision (#2664). A legacy campaign
saved without a repository shows its numbers under a **Not Verified** repository and is never assigned a
guessed one. Recorded work with a saved number is listed as awaiting repository verification, not as
outside the scope; only a number outside the saved list, or another repository than a known one, is a
confirmed mismatch. None of this grants authority: reconnection, repository verification and the
existing scope and closure approvals still apply.

The root agent can use `get_campaign_issue_scope` and `request_campaign_issue_scope_change` to prepare the
same proposal after a human's prompt. Custom approval is human-owned; bounded Full Control admission
is described below. The exact payload includes the
expected revision, before list, additions, removals, affected assignments, and decisions that will be revoked.
Approval, persistence of the approving human/revision, and one-time consumption share one database
transaction. Pending/denied/stale/replayed requests cannot mutate scope. Changes to scope or affected work
require a fresh proposal. Removing an issue preserves history and assignments but removes issue authority.

A scope change binds and revokes only what depends on the issues it adds or removes (#3915). Its
snapshot binds every live child except those the work ledger proves unrelated to all of those issues,
by the rule issue closures use (#3914), so progress by an unrelated child never makes a pending request
stale, while a change to a child assigned to an added or removed issue does. Approval revokes exactly
the decisions the snapshot lists: a closure of an added or removed issue (or of another repository),
every follow-up publication and follow-up admission (they count against the issue capacity every
change moves), the root's own decisions, and every decision of a child without that proof. Other
closures, merges, evidence reviews and questions stay as they were and are still re-evaluated when
resolved or consumed. A closure bound to an earlier scope revision still executes when every later
revision was written by a consumed scope decision that left its issue alone; the control plane then
dispatches it at the revision it has just synchronized to the runner, whose own scope, issue, bounded
authority and mutation-fence checks apply unchanged at that revision. If scope moved again while it
was synchronizing, execution refuses without consuming the approval, and a retry synchronizes first. An armed merge survives
a change that only adds issues; one a removal revokes can still be reconciled, which only records a
forge-proven merge at the approved head. A person's approval under Full Control re-authorizes the
boundary every decision was evaluated under, so it still revokes all of them. Its re-mint moves the
policy revision those decisions are bound to, so reconciliation accepts that one change for an
armed merge the approval revoked: the scope decision consumed at the revocation, naming the
occurrence, under the same policy revision; exactly one revision bump since; and the re-minted
boundary still current and still giving the Orchestrator the merge. Any later policy change, any
other revocation, or an approval that was never armed stays terminal.

That request's list of outstanding decisions is what it showed when it was made; the approval revokes
whatever is outstanding when it happens, including decisions filed after the request, except Owner
Questions, which are never listed or revoked. The approved decision's `scopeRevokedDecisions`, and the
audit record consuming it (`workflowDecision.revokedDecisions`), list exactly what it revoked, whoever
approved the change; reconciliation reads that record. So under Full Control a person's request (an
owner request without lineage, a grant or selection review, a first-message proposal routed to the
owner, or the owner's own Campaign Status change) stays approvable while decisions come and go (#4332).
What still refuses it as stale, applying nothing:

- a changed scope revision, boundary, or Maximum Issues limit behind a stated increase;
- changed additions or removals, or a changed assignment of a removed issue;
- any change to a live child the work ledger can't prove unrelated to every added and removed issue,
  including a decision it files or settles, since `activeChildren` binds each child's unconsumed
  decisions;
- a closure of an added or removed issue being filed or settled;
- any other decision of the root being filed or settled, other than a closure of another issue or a
  follow-up publication or admission, whose slot the approval counts again: nothing proves the root's
  own work unrelated to the change.

Protocol v208 capability-gates the complete operation before any update. Every active Orchestrator
participant must run in a Location of one of the campaign's repositories (#4118); finish or move
incompatible participants first. A participant outside the launch repository needs a v313 runner.

## Repository-Qualified Scope

The scope holds `{ repository, number }` pairs (`issues`) across the campaign's repositories: a Full
Control boundary's entries, or for Custom its list. A Custom campaign starts with every verified Location
of its Project that its owner added and can reach, each inspected in its own path when the campaign is
created, and any of those that fails is excluded with its reason. As with an enable, nobody sees this
survey, so another person's Location stays out, and an enable can't carry it in as one the campaign holds.
A Project with one such repository records no list, unless a Location was left out for its runner's
version, when a one-entry list shows that exclusion and lets a reconnect retry it. The list grants nothing:
a person still approves every Custom scope change, and any other Location joins only through an approved
repository addition, which a one-entry list still takes for its own repository. A campaign
created before this list keeps its launch repository and any its owner approved adding. A first-message
limit outlives Full Control: back in Custom, a gate of a repository it leaves out is the person's, and no
child is placed in such a repository, as far as the campaign knows the Location's repository.

A Location joins only on a runner that can perform the campaign's gates there (#4319): protocol v327,
the highest floor of closing an issue, reading forge facts and publishing a follow-up through a
Location. An older runner that can still read a Location (v288+) is asked only which repository it is.
Its Location is excluded with a reason naming the version, in the launch or enable preflight, in Campaign
Status, and in the refusal of a repository addition. The person sees it before authorizing: New Session
reads the check ahead of Create Session when the Project has several Locations, and Create Session or
Enable Full Control stops once to show anything the person wasn't yet shown, then proceeds on the next
click. A campaign whose runners are all current sees none of this. Registering again is the only way a
runner's version changes, so each reconnect retries the exclusion: the owner's own Location joins at a
new boundary revision, or stays available under a first-message limit, and someone else's waits for
Include in Campaign once its runner is current. A Custom list retries this exclusion too, for the
owner's own Location. An offline runner reads as offline, whatever version it last reported.

A repository whose only Location is excluded has no entry until that Location joins, and it is not treated
like a repository the campaign never knew of. Once a read has named it, the campaign keeps it refused in a
record of its own (`refusedRepositories`) until the repository holds an entry: a Location of it joining,
or the owner's approved addition. Nothing else ends it: not a later read that fails, a move to waiting, a
re-authorization, a revoke to Custom, nor the Location leaving the Project. A follow-up, merge, branch
deletion or closure naming it is refused by the Location's name and version, at request and again at
consume, arming and execute. Nothing reads its forge, since its Location isn't in the boundary, so no other
login stands in. An exclusion recorded mid-action stops it too. An armed merge is refused where its command
can be seen, and as with a merge hold Claude's policy hook denies the session's shell commands while it
stands, since it can't tell them apart. The approval stays armed, because its command may already have
run. Reconciling it, a new request for the same pull request, or the join that ends the refusal lifts that.
That join revokes the armed approval, in Full Control and in Custom, so the block never lifts with it still
armed; a revoke to Custom revokes it too. A requester running in that very Location still acts in its own
repository, but only while that Location's latest read still names it: a revival or a later failed read
drops that exclusion, and the folder may hold another repository by then, so the record alone exempts no
one. The record keeps one repository per Location, the latest a read named, so a runner naming a new one
each time can't grow it. Each exclusion item stands alone when the campaign is read: a malformed one no
longer drops the rest, and one that still names a Location counts as unread, since nothing shows which
repository it holds.

While the owner's first message limits the campaign's repositories, a join leaves a repository with no
entry available instead, so the refusal says only an approved repository addition brings it in.

A Location the campaign holds by consent (the owner's own, one the owner included, or one the person saw
excluded before Start, whoever added it), excluded with no repository named on a runner that, when it
was excluded, was below the gates' floor or had no known version, may hold any repository. That covers a
runner too old to read a Location (below v288), a read that failed (a timeout, say), an offline machine,
a missing folder, and the owner's exclusion #4372 recorded with no repository. The campaign keeps each
such Location in a record of its own (`unreadLocations`). While one is still in the Project, every
repository without an entry is refused the same way, including one the campaign never had, and none of
them has a forge reader. Only three things end it: a read that resolves it (it names the repository,
which is then refused by name, or the Location joins, or a read succeeds on a current runner), the
Location leaving the Project (its removal, its move, or the Project's deletion), or, for someone else's
Location, a revoke, which withdraws the consent the authorization gave (`unreadByConsent`). A runner's
update before its read, a failed read, a move to waiting, a re-authorization and a revival never do, nor
does a revoke for the owner's own Location. **Every lift that isn't a Full Control join revokes what the
refusal covered:** the root's follow-ups, merges and branch deletions in each repository that had no
entry, except one a read's name still refuses, whose own stay blocked until a join revokes them. A Full
Control join revokes every decision already. The outermost Orchestrator controls every member's gates, a
nested Orchestrator's included, so this reaches the whole campaign, and it reaches a stopped, failed,
completed or archived root's campaign too, since its children can outlive it. Each revocation names the
person whose action led to it, such as whoever removed, moved or deleted something. The refusal names the Location and
its ways out. A requester in that Location isn't exempt, nor is one in a Location refused by name, since
nothing shows which repository it acts in. Someone else's Location, waiting or excluded mid-campaign,
counts only once the owner includes it, which reads it. A reconnect reads such a Location again, a
missing folder included, and its runner's registration also reads again an unread Location whose
exclusion a revoke, a re-authorization or a revival dropped, or a stale record a rollback left: that read
only names the repository, or ends the record on a current runner, and never joins. A Custom campaign
records one even beside a single repository, including its own Location when that can't be read at
creation, and reads one that was offline or missing at creation only to name its repository: it never
joins on a reconnect, as such a Location never has, and the repository a read names stays refused until
an approved addition. Otherwise an unknown repository keeps its rule: a person's approval lets the
requester act with its own login.

This narrows only what joins. A Location the campaign already holds keeps its place on any runner, so a
re-authorization or enable never drops a repository, and each gate still refuses a runner below its own
floor by name, with no other login standing in. While every Location of a repository's entry, the launch
repository's own included, is on a runner below the gates' floor or of no known version, a follow-up,
merge or branch deletion in that repository is refused by those Locations' names and the version they
need, at request, consume, arming and execute, and an armed merge there is blocked at the hook as an
excluded one is. A requester sitting in one of those Locations acts on that Location's own runner, so it
is exempt. This is read live at each gate, so a runner's update lifts it with nothing to revoke: every
request made while it stood was refused, and an approval it then lets through was made while the
repository could perform its gates. An entry with no Location left keeps the rule it had. A revoke to Custom ends the boundary and its exclusions,
though not the repositories they refused, children stay live across it, and an enable after one surveys the Project again: a Location on an old
runner is then excluded rather than carried. If a live child runs in it, the preflight reports that by
the child's and Location's names and the version, and the enable is refused in the same words.

The launch Location is never excluded, because the root runs there and its repository's closures, forge
reads and own publications run in the root's own checkout. One gate does need the floor: a follow-up
routed to its repository from another of the campaign's. With a root below v327 and no other Location of
that repository on a current runner, that follow-up is refused, so the Location is reported as limited,
by name and version, in the same preflight and under its row in Campaign Status, live until the root
updates.

`owner/app#5` and `owner/api#5` are separate entries with separate authority. `repository` and
`issueNumbers` stay as the launch repository's part for older clients and runners. A scope saved before
#4118 reads as its numbers in its repository, at the same revision; nothing is rewritten and no
approval is invalidated. A legacy campaign with no saved repository stays unverified (#2664).

- **Changes.** `request_campaign_issue_scope_change` accepts refs in any campaign repository. A ref in
  any other repository is refused with the fixed code `repository_outside_boundary`, decided from the
  stored boundary before any runner call, whatever the lineage and for a Custom seed too. The one
  exception is a Custom campaign that has recorded no repository yet, such as one in a one-repository
  Project: there's nothing stored to refuse from, so it first asks its own runner which repository it's
  in. That read names no proposed issue. The sentence tells the Orchestrator to ask the owner to
  include a Project Location of that repository, then retry; otherwise to report that the work needs a
  repository with no Location in the Project. The launch repository's part is verified through the
  campaign runner as before. Each other repository's part is verified through the first online Location
  in its boundary entry, never through the root's runner, and the Location must still answer as that
  repository. If any repository has no Location online, the whole request is refused naming it and
  nothing changes. The approval snapshot keeps the launch repository's numbers at the top level and
  lists every other repository the scope holds or the change touches under `otherRepositories`.
- **Which runner a scope change needs.** Every scope change needs the root's runner online, even one
  touching only another repository whose Location is online. The change reads the root's checkout to
  confirm it's still the campaign's repository, and the root's session is what holds the scope. While
  that runner is disconnected, the request is refused naming the launch repository, and nothing changes.
  Campaign Status shows the saved scope meanwhile. Another Location of the launch repository can't stand
  in, because it can't confirm the root's own checkout.
- **Stored selection grants.** A selection grant stored before #4282 still fills from the launch
  repository only (`selection_launch_repository_only`), and no new one is written. The check that
  admitted it read one repository, so filling it from another would grant more than the owner's words
  were checked for. The owner can add such an issue from Campaign Status, and an Orchestrator's proposal
  has no such floor.
- **Orchestrator proposals.** An Orchestrator's scope proposal (#4282) may add issues in any campaign
  repository. Each other repository's issues are read through its first online Location with their
  state, labels and title (a v318 runner; an older one is refused by name), and each floor answers for
  the issue's own repository: already in scope, held by another campaign, a pull request, closed, a
  Human Required label. An owner-named issue must be written for its own repository: a bare `#12` means
  the launch repository only, so another repository's needs `owner/repo#12` or its URL. The same number
  in two repositories is two issues everywhere, including the constraint check's questions.
- **The repositories the owner names (#4117).** `proposal.repositoryNames` carries the message's own
  words for each repository the Orchestrator says the work is limited to. The words must appear in the
  owner's message as whole words (`repository_name_not_in_message`): "api" is not written in "rapidly".
  The server, not a model, resolves each against the boundary: the full name, the name without the owner,
  or a Location's name, ignoring case, a leading "the" and a trailing "repo" or "repository". When every
  name matches one repository, every issue must be in one of them (`repository_constraint_mismatch`). That
  proves what the names are, not what the owner meant by them, so they are still the Orchestrator's claim:
  a `repository_limit` question for each name asks the Decision Model whether the message limits the work
  to it, rather than excluding or only mentioning it, except for the literal owner-named fast path below.
  Any name that matches none or several grants nothing, for the whole list: the proposal becomes the
  owner's one approval (`repository_name_unresolved`) with no model call, and approving it applies no part
  of the limit. A name only ever resolves against the boundary, so a limit can't add a repository.
- **A limit left out.** The `repository_limits_complete` question asks whether the message limits the work
  to a repository the proposal doesn't name. `omits_limit` is neither a refusal nor an admission: the
  proposal goes to the owner's one approval. A message that writes a campaign repository's name beside an
  initial proposal with no limit (`repository_mentioned`) reaches this check unless the literal fast path
  below proves the limit; `owner/repo#12` and an
  issue's URL point at an issue and don't count.
- **Exact owner-named repository (#4402, protocol 348).** An affirmative request such as
  `Use the orchestrate-issues skill to fix #1, #2 and #3 in owner/repo` with exactly those owner-named
  issues in that repository records the full repository name as a limit, with the server-derived
  `repositoryLimitVerified` marker. No model judges that repository phrase. With nothing else to check,
  admission needs no model call or owner prompt. Counts, constraints and withheld operations still run
  their existing checks; the recorded limit counts as listed for `constraints_complete`. Omissions,
  another repository's proposed or named issue, multiple repository names, exclusions, aliases and
  ambiguous wording retain the existing check/owner route. Older runners retain that route too.
  The named repository becomes the admitted limit even with a broad trailing invitation such as
  `Fix #12 in owner/repo. Afterwards feel free to pick follow-ups from any of the campaign's repositories.`
  This conservatively narrows the boundary; it never grants more authority. Work in another repository
  must first use the existing owner-approved repository-addition and scope routes to widen that limit.
  In unusual wording this may cost an extra owner approval rather than silently widening authority.
- **Narrowing the boundary (#4117).** Admitting a limited initial scope, by the check or by the owner,
  re-mints the boundary without the other repositories at a new revision, and revokes what was bound to
  the old one. It happens before anything is dispatched. The admitted scope records `repositoryLimits`, and
  a later addition outside them is refused, whether it names a repository or not.
- **A limit naming only other repositories.** The launch entry stays first, because the root runs there
  and the boundary requires it, so the boundary lists it beside them. It grants no work: no child is placed
  in it, none of its gates (a merge, a branch deletion, an issue closure, a follow-up publication) is the
  Orchestrator's to decide, no campaign review runs on it, and no agent adds its issues. What remains is
  the root's own process, which keeps running in that checkout under its provider's permissions, and the
  owner's own decisions, which stay the owner's. The owner brings it back the same way as any other
  repository: an approved `campaign_repository_addition` naming one of its Locations, even one already
  listed, adds it to the limit. Nothing joins, because its Locations are already listed. The boundary
  still takes a new revision, as a join does, because who decides that repository's gates changes: every
  unconsumed decision is revoked, so a gate the limit routed to the owner is asked again, never left to
  fail when answered. In Custom, which has no revision, it records no list and no join, and revokes that
  repository's gates instead, as any Custom addition the limit left out does. The request is refused
  when that Location now reads as another repository, or when the limit took the repository in while the
  Location was being inspected.
- **Repositories the limit left out.** Their Locations show in Campaign Status as Available but Not in
  This Campaign. A Location of a repository with no entry never joins while a limit stands, whether the
  owner added it, its runner reconnected, the owner used Include in Campaign, or an enable found it.
  A re-authorization and an enable keep the limit. Only `campaign_repository_addition`, which the owner
  approves, gives that repository an entry, and its issues then pass the limit. Its other available
  Locations then wait for Include in Campaign, because the approval named one Location.
- **Admission.** Maximum Issues counts issues across all repositories. Follow-up lineage admits a
  publication in any boundary repository (#4119), and one in another repository than its origins records both.
- **GitHub publication in Full Control (#5353, v441).** Before asking for approval, Wollipog
  checks the publishing account and repository. The requester's own repository uses its runner.
  Another campaign repository uses its own verified Location (#4119). An unavailable Location
  never switches to the requester's login. For a repository outside the campaign, the existing
  exclusion rules still apply. Where they permit one issue, only the campaign owner can approve
  the exact draft through the requesting session's GitHub account. This adds no repository,
  Location, issue scope or implementation access. If the account or route cannot be verified,
  the requester gets recovery instructions and a handoff draft when it passes content screening.
  No approval is created. External publication requires a native requester context.
- **One-time GitLab publication in Full Control (#5358, v444).** Use a host and full project
  path such as `gitlab.example.com/group/subgroup/project` in `follow_up_issue_publication`.
  For an outside project allowed by policy, the native requesting runner uses its existing
  `glab` login from outside the checkout. Self-managed hosts must have HTTPS configured in
  global `glab` settings. Only the human owner can approve the verified host, canonical path,
  project ID, username, account ID, title, description and labels. No target checkout, Location
  or campaign membership is needed or granted. A changed account, project or draft needs a new
  approval. Older runners cannot use this route. Campaign GitLab projects keep their Location
  route (v436), including when that Location is unavailable.
  Labels must already exist in the first 100 project and inherited labels returned by GitLab.
  Before writing, the runner searches recent issues and matching subjects across open and
  closed issues. After a lost response it can observe only. It checks the individual issue's
  project, number, URL, author and entire payload. If verification fails, retain the occurrence
  and reconcile it through the same account, never submit a second copy.
- **Execution.** A decision with `authorityEvaluation.publicationRoute` requires
  `execute_workflow_decision` with its occurrence ID and resource digest. Manual consumption
  is refused. The runner rechecks the account, repository and duplicate search before creating.
  A refusal leaves the issue unwritten. An uncertain outcome permits observation only with
  that occurrence. Read `forgeAction.publicationVerified` and `publishedIssueUrl` for the
  verified result. A matching issue found without a creation receipt grants no ledger exemption.
  Older approvals and Custom campaigns retain their previous routes.
- **Epics.** `issueAuthority.epics` are the launch repository's, and `issueAuthority.otherEpics` holds
  the boundary's other repositories' as qualified refs. A stored boundary has none, and its epics read as
  the launch repository's at the same revision. A person's launch authorizes them: `otherIssues` on a
  Full Control launch, each read through a Location of its own repository, join the scope and its epics,
  as `issueNumbers` do. `get_campaign_issue_scope` and `lineage: {kind: "epic", epic, repository}` take an
  optional `repository`, defaulting to the launch repository. A repository outside the boundary is refused
  with `repository_outside_boundary` before any runner call. An epic elsewhere is read through a Location
  of its repository, and a member anywhere but that repository fails the read, so members count only in a
  boundary repository. One epic's lineage admits only that repository's members
  (`epic_members_unverified`). A scope change that drops an epic drops its authority, in that repository
  only, and so does narrowing the boundary, since its issues leave with it. A pre-v322 runner receives
  `epics` alone, and can't be asked to read another repository's epic.
- **Participants.** The root holds the whole scope. Every other Orchestrator participant, and its runner,
  holds only its own Location repository's numbers in the earlier one-repository shape, so a number is
  never read in the wrong repository. A retired participant in no campaign repository records the
  revision with no numbers. Restarts and provider launches independently preserve that boundary. The runner stores the
scope revision and updates live Claude permission classification, then restores it on reconnect/restart.
Closure inspection and execution are fenced against both repository and scope revision. Synchronization
failure is recoverable by reconnecting/updating the runner; closure remains refused until synchronization.
GitHub credentials, governance, and the independent exact issue-closure decision remain authoritative;
Custom closure approval is human-owned.

A closure in another campaign repository (#4119) names it with `repository`; the root stays the requester.
The issue is inspected and closed on the runner of the first of that repository's Locations that is in the
campaign's Project and online at v323 or later, in that Location's path, with that runner's own forge login.
That runner holds no copy of the campaign's scope, so it can't reread it at its mutation fence as the root's
runner does. Its `execute` runs every forge check and answers `prepared`; the control plane then rechecks the
scope, the boundary, the active children, the evidence digest and the Location's path, and only then sends
`commit`. Without a commit in time, nothing is written. The runner fences what only it can see: the checkout's
origin, the forge digest, and one durable attempt record per occurrence. A repository that is not one of the campaign's is refused before anything is inspected, and
an owner's approved `campaign_repository_addition` is the way in. A scope change whose changed repository is
not the closure's still invalidates it, as it always has. The forge facts its delivery proof rests on are read
through a Location of the pull request's repository too (see Forge Status in `campaign-work-ledger.md`).

Campaign GitHub operations support validated local and SSH host targets belonging to the runner.
Container and cloud placements are unsupported. A target refusal is reported separately from origin
or GitHub authentication failures; `campaign_issue_scope_refused` logs its operation, request and
session identifiers with the fixed `unsupported_execution_target` reason, without command output.

Operational questions: which human approved the change, which revision is authoritative, and did every
active participant synchronize? Workflow audit plus `campaign_issue_scope_approved`,
`campaign_issue_scope_synchronized`, and `campaign_issue_scope_sync_pending` answer these with session,
occurrence, and revision identifiers, without logging prompts, credentials, or issue bodies.

## What the Scope Bounds Under Full Control

Under Full Control the issue scope bounds what the Orchestrator may deliver and close on its own,
whatever route a closure takes (#4062). Recording a work item for an unscoped issue stays allowed, and
Campaign Status lists it as recorded work outside authority, but:

- Dispatching a child on it is refused: `create_session` with that `campaignWorkItemId`, and
  `assign_campaign_work_item`, both fail with a message naming the issue and the scope route
  (`request_campaign_issue_scope_change`). A refused scope change cannot be routed around by
  recommitting the item and dispatching it again; only the campaign owner can then add the issue.
  An item that tracks no issue is unaffected.
- A merge that would close an issue outside the current scope is never Orchestrator-owned. A
  `pr_merge` whose `intendedClosures` name such an issue is refused before any decision is created,
  and the refusal names each one; write "Refs #N" for an issue that must stay open, or add the issue
  to the scope first. On a current runner the declared closures are exactly what the forge would
  close: for GitHub (v242, #3713) its closing keywords and linked issues; for GitLab (v295, #3762)
  its closing pattern on the description and GitLab's own `closes_issues` list. The runner reads
  them before the request and again before arming, and any difference, or a forge it cannot read, is
  refused. A merge whose closures are all in scope, or that closes nothing, keeps its ownership: a
  GitLab merge is then owned exactly like a GitHub one.
- A merge whose closures nothing reads is never assumed to close nothing. A GitHub merge from a
  runner older than v242, and a GitLab merge from a runner older than v295, are human-owned
  (`unverified_closures`) whatever they declare, and their decision cards say "Not checked": an
  unread pull request that declares an in-scope closure could still close an unscoped issue. A
  declared unscoped closure is still refused, as above.
- Retargeting a work item that has an open attempt at an issue outside the scope, through
  `record_campaign_plan` or `update_campaign_work_item`, is refused like a dispatch. Linking an accepted follow-up's published issue to its item stays allowed, because that
  record must precede the issue's scope addition; its merge still cannot close the issue unscoped.
- Ownership follows the current scope. A merge is evaluated again when it is approved, when it is
  consumed, and once more after the arming read of GitHub against the controller as it is then. A
  scope that no longer names a closing issue revokes the merge, and a new request for it is refused.

Custom campaigns keep their saved owners for both dispatch and merges.

## GitLab Repositories

Protocol v249 (`gitlabCampaignIssues`, #3539) extends issue scope and issue closure to a GitLab origin.
The campaign repository is the host-qualified project in lower case, `<host>/group[/subgroup…]/project`,
and the runner reads it with the session's own `glab` login, always naming the host. The control plane
refuses GitLab scope inspection, proposals, approval and closure while any participating Orchestrator
runner is older than v249.

- **Epics are checklists.** A GitLab umbrella is an ordinary issue of the same project; its members are
  the leading checklist entries under the named member headings, written as `#N` or as
  `http(s)://<host>/<project>/-/issues/N` of the same project. GitLab epics, issue links and work-item
  children are never read, so GitLab candidates have no `sub_issue` source.
- **Closure evidence.** Open merge requests of the project that GitLab relates to the issue, that close
  it on merge, or that mention it (`#N` or the issue address) are conflict evidence. Any list that
  reaches its 100-row read is a refusal. Delivery proof requires each merge request merged at the
  verified head into the default branch, with its merge (or squash) commit contained in that branch.
- **Closing.** A `completed` closure posts the supplied comment as a note, if any, then closes the
  issue. A `not_planned` closure first posts `Closed as not planned: <explanation>`, followed by the
  comment when one was supplied, then closes the issue; the decision still records `not_planned`.
  Neither mutation is retried; a failure after either is reported as uncertain.
- **Publication (v436).** Request `follow_up_issue_publication` with the host-qualified project,
  exact title, description as `sanitizedBody`, and labels. Omit quick actions and commas in label names.
  For another project, first obtain campaign authorization for its Location. After approval, call
  `execute_workflow_decision` with the occurrence and digest, even in the launch project. The target
  Location needs an online v436+ runner with `glab` configured for that host. It checks the origin,
  resolves the project ID and submits the draft once. Wollipog verifies the issue IID, URL, title,
  description and labels against GitLab before recording `decision.forgeAction.publishedIssueUrl`.
  After an uncertain write, repeat only that execution request. It reads the recorded IID or
  looks for a unique matching title among the latest 100 issues and checks the payload again.
  An ambiguous or mismatching result stays uncertain.

## Bounded Full Control Issue Authority

The authenticated human admission may additionally establish `control.boundary.issueAuthority`:

```typescript
{
  epics: number[],              // Exact intended umbrella issues in the launch repository
  otherEpics?: { repository: string, number: number }[], // In the boundary's other repositories (#4118)
  relatedFollowUps: boolean,    // Evidence-based work related to authorized origin issues
  maxIssues: number,            // Maximum current scope plus reserved publication slots (1–100)
  closureReasons: ("completed" | "not_planned")[]
}
```

Omission preserves human scope/closure ownership, including older Full Control boundaries. This
contract requires protocol v217 on every participant. It does not expand the repository, objective,
operation list, provider permissions or aggregate spending limits. Only authenticated human
admission may establish or enlarge it. Nested Orchestrators inherit the root boundary and cannot
shadow it or admit their own scope. Initial authorized scope may be empty when the human establishes
an intended epic; member resolution then populates that scope through an exact decision.

Authenticated human proposals remain human-owned and do not require agent lineage. A human can
narrow or expand issue scope directly; that fresh human revision invalidates the prior standing
boundary and revokes its grants. The runner still durably stores the authoritative scope, disabling
stale standing authority locally until it is reauthorized. Human scope and closure routes remain
available. A closure outside delegated reasons, or without complete machine delivery/disposition
proof, produces a human-owned exact decision instead of silently authorizing an agent.

Scope proposals carry `lineage: {kind: "epic", epic, repository?}` for freshly inspected native/checklist
members of a human-authorized epic, or `{kind: "follow_up", publicationOccurrenceId}` for one verified
published issue. Dependencies, incidental references and cross-repository links remain excluded.
A follow-up publication is either a bounded grant, which carries its own `issueAdmission`, or one a
person approved as a human-owned decision. The second kind counts only when that person's recorded
approval of the exact payload names the boundary's author or a campaign owner: the root session's
owning user, a member of its owning team or, for an organization-owned campaign, an active owner or
admin of that organization. It must also be tied to the current objective: either it was made at or
after the current boundary's `authorizedAt`, or the boundary the server recorded with that approval
(its author and objective digest, written into the resolving audit, never taken from a request)
matches the current boundary's, so a Human scope approval that re-mints the boundary with the same
author and objective keeps it valid. A changed objective or author, or an approval from before this
record existed that precedes the current authorization, becomes the owner’s one Scope Approval with
`publication_approved_under_earlier_boundary`.
Such a publication carries no recommendation claim, so the server binds
it to the one accepted, non-duplicate recommendation in this campaign that records the published
issue as its result and has the payload's title subject. Every other check applies to both kinds:
consumed, controlled by the root, in its repository, never used to admit an issue before, origins
still in scope, published payload matching exactly, and scope plus reservations within `maxIssues`.
The admission evidence names which kind it was. Fixable Orchestrator refusals return a fixed sentence and a bounded `code`, such as
`origin_outside_scope`. The seven causes requiring a person instead create one owner Scope Approval
with the cause and any verified publication, as described below.

### Owner Approval of Additions Without Lineage (#4267)

An Orchestrator proposal that adds issues without any lineage, and that no scope grant review takes
(below), is not refused. It becomes exactly one pending, human-owned `campaign_issue_scope` request
whose snapshot carries a server-derived `ownerReview: { cause: "lineage_missing" }`, with the exact
additions, any removals and the Orchestrator's `explanation`. That is the route for an issue the
owner asks for in conversation after launch: the owner approves or denies the proposal in one step
from their Inbox or from Campaign Status's **Waiting for You**, where it is listed as a Scope
Approval (below), instead of retyping it.

- When the scope plus the slots consumed publications still hold would exceed the campaign's issue
  limit, the request states the Maximum Issues increase it needs as `ownerReview.maxIssuesIncrease: { from, increase }`.
  Approving it applies the additions and re-mints the boundary with Maximum Issues raised from
  `from` by exactly `increase`; denying applies neither. The Follow-Up Limit does not change. A
  proposal that would need more than the 100-issue ceiling is still refused as `capacity_exhausted`,
  and so is an automatically admitted lineage-bearing proposal over the limit. Pending and approved publications are not
  counted, because the owner's approval revokes them, exactly as its resolution counts the limit.
- Proposing the same additions and removals at the same scope revision while the request is pending
  returns that same occurrence, whatever the explanation now says.
- Only the owner can approve it, as any human-owned scope request: an Orchestrator can neither
  resolve nor consume it, and an agent cannot supply an `ownerReview` or a larger increase itself.
  Approval still revokes every outstanding decision (#3915) and records exactly which (#4332). If Maximum Issues moved since
  the request (any boundary change revokes it anyway), approving it is refused as stale and applies
  nothing.

Valid epic, follow-up and selection admissions, the selection review below and Custom campaigns are unchanged. Lineage requiring a person uses the owner-review route described below.

### Carrying Work Over From an Earlier Occurrence (#5162)

A recurring Full Control automation starts a new root campaign on every occurrence. When one stops
before delivering an issue it holds (a timer that never fired, a stopped runner, an interrupted
worker), the next occurrence that finds the same need adjudicates its recommendation as `accepted`
with the existing issue as `resultingIssue` and `publicationRequired: false`, so nothing is
republished, and proposes the one addition with
`lineage: {kind: "prior_occurrence", campaignSessionId: <earlier root>}` (protocol v427 on the
control plane and every scope participant's runner). The server admits it as an Orchestrator-owned
change only when its own records prove all of the following, in this order; the first that fails
refuses with its code and changes nothing (a campaign whose boundary doesn't delegate
`campaign_issue_scope` is refused as `prior_occurrence_not_authorized` before any of them):

1. `prior_occurrence_not_single`: exactly one addition, in the launch repository, and no removals.
2. `prior_occurrence_unrelated`: both roots were started by the same automation
   (`automation_session_origins`), and the named root was created strictly earlier. A campaign no
   automation started, another automation's campaign, a child, and a later occurrence never qualify,
   so an earlier occurrence can never take work back from a later one this way.
3. `prior_occurrence_not_authorized`: both hold a current Full Control boundary with issue authority,
   written by the same person for the same objective and repository, and the destination's boundary
   delegates `campaign_issue_scope`. A changed objective, a revoked boundary or a Custom campaign
   leaves the decision to the owner. A person's own proposal never carries this lineage.
4. `prior_occurrence_not_holding`: the earlier root's current scope holds the issue.
5. `prior_occurrence_active`: the earlier root is not queued, starting or running; no open attempt on
   its items for the issue belongs to a session that could resume (one that isn't gone, and isn't
   archived after a stop its runner proved); no live child the ledger can't prove unrelated (the closure rule); and no outstanding
   request that removing the issue would affect (#3915).
6. `other_campaign_scope`: no third active campaign holds it.
7. `not_an_issue`, `issue_not_open`, `human_required_label`: the runner reads it as an open issue
   with no label an enabled Human Required issue-label rule names.
8. `capacity_exhausted`: the scope plus publication reservations stay within Maximum Issues.

The admission evidence binds the automation, both roots, the issue, the earlier root's scope and
boundary revisions and its committed items for the issue. Resolving the change re-derives that
evidence inside the transaction that applies it; any difference refuses as stale and applies
nothing, which is how a race with the earlier root resuming, or with a second later occurrence
claiming the same issue, resolves. In the same write the earlier root's scope (root and every
participant) loses the issue in a new revision whose `disposition` names the destination root and
occurrence, its boundary moves to that revision so its authority over its other work stays current,
its committed items for the issue become `scope_removed` with a reason naming the destination (which
abandons an attempt an archived worker left open), and a `campaign_issue_transfers` row records the
transfer. Both campaigns' runners then store their new scope.

The admission also records the issue labels its floors read (`issueAdmission.checkedLabels`, bound
by the evidence digest). When the Orchestrator applies the change with
`resolve_descendant_workflow_decision`, the control plane first reads the issue again through the
destination's runner, with nothing awaited between that read and the transaction. The read gets 20
seconds. The commit deadline is 25 seconds from the start of the read, on a monotonic clock. It is
checked again just before COMMIT inside the approval transaction, and inside any transaction that would
revoke the decision after a refusal. If the deadline has passed or the caller has disconnected, the
attempt decides nothing: that transaction rolls back, the decision stays pending, and the call can be
repeated. The check is the control plane's own; it can't promise anything about when the caller hears
the result. The tool
itself waits up to 75 seconds, so in the usual case it receives the committed result.

That wait doesn't make a transport failure informative. The response can still be delayed past the
tool's deadline or lost after the commit, for example when the connection drops. Treat any transport
error, a timeout included, as an unknown outcome: read the decision with `get_workflow_decision`
before calling again. If it is `consumed`, the carry-over applied and the campaign's scope already
holds the issue. If it is still `pending`, nothing changed. The issue must still be open, and its current labels and the
checked ones go against the Human Required issue-label rules in force then. So a label added or a rule
enabled after admission refuses the transfer and leaves the issue to its owner. An Orchestrator
resolution that didn't come through that read is refused with 409 and decides nothing.

Afterwards, no Orchestrator proposal of the earlier campaign adds the issue back, with any lineage or
none: it is refused as `issue_transferred_out`. Its owner can still add it from Campaign Status.
With the issue out of its scope, the earlier campaign can't dispatch a worker on it (#4062) or merge a
pull request that closes it under its own authority. A work item it records for the issue afterwards
claims nothing while its Full Control scope check refuses dispatching it: it doesn't count as the
issue being held by another campaign, so a still later occurrence can carry the issue on from the one
holding it. Once that campaign could dispatch it (switched to Custom, or given the issue back), its
committed item counts again. The transfer row belongs to the earlier
campaign and outlives the later one being deleted.

The transfer writes a revision of the earlier campaign's scope that no scope decision of its own
wrote. An issue closure it approved earlier for another launch-repository issue stays executable
across that revision (#3915), because the transfer row proves it removed only the carried issue.

Separately from scope, opening a work-item attempt is refused while another campaign has a live
worker on a committed item for the same issue. A worker is live while its open attempt's session is
neither archived nor ended, or while its stop is unproven: a requested Stop still waiting on its
intent, or a `stopped` row without a runner confirmation, which is what a runner disconnect writes. The
runner can restore either kind from its inventory on reconnect, so the issue stays held until the
runner reports the worker ended or absent. A stopped worker keeps its open attempt, so restarting or
unarchiving it is refused the same way. The
refusal names neither the other campaign nor its worker. Two campaigns can both hold an issue, as a
person may approve that, but never both work on it at once.

### Scope Approvals Under Waiting for You (#4334)

Campaign Status's **Waiting for You** lists every pending, person-owned `campaign_issue_scope`
request on the campaign root that the server created from an Orchestrator's proposal, wherever the
proposal was routed to the owner:

- `ownerReview`: additions without lineage or with lineage requiring a person (above and below);
- `grantReview`, any cause: a failed or uncertain first-message grant (#4102), or a selection review
  that was uncertain, failed or unverified (#4103);
- `scopeProposal.route: "owner"`: an uncertain or failed constraint check, or anything else that makes
  a proposal the owner's one approval (#4282). It stays presented as an Owner Question where it is
  answered, and listed as a Scope Approval here.

Each entry is a Scope Approval marked "Proposed by the Orchestrator". It names the exact
repository-qualified additions and removals, never shortened, and any Maximum Issues increase
approving it applies: the one an owner review states, or the derived limit a failed or uncertain grant
or a proposal grows to fit, read under the rule the approval itself applies. An initial proposal that
adds nothing says the campaign starts with no issues. Its Open Request opens that exact occurrence and
no other. When the session doesn't list that occurrence, the entry offers no Open Request rather than
another request. The request's own card and the Owner Question state the same increase. The server
derives it on each read of the session (`PendingApproval.scopeMaxIssuesIncrease`) and never stores it,
so it isn't part of the request's snapshot or digest and changes nothing about what approving does.

An entry leaves the list once its request is approved, denied, revoked or superseded. Orchestrator-owned
and admitted changes aren't listed, and neither is the owner's own Campaign Status change, because none
of them carries a mark of the owner's route. Only the server writes those marks. Listing grants
nothing: the owner still decides the exact occurrence, under the same approval rules. The Decision
Model Checks and Scope Proposal sections keep their own displays.

When the owner's first message asked the campaign to choose issues (a scope grant with a selection,
#4102), the Orchestrator proposes the issues it chose with `lineage: {kind: "selection"}` and its
ranking as the `explanation` (#4103); under such a grant a proposal without lineage takes the same
route, and selection lineage under a grant without a selection becomes an owner Scope Approval
with `selection_not_granted`.
A selection proposal adds issues only (`selection_additions_only`). Deterministic floors then run in
order, and the first that fails refuses the proposal with its code and no Decision Model call:

1. `repository_outside_boundary`: every addition is in a repository in the campaign's boundary.
2. `not_an_issue`, `issue_not_open`: a v291 runner reads each number with `facts` and reports it as
   an open issue, not a pull request.
3. `already_in_scope`: none is in this scope.
4. `other_campaign_scope`: no other active root campaign names it in its scope or holds a committed
   work item for it.
5. `selection_count_exhausted`, `capacity_exhausted`: the issues applied selection changes already
   added plus this proposal stay within the grant's selection count, counted once and never given
   back by a removal, and the scope plus publication reservations stay within Maximum Issues.
6. `human_required_label`: no enabled Human Required ask rule with `conditions.issueLabels` (matched
   case-insensitively, narrowed only by organization, machine, workspace and agent selectors) names
   one of the issue's labels. Such a rule never matches a tool request.

A runner older than v291 reports no facts, so floors 2 and 6 stay unverified and the proposal goes to
the owner as `grantReview.cause: "selection_unverified"`, with no model call.

A proposal that passes every floor gets the Decision Model's `scope_review` (`docs/decision-model.md`):

- `admit`: the server sets `issueAdmission` from the evidence (the review occurrence, the digest of
  the grant it read, the verdict) and records it as `selectionReview`. The scope change is then
  Orchestrator-owned and applied like an epic-lineage admission, with no human step.
- `refuse`: the proposal is refused as `selection_refused`, with the model's reason in
  `errorDetails.reason`. No request is created; the Orchestrator may propose another issue.
- `uncertain`, retries exhausted or a non-transient failure: exactly one owner-owned scope approval
  with `grantReview.cause` `selection_uncertain` or `selection_failed`, its `reviewOccurrenceId`, and
  the uncertain reason or failure class beside the proposal, its rationale and the grant. Approving it
  revokes every outstanding decision, as every human Full Control scope approval does (#3915).

One review covers the campaign, the scope revision, the grant and the set of additions. Repeating the
same additions at the same revision, whatever the rationale says, returns the same verdict, the same
owner request or the same scope change: a retry can neither admit twice nor ask the owner twice, and
a reworded rationale is not a second review. Campaign Status lists every reviewed proposal in
Decision Model Checks with its issues, rationale, verdict, reason and outcome.

The server binds lineage evidence, rationale, expected revision, affected assignments, related
active children and affected grants into the snapshot. Root standing authorization resolves and
consumes that exact occurrence atomically; the grants it lists and their evidence receipts are
revoked in the same transaction. Agent disposition records name the acting session, occurrence and boundary
revision separately from the original authorizing human and timestamp. Scope revisions advance the
bounded contract without altering its objective, permitted effects or limits. Custom approval still
establishes new human provenance and invalidates an older Full Control boundary.

For related publication, record and adjudicate a unique recommendation with authorized origin work
items. Submit its `recommendationId` with the exact sanitized repository/title/body/labels through
the usual workflow request. The root or a member whose gates the root controls, usually the child
that drafted it, may request it; inspection and consumption run as the root. Titles compare without
one leading issue-form type tag such as `[Bug]: `, and the duplicate search uses that subject, so
an older untagged issue is still found. Every bounded publication is admitted and consumed only
through a runner that reports this subject search and comparison. The server verifies accepted lineage and scope
capacity. Under a Full Control issue boundary, a failure the requester can correct in one step
(`title_mismatch`, `recommendation_not_found`, `recommendation_not_accepted` or
`recommendation_spent`) is refused: a 409 whose `code` names the failure and whose fixed sentence
says how to correct the request. No decision is created, nobody is asked and nothing is granted. A
member's refusal is recorded for the root as an Orchestrator-owned `reformulate_request` recovery
record (`correctable_refusal`, with its `admissionFailure`), which wakes the root like other child
requests needing it; the member's next request for that recommendation, or its verified report,
settles it. When the server cannot admit the request for any other reason, the decision goes to the
person, and its `authorityEvaluation.admissionFailure` names the failed condition (for example
`capacity_exhausted`, `unsafe_payload`, `origin_outside_scope` or `inspection_failed`, or
`no_issue_boundary` in a Custom campaign), which the server also logs. Under an issue boundary every
person-owned publication carries one, with its fixed catalog sentence in `admissionMessage`, or a
server-fixed `origin_outside_scope` sentence distinguishing foreign/missing work, removed issues,
unproven investigation provenance and older runners. It never carries request content or a Decision
Model's free-text reason. A request that
names no recommendation records `recommendation_missing`, and its sentence tells the requester that
naming the accepted recommendation would let the Orchestrator review it. `capacity_exhausted` names
Maximum Issues and the owner's route to raise it. Campaign recovery reports these decisions as
`publication_not_admitted` with the recorded failure, not as a boundary enlargement. That decision stores the snapshot exactly as requested, including its
`recommendationId`, so the person's card shows it and the requester consumes the same snapshot it
sent. A named recommendation never makes a publication bounded: only the server's own
`issueAdmission` does, and a person-approved publication's name binds scope only to a
recommendation whose repository and title subject also match the payload.

In a Custom campaign the root may also request publication of a draft it wrote itself, through the
same request, get and consume workflow. That decision is always the campaign owner's, even when the
saved Parent Control policy delegates follow-up publication: only the campaign owner can approve or
deny it, never the root or another member. The root then consumes the unchanged approved snapshot
immediately before publishing. A Full Control root, an Orchestrator nested under another one, and a
child's publication resolve exactly as before. The runner
screens public content against the issue-reporting format and inspects both open and closed search
results plus the newest issues. Incomplete or duplicate evidence refuses admission. This supplements
the exact payload review; it never rewrites content or proves arbitrary prose is free of private data.
Fresh duplicate and lineage checks repeat immediately before one-shot consumption. Consumed
publication grants remain reserved until the verified issue enters scope, and cannot be reissued.
Only a consumed scope decision carrying server-verified publication lineage settles that reservation;
editing a recommendation's resulting issue never frees capacity.
Publication admission also retains the original human and objective digest. A compatible renewed
boundary can admit that already-published issue under its current relationship, origins and limits;
this never republishes it. Reauthorization counts outstanding reservations. A human scope approval
can settle an older publication only after the server independently verifies the exact issue payload.
Each publication occurrence settles through scope once, even if another issue copies its payload.
Settlement currently requires the publication's original title, body and label set. Editing that
payload before settlement leaves its slot reserved, including after a human scope addition;
restore the exact payload before verification or have the human account for the outstanding slot.
The system cannot infer a publication receipt from an edited tracker issue or a ledger claim.
After publication, read back the exact payload, record the resulting issue on its recommendation,
then propose the scope addition against that publication occurrence. Recording it is one
`adjudicate_campaign_recommendation` call with `disposition: accepted`, a reason and
`resultingIssue`; without `resultingWorkItemKey` it links the work item the earlier acceptance
created rather than creating another, the recommendation then reads `published`, and its
publication obligation clears. This applies to bounded and person-approved publications alike, in
Custom and Full Control campaigns. Ledger acceptance alone grants neither publication nor scope.

Completed delegated closure requires a delivered work-item verification with an exact report digest
and fresh observed PR evidence. The root's verification attests delivery against acceptance criteria;
the runner independently verifies actual merges at the verified heads into the repository's default
branch and containment of every merge commit there. An enqueued PR, a reported stage, missing report,
stale forge fact, feature-branch merge or open related PR refuses closure. Not-planned closure requires
a recorded cancellation/scope-removal rationale with no active attempt; an optional rejected/duplicate
recommendation must reference the affected work. Both reasons must be in the human-established contract.
A delegated closure is still created `pending`: the root approves it itself with
`resolve_descendant_workflow_decision` and its own session ID (the server rechecks the standing
authorization there), then executes it with `close_github_issue`. Executing it while pending refuses
with that exact step; a pending human-owned closure refuses with a statement that a person must
approve it. Approval at creation was considered and rejected, because it would bypass the
resolution-time authority recheck. An approved closure does not expire on age alone: its bindings
must remain unchanged, and execution re-reads forge evidence. Older control planes retain their age cutoff.
Existing issue/PR inspection, audience, assignment digests, exact snapshot, scope synchronization,
guardrails, durable dispatch fence and uncertain-result reconciliation continue to apply. Changed
delivery/disposition invalidates execution. Inspect uncertain outcomes; never replay a close or comment.
At the runner mutation fence, bounded closure rechecks its synchronized authority contract and
launch identity after forge inspection. A change refuses the close before recording an attempt;
`campaign_issue_closure_authority_changed` identifies the request, occurrence and revisions without
logging the issue payload or authority contents.

### Closure Proof Across Repositories (#4120)

When an issue's work items cite pull requests in the campaign's other boundary repositories, those
pull requests count toward its delivery proof. Each must be freshly observed MERGED, at an approved
head when its merge was gated, exactly as the issue's own repository's must:

- Merge gates a delivered attempt passed in any boundary repository are candidates, as the issue's
  own repository's are.
- The issue repository's runner verifies only that repository's pull requests (`delivery`), as
  before; it can't read another repository.
- Another boundary repository's pull requests are read again at request time, uncached, through a
  Location of their own repository (#4119). Only what that read returns MERGED into the
  repository's default branch, as a recorded delivery requires (#4070), is bound into the snapshot
  as `crossRepositoryDelivery`, with its head and merge commit, and into the evidence digest. A
  read that names no default branch (a GitLab merge request, an older runner) proves nothing, and a
  read that can't answer for every one binds none of them. The issue repository's runner also
  checks that each merge commit is contained in the default branch; that check isn't available
  for another repository here.
- Before execution they are read again the same way. Each must still read MERGED at the bound head
  and merge commit, or nothing is executed.
- A pull request in a repository outside the boundary still produces
  `pull_request_outside_repository`. A gap about another boundary repository's pull requests
  names that `repository`, and its summary and compact line write them as `owner/repo#n`.

Every other proof condition is unchanged. Single-repository campaigns read and bind exactly as before.

### Closure Proof Gaps

A completed or not-planned closure of an in-scope issue that the boundary delegates, but that fails
the proof above, keeps the person-owned route (#4058). Its authority reason is
`closure_proof_incomplete` rather than `outside_boundary`, and the server records what failed in
the snapshot's `deliveryGaps`. `deliveryFailure` holds their compact line,
`code[:workItemId][:#n,#m]` joined by `; `. The `request_github_issue_closure` response adds
`proofGaps`: the same gaps, each with a fixed `action` and a derived `summary`, and a sentence
saying a person now decides the request. A request whose gaps are fixed passes the proof, so it is
Orchestrator-owned and supersedes the person's pending request for the same issue.

| Gap | Action |
| --- | --- |
| `open_related_pull_requests` (numbers) | `wait_for_pull_requests`: each must merge or close |
| `attempt_awaiting_verification` (item) | `verify_child`: `verify_campaign_child` with that item |
| `attempt_open` (item) | `finish_attempt`: wait and verify, or end the attempt |
| `no_work_item`, `no_delivered_verification`, `work_item_not_delivered` (item) | `deliver_work_item` |
| `epic_tracking_history_unavailable` (item) | `person_decides`: this item predates delivery history, so it can't be confirmed as epic tracking only |
| `no_merged_delivery_pull_request`, `pull_request_outside_repository` (item) | `record_delivery_pull_requests`: the item's reported stage |
| `unmerged_pull_request` (item, numbers) | `wait_for_pull_requests` |
| `stale_pull_request`, `delivery_merge_unconfirmed` (item, numbers) | `request_again` |
| `disposition_unverified` (item when it has one) | `record_disposition` |
| `comment_unsafe` | `revise_comment` |
| `missing_work_item`, `work_item_outside_scope` (item), `delivery_not_verified_at_exact_head` (item, numbers), `fixed_by_completion_only`, `delivery_unverified`, `reason_unconfirmed` | `person_decides` |

Gaps name what failed; they never admit anything. They are derived from the same ledger, merge
gates and forge facts as the proof, which does not read them, and every failed proof has at least
one (`delivery_unverified` when nothing more specific applies). A merge the runner never confirmed
is named only when nothing else failed, since the runner is asked only then. `outside_boundary`
still covers a stale boundary, another repository, an issue outside the scope, a reason or
operation the boundary does not delegate (whose `deliveryFailure` reads `outside_boundary`, with no
gaps), and an admission bound to another boundary revision.

**Closure relatedness uses closing references and campaign history (#4403, #5100).** On runner
protocol 360+ (426+ for GitLab, `gitlabClosureCampaignPullRequests`), the server supplies
append-only campaign PR/MR identities. Every open campaign PR/MR remains a
gap, even without an issue mention. An outside PR/MR is related only when its forge closing references
include the issue. An unreadable closing-reference connection counts that PR as related; incomplete
or unreadable campaign history counts every open PR/MR as related. A bare outside mention or retained
timeline event is not a gap when both facts are known. Older peers retain the conservative mention
and timeline rule.

An existing campaign whose items predate append-only PR history remains in this conservative mode:
current stages cannot prove that a cleared PR was never part of the campaign. This can retain a
person-owned closure and bind its approval to all open PRs in the repository. The explicit human
approval still executes if those bindings remain unchanged. Falling back to mention matching would
allow a campaign PR with erased history and no mention to be incorrectly excluded.

Execution reads current campaign identities and forge closing references again using the same
predicate. New closed PR identities do not require reapproval; a newly related open PR does. The
approved snapshot remains immutable. Root and Location executions with this context use the existing
prepare/commit fence: after the forge read, the server rechecks scope, policy, authority, child work,
delivery and the dispatched campaign identities before allowing a write. A concurrent context
change refuses; no close or comment precedes the durable attempt fence.

**Epic tracking work uses server facts (#4403).** A completed epic without a fixed-by plan can be
proven by its in-scope members, all closed as completed and freshly read on the forge. Its own items
still need delivery proof unless the ledger proves they are tracking work: no open attempts,
delivered attempts, verifications, deliveries, PRs or recorded delivery-stage activity. Ended
tracking attempts alone do not disqualify an item. Titles prove nothing. Sticky activity and PR
history prevent cleared stages from qualifying; incomplete migrated history retains the ordinary
proof for all pre-history work, even without attempts: root-reported delivery stages or PRs could
have been cleared before upgrade. Campaign Status item states, counts, recovery and closure gaps use the
same predicate and the verified member-proven closure receipt. The old placeholder rule required
zero attempts, so it excluded tracking items whose tracking attempts had already ended.

An approved closure's issue-specific child digest preserves its binding when the child moves to
unrelated recorded work. New issue work, newly bound children and unconsumed issue-bound decisions
still invalidate it. Issue attempt identities remain bound even when a newly joined child ends
before execution, including when no child was live at approval. Prompt identities are captured at attempt boundaries: issue prompts admitted
before reassignment remain bound, while later prompts on the unrelated attempt do not. A prompt
in an unassigned interval cannot be attributed away from the issue. Missing boundary history or
uncertain attribution retains strict assignment binding.
Approved root notifications on protocol 360+ can promote the same durable queued command through
the existing steering lane at a safe tool boundary. Rejection retains queued delivery; uncertain
provider delivery is not replayed. Older runners keep queued continuation delivery.

### Decision Model Checks on Follow-Ups and Closures (#4104)

Two judgments the Orchestrator used to make alone are checked against the owner's request by the
Decision Model (`docs/decision-model.md`). Each runs only after the deterministic floor above has
admitted the request, never reads its text any other way, and may only refuse.

- **Follow-up relatedness** (`follow_up_relatedness`). After a bounded publication passes its
  structural floor (an accepted recommendation, origins in scope, capacity, a safe payload), the
  server first checks specific GitHub Actions job URLs (`/actions/runs/RUN/job/JOB`) in the sanitized
  payload (runner v351+). The exact job must point to a failed check run; the sanitized title or
  body must contain the check's forge-read name verbatim. Cancelled, skipped or passing evidence
  does not qualify. A verified
  failed merge group or required check of the origin item's recorded PR, on a head admitted for
  its child through a valid completed review session or consumed merge gate, admits relatedness without a model
  call. The admission records `failed_campaign_run` and the PR/head/run/job/check id and name; otherwise it records
  `decision_model` when admitted. Text alone, another PR, a passing run, unreadable evidence and
  older runners keep the ordinary check. All structural and publication floors still apply.
  One refusal is not a precedent for deferring other follow-ups: evaluate each independently.
  The server proves the payload names a real failing check, not causality. The Orchestrator's
  accept/adjudicate step and exact-payload publication review remain the semantic gate.
  The ordinary model reads the owner's own words, what their grant covers, the origin work and the follow-up.
  - `related`: the publication proceeds as before.
  - `unrelated`: it is refused back to the requester as the correctable `unrelated_follow_up` (a 409,
    nothing created), with the model's reason appended to the fixed sentence.
  - `uncertain`, or a failed check: the publication becomes the person's with the admission failure
    `relatedness_unconfirmed`.
- **Closure-reason choice** (`closure_reason`). For a closure whose proof rests on a disposition rather
  than delivery (a `not_planned` closure, or one naming a recommendation), after the proof passes,
  the model reads the issue, the stated reason and explanation, and the dispositions the campaign
  recorded.
  - `fits`: the closure proceeds as before.
  - `does_not_fit`: the request is refused (a 409, nothing created) with the model's reason.
  - `uncertain`, or a failed check: the closure becomes the person's with the gap
    `reason_unconfirmed` (`person_decides`).
  A closure proven by delivery or by its epic's members is not a choice of reason and is not checked;
  a closure with no proof keeps the human fallback above without a model call.

A refusal, an uncertain verdict or a failure sticks to the server-owned subject: the recommendation,
or the issue and the stated reason. A later request for the same subject with reworded text inherits
that outcome without a new model call, so rewording never buys a second verdict; the person deciding
the affected request is the only way past it. Checks of one subject run one at a time, so a request
sent while another is still being checked waits and inherits its outcome, and a confirmation never
outranks a refusal recorded for the same subject meanwhile. Each check's verdict, reason and failure class appear
in Campaign Status under Decision Model Checks, beside the follow-up or closure it affected.

### Closure Request Refusals

`request_github_issue_closure` tells three refusals apart before it does anything else (#3382). Each
returns a fixed sentence and an `errorDetails.code`, which the HTTP body carries as `code`:

- `issue_closure_request_invalid` (400): the request is malformed. `fields` lists each missing or
  invalid field (`requestId`, `issue`, `reason`, `explanation`, `evidence`, `comment`), whatever the
  scope holds.
- `campaign_issue_scope_missing` (403): the request is well formed, but the campaign has no
  authorized issue scope, absent or empty.
- `campaign_issue_outside_scope` (403): the request is well formed, but the issue is not in a
  non-empty scope. The sentence names the scope's revision, repository and up to 20 of its issues.

Both scope refusals carry `issue`, `scopeRevision` and `recovery`, and name the supported route to
add the issue:

- `owner_scope_review_or_proposal`: a campaign owner adds it in Campaign Status under Issue Scope,
  or the root proposes it with `request_campaign_issue_scope_change` for a person to approve. This
  is also the route under Full Control issue authority when the first message's scope grant failed
  or was uncertain, where an addition without lineage is the owner's one typed approval.
- `owner_scope_review_or_lineage`: under Full Control issue authority without a scope grant review,
  the root's proposal is admitted only with the lineage that authority accepts (see
  [Bounded Full Control Issue Authority](#bounded-full-control-issue-authority)); otherwise only a
  campaign owner can add the issue.
- `owner_scope_review_or_selection`: under Full Control issue authority with a scope grant that asked
  the campaign to choose issues, the root may also propose the issue as one of those choices. The
  grant's count and floors and the Decision Model's `scope_review` then admit it, refuse it or leave
  it to the owner, as described under the selection route above.
- `unavailable`: no one can change the scope right now, and the sentence says why: a participating
  runner below the scope-change protocol, or an active Orchestrator participant outside every Location
  of the campaign's repositories. The root leaves the issue open and reports it.

A scope refusal reads saved state only. It does not synchronize scope, inspect the issue, create a
decision, post a comment or close anything, and it logs `campaign_issue_closure_refused` with the
session, request, issue, reason, scope revision and recovery. Neither refusal grants or widens any
authority. A scope change and the closure stay separate decisions. Once the issue is in scope, the
closure is requested again and takes the existing closure decision under the owner current policy
assigns, with every inspection, revision, synchronization, conflict and replay check unchanged.

### Closure Refusal Reasons

A `refused` closure result always carries `refusal` (#4059): a `reason`, the related PRs it names,
the runner's sanitized and bounded message when there is one, `forgeWritten: false`,
`nextStep: "request_new_closure"`, and a derived `summary`. Every refusal precedes the runner's
mutation fence, so nothing was written; the approval is consumed and closing needs a new request,
whose snapshot carries `previousRefusal` so its reviewer sees why the last approval was used up.
Reasons are `repository_changed`, `issue_changed`, `related_pull_requests_changed`,
`closing_reference_changed`, `forge_evidence_changed`, `related_pull_request_open`,
`delivery_changed`, `campaign_authority_changed`, `mutation_fence_unavailable`,
`evidence_unavailable`, `runner_failed`, `runner_unreachable` and `unspecified` (a runner that
predates reasons). An `ok: false` runner reply without a classification records `runner_failed`.

The forge digest binds the issue's identity, contents, `updatedAt`, labels and assignees, and each
related open PR's number, address and closing reference to the issue. A related PR's title, body,
head and `updatedAt` are not bound: a push, a merge from the default branch or a body edit keeps an
approval unless it changes whether the PR relates to the issue or closes it, which refuses with the
PR named. A snapshot that an older runner took while related PRs were open was digested the old
way, so an upgraded runner refuses it as `forge_evidence_changed`, or names a set change; a snapshot
without related PRs digests the same either way.

Operational questions: why was this admission refused, who established its boundary, and which
scope revision was applied? `campaign_issue_admission`, `campaign_authority_evaluated`, and
`campaign_issue_scope_approved` provide entry point, request/occurrence, owner, reason and revision
fields; workflow audit and stored scope disposition retain the distinct human/agent identities.
No issue bodies, comments, prompts or credentials enter these diagnostic events.

### Execution-Target Refusal Reasons

Scope inspection, proposal inspection and synchronization retain the generic
`unsupported_execution_target` failure for older peers and may add a bounded
`targetFailureReason`: `runner_mismatch`, `unsupported_adapter`, `workspace_mismatch`,
`filesystem_mismatch`, `stale_network_policy` or `unsupported_host_boundaries`.
The control plane maps recognized reasons to fixed recovery guidance; unknown or
absent reasons keep the generic safe diagnostic. It never displays runner error text.
Older control planes ignore the optional refinement and keep the existing refusal.

The `campaign_issue_scope_refused` log includes the same reason alongside its
operation (`entryPoint`), request and session correlation fields. No placement values
or command output are added. These diagnostics do not modify saved placement,
runner isolation, scope authority or closure approval requirements.

### Owner Review of Lineage Requiring a Person (#4333)

Lineage that needs a person becomes the same single, person-owned Scope Approval: epic_not_authorized,
follow_ups_not_authorized, publication_unapproved, publication_authority_changed,
publication_approved_under_earlier_boundary, publication_approver_not_owner and selection_not_granted.
The server derives the cause, explains it in plain words and states any Maximum Issues increase.
Keep published follow-up lineage: only server-verified consumed payloads settle their reserved slots
on approval, so Maximum Issues counts the issue once. Denial changes nothing. Fixable errors
(for example follow_up_not_single, publication_not_consumed, publication_already_admitted,
payload_title_mismatch, payload_body_mismatch, payload_labels_mismatch and epic_members_unverified) remain refusals; correct them and retry. payload_read_failed means the published issue could not be read and verified; retry the read. Only trailing body whitespace is ignored; titles and labels stay exact. Older peers may report the generic payload_mismatch refusal.
Never supply an owner-review cause or a settled publication yourself.
