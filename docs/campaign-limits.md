# Campaign Limits

A human can establish an optional `control.boundary.budgetAuthority` for Full Control. It composes
with issue authority and evidence authority; it grants no filesystem, shell, network, integration,
scope, publication or review permission. Custom campaigns without a grant retain their existing
session limits. The foundation's authenticated owner, repository scope, policy revision CAS and
revocation checks apply. Only that authenticated human can change the envelope, including on a
stopped or used-up campaign ([Increasing a Campaign's Limits](#increasing-a-campaigns-limits)). Agent
config, ordinary prompts, defaults, replacements and restarts cannot mint it or erase its usage.

Protocol v218 supports optional cost, distinct tool-call, campaign-wide live descendant concurrency,
and accepted follow-up ceilings. Human Required rules and tighter user/session/organization limits
remain in force. Checkpoint amounts within a cost envelope are preauthorized notifications in the
projection; they do not produce repeated permission requests or authorize additional spending.
The preceding issue-authority contract is integrated before this feature is delivered on main.

## Durable Allocation and Accounting

`campaign_budgets`, `campaign_budget_members`, `campaign_budget_tool_calls`, and `campaign_budget_follow_ups` are a root-keyed
durable ledger. Root coordination, managed implementation/review workers, nested descendants,
replacement attempts and accepted follow-ups share it. Each session contributes its own monotonic
usage peak once. The recursive parent reservation charge is never added to that spend. Tool-call
identities are retained across history replacement, so replay is deduplicated and new calls still
consume allowance. Incomplete preauthorization tool history refuses protection. Transcript replacement or deletion cannot refund
previously observed peaks; this deliberately retains a conservative charge if history is lost or
cost is corrected downward. The UI calls it recorded spend, separate from the normal priced-cost
view with its billing provenance. A running Claude turn's open live estimate is added to its
worker's peak without being recorded, so the allowance, allocations and admission see a long turn
mid-turn, and settlement replaces the estimate with the provider total (#3196, see
`docs/usage-cost-aggregation.md`). Campaign Status says when recorded spend includes an estimate.

Outstanding allocations are the unspent portion of active workers' cumulative ceilings. Actual
usage plus outstanding reservations must fit the envelope. Admission and session insertion share
one SQLite transaction, so competing dispatches cannot reserve the same capacity. Deletion never
removes accounting rows. Terminal status and absent inventory do not release reservations. A
generation-bound runner checkpoint must cover durable final history and priced usage first;
usage, a completed receipt and reservation release commit together. Replay cannot release a
replacement's allocation. A cancellation without complete final usage retains its reservation.
The runner reports that checkpoint in its local history coordinates, and the control plane matches
it against the wire-projected history it hydrated.

A concurrency slot is separate from a reservation (#2940). A worker holds a slot until its provider
has retired. A terminal status alone is not proof: a runner reports a Stop as soon as it begins
closing the provider. The runner sends its final checkpoint only after retirement, so that
checkpoint, or a reconnect inventory without the session, releases the slot after a Stop,
verification with Stop and Archive, archival or provider exit, without reloading history and even
when its final usage has not settled yet. A pending, provisional or unretired stop keeps the slot.
A provider that exits by itself is reported at once (#4256): `completed` for a clean exit (code 0)
between turns, `failed` for a non-zero code, a signal, or a clean exit that cut a turn short. It has
retired only when its driver proves that every process it started, descendants included, is gone;
the runner then reports the checkpoint (#3788). A stopped provider follows the same rule (#4257): neither its
graceful close nor its root's exit retires it, because a descendant can outlive the root. Its
retirement ends only when the exact driver, after disposing it, proves its whole process tree gone
(the non-killing proof after the root's own exit, when its disposal failed). A parked or handed-off
provider follows it too. A driver that cannot prove that, or a proof that comes back false, keeps
the slot until a shutdown proves it. The runner records each retirement in progress durably: until it is proven,
no runner process, a restarted one included, attests a final checkpoint for that generation. A
runner shutdown that interrupts a retirement proves it only once every provider process tree is
reaped; it then stores the checkpoint, and the restarted runner's negotiated session snapshots deliver
it. Each provider of a generation needs its own proof, and a relaunch under the same generation
keeps the fence.

A runner that crashes, or whose shutdown cannot prove the reaping, leaves the fence behind (#4256).
Each fence records every runner process that has run a provider of its generation since the fence
was set, each with its provider-HOME lease evidence: its boot, its process start time, its launch
marker and its provider cgroup. A runner that relaunches the session under the fenced generation
adds itself. On startup, a restarted runner tries to prove every earlier runner on the list gone
with every process it launched. Only a whole-tree proof counts: the host has rebooted, or the
runner's provider cgroup is empty (or its unit was removed). Cgroup membership survives a child
that clears its environment; the launch marker does not, so a clean marker scan never releases a
slot. Once every earlier runner is proven gone, it lifts the fence and stores the final
checkpoint, which its negotiated session snapshots deliver, so the slot is released without a
history reload. Without that proof the slot stays held, and the runner repeats the same proof,
backing off to every ten minutes; a later proof reports the checkpoint at once. If its own provider
of that generation is still retiring, the fence passes to that provider's retirement instead. Only
host-native providers record this evidence. A fence that any of its runners could not record
evidence for (a WSL, container or cloud provider, a platform without it, or a fence an older runner
set) is never lifted by a later runner process, so its slot stays held. On a host without
delegated cgroup v2, only a reboot proves a crashed runner's providers gone.

A runner older than protocol 307 cannot prove any of this (#3788): it has no retirement fence
or process-tree proof, so its final checkpoint and a reconnect inventory without the session are
only attestations. The control plane records each worker generation such a runner serves: before sending it one,
when it registers, on each status or snapshot it sends, and, on upgrade, every live worker whose
runner it last saw at an older or unknown protocol. That generation's slot and reservation stay
held whatever that runner, or the same runner after an upgrade, later reports for it. A relaunch
under a new generation needs and gets its own proof.

### Releasing a Held Slot

Some held slots no automatic proof can ever free: a generation an older runner served, and a fence
that carries no process evidence. A runner from protocol 331 reports such a fence in its session
snapshots (`campaignRetirementHold`) once it was left by an earlier runner process and nothing of
the current process is still retiring that generation, with the reason `fence_without_evidence`, or
`unsupported_location` when the host can't record evidence for the provider's location (WSL, a
container or a cloud machine). Campaign Status lists these workers under **Held Slots**, and
`get_campaign` returns them as `budget.heldSlots`. Nothing ever releases one automatically: no timer,
startup, reconnect, upgrade or campaign completion (#4331).

Only the campaign's owner can release one, with **Release Slot** on the campaign's own Campaign
Status (`POST /api/sessions/<root>/orchestrator-campaign/slots/release` with the worker's
`sessionId`, the `generation` it was shown and a `reason`). No agent can, an Orchestrator under Full
Control included: the endpoint has no agent allowlist entry, tool, CLI command or workflow decision,
and refuses every agent credential. A release applies only to an ended worker whose stop is confirmed
and none pending, and only to the generation it names, so it can't free a relaunch. It stops nothing:
a provider that is in fact still running keeps running outside the concurrency allowance.

The release records who confirmed it, when and why (`budget.slotReleases`), and settles the worker's
reservation in the same transaction, exactly once: from the runner's final checkpoint for that
generation where one arrived, otherwise at the usage the control plane recorded, never below a
recorded charge. A repeated or replayed release returns the same record, and a proof that arrives
later settles nothing again. Raising the concurrency allowance is no longer needed to get past such a
slot.

In every case a worker's unspent reservation stays outstanding until its usage settles from the
durable checkpoint, exactly once. Every campaign read settles ended workers whose hydrated history covers
their checkpoint, so a campaign that held slots or reservations for already-ended workers is
repaired on its next read or startup without changing its allowance.

`allocate_campaign_budget` (CLI `campaign allocate --input '<json>'`) changes an existing managed
worker's absolute cumulative limits, for example `{"sessionId":"s_worker","costUsd":12,"toolCalls":300}`.
The exact authenticated Orchestrator must resolve to the same root and be allowed to read the
worker. This operation cannot enlarge the envelope, exceed an original tighter session
ceiling or reduce already spent usage. It needs no additional human confirmation. Live reservations
cannot be reduced until cancellation/completion settles; redistributing them sooner would reuse
capacity held by a provider with asynchronous configuration delivery. Failed delivery retains its
reservation conservatively. Reconnect reuses durable allocations rather than minting a new lease.
Registration redelivers the existing generation and absolute limits, including to terminal workers
whose first allocation was missed. Terminal delivery returns final evidence without resuming a
recovery queue. A definitively unsent restart restores the prior generation and pending checkpoint;
an ambiguous or accepted dispatch keeps its new generation fenced.

Accepting a unique follow-up work item consumes one durable count in the same transaction as the
ledger disposition. Duplicate acceptance is idempotent. Rejection, deletion or later cancellation
does not refund accepted work, and preexisting follow-ups count when the human establishes limits.
Publishing and admitting follow-up work still require their own authority contracts and gates.

### Recovering an Orchestrator That Used Up Its Allocation

The Orchestrator has an allocation like its workers. Reaching it, a running turn's estimate included,
stops the Orchestrator while the campaign can still have unallocated allowance. A stopped
Orchestrator can't call `allocate_campaign_budget`, so the campaign's owner changes its allocation
instead, with **Change Allocation** under **Campaign Allocation**, in the session's Guardrails or in
Campaign Status, and then uses **Restart Session**. If the amount they enter needs more than the
campaign has left, the same form continues to
[Increasing a Campaign's Limits](#increasing-a-campaigns-limits).

These amounts are separate:

| Amount | Meaning |
| --- | --- |
| Assigned | The session's cumulative allocation. A restart does not reset what counts against it. |
| Used | The session's own recorded usage, with the estimate for usage that has not settled. |
| Reserved | The unused part of the allocation, held until the session's usage settles. |
| Unallocated | Campaign allowance that no session has used or reserved. |
| Campaign Limit | The ceilings a person authorized for the whole campaign. |
| Session Limit | A limit set on the session itself before the allowance was authorized. An allocation can't exceed it. |

In a campaign with an allowance, Guardrails shows the limits the allowance sets as the allocation, not
as editable thresholds. A cost or tool-call limit the campaign does not allocate can still be changed,
but not cleared. Live Child Limit stays an ordinary setting.

The change is `POST /api/sessions/<root>/orchestrator-campaign/root-allocation` with `costUsd`,
`toolCalls` or both, and the `basis` it was chosen from: the dispatch `generation` and allocation
`revision` from `campaignAllocation`, and the campaign's `policyRevision`. Only the campaign's owner
can send it. No agent can, an Orchestrator under Full Control included: the endpoint has no agent
allowlist entry, tool, CLI command or workflow decision. In one transaction the control plane reads
usage and reservations again and:

- refuses the change if the allocation, the boundary or the run in `basis` is no longer current, so of
  two changes chosen from the same amounts only one applies, and a delayed copy of an earlier change
  can't undo a later one, even one that returned to the same amounts. Repeating the latest change does
  nothing;
- requires more than the usage already recorded, and at most that plus the session's own unspent
  reservation and the unallocated allowance. Workers' reservations are never used;
- keeps the original session limit, and refuses a decrease until the session's reservation settles;
- records who changed it, when, and both amounts (`budget.rootReallocations`).

This request never raises the campaign's ceilings, lowers recorded usage, resumes an exhausted or unavailable
allowance, or starts the session. If the machine is unreachable, a stopped session's change is saved
and its next launch carries it. A running session's change is refused while its machine is known to be
offline; if delivery fails anyway, the allocation stays reserved and is delivered on reconnect.

Restarting applies every ordinary restart check and admits the allocation again. A settled, stopped
Orchestrator reserves nothing, so another session can take the capacity before the restart; the restart
is then refused and the owner lowers the allocation. `POST /api/sessions/<id>/restart` accepts
`expectedCampaignGeneration`, which refuses a restart chosen for a run that was already replaced. Every
restart action in the web app sends it for a session in a campaign with an allowance.

Limitations: an Orchestrator that reached its own Session Limit can't be recovered this way, since no
control widens that limit. Workers' allocations are still changed only by the Orchestrator.

### Increasing a Campaign's Limits

The owner can authorize higher cost and tool-call ceilings for a Full Control campaign that already has
an allowance, however it was started, a schedule included. The Orchestrator can be running, stopped or
out of allowance. Unlike an allocation, which divides the ceilings, this is a new authorization to spend.

Under **Campaign Allocation**, in Guardrails or Campaign Status, there are two ways in:

- **Change Allocation**, with more than the campaign can cover. The form then asks the owner to confirm
  the campaign totals that amount needs: the Orchestrator's new allocation plus everything other
  sessions have used and reserved. The totals are filled in, and the owner can enter higher ones to
  leave room for new workers and reviews.
- **Increase Campaign Limits**, to raise either ceiling or both without changing the allocation.

Both show each current and proposed total before anything is saved. For example, a campaign capped at
$90 and 2,000 calls has an exhausted Orchestrator, and its other sessions account for $30 and 1,000
calls. Giving the Orchestrator $200 and 10,000 calls needs campaign totals of $230 and 11,000 calls.
Saving starts nothing; the owner then uses **Restart Session**, with every ordinary restart check.

The request is `POST /api/sessions/<root>/orchestrator-campaign/budget-increase`:

| Field | Meaning |
| --- | --- |
| `costUsd`, `toolCalls` | The new campaign totals, not amounts to add. One or both. |
| `rootAllocation` | Optional `costUsd` and `toolCalls` for the Orchestrator, in the same step. |
| `basis` | What the owner was shown: the `generation`, `revision` and `policyRevision` of an allocation change, and the allowance's `ceilingRevision`. |

Only the person who authorized the campaign's Full Control can send it, while they still own it. Agent,
Assistant and runner credentials are refused, and there is no agent tool, CLI command or workflow
decision for it. In one transaction, so that all of it applies or none does, the control plane:

- refuses the increase if the ceilings, the allocation, the run or the policy changed since `basis`. Of
  two increases confirmed from the same amounts only one applies. The same request sent again, because
  its answer was lost, does nothing;
- requires each named total to be above the current one and to cover all recorded usage and
  reservations, and requires a ceiling that no longer covers them to be raised too. There is no other
  upper limit, and a campaign without one of the ceilings can't gain it here;
- applies the Orchestrator's allocation under the same rules as an allocation change, its original
  Session Limit included;
- makes a used-up allowance active again. It never resumes one that was revoked or whose cost can't be
  accounted for;
- records who increased the limits, when, both sets of totals, and the run and revisions they were
  confirmed from, in `campaign_ceiling_increases`. `get_campaign` and Campaign Status show the latest
  (`budget.ceilingIncreases`).

Everything else stays: recorded usage and its peaks, workers' allocations and reservations, concurrency,
follow-up and issue limits, scope, decisions, and the schedule and its limits for later runs. The policy
revision stays too, so no approval is revoked, and work already bound to the campaign's authority, such
as a queued continuation, a prepared media review or an issue closure in progress, still holds. A
nested Orchestrator's stored policy keeps the snapshot it launched with, as after any control change;
the allowance it works under is the campaign's current one.

`ceilingRevision` counts changes to the ceilings instead. Turning on Full Control again in Orchestrator
Controls binds it into the reviewed digest, and `orchestrator-campaign/control` takes it as
`expectedCeilingRevision`, so a Full Control change prepared
before an increase is refused rather than lowering the ceilings again.

Limitations:

- An Orchestrator's own Session Limit, an organization's daily limit and an Assistant thread's cap still
  apply. An increase can't exceed the thread's cap.
- Custom campaigns have no allowance to increase, and an allowance can't be added to a stopped campaign.
- Only cost and tool calls can be increased here. Limits can't be lowered this way.
- An issue closure in progress on an older runner can still be refused if another synchronization
  reaches that runner between the increase and the closure's last check. Update the runner, or request
  the closure again.
- If the campaign's boundary trails issue scope its owner approved, the increase leaves that as it is.
  The owner's next message or restart restores the boundary, with the new limits. If it couldn't be
  restored, for example because the scope exceeds Maximum Issues, the increase is refused.
- The form appears only when the control plane reports `budget.ceilingRevision`.

## Follow-Up Approval Limit

`acceptedFollowUps` is an approval threshold, not a hard cap (#2940). Up to it, the Orchestrator
accepts follow-ups on its own. Past it, accepting one (`record_campaign_plan` with a follow-up
item, or `adjudicate_campaign_recommendation` with `accepted`) is refused with a
`campaign_follow_up_admission` decision that the server creates for exactly that recommendation
or work item key. The decision is always the Human's: the Orchestrator cannot resolve it as a
parent gate, as a person or by consuming it, and agents cannot request one. Once the person
approves it, accepting the same follow-up again admits it once and consumes the approval in the
same write. A denial keeps that follow-up refused, by name, until the person raises the limit.
While a decision is pending, accepting the follow-up again names it instead of asking twice.
Each follow-up the person admits this way adds one slot to the boundary's Maximum Issues, so its
issue is not then refused by a limit derived from the follow-ups it passed.

The approval binds the follow-up's complete identity, not just what the card shows: a SHA-256 of its
recommendation or work item key, the recommendation's full recorded title, the item's full title
and its issue (`identityDigest`). The card's titles are bounded to 200 characters for display only.
A follow-up admitted past the limit stays bound to that identity. Retitling it or changing its
issue, through the plan or the work item route, is a decision of its own that names the approval it
`revises`. Accepting another recommendation into it is one too, marked `rebinds`: the card names
that recommendation and says it replaces the approved follow-up. Approving either applies that
change once. An approved change is not another follow-up and adds no issue slot. Follow-ups
accepted under the limit stay the Orchestrator's to change.

The campaign owner changes the limit in Campaign Status (`POST
/api/sessions/:id/orchestrator-campaign/follow-up-limit`, Human-only, no agent allowlist entry):
raise it, lower it, or clear it. Only the person who authorized the current boundary can change it,
compare-and-set on the policy revision. The boundary is re-minted around the new limit in the same
transaction as the allowance, as a Human scope approval re-mints it (#3778), so the campaign keeps
a current boundary. Raising the limit raises Maximum Issues by as much, clearing it lifts Maximum
Issues to its ceiling of 100, and lowering it changes neither. Lowering below the accepted count
revokes nothing: only the next follow-up needs approval. Like any boundary change, saving revokes
every unconsumed decision; the Orchestrator requests again what it still needs. On a campaign still
waiting for its first message, the edit makes the follow-up limit explicit, so that message keeps
the person's limit (an explicit 0, or No Limit left omitted) rather than deriving one.

## Unsupported Accounting and Overshoot

Only managed Claude Code and Codex App Server workers can enter a protected campaign. Session cost
protection requires an available rate for the exact selected model. Native TUI, adopted/unmetered
launches, Codex Exec and unadmitted external reviewer subprocesses are unsupported. Under a cost
ceiling, mixed priced and unpriced records stop further protected admission, rather than displaying
unknown cost as zero. Without a cost ceiling (#2940) unpriced usage, live or settled, stops nothing:
the campaign keeps counting tool calls, any tool-call ceiling stays enforced, final usage settles at
its recorded cost, and the projection reports `costAccounting: "unavailable"`. That availability is
durable: the campaign records the first unpriced record, settled or live, and never clears it, so
deleting an unpriced member cannot make the total read as priced. Controlled and media
review jobs keep refusing unpriced settlement, because each reserves its own cost bound. Cost
checkpoints need a cost ceiling; a launch naming checkpoints without one is refused. An
exhausted, revoked or accounting-unavailable envelope cannot be reset by toggling mode or restart.

Production reviewer adapters call `SessionsService.campaignBudgetWorkerPreflight(campaignId, worker)`.
`{kind:"managed",sessionId}` must identify an already admitted same-root worker with available
allowance. `{kind:"external"}` always refuses with an explicit unsupported-readiness explanation.
A manual cross-model review launched by a shell is **not** trustworthy aggregate accounting and
must never be used as proof that a bounded production path is unattended-ready. This API does
not intercept arbitrary shell subprocesses or turn their cost into managed usage; such launches
are outside the supported protected-worker contract. Provider child usage already included in a
parent total is not billed twice; independently reported managed sessions count separately.

## Review Sessions and Historical Review Jobs

Campaign members use `request_review_session` (`wollipog review session run`) for their own
pushed PR. Admission reserves campaign allowance and actual managed Session usage settles against
it, including unsuccessful attempts. Default reservations divide the unreserved allowance among
free worker slots plus one review claimant per authorized worker slot, less reviews whose
reservations are still active (#4545). Default workers therefore leave review capacity even when
all worker slots are filled. Each admitted review reduces the remaining review claimants, so
concurrent reviews share that capacity. Reviews always count at least two claimants so additional
PR or image reviews can still run after one review per worker. Explicit worker caps
are unchanged and can still exhaust the allowance; no default can admit work when the remainder
cannot fund it. Integer shares round down, with a minimum of one tool call when a whole call is
available; a last indivisible call cannot also be held back for another review. The
requester's own human cost ceiling only lowers that share. Admission still checks every reservation
against the unreserved allowance in the insertion transaction, and a review that reaches its
reservation stops like any member. The reviewer's exact harness/model/effort, read-only snapshot
and round/attempt limits remain enforced. Review approval grants no human approval, merge authority
or passing checks. Optional review-session citations at merge gates are verified by the server.

A stopped worker retains its previous allocation. If other reservations make that allocation too
large to restart, lower it with `allocate_campaign_budget`; if exhausted, increase it instead.
Keep it within the remaining allowance and above its spent usage, then retry. A restart never increases the campaign allowance or reclaims capacity
from a live worker.

Protocol 254 retires the older bridge and campaign review job tools, CLI commands and native
executors. Follow the [upgrade order](./agent-control.md#retired-review-jobs): drain with the prior
runner, upgrade the control plane, then upgrade the runner. New runners explicitly refuse older
control planes and unfinished or unverified legacy execution. Drained terminal unpriced receipts
permit upgrade and replay unchanged; they retain unknown costs and reservations. Reconnect never redispatches a legacy
job. Cancellation does not refund possible launched usage.

Historical campaign job ledgers, immutable dispatch-owner daily costs, receipts and archive reads
remain. Only authenticated owning-runner updates can settle them; duplicate receipts cannot charge
again, and old charges survive root/worker deletion. Missing or unpriced usage remains unavailable
with its reservation retained. No agent supplies a cost JSON assertion or repairs accounting by
deleting state. A human must replace an obsolete `budgetAuthority.controlledReview` boundary;
retirement grants no new authority, profile, budget, sign-in or provider access.

The removed executors make extra unsandboxed admission-context recording for legacy jobs moot.
Current review sessions retain their own admission and usage evidence.

Managed evidence workers retain the active preflight snapshot (including dispatch generation).
After normal terminal usage settlement, `campaignBudgets.completedAttestation(sessionId)` returns
an immutable server receipt/digest for historical quality proof. It grants no new admission,
media access, verdict submission or owner resolution. Current owner, boundary, source, scope,
expiry, revocation and applicable action allowance must still be checked separately.

Reaching an allocation stops its worker without repeatedly asking to continue. Reaching an
aggregate ceiling, losing pricing, or revoking the grant stops protected participants and reports
incomplete work. Admission resumes only where existing authorized allowance remains and the
worker has a valid reservation. Session guardrails and organization daily limits may stop it sooner.

These are admission limits with best-effort cancellation, **not a hard monetary cap**. Provider
usage arrives after work has begun; cancellation and reconnect take time, in-flight requests may
finish, and token-rate estimates may differ from the final invoice. Previously admitted work can
overshoot. Nothing here can guarantee cancellation of an unmetered external process.

## Diagnostics

Campaign Status distinguishes Campaign Allowance, Session Limits, Recorded Campaign Spend,
Outstanding Allocations and Unallocated Allowance. `get_campaign` returns the same budget view
and accounting policy. Cost-bearing budget details are omitted when the root's audience cannot
read every contributing worker, preserving existing cost visibility.

Structured events `campaign_budget_allocation` and `campaign_budget_admission_stopped` identify
the campaign root and worker. To investigate an incomplete campaign, read `budget.state` and
`budget.reason`, then compare recorded spend, outstanding capacity and the worker's allocation.
Do not raise an envelope from an agent or acknowledge unpriced usage as zero.
