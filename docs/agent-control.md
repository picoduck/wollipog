# Agent Control CLI and MCP

Contributor review sessions (protocol 363+) are explicitly requested with `mode: "contributor"`.
They use the same account, budget, isolation, validity and review-run accounting as own-PR
sessions. The runner verifies the registered base repository and open PR/MR's pushed SHA,
fetches its forge-owned PR ref from that base repository, and checks the fetched SHA before
creating the private checkout. Fork URLs and contributor configuration are never fetch inputs.
Optional `reviewer: {harness, model, effort}` selects a supported native Codex or Claude Code
reviewer, without changing worker configuration or granting same-family consent. Unavailable
selections and older peers refuse explicitly. Selection cannot override a captured campaign
policy or current owner-configured reviewer; a conflicting harness/model/effort is refused.
Callers must compare the reviewed SHA with the
current forge head before acting; a review does not authorize publication or merge.

Wollipog protocol v100 gives each native host session a purpose-specific control credential. The
runner sends only its SHA-256 digest to the control plane and waits for an exact positive
acknowledgement before the CLI or MCP server makes its first request. Stopping the session makes
the credential unusable; deleting it cascades the hash row and removes runner-local state.

The credential transport follows the runner's execution-isolation boundary:

| Execution path | Credential location and transport |
| --- | --- |
| Native host, `provider` isolation | **Runner memory only.** Provider-spawned CLI/MCP re-entries carry a random relay key and session-bound loopback endpoint. The runner pins the control-plane origin, supplies its memory-held bearer and exact-session actor header, and returns the response. The key is not accepted by the control plane. On Linux the CLI reaches the same relay through a FIFO channel instead, so it also works inside a provider sandbox that refuses every socket (see "CLI Inside a Provider Sandbox"). |
| Native host, `bwrap`, Seatbelt, or Windows Job isolation | Mode-0600 runner-state token and exact-hash acknowledgement files, passed by path to the re-entry. |
| Verified Direct WSL Orchestrator | The Windows runner owns and rotates the registered credential; the provider sees only the mode-0600 copy inside its private bwrap `/tmp`, through the attested target-local bridge described below. |
| Container, cloud, generic Direct WSL, and other non-host paths | Agent Control is not injected. |

Provider-mode provisioning removes any token or acknowledgement file left at the session paths
before launch. Reading, replacing, or deleting those paths therefore cannot reveal or select the
credential the runner registered. The opaque relay key intentionally reaches the same Agent
Control surface the CLI/MCP exposes; the control plane still enforces its closed method/route
allowlist. The key cannot authenticate a direct control-plane request or outlive the runner
listener. Launch and resume re-register the
memory-held credential behind a fresh positive-acknowledgement fence. A runner restart forgets it,
mints and registers a new credential during the next launch, and publishes a new relay endpoint.

Native Antigravity uses a mode-0600 relay key file in runner state. The ACP stdio descriptor
and the provider process environment carry its path. The subprocess uses the same loopback relay
as other MCP adapters, and the CLI can still use the FIFO. Session cleanup and runner startup
remove the file. The file is readable by the runner's OS user in provider isolation, and its key
authenticates only to that session's runner relay.

A registration can be lost in transit, for example in a control-plane reconnect. Until the control
plane acknowledges or rejects the session's current credential, the runner re-sends that
registration every two seconds and again each time it registers with a control plane (#1841). A
relayed request already waiting on the fence therefore still succeeds. An answer neither readies nor
revokes the current credential when it names a superseded credential. The same holds when it
answers a frame sent before a relaunch re-armed the fence with the same credential. The control
plane answers each frame in order on its socket, so the runner counts the answers still owed. When the relay cannot serve a request, it
answers `503` with the runner's error, such as `Agent Control credential was not acknowledged within
10 seconds`. It does not close the connection without a response.

The runner injects these non-transcript environment values at launch:

- `WOLLIPOG_CONTROL_PLANE_URL`: HTTP origin for the session's control plane.
- `WOLLIPOG_SESSION_ID`: the principal and ownership scope of every request.
- `WOLLIPOG_SESSION_TOKEN_FILE`: protected bearer source outside native provider mode; never pass
  its contents in argv.
- `WOLLIPOG_SESSION_CREDENTIAL_READY_FILE`: file-mode runner/control-plane registration fence.
- `WOLLIPOG_AGENT_CONTROL_RELAY_ENDPOINT`: native provider-mode, session-bound runner listener.
- `WOLLIPOG_AGENT_CONTROL_RELAY_KEY`: native provider-mode opaque relay authorization; it is not a
  control-plane credential.
- `WOLLIPOG_AGENT_CONTROL_RELAY_FIFO`: native Linux provider-mode FIFO channel directory for the
  same relay. Only the CLI reads it; the MCP adapter keeps the loopback endpoint.
- `WOLLIPOG_CLI`: directly executable session CLI launcher on POSIX and WSL.
- `WOLLIPOG_CLI_ARGS`: the empty string on POSIX and WSL, where the launcher already carries its
  re-entry arguments, so `"$WOLLIPOG_CLI" $WOLLIPOG_CLI_ARGS session list --json` adds nothing.
  Native Windows retains a JSON-encoded re-entry argument array. The launcher never contains a
  bearer credential.

The standalone installer publishes the same verified SEA bytes as both `wollipog-runner` and
`wollipog` (`wollipog.exe` on Windows). The invocation name selects the user-facing CLI; no Node
runtime or second download is required. A paired-device client may instead set
`WOLLIPOG_CONTROL_PLANE_URL` plus `WOLLIPOG_TOKEN` or `WOLLIPOG_TOKEN_FILE`. Device calls remain
human-principal requests and do not send an agent-session claim header.

## CLI Inside a Provider Sandbox

Every Codex worker mode except full access and the Orchestrator preset runs shell commands in
Codex's sandbox with network access off, and so does full access while the session owns a managed
worktree, which narrows it to on-request. On Linux (codex-cli 0.162.1) that is bubblewrap with
`--unshare-net` plus a seccomp filter that refuses `connect()` for every socket family, so the
loopback relay and any Unix socket are unreachable: the CLI failed with
`connect EPERM 127.0.0.1:<port>` (#3270). MCP servers run outside that sandbox, which is why the MCP
tools kept working.

On native Linux in `provider` isolation the runner therefore also serves each session's relay
through FIFOs in its own state directory, and injects that directory as
`WOLLIPOG_AGENT_CONTROL_RELAY_FIFO`. Opening a FIFO is not a socket operation, and the kernel opens
FIFOs for writing on read-only mounts, so the CLI reaches the runner from the workspace-write and
read-only sandboxes alike. The channel carries exactly the relay frame the loopback listener carries:
the relay key authenticates it, and the runner pins the destination and supplies its memory-held
bearer. A wrong key is refused before anything reaches the control plane.

What the sandbox gains, per Codex mode, is only `open()`, `read()` and `write()` on FIFOs the runner
created in that one directory:

| Codex mode | Before | After |
| --- | --- | --- |
| Auto-review (default), on-request, untrusted, on-failure, legacy workspace-write | No sockets; writes in the workspace and permitted temporary directories | Unchanged, plus the session's FIFO channel |
| Read-only | No sockets; no writes | Unchanged, plus the session's FIFO channel |
| Full access without a managed worktree, Orchestrator preset | Network on | Unchanged; the CLI takes the FIFO channel there too |

No network access, writable root, socket, port, seccomp rule or namespace setting changes. The
channel directory is not added as a writable root. When runner state is outside the policy's
existing writable roots, the sandbox cannot create files there. Codex's built-in `:workspace`
profile permits `/tmp`, so state deliberately placed there retains that existing write permission.

Every other session's sandboxed commands run as the same user and can read the whole disk, so a
channel must not be findable. The channel layout:

- One directory per session, named after the session plus a random 128-bit suffix that only that
  session's environment carries, inside a base that cannot be listed (0300). Knowing a session id
  is therefore not enough to reach its doorbell or exhaust its exchange limit.
- Each directory is mode 0300 too, so a process can open a name it knows but cannot list the
  directory.
- The doorbell FIFO is write-only (0200) once the runner holds it open, so the nonces posted to it
  cannot be read back.
- A client writes one `{"nonce":"<32 hex>"}` line in a single atomic write. The runner creates
  `<nonce>.res` and then `<nonce>.req`.
- The client opens the response for reading, writes one newline-terminated frame to the request,
  and keeps the request open until the response ends. Closing it early cancels the relayed request,
  as a closed socket does.
- The runner unlinks both names when the first request byte arrives.

Limits:

- At most 16 open exchanges per session; a further nonce is ignored and its client gives up after
  10 seconds.
- 10 seconds for a client to arrive.
- 60 seconds from the first request byte to the end of the frame, so a single byte cannot hold a
  slot for the whole exchange.
- 300 seconds for a whole exchange.
- The loopback relay's frame bounds.

An exchange that misses a limit is abandoned and its FIFOs removed. Session end removes the
directory, and the base goes with the last channel. Runner shutdown removes everything
synchronously, because an unlistable directory left behind would block an ordinary recursive
delete of the data directory. Runner startup sweeps whatever a killed runner left.

Where no channel is established (macOS, Windows, runner `bwrap`/Seatbelt modes, or a failed
setup), the Artifact Guidance of a Codex session other than the Orchestrator preset stops offering
the CLI. It names `attach_session_artifact` when the session has its `wollipog` MCP server, and
otherwise says that file attachment is unavailable. A CLI call that still meets `EPERM` names the
sandbox as the cause and points to the MCP tools.

### Browser Preflight

A browser capture of a local app fails in the same sandbox with `connect EPERM`, which reads like an
app that is not running (#3367). `wollipog browser preflight --port <port>` tells the cases apart
before a capture starts. It opens a TCP connection to `127.0.0.1` and `::1` on each named port (at
most eight), sends nothing, accepts no other host, and changes no permission, setting or network.

It has to run inside the boundary it describes, so it is a CLI command with no MCP equivalent: the
runner and its MCP servers run outside that boundary and would report access the command lacks. For
the same reason its result covers only commands run the same way, not a browser that an MCP server
provides. The Direct WSL bridge refuses the command, because it runs CLI requests on the Windows side,
outside the WSL command's boundary.

| Outcome | What was observed | What it means |
| --- | --- | --- |
| `listening` | A connection was accepted | Something listens there. It may not be the intended app, and a later command may still be refused |
| `no_listener` | Refused, on the runner's own network | The app is not listening. No permission change is needed |
| `socket_denied` | `EPERM` or `EACCES` | The command boundary refused the connection. The app's state is unknown |
| `network_isolated` | Refused or unreachable, in another network namespace | An app outside that namespace is not visible, running or not |
| `no_listener_or_isolated` | Refused, and the namespace could not be compared | Either of the two above |
| `inconclusive` | A timeout, another error, or addresses that disagree | Nothing is claimed |

Refusal alone does not prove that the app stopped: `--unshare-net` without the seccomp filter hides a
host listener behind the same `ECONNREFUSED`. The runner therefore puts two facts in each native
session's environment, and the command compares the first with its own `/proc/self/ns/net`:

- `WOLLIPOG_RUNNER_NETWORK_NAMESPACE`: the runner's network namespace (Linux only).
- `WOLLIPOG_SESSION_NETWORK`: `inherit` or `deny`, from the runner's `executionIsolation.network`. A
  native Agent TUI does not get it, because Codex's own configuration governs that TUI's approvals,
  and the launch drops any value that the runner itself inherited.

For `socket_denied` and `network_isolated` the report adds `approvalRoute`. The runner answers it, on
the session's relay (the FIFO channel where there is one), from the approval policy it sent Codex
with the running turn, once Codex has confirmed that turn. The saved permission mode is not used: a
change to it is visible at once but applies only from the next turn. `available` means a request can be
made, never that it will be granted:

| Running turn | `approvalRoute` |
| --- | --- |
| `WOLLIPOG_SESSION_NETWORK` is `deny` | `unavailable`: an approved command stays inside the runner's boundary |
| Codex with `on-request`: auto-review, on-request, workspace-write, read-only, and full access while the session owns a managed worktree | `available`: an exact command may ask with `sandbox_permissions: "require_escalated"` |
| Codex with `never` (other full access), or the Orchestrator preset | `unavailable`: the turn accepts no command approval |
| Codex with `untrusted` or `on-failure` | `unknown`: Codex decides when to ask |
| Another harness, no confirmed running turn, no relay (`bwrap` and `seatbelt` isolation), a native Agent TUI, or an older runner | `unknown` |

`unknown` is reported as unknown and never as permission. An allocated port block is reported apart
from access to its ports. Reports contain no paths, credentials or account identifiers. Codex
sessions other than the Orchestrator preset, and any session whose runner boundary denies the
network, get a one-paragraph pointer to the command in their launch guidance.

Under that seccomp filter, Node cannot identify a socketpair as its standard output and silently
discards what it writes there. Node's own `child_process` pipes are socketpairs, so a Node program
that spawns the CLI inside the sandbox must give it a real pipe or a file. A shell pipeline or
command substitution already does, as does Codex's own command runner.

`agent-control-sandbox-cli.integration.test.ts` proves the explicit bubblewrap profiles on a real
kernel in the Platform Isolation Ubuntu job, which requires all three modeled cases without skips.
Additional variants run the same probes under the real `codex sandbox` when it is available.
The Codex Sandbox workflow pins 0.162.1 and 0.163.0 and requires all six cases without skips, both
with ordinary parent configuration and with a deliberately malformed parent configuration.

The read-only FIFO fixture lives outside `/tmp`; the test separately verifies that real
`:workspace` permits temporary writes and `:read-only` refuses them. Synthetic `HOME`, `CODEX_HOME`
and `TMPDIR` values prevent operator configuration from changing the measurement. The capability
probe and actual command use the same working directory, profile and synthetic environment.
Diagnostics identify the measured version, profile and fixture locations. If neither the checkout
nor `HOME` can hold a fixture outside `/tmp`, the real workspace case explicitly skips; the native
CI job treats that skip as a failure rather than coverage.

## Commands

```text
wollipog session list [--archived] --json
wollipog session get ID --json
wollipog session events ID [--after SEQ [--event-epoch EPOCH]] [--limit COUNT] --json
wollipog session create --runner ID --agent ID (--workspace ID | --path PATH) [--prompt TEXT] [--model MODEL] [--effort EFFORT] [--cost-budget USD] [--max-tool-calls N] [--max-child-sessions N] [--work-item CAMPAIGN_WORK_ITEM_ID] [--provider-account ACCOUNT_REF] --json
wollipog session accounts --runner ID --agent ID [--workspace ID] [--model MODEL] --json
wollipog session prompt ID TEXT --json
wollipog session steering ID --json
wollipog session steering-get ID SUBMISSION_ID --json
wollipog session resolve-steering ID SUBMISSION_ID queue_again|dismiss --json
wollipog session wait ID [--for STATE,...] [--timeout MS] [--interval MS] [--full] --json
wollipog session stop ID --json
wollipog session restart ID --json
wollipog session archive ID --json
wollipog session guardrails ID [--cost-budget USD] [--max-tool-calls N] [--max-child-sessions N] --json
wollipog worktree create [--session ID] --branch NAME [--base REF] --json
wollipog worktree attach [--session ID] --path PATH --json
wollipog worktree select [--session ID] --path PATH --json
wollipog worktree discard [--session ID] --path PATH --json
wollipog worktree delete-refs [--path PATH] --ref REF=OBJECT_ID [--ref REF=OBJECT_ID ...] --json
wollipog artifact attach --file PATH [--name NAME] [--session ID] --json
wollipog pr wait PR [--repo OWNER/NAME|GITLAB-HOST/GROUP/PROJECT] [--head SHA] [--timeout MS] [--interval MS] [--any-failure] --json
wollipog review session run --repo OWNER/NAME|GITLAB-HOST/GROUP/PROJECT --pr N --head SHA --brief-file PATH [--full-reason TEXT] --json
wollipog review session get REVIEW_SESSION_ID --json
wollipog review session list [--limit N] [--cursor REVIEW_SESSION_ID] --json
wollipog review session cancel REVIEW_SESSION_ID --json
wollipog decision request --request-id ID --resource-key KEY --snapshot JSON [--body-file PATH] --json
wollipog decision get OCCURRENCE_ID --json
wollipog decision consume OCCURRENCE_ID --snapshot JSON [--body-file PATH] [--action JSON] --json
wollipog decision reconcile OCCURRENCE_ID --snapshot JSON --json
wollipog admin <pairing-url|status|user list|device list|device create|device revoke|runner-credential ...> [--json]
wollipog service <install|status|restart|logs|upgrade|uninstall> [options]
wollipog doctor
wollipog update
wollipog pair <create|list|revoke|url> [options]
wollipog help [doctor|update|pair|service|admin|session|worktree|artifact|decision|pr|review]
```

`wollipog pr wait` (MCP `wait_pull_request`, #3081) blocks until a GitHub pull request's required
checks pass or fail, GitHub marks its merge-queue entry `UNMERGEABLE` (`queue_failed`) or the entry
leaves the queue unmerged (`queue_ejected`), it
merges or closes, its head moves away from `--head`, or the timeout expires, then returns one bounded
summary. It runs in the runner-side process, not the model: no model request happens while it
waits. It reads GitHub through the local `gh` login and never writes, so it needs no control plane,
session credential, or protocol bump; an older runner simply lacks the command. A Direct WSL
Orchestrator's broker runs it with the distro's own `gh`, never the Windows host's, and its bridged
CLI form needs `owner/name#number`, a URL, or `--repo`; closing the bridged connection cancels it. Required checks are
the union of the base branch's active ruleset `required_status_checks`, classic branch protection,
and any reported check GitHub marks required; a check run and a status context sharing a required
name must both pass, a name restricted to an app (`integration_id`, `app_id`) counts only that app's
check runs (every such app must report), and the newest run of a name (by check run id) wins.
Check contexts are read in pages of 100, up to ten pages per commit; past that, a pass also needs
GitHub's `mergeStateStatus` to confirm it, because an unseen context could still fail. A required check with no reported run is `pending`
(`reported: false`), never passing, and a base whose rules require nothing returns
`no_required_checks` at once. A failed rules read cannot prove that a base has no required
checks. GraphQL answers carrying errors cannot establish a verdict. A queue
entry that disappears without a merge is reported as `queue_ejected` only once it has stayed missing
for 10 seconds. The same query reads the latest merge-queue timeline event and the latest force push
(#3712), so a call that starts after GitHub removed the entry also reports `queue_ejected`, confirmed
over the same 10 seconds from its first observation (a different removal restarts the interval), with
`mergeQueueRemoval` carrying GitHub's `reason` and `removedAt`. The removal counts only when it is
the latest merge-queue event, no force push happened at or after it, and the open head has a check
suite created for the pull request's own head branch after the latest force push (or in its second
when that push left this very commit) and before the removal; a suite's time is its creating push or
event, so a delayed or re-run job cannot move it. A pull request never enqueued, one queued again, or a head pushed after the removal (including
a commit already tested on another branch) keeps reporting its own checks. A failed merge-group check alone never ends the wait (#3121): when an entry ahead
caused it, GitHub drops that entry and rebuilds this one's group on a new commit, so the wait keeps
reading until GitHub itself gives up on the entry or it merges; `--any-failure` applies to the head's
checks only. GitHub waits and CLI repository lookup share a deadline of 1 ms to 3 hours
(default 4 minutes). The runner aborts reads still in flight at the deadline. Each transient
failure that prevents a complete observation increments `transientErrorCount`. The runner retries
with jittered backoff until the deadline. Authentication, permission and missing-resource errors
end the wait immediately. A timeout during an outage sets `forgeDegraded` and includes the last
complete observation, or `observation: null` if none completed. An in-flight read cancelled at the
deadline does not count as a forge error. The last observation can predate the deadline by a
polling interval. Polling intervals range from
10 seconds to 10 minutes (default 30 seconds). Lists are capped at 30 required checks and 20 failed jobs.

MCP `park_on_pull_request` (#4071, protocol 272) lets a session stop waiting inside a turn. The
session names its own enqueued GitHub pull request and exact head, gets a watch back, and ends its
turn. The control plane stores the watch (`POST /api/sessions/:id/pull-request-watch`, own session
credential only) and sends `pull_request_watch_start` to the session's runner. The runner repeats
3-hour `wait_pull_request` waits through its own read-only `gh` login and reports the first outcome
other than `timeout` (`merged`, `closed`, `queue_failed`, `queue_ejected`, `head_changed`, or for a
pull request that is not queued, its checks' outcome) in `pull_request_watch_update`. The control
plane accepts only the first report from the watch's runner, then wakes the session once: an idle
session receives one durable `[Wollipog Pull Request Watch — <id>]` prompt with the outcome and the
bounded wait summary (at most 16 KiB, on one line), carried exactly like a review continuation.
Every runner registration resends the watches still watching on it, so a runner restart resumes
them. The watch shares the wait's transient retry behavior, and stale observations do not renew
its 10-minute lease. A permanent error or an expired lease reports the watch `lost`. Parking again replaces the
watch; an ended or archived session's watch is cancelled and owes no wake. `get_session` shows the
watch as `pullRequestWatch`, and `get_campaign` lists parked children as `parkedChildren`. While a
child is parked (watching, or its wake not yet started), its turn end is no `child_ready`
continuation for its Orchestrator; the woken child's next turn end is. The wake is an ordinary
prompt and grants nothing: enqueueing, merging and branch deletion keep their typed gates. GitLab
merge requests, older runners and older control planes are refused, so those sessions keep
blocking waits.

### Tracked Waits and Their Liveness Contracts

Wollipog shows a deliberate wait as Waiting, never as a stall inferred from silence (#1280,
#4249). Each tracked wait has an explicit liveness contract, and only a broken contract reads as
Stalled or as an existing concrete failure. Elapsed time alone never does.

- **`wait_session` and `wait_pull_request` calls (protocol 298).** Once a call has waited 15
  seconds, the runner's MCP server reports it through `POST /api/sessions/:id/waits` (own session
  credential only). It reports again at most every 15 seconds after a successful poll, and once more
  when the call returns, fails or is cancelled. A report carries durations (elapsed, remaining and
  polling interval), never runner timestamps, so every bound is measured on the control plane's
  clock. The control plane keeps the waits in memory and refuses a report from a session outside a
  turn, or one that names a session the caller cannot read. It forgets a session's waits when its
  turn ends, and projects them as `SessionView.waits`. A wait is healthy unless one of these breaks:
  - *Progress*: a successful poll was reported within three report intervals plus 30 seconds
    (`3 × max(interval, 15 s) + 30 s`): 75 seconds for `wait_session`, 2 minutes for
    `wait_pull_request` at its 30-second default. Otherwise the wait is `progress_lost`.
  - *Target*: the watched session still exists (`target_missing`) and has not sat in a requested
    state for more than 30 seconds while the wait still runs (`target_reached`). A pull request's
    state is read only by the runner, so its outcome ends the call itself.
  - *Deadline*: the call is not still reported in progress 60 seconds past its own timeout
    (`deadline_passed`).

  A 5-second sweep reclassifies every wait and publishes each change, so the Sessions list, Board,
  thread rollups and detail header read one server value. Healthy waits show Waiting on Children
  (a descendant), Waiting on Session or Waiting on Pull Request. A broken one shows Wait Stalled,
  whose description names the part that broke. A Stalled wait is a warning, not a request, so it
  adds to no count. An older control plane refuses the report and the runner stops reporting that
  call; an older dashboard ignores the field and shows the lifecycle.
- **A parked merge-queue watch (#4071).** Healthy while the watch is `watching` and its runner is
  connected; a disconnected runner reads Disconnected. It shows Waiting on Merge Queue, then Merge
  Queue Wake Pending once the watch fired and its wake has not reached the session. A watch no
  runner can keep reads Merge Queue Watch Lost. A runner that cannot read GitHub for about half an
  hour reports it lost.
- **A managed background job.** Healthy while the connected runner still lists it and the session's
  background work is current: it reads Running however long it has run. A job the runner stops
  listing without a result reads Unverified, and one a runner restart orphaned reads Lost. Managed
  jobs declare no deadline. The control plane's one-hour mark (`stalledSince`,
  `BACKGROUND_JOB_STALL_MS`) is kept only for campaign safety: past it, a job no longer counts as a
  campaign child's wait (`campaignChildWait`, `sessionsWithLiveBackgroundJobs`), so a monitor that
  never fires cannot hide a finished report. Held results keep their own one-hour Result Blocked
  bound. Neither is shown as a Stalled job.

A GitLab merge request (#3602) is waited on through the local `glab` login instead, with the same
timeout, interval, budget, and read-only contract. Give it as a merge request URL,
`<gitlab-host>/group/project!IID`, or an IID with `--repo <gitlab-host>/group/project`; the host is
always required, because a bare path would make `glab` resolve against gitlab.com, and every read
passes `--hostname`. Each poll reads the merge request (its head pipeline is the merged-results
pipeline where the project runs them) and, while it is open, its merge-train car; the project's
"pipelines must succeed" setting is read once. Outcomes: `checks_passed` only for a `success`
pipeline; `checks_failed` for a failed or canceled one; `checks_blocked` for a skipped pipeline or one
waiting for a manual action, which will not finish on its own; `no_required_checks` when the project
does not require a pipeline and the merge request has none; `queue_failed` when the train pipeline
fails or is canceled; `queue_ejected` when the car stays gone for 10 seconds without a merge; and
`merged`, `closed`, `head_changed`, or `timeout` as for GitHub. The summary carries `forge: "gitlab"`,
the pipeline and train state, and GitLab's `detailed_merge_status`. A bare IID without `--repo` still
resolves only a GitHub repository.

### Retired Review Jobs

Use [Review Sessions](#review-sessions) for your own pushed PR, including from an isolated campaign
child. Protocol 254 retires the runner-mediated review bridge and controlled campaign review job.
Their MCP tools and CLI commands are no longer advertised or callable. Old tool names and command
spellings receive an explicit migration refusal pointing to `request_review_session` and
`wollipog review session run`; they are never silently forwarded or retried through another route.
The legacy HTTP admission routes return 410 after their existing identity/audience checks.

Upgrade in this order:

1. Drain every legacy job's execution with its prior runner and retain its final receipt and usage,
   including terminal `accounting_unavailable` receipts. These cannot be turned into priced
   receipts by repeating cancellation; unknown cost remains unknown after execution has stopped.
   Do not delete job records or infer zero cost from missing state. Unknown campaign usage keeps
   its reservation and blocks protected admission until authenticated settlement.
2. Upgrade the control plane. It admits no new legacy jobs; reconnect recovery sends only
   cancellation, never a legacy dispatch. Older runners can still provide authenticated final
   receipts to settle previously admitted work. Their cancel handlers do not re-send already-finished
   or unknown jobs: a lost final update or never-delivered request stays pending until the runner is
   upgraded to replay its historical receipt or explicitly refuse missing state. Existing archive
   read routes retain their audience checks, bounded output, historical charges and deduplicated receipts.
3. Upgrade the runner. A new runner refuses an older or unverified control plane at registration
   with an actionable version error. Older servers sanitize unknown job refusal messages and can
   replay dispatch, so silently accepting that pairing would hide the migration. Startup also
   refuses unfinished, malformed or still-live/uninspectable local legacy execution without changing
   records or launching a controller. A drained terminal unpriced receipt permits upgrade and replays
   unchanged, retaining its unknown cost and reservation. Recorded process identities and surviving
   controller groups must be gone; use the prior runner to drain them before upgrading.
4. Request review sessions. Campaign members request their own sessions against the campaign
   allowance. A human must replace any obsolete controlled-review profile boundary; no authority
   or budget is silently converted. Missing reviewer/admission/budget support remains a blocker.

No controller discovery, native subprocess launcher or recovery executor remains. Compatibility
message types and database ledgers remain only for refusal, cancellation and historical settlement.
A new runner replays an exact settled legacy receipt; a missing receipt is an unknown outcome and
never a zero-cost refund. See [ADR 0013](./adr/0013-review-sessions-replace-native-review-jobs.md).

### Review Sessions

#### Optional Merge Decision Evidence

Protocol 243 adds `mergeReviewEvidence`. A `pr_merge` snapshot may cite `reviewSessionId`, the
immutable attempt that upvoted its exact `headSha`. It is optional: uncited decisions preserve
their existing behavior. The control plane checks that the attempt exists, belongs to the
requester's own review run on that repository and PR, completed with a server-validated UPVOTE,
and has not been superseded by a newer valid UPVOTE or DOWNVOTE on that PR. Repository matching is
case insensitive. A newer invalid, cancelled, failed or unfinished attempt does not supersede it.
A refusal identifies the mismatch or the superseding review session and head and directs the
requester to obtain and cite a valid review session for the exact head.

`get_workflow_decision` and `list_workflow_decisions` return current server-derived
`reviewEvidence`: `verified` with the reviewer, requester, PR, head, vote, epoch, round, attempt and
completion time, or `refused` with its reason. Orchestrators read these facts from the server;
`reviewResult` remains the requester's recommendation. Evidence is checked at request, approval,
arming, and the correlated merge authorization boundary. Record-only reconciliation and lifecycle
settlement still require the exact armed command, current authority and forge proof of the merged
head; a later vote cannot erase a completed action. A new vote can revoke a stale grant.
The review records survive reconnect and restart; ordinary stop/restart decision revocation still
applies. Review approval never grants human approval, merge authorization or passing CI checks.

Upgrade the control plane and runner before using citations. A current runner refuses to send a
cited snapshot to an older or unverified control plane, rather than letting it drop the citation;
a current control plane refuses citations from an older runner. The CLI shares the MCP transport
gate. Neither side silently retries without the citation. An uncited decision remains available
under its existing review and authority rules; removing a citation changes the exact snapshot and
requires a new decision.

Settings → Reviews stores personal reviewer choices in the control plane, so they follow the user
across devices. Each configured implementing harness can select a trusted, discovered native Codex
or Claude Code reviewer, a discovered model and an effort. Automatic uses that reviewer's discovered
default model and high effort. A missing configured combination refuses the review with an
actionable reason; it never substitutes another reviewer. Same-family reviews require explicit
consent, checked at admission and again by the runner against the implementing session's model.

The round budget applies to all harnesses (1–32 valid rounds, default four). A review run pins its
initial budget; changing settings does not expand an existing run, whose additional rounds still
require the exact typed extension. Campaign review-setting changes affect future children only;
raising campaign, personal or project budgets cannot repair a running child's pinned run.
The extension cap stays unchanged for real code changes. The Project selector creates a personal project override by
copying the user's current settings. That document replaces all user defaults for the user's
sessions in that project; Reset to User Settings removes it. Missing settings rows retain the
original opposite-family, high-effort, four-round launch without new configuration fields.

`GET` and `PUT /api/review-settings?projectId=…` require a human principal and project access; PUT
accepts `{ settings }`, or `{ settings: null }` to reset. The caller's user ID is server-derived.
Configured reviews require the runner's `runtime.reviewSession.configuration` capability. Older
runners keep the original launch when there are no settings rows, and refuse configured launches
with update guidance. The permission preset, trusted command checks and read-only snapshot remain
runner-owned. The `review_session_requested` event records the resolved configuration; admission
refusals emit `review_configuration_refused`, correlated by the requesting session ID.

Settings → Orchestrator and the launch policy editor expose Review Harness, Review Model, Review
Effort and Review Round Budget when `reviewPolicySupported` is advertised. Each accepts Automatic
or a fixed discovered choice (a round budget is 1–32). Automatic inherits the launching user's
complete project override, then personal settings, then built-in defaults. Fixed campaign fields
take precedence. New campaigns carry `reviewPolicySnapshotVersion: 1`; each child's selected fields,
including its concrete discovered model when available, are persisted atomically at launch and
projected as `SessionView.reviewPolicy`. The agent tools `create_session` and `get_session` return
this snapshot under `session.reviewPolicy` so the parent can check the reviewer harness, model,
effort, round budget, configuration status and source before review. An absent snapshot is omitted,
which differs from a captured policy with `configured: false`. Later settings or campaign edits
affect future children.
Same-family consent is never frozen: admission rechecks the current user's effective project-over-user
rule. Its explicit consent applies only when that rule selects the actual reviewer harness; a retained
toggle on another harness cannot authorize a campaign override.
Missing configured harnesses and models refuse with an actionable reason and no fallback. Legacy
campaigns without the marker retain their existing behavior; older clients omitting the fields
preserve saved review policy. `campaign_child_review_policy_snapshot` logs the selected launch
snapshot with the child and parent session IDs, without exposing the user's other review rules.

`wollipog review session run` (MCP `request_review_session`, #561) is the default route for a
session, including an isolated campaign child, to obtain its own PR's cross-model review. It starts a
**review session**: a typed, immutable session kind whose reviewer runs as its own Wollipog
session, with a live and recorded transcript, instead of as an external controller. It reviews the
calling session's own pull request at its pushed head. The scope is a
native managed worktree the session created, an open pull request from the same repository on that
worktree's branch, and `--head` equal to its pushed head. `--brief-file` (MCP `brief`, at most
100 KiB) is required and is the reviewer's only context besides the pinned patch.

Protocol v244 (#3539) adds GitLab merge requests. `--repo` (MCP `repository`) names the project by
its host and full namespace, `<host>/group[/subgroup…]/project`, and `--pr` (MCP `number`) is the
merge request's IID. The project checkout's `origin` must name exactly that host and project. Because
that origin is session-writable configuration, a self-managed host must also be named by the user's
global glab configuration (`glab config get api_protocol --host <host> --global`, the same local check
every GitLab reader makes); otherwise the review is refused with `the runner's glab is not configured
for this GitLab host` before any authenticated request. gitlab.com needs no such proof. The
runner reads the merge request with a trusted `glab` (`glab api projects/<project>/merge_requests/<iid>
--hostname <host>`, with the user's own glab login) and requires it to be `opened` (a `locked` merge
request is not), from the same project, on the worktree's branch, at `--head`. The base is GitLab's
merge base for that head (`diff_refs.base_sha`), so the head and base normally come from the session's
own branch without a forge fetch. The runner needs a trusted `gh` only for GitHub reviews and a
trusted `glab` only for GitLab reviews; it refuses with `the runner is missing a trusted glab for
GitLab reviews` (or `gh for GitHub reviews`) otherwise. A pre-v244 runner is refused with an update
message, and review-round extensions name a GitLab run the same way.


The control plane creates the review session on the requester's runner. By default, the reviewer is the other
model family, through the native agent the runner advertises for that harness in
`runtime.reviewSession`. The runner proves the scope again against the requester's runner-recorded
worktree, fills the same verified mirror as the bridge, and checks out the exact head into a
runner-owned directory, with symbolic links checked out as plain files. That checkout is the review
session's working directory. The reviewer launches outside every runner sandbox (the requester's
namespace would stop Codex's own sandbox from nesting), through the normal managed driver, with a
launch preset the runner owns and nothing can widen:

- Claude Code: only `Read`, `Grep` and `Glob`, allowed only inside the checkout with its `.git`
  denied, `dontAsk`, `--setting-sources ""`, every hook disabled, an empty strict MCP configuration,
  slash commands and skills disabled, the review contract as the system prompt, and the review
  output schema through `--json-schema`.
- Codex: `--strict-config`; apps, plugins, hooks, other agents, browser and computer use, and image
  generation disabled; no MCP servers and no automatically loaded project instructions; a read-only
  sandbox without network access, approvals never asked, the contract as developer instructions,
  and the schema as the turn's output schema.

No hook, guard, Wollipog tool, agent-control credential, plugin or project memory is provisioned.
The reviewer CLI must pass the bridge's trust checks as the first match on the `PATH` its provider
is spawned with, and the runner re-checks the exact authorized agent and command at launch. The
review contract and output schema (version 2) are ported from the cross-model-review skill
(Apache-2.0, attributed).

Native Claude discovery failures marked retryable (capability timeout, failed help, or an
unverified version) schedule up to two additional discovery passes, each after a 10-second delay
from the previous completed pass. CLI probes keep their existing timeouts; the full discovery
pass also includes other installed harnesses. After the retry budget is exhausted, normal
five-minute discovery continues. A successful fresh probe republishes reviewer capability; no
ordinary Claude session needs to be opened. Retry a refused review request after recovery.
Authentication, installation selection, account grants and reviewer trust still have to pass;
an earlier successful probe never substitutes for current proof.

Runner logs record `provider_discovery_observation` with a pass ID, entry point, observation time,
agent ID, fixed failure code, recovery attempt and next retry delay. A later successful pass
records `recovered`. These events omit provider output, credentials and account identities.
Configured review refusals preserve the runner's discovery/account/trust diagnosis and distinguish
an unsupported model/effort pair, so transient failures do not ask users to restore a healthy CLI.

A review session is exempt from every session limit: it takes no runner slot, per-agent limit or
active turn, and it is not a child, so it takes no delegation slot or charge and gives the requester
no descendant authority. The requester's original human cost ceiling, if it has one, bounds its
own spending and review attempts together. Campaign members use this same interface: the server
reserves allowance before launch and records actual Session usage against the campaign allowance
when present. Exhausted, stopped or unavailable allowances refuse admission with a reason;
admission failures cannot be bypassed through the bridge. A worker's campaign allocation does
not cap its reviews, which reserve allowance separately.
On protocol 335+, a requester can review any of its own linked managed worktrees without selecting
it and can run one active review per pull request concurrently. Each new review reserves half the
unreserved original human cost ceiling, when set; campaign allowance reservations still apply.
Older runners require selecting the worktree and serializing review requests. A review session runs one turn: it takes no
further messages, steering, configuration or commands, cannot be restarted, relaunched, forked or
converted to another role, and has no worktree, terminal, Native TUI, side chat or children. It is never
parked. Every MCP server Codex would load, from user or project configuration, is disabled by name.

The request returns `reviewSessionId` at once in state `requested`; the review session's own status
moves it to `running`, and the runner reports exactly one outcome: `completed` with the reviewer's
structured output (at most 256 KiB, `outputTruncated` beyond that), or `failed` or `cancelled` with
a fixed reason. A reviewer has 30 minutes; past that its turn is judged as timed out.

#### Review Runs

A requester's review sessions of one pull request form a review run (#3369), with the policy of the
cross-model-review skill. The control plane sends the run's current epoch with each request, and the
runner, which can prove commit ancestry from its mirror, plans the attempt (`round`: epoch, round,
attempt, mode, base and the files in scope):

- The first round reviews the whole pull request (`full`). A later round reviews only the changes
  since the last valid round's head (`delta`), lists the pull request's other changed files as
  context only, and carries that round's findings for the reviewer to report again or drop. A
  request with `fullReason` (at most 500 characters, `--full-reason`) reviews in full instead.
- A head that does not descend from the last valid head (a rebase or force-push) starts a new
  epoch: its first round reviews the range-diff from the earlier base and head (`rebase`), scoped
  to the changed files the rewrite touched, with the open findings carried forward. Without the
  earlier commits, or with `fullReason`, it reviews in full. Until the new epoch has a valid round,
  the earlier epoch's last valid review stands: a retry reviews the same range-diff with the same
  findings.
- An epoch has at most 4 valid rounds and each round 2 counted attempts. An invalid attempt is
  retried in the same round; an attempt that timed out or failed before producing a report does
  not count. A head with an upvote, a head unchanged since the last valid round, a spent round
  budget and a spent round are refused with fixed reasons.
- After two counted invalid attempts, stop and fix the cause. On protocol 446+ the original
  requester can ask the human owner for one more attempt, even with zero valid rounds and no
  campaign recovery record. Use `request_workflow_decision` with resource key
  `review_attempt_recovery:<lastReviewSessionId>` and snapshot `category: "review_attempt_recovery"`,
  `repository`, `pullRequest`, `headSha`, `epoch`, `round`, `lastReviewSessionId` (the second counted
  failure) and `reason` explaining the fix. The server supplies both failures. Only after approval,
  pass the exact occurrence as `recoveryOccurrenceId` to `request_review_session` or
  `--recovery-occurrence-id` to `review session run`. Never use generic consumption. Creation spends
  the approval, including if preparation fails. After a disconnect repeat the same request to
  read the original session. If the retry fails, stop even on an uncounted failure. Report stale
  decisions or unsupported peers and wait for compatible clients, runner and control plane.
  All review, cost, permission, CI and merge requirements still apply.
- Integrating the moved base branch is treated like a rebase (#4075, protocol 277 runner and
  control plane). The runner proves strictly that a head's only change since the last valid round
  is one merge of the moved base: a two-parent merge whose first parent is the last valid head,
  whose second is a commit of the pull request's current base that head did not contain, and whose
  tree differs from Git's own merge only inside its conflicted hunks or by a proven protocol
  renumber (runner v354, #4399). Such a head gets a
  base-merge round (`round.baseMerge`): a delta round scoped to the merge's effect on the pull
  request's own diff, which does not count against the epoch's budget and needs no extension. When
  the last valid round was an upvote and the merge leaves the pull request's own diff byte-identical
  (each changed path's mode and blobs against its merge base), no reviewer runs: the run records a
  reviewed-head equivalence (`round.mode` `equivalent`, `round.equivalentTo`) that carries the
  upvote and its findings, and a `pr_merge` decision may cite it. The control plane checks the
  claim against the run's current epoch and last valid head before recording it. An octopus
  merge, a merged parent outside the base branch, a path-level conflict, a change outside a
  conflict block other than the proven renumber, a second merge before the first one's review, any
  commit after the merge, or a requested full review is an ordinary commit and counts as before.
  The renumber proof reads the old and new ledger declarations without executing repository code.
  The old entry must be a claim added by the PR, absent from its original base; the new entry must
  be absent from the merged base and match that exact old entry under its new slot. A base-only
  version advance cannot excuse edits to existing capability floors or other numbers.
  Outside conflict blocks it accepts only exact replacements of the previous declared version with
  the head's declared version, including moving that exact ledger entry to its new slot. Other
  numbers, mixed edits, modes, types and unsupported declarations fail closed. Generated output
  needs reproduction: the runner reproduces text-only built-in skills with its trusted renderer
  against both trees. Binary skill sources, output mismatches and unsupported generators stay
  ordinary commits; no generator from the pull request is executed.
  Equivalence permits that same proven renumber in PR-side blobs and compares ledger entries
  added or removed by the PR, excluding unchanged entries inherited from the base. Other changed
  base-side blobs still require a reviewer. Except for that exact ledger-entry renumber, a
  conflict block's resolution is never equivalent; its round always has a reviewer, who gets the
  pull request's diff of the scoped files both before and after the merge, so a change the
  resolution dropped is visible. Each diff is capped per file, so one oversized file cannot hide the
  others, and the prompt names any file it left out, including a binary diff, which shows nothing. A
  round that cannot show its whole effect that way is charged like an ordinary round. Older peers
  keep counting every round.
- An epoch that used its rounds takes more only through a typed
  `review_round_extension` workflow decision (`request_workflow_decision`).
  - **Snapshot:** the repository, pull request, epoch, head, rounds used, the open blocking findings
    of the last valid round, 1 to 4 extra rounds, and a reason of at most 1000 characters.
  - **Resource key:** `review_round_extension:<owner/name>#<number>:epoch-<epoch>:rounds-<rounds>`.
  - **Checks:** the control plane checks the request against the run as it records it. A run with
    rounds left or any other epoch, round count or blocking count is refused. After an upvote,
    protocol 237+ requires `upvotedHeadSha` naming the last valid upvoted head and a different
    `headSha`. An unchanged upvoted head keeps the existing refusal. The granted round (including
    retries) reviews only the delta since that upvote; `fullReason` cannot broaden it. Older peers
    fail closed. Merge decisions for an existing review run require a valid review of their head.
    Unused grants are rechecked against the run at consumption and admission; stale and superseded
    grants do not add rounds. Extensions keep the normal campaign admission and cost accounting.
  - **Ownership:** it is human-owned by default. A session with no Orchestrator above it controls it
    itself, and a person resolves it from its card. Under an Orchestrator an explicit Parent Control
    grant delegates it without a cap. Under Full Control it is also the controlling Orchestrator's
    within a server-enforced cap per pull request (#4075, which the owner approved in place of the
    #3369 rule that Full Control never takes it): every approved or consumed Orchestrator-owned
    extension of that pull request, from any epoch or requester, counts toward at most the run's
    configured round budget of extra rounds in total. The count is durable, so a re-request
    cannot reset it. Past the cap, under a stale boundary, from a root Orchestrator's own run, in
    every Custom campaign, and whenever the requester's or the controller's runner is older than
    protocol 277, it stays the person's (reason `review_extension_cap_reached` past the cap).
    `get_campaign` reports it as Orchestrator-owned with `reviewRoundExtensionCap`, and each
    occurrence's `authorityEvaluation` records whose decision it is. A grant adds only review
    rounds, spent from the campaign's review allowance like every review; it grants no merge,
    filesystem, shell or network authority.
  - **Effect:** approved and consumed extensions add their rounds to that epoch's budget. The next
    review request consumes an approved one, so a session restart, which revokes unconsumed
    decisions, cannot take back rounds already granted. A policy stored before this category
    existed reads it as human-owned.

Each finished attempt is judged against the review contract (`verdict`: `valid`, `consumed`,
`effectiveVote`, `failureClass`, at most 8 `validationErrors`): the report must name the reviewed
head, classify each file in scope exactly once and cite only tracked files, the reviewer may not
have been refused a tool, and the runner's checkout must still be exactly that head with nothing
changed. The control plane checks a valid report again against the stored head and scope; only a
valid report's vote and `findings` count. `validated` is true once a verdict is recorded, and
`stale` is true once a newer review of the pull request covers another head. A runner below
protocol 228 reviews every request in full without a verdict. `review session get`
(`get_review_session`) reads it, `review session list` (`list_review_sessions`) pages them newest
first, and `review session cancel` (`cancel_review_session`) stops the review session. The runner
persists the outcome before reporting it and re-sends it at each registration; a runner restart
fails any unsettled review session for good, and the checkout is removed once the review settles.

#### Review Continuation

End the requesting turn when you have no independent work: there is no need to poll mid-turn.
Read the full verdict and report with `review session get` on continuation; use that read to
recover a missing notification, or poll every minute or two on older peers without continuations.
A finished review owes its requester exactly one continuation (#3369), recorded with the review's
outcome so a crash cannot lose it. A review the requester cancelled, or one whose launch was
refused at once, owes nothing. The continuation is a framed prompt,
`[Wollipog Cross-Model Review — <reviewSessionId>]` … `[End Wollipog Cross-Model Review]`:
- the reviewer, the pull request, its head, and the round and epoch;
- the outcome: a valid UPVOTE or DOWNVOTE with its findings (up to 20, one bounded line each), an
  invalid attempt with its first reason, or the fixed reason a review failed;
- an instruction to read the full report with `get_review_session`, adjudicate every finding,
  and request the next round once fixes are pushed.

Like a restart notice, it goes only to an idle requester that nothing would refuse it for. A
requester mid-turn takes it after its turn settles, through the control plane's retry sweep. A
worktree-backed session receives it as a durable command that a reconnect or runner restart
delivers exactly once; any other session receives it on the immediate lane, recorded as
delivered before the send. A requester that ends for good is owed nothing more. The review's
`continuation` field reads `pending`, `delivered`, `uncertain`, `failed` or `abandoned`, or
null when nothing was owed.

In the web app, a review session is titled **Codex Review** or **Claude Review** of its pull
request. The requester's Review panel lists its reviews under Cross-Model Reviews, newest first:
each with its round and epoch, one state badge (Requested, Reviewing, Upvote, Downvote, Invalid,
Failed, Canceled, or Not Validated from an older runner), Stale once a newer review covers another
head, why an invalid or failed review did not vote, a valid report's findings with their files, and
Open Transcript. The list is read-only; the requester's own view carries a summary of its reviews
(`reviewRuns`: count, active, updatedAt), and the panel reads them again whenever it changes.

The routes are `/api/sessions/:id/review-sessions` (POST to request, GET to list),
`.../:reviewSessionId` and `.../:reviewSessionId/cancel` (POST), with the bridge's credential rules.
Orchestrator sessions do not have these tools. Campaign members request their own review sessions;
unlike the bridge, this route admits them against their campaign allowance. The feature needs
protocol 226 on both the control plane and the runner, and a Linux runner that advertises
`runtime.reviewSession`; review runs need protocol 228. Campaign charging requires protocol 232;
older runners refuse campaign review sessions with upgrade guidance.

A Codex reviewer's read-only sandbox can still read files outside the checkout: Codex's read-only
sandbox policy has no readable-roots restriction. Network access is off for its commands, but what it
reads reaches the model and can appear in its output, as with the bridge.

`wollipog session wait` (MCP `wait_session`) polls a session until its status is one of `--for`
(default `input_required,completed,failed,stopped`) and returns `outcome: "reached"`, the status it
`reached`, and the session's metadata. A bounded wait usually ends at its timeout (1 ms–1 hour,
default 60 seconds), so that is a normal result rather than a tool error (#3269):
`outcome: "timeout"`, the states it was `waitingFor`, and a compact status from its last read
(`id`, `status`, `attentionRevision`, `pendingRequestCount`, `lastActivityAt`) whose size does not
grow with the session's metadata (#4071). Pass `fullMetadata: true` (CLI `--full`) for the full
metadata instead. Call again to keep waiting, or end the turn rather than polling a long wait. A state outside `queued`, `starting`, `running`, `input_required`,
`idle`, `completed`, `failed`, and `stopped` is refused before any read, with the valid list. A
missing session, a control-plane failure, and cancellation remain errors. The CLI exits 0 when
reached, 124 on timeout, and 1 on an error.

`wollipog session steering` (MCP `list_steering_attempts`) returns at most 50 receipts, prioritizing
pending and unresolved uncertain attempts. `session steering-get` (`get_steering_attempt`) reads an
exact submission, including its durable resolution. `prompt_session` includes steering receipts in
successful replies, and ambiguous steering errors identify the exact submission to inspect.
`session resolve-steering` (`resolve_steering_attempt`) uses the dashboard's existing Queue Again
and Dismiss path. Agent reads and resolution have the same descendant scope and visibility checks
as `prompt_session`; an agent cannot use them on itself, ancestors, siblings, or unrelated sessions.

A turn started by a durable command refuses ordinary steering. One exception (#4022): a child's
controlling Orchestrator can steer `prompt_session` text into a running turn that the control plane
started from its own prompt outbox (an assignment, an Orchestrator prompt, a decision resume, or a
continuation). The sender must be the child's immediate parent and also its outermost
policy-bearing Orchestrator. The control plane passes the exact started command to the runner, and
the runner admits the steer only when that command started the active turn. Turns started by an
automation, recovered answers, recovery continuations, nested Orchestrators, grandparents and
people keep the existing refusal, and every other steering guard still applies. The steering
attempt gets its own receipt, and the outbox command still settles at its own turn boundary. A
refused steer still falls back to the queue, and so does every steer on a runner that predates this
exception.

Queue Again explicitly admits one ordinary queued message; it cannot prove that an uncertain
provider write was never delivered. Inspect the attempt and session events before choosing an
action. A `resolution.state` of `pending` means recovery is staged, including while the runner is
offline, rather than confirmed. Read the exact submission after an uncertain response before
retrying the identical action. Identical retries reuse durable recovery and do not queue twice;
an opposite action is refused while recovery is pending. Older control planes lacking these routes
return an HTTP error; callers must not treat that error as successful recovery.

`wollipog session events` (MCP `get_session_events`) without `--after` returns the newest `--limit`
events (default 30, at most 100). With `--after SEQ` it pages forward: the first `--limit` events
whose seq is greater than `SEQ`, oldest first. Pass the returned `lastSeq` as the next `--after` while
`hasMore` is true to read every event exactly once. Each call is one bounded control-plane event read,
including while the control plane's event cache is still hydrating. If the
cache still cannot hold the whole log (for example, the runner is offline), the result carries
`historyIncomplete: true` and a forward page keeps `hasMore` true, so retry later instead of stopping.
Every result carries `eventEpoch`; pass it back with `--event-epoch` (MCP `eventEpoch`) alongside
`--after`, and the call fails if the session's history was replaced instead of applying the old
cursor to the new log.

Direct HTTP consumers use a default page of 200 events when `limit` is omitted. A missing limit
never requests the whole log. See [the session events API migration guide](./session-events-api.md)
for continuation cursors, incomplete-cache retries, and history replacement handling.
Upgrade CLI/MCP installations to the protocol-222 reader before rolling out this server change.
Identifiable older agent-session unpaged fallbacks receive upgrade guidance; human-principal
paired-device CLI calls must follow the documented upgrade-first migration.

`wollipog admin` is host administration for an SSH operator on the control-plane machine. It
authenticates with the control plane's protected local credential over loopback instead of a
session or device token and is documented in [host administration](./host-administration.md).
`wollipog service` manages the Linux systemd deployment; see [headless deployment](./headless-deployment.md).
The concise `doctor`, `update`, and `pair` commands delegate to `admin doctor`, `service upgrade`,
and the corresponding `admin device` or `admin pairing-url` commands. They preserve the canonical
validation, confirmation, secret-output, JSON, and exit-code behavior. Run `wollipog help` for a
workflow-oriented overview or `wollipog help <topic>` for complete topic commands and options.

An injected session defaults worktree commands to its own id and cannot override that target.
Paired-device callers may supply `--session`. A create without `--base` fetches and
resolves the remote default branch. Create, attach, and select return the selected absolute path;
the already-running provider process keeps its original operating-system cwd, so it must use the
returned path explicitly during that turn. A later resume or restart launches in the selection.
Discard is intentionally fail-closed: it removes only a runner-owned tree with a clean status and
no commits ahead of its configured upstream. An unchanged recorded branch without an upstream may
instead prove that its stable HEAD is contained by the current remote-tracking default branch. If a
provider still owns the path, the result reports a durable deferred retirement; the runner resumes
it automatically after provider exit. If a merged pull or merge request's remote
branch has already been deleted, its forge-verified head OID can replace the missing upstream proof
only when it exactly matches the local branch head. Attached, active, dirty, other upstream-less,
unpushed, branch-drifted, and Git-unavailable worktrees are retained. The runner applies the same
checks during startup and periodic reconciliation after a linked change request is definitively
merged or closed; an unavailable forge keeps the durable open linkage unchanged.

Discard is the only supported way to retire a runner-owned worktree. `git worktree remove` bypasses
every check above and leaves the session selecting a path that no longer exists, so agent cleanup
workflows must not use it for a session-linked path. Provider approval also refuses raw Git and
filesystem retirement aimed at runner-owned paths while ordinary work beneath those roots remains
available. A deferred worktree is reported with the provider boundary it is waiting for; that is a
durable retirement request, not a failed cleanup or an invitation to force-remove the path.

A session's own default worktree is also pinned to its `agent/<session-id>` branch, because that
branch is re-proved before every turn (below). The same guard refuses a Git command run inside it
that would switch, detach, or rename that branch — `git checkout -b`, `git switch -c`,
`git switch <other-branch>`, `git branch -m`, `git stash branch`, and `gh pr checkout` — and
points the agent to `wollipog worktree create --branch <name>` instead. Restoring files and
switching back to the session's own branch stay available, and a worktree the session created for
another branch is not pinned.

Because a worktree can still disappear outside Wollipog, every launch that carries a persisted
worktree re-proves it immediately before the provider process is created — start, resume, worktree
rebind, and queued app-server recovery alike, and on every execution target, since container
placements bind-mount that same host directory and cloud placements snapshot it. A conversation
fork re-proves the source worktree before constructing its temporary provider. The path must still
be registered with the session's repository, healthy, on the recorded branch, and inside the
permitted boundary. A worktree that is missing, unregistered, unhealthy, moved, or branch-drifted
fails that one session with a durable error naming the invalid path; the runner never substitutes
the primary workspace, and no worktree lease, provider-home lease, or provider process is taken
before the check runs. A launch refused this way retains the worktree rather than reaping it: a
tree whose identity the runner just declined to confirm may hold work the session never made.

A session row written before the runner recorded `worktreeBranch` has no stored identity, so these
checks derive one from the layout that named the worktree. Worktree reconciliation records that
identity on such a row once it can confirm the worktree still carries it — and deliberately records
nothing when it does not, because persisting a branch someone switched to would bless the drift and
retire the check that catches it.

Shells, the Native TUI, and the Files browser resolve the same selection and re-prove it the same
way before opening. They skip only the Project Locations boundary — the coordinate is the session's
own persisted selection, already located by the create or attach that stored it, and the boundary's
directory preparation has no business running on a read path a user triggers by opening a folder.
A session whose worktree is missing, unregistered, unhealthy, or branch-drifted therefore reports
the invalid path and the remedy instead of a bare filesystem error, and no shell or TUI process is
started in it.

These requests are interactive and overlap freely, so one positive proof stands for a couple of
seconds against the exact path and branch it proved. Any selection the runner makes changes what the
proof is keyed on and is therefore never answered from it; only a change made outside Wollipog waits
out that window, which is shorter than the gap between proving a root and using it. Failures are not
retained, so a repaired worktree is usable again on the next request.

Claude Code launches also receive an additive `wollipog` stdio MCP configuration. Both adapters
execute the existing manager tool table, including bounded output projection and `wait_session`, so
their schemas, self-targeting checks, and REST paths cannot drift.

### Codex Sessions and the `wollipog` MCP Server

Codex has no per-session MCP configuration file, so the runner names the same `wollipog` server
inline with one `-c mcp_servers.wollipog={...}` argument (#3123). Native host Codex launches
(`codex` and `codex-app-server`) receive it whether or not the session has the Orchestrator role, so
`wait_pull_request` can block for a whole CI or merge-queue run inside one tool call. A shell
`wollipog pr wait` in Codex is different: Codex checks on a long-running command through the model.

**Per-call limit.** Every runner-built Codex `wollipog` entry sets `tool_timeout_sec = 10860`
(3 hours 1 minute, `CODEX_WOLLIPOG_MCP_TOOL_TIMEOUT_SEC`). That covers `wait_pull_request`'s own
3-hour maximum plus its at most 20-second read overrun, so even a maximal wait returns its own
`timeout` summary before Codex cuts the call off. Without it, codex-cli 0.162.1 cuts a call off
at 300 seconds. The setting sits inside the `wollipog` entry alone: no other MCP server's
configuration changes, and other Wollipog tools keep their own shorter bounds (control-plane
requests 30 seconds, `wait_session` one hour).

**Code mode (#4023).** Some models put Codex in code mode: every GPT-6 model in codex-cli 0.164.0
and 0.165.0 sets `tool_mode = "code_mode_only"` in its catalog entry. Those models reach MCP tools
only from an `exec` script cell. `exec` hands a still-running cell back to the model. To get the
result, the model then has to call `wait` on the cell, which blocks for the `yield_time_ms` it
asks for. Real models asked for about a minute at a time, often with sleeps in between. One long
`wait_pull_request` call therefore cost one full-context model request a minute. In one campaign
child, 531 of 616 requests were spent this way. The runner adds
`-c features.code_mode.direct_only_tool_namespaces=["mcp__wollipog"]` directly after its own entry.
Codex then offers the `wollipog` tools as ordinary direct tools again, outside `exec`, so a wait
blocks in one tool call with no model request. This holds for sessions and for native-host
Orchestrators that start from their worktree or repository. Measured on codex-cli 0.165.0, the setting has no effect without code mode,
with the hybrid `code_mode` mode, or with a user's own `features.code_mode = true` (which stays
enabled). Codex refuses its whole configuration when `features.code_mode` contains a field it does
not know. So the runner adds the setting only when a `codex mcp list --json` read with it still
loads the `wollipog` entry. On a Codex without the field, the launch is exactly what it was before,
and the runner log says so. Resume removes the setting only when it directly follows the runner's
own entry; a user's identical setting anywhere else is kept.

A `-c` array replaces the configured value rather than merging into it, so the setting would drop
namespaces a user already keeps out of code mode. The runner therefore adds nothing if the launch
arguments or a Codex configuration file it can read already name `direct_only_tool_namespaces`.
Those files are the Codex home's `config.toml`, and each `.codex/config.toml` from the launch
directory up and from every directory a `-C`/`--cd` argument names. They also include
`/etc/codex/config.toml` and `managed_config.toml`. A mention in a profile or a comment counts too.
The log then says to add `"mcp__wollipog"` to that list. Two kinds of Orchestrator get no setting
and keep today's behavior, because the runner cannot read the configuration that applies:
- A preset Orchestrator with Strict Project Isolation, which starts from a session scratch
  directory chosen after this check.
- A target-local WSL Orchestrator, which is launched inside its distribution. A session or Orchestrator whose tools stay inside
`exec` should follow the shipped skill's code-mode guidance: one call, then one long `wait`, never
short polls.

**What a session without the Orchestrator role gains.** The entry starts the same
`--agent-control-mcp` re-entry Claude sessions already run, with the same session-scoped transport
the injected CLI already uses: a token-file path, or in `provider` mode the relay coordinates
forwarded by name through `env_vars`, never the relay key in argv. Its environment carries no
Orchestrator role marker, so the server hides and refuses every Orchestrator-only (Parent Control)
tool, and the control plane still enforces the credential's ownership scope and route allowlist.
The session can therefore reach nothing through MCP that its CLI could not already reach. Only
`wait_pull_request` is pre-approved (`tools.wait_pull_request.approval_mode = "approve"`), because
it reads GitHub through the runner's `gh` login and grants nothing. Every other tool keeps the
approval behavior the session's own Codex configuration gives it. Without that approval,
codex-cli 0.162.1 under Guardian review sends one reviewer model request before the call starts.

**A user's own server named `wollipog`.** A dotted `-c` override merges into an existing table
rather than replacing it, so injecting into a user's server would corrupt it. Against a `url`
server, Codex refuses to load its configuration at all. The runner therefore reads
`codex mcp list --json` at the launch directory first, bounded at 10 seconds and 1 MiB and never
logged. It adds the entry only when no server named `wollipog` exists, then reads the inventory
again with the entry to confirm that Codex loads it, enabled and with the limit above. A server
named `wollipog` in the user's configuration or launch arguments, an unreadable inventory, or an
installation that does not load the entry leaves the launch unchanged with the CLI still available.
The runner log states which reason applied. Orchestrator launches keep their existing behavior: a
reserved-name collision in the launch arguments is refused with a rename instruction.

**Resume and isolation.** The session entry carries the `WOLLIPOG_SESSION_MCP` marker in its
environment. Every launch removes a marked entry from the persisted arguments and derives it again,
so repeated provisioning is idempotent and the user's own arguments are never touched. A role
conversion to Orchestrator, or a launch whose control plane lacks Agent Control, drops it. So does
an ordinary Native TUI, which is not provisioned with Agent Control and must not inherit the
structured launch's credential coordinates.
Integration Isolation applies only to Orchestrators and is unchanged: it keeps Wollipog's own entry
and disables the rest.

`pnpm probe:codex-mcp-wait` re-measures this against a real `codex app-server`, a scripted local
model, and a stub `wait_pull_request` behind the exact entry the runner builds. It counts every
model request while the call blocks and can show the default cutoff (`--default-limit`) and the
reviewer request (`--without-approval`). `--code-mode` runs the same wait for a code-mode-only
model, with the direct-tools setting and without it. On codex-cli 0.165.0, a 150-second wait made
no model request with the setting. Without it, the call ran from an `exec` cell that two model
requests polled.

### Claude Code Sessions and the `wollipog` MCP Server

Claude Code aborts a stdio MCP call that sends no response or progress for 30 minutes, whatever
`timeoutMs` the call asked for (#4072). The `wollipog` server sends nothing while a wait blocks, so
before this limit was raised a `wait_pull_request` of 40 or 50 minutes, or a `wait_session` of 50,
failed at exactly 1800 seconds instead of returning its own result.

**Per-call limit.** Every runner-written Claude `wollipog` entry sets the per-server
`"timeout": 10860000` (3 hours 1 minute, `CLAUDE_WOLLIPOG_MCP_TIMEOUT_MS`, the same as Codex's).
The native `--mcp-config` file and the WSL bridge's `mcp.json` are both built by
`claudeWollipogMcpServer`, so the two launch paths carry the same entry. In claude 2.1.312 the
per-server `timeout` does two things for that server alone:
- Its idle limit becomes the larger of the `timeout` and the global idle limit. A user's
  `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=0` still turns it off.
- Its total per-call limit becomes the `timeout`, in place of `MCP_TOOL_TIMEOUT` and the 27.8-hour
  default. No `wollipog` tool runs that long: `wait_pull_request` ends within 3 hours and 20
  seconds, and `wait_session` within one hour.

The setting sits in the runner-written file's `wollipog` entry alone, so other MCP servers and the
user's own Claude settings are unchanged. The server sends no `notifications/progress`. Claude Code
would accept them, but the configuration-only change covers the same calls without new protocol
traffic for every harness.

`pnpm probe:claude-mcp-wait` re-measures this against a real `claude -p`, a scripted local
Messages API, and the runner's own `wait_pull_request` and `wait_session` handlers with stubbed
reads, behind the exact entry the runner builds. `--without-limit` also runs the entry without its
`timeout`, and `--idle-ms` scales the global idle limit down for a quick check.

Agent-created children do not receive invented cost or tool-call limits. Explicit creation values
take precedence over the parent Project's child defaults, and a finite parent's remaining ceiling
still bounds every child at creation. If none of those sources supplies a limit, the child remains
unlimited for that dimension; explicit zero also requests no limit when the parent is unbounded.
Creation results report the effective limits, including `null` for none. `maxChildSessions` defaults to four
concurrent live children and accepts zero through 64. New Orchestrator sessions expose and persist
that initial limit before their first turn. Session views report the effective limit, occupied live
slots, and remaining capacity. Completed, failed, stopped, and archived
children release live slots. A finite parent is charged each live child's full limits, and each
terminal child's actual cost and tool calls, including those of the child's own children; deleting
a child never reduces that charge, and
restarting a terminal child re-reserves its unspent limits. A refused creation reports the parent's
remaining allowance. Live cost/tool edits require delivery to an online current runner and fail closed rather
than leaving control-plane and runner thresholds out of sync.

`create_session` and `wollipog session create` accept an optional reasoning effort alongside the
model. The control plane validates the requested pair against the selected runner harness before
creating the session, and the same create request carries both values through governance approval,
persistence, and the initial provider launch. Explicit values take precedence over saved Agent
Harness defaults. Omitting effort preserves the existing default-resolution behavior, including
harnesses that expose no configurable effort. The creation result and `get_session` report the
effective model and effort so callers can verify what launched.

Explicit effort selection requires protocol v138 between the current CLI or MCP adapter and the
control plane. The adapter rejects an older control plane before creation and tells the caller to
update Wollipog or omit effort; it never retries without the value. Older clients do not expose
this option and must be upgraded before a caller can request it. Calls that omit effort remain
compatible with the protocol-v100 Agent Control creation contract.

Creating an Orchestrator as an authenticated human authorizes its ordinary child-session creation
within the audience, workspace access, runner capacity, concurrency, cost, tool-call, and
child-admission limits already attached to the session. Explicit applicable governance policies
retain precedence and may still ask or deny. The control plane derives eligibility from the
persisted Orchestrator configuration and its own creation-actor record; children, imported sessions,
and ambiguous legacy rows do not inherit or infer it from prompts, titles, or client claims. Existing
rows are upgraded only when their stored campaign-policy provenance establishes human creation.
This decision is control-plane-local, so mixed-version runners and clients continue through the same
spawn gate without a protocol fallback or broadened resource access.

## Orchestrator Role and Execution Policy

Protocol v144 separates the Orchestrator's coordination role from its execution boundary. New
sessions default to **Delegate Implementation** with `execution.strictProjectIsolation=false`.
The parent plans, assigns explicitly authorized child work, monitors progress, and reviews results;
an ordinary multi-issue request is not itself authorization to create a campaign or children. The
parent may maintain planning artifacts permitted by its provider policy and governance settings.

When a human explicitly asks the parent to implement, its launch instructions require it to inspect
child assignments and open pull requests for overlapping ownership, create and select its own
dedicated Wollipog worktree, and use the repository's normal testing, cross-model review, UI
evidence, merge, and cleanup workflow. The exact-session credential can request that self-worktree
only when the control plane's immutable campaign snapshot says strict isolation is disabled. No MCP
argument or session configuration mutation can change that snapshot.

**Strict Project Isolation** remains a human-controlled default for newly created sessions. It keeps
the previous session-private scratch directory, project-write refusal, restricted launch tools, and
host-boundary requirements. Legacy policy snapshots that lack the execution field normalize to
strict mode, so an upgrade never silently broadens an existing session. The Settings and creation
interfaces distinguish provider permission controls from OS-enforced read-only filesystem
isolation. Provider-mode native Claude Code requires interactive Default approval support. Strict
structured Claude also uses that runner control channel inside `bwrap` on Linux or Seatbelt on
macOS: routine coordination is auto-authorized by the shared semantic contract, and everything else
is denied. In provider mode, a routine-looking command that is not in canonical safe form is denied
back to the agent with retry guidance instead of producing a human approval card; genuine mutations
and unknown operations retain the normal provider approval path. Existing human-created root
campaigns recover missing issue scope from their immutable initial request on restart. Native TUI
and ACP launches without the channel retain `dontAsk`. Provider permission
checks, Parent Control, typed workflow decisions, authentication exclusions, child admission,
resource limits, and audit provenance are unchanged. The full operation and campaign issue-scope
contract is recorded in [ADR 0007](adr/0007-separate-orchestrator-role-from-project-isolation.md).

## Managed Worktree Administrative Paths

A runner-owned session worktree has command-approval protection against removal and unregistration,
but approval cannot see a write a script or tool performs at runtime. Native Linux provider launches
whose cwd is a selected runner-owned worktree therefore require runner-owned `bwrap` isolation,
including when the runner is configured for `provider` mode. Native Agent TUI shell processes use
a separate launch path and do not receive this provider boundary. The worktree's `.git` link file
is the one path inside an otherwise writable worktree where a single stray write is unrecoverable: Git
reads it to locate the real administrative directory, so a damaged link breaks every later Git
operation and the session's pre-launch verification while the worktree root and its repository
registration both survive.

Sandbox modes that can express a per-path rule therefore present that link read-only to the provider
and leave the rest of the worktree writable. For a launch that reaches this boundary, Git never
rewrites the link, so ordinary edits, staging, commits, branch switches, and test runs are unaffected.
The repository's own `.git` directory is
deliberately **not** covered — every worktree's real administrative directory lives inside it, and
freezing it would break the commits this rule exists to keep working. Attached operator worktrees
contribute no rule at all: only runner-created identities are managed.

| Isolation mode | Enforces the read-only rule | Why |
| --- | --- | --- |
| `bwrap` (native Linux) | Yes | The link is bind-mounted read-only over itself after every writable bind, so writes fail with `EROFS` and delete or rename with `EBUSY`. |
| `seatbelt` (native macOS) | Yes | The profile denies `file-write*` on the link after the `allow` that grants the containing worktree; Seatbelt takes the last matching rule. |
| `bwrap` in Direct WSL | No | The target-local launcher attests only directories as bind sources, so a link **file** cannot be bound. Raising that needs a new attested launcher protocol version. |
| `windows-job` | No | Job Objects manage a process tree. They do not restrict filesystem access at all. |
| `container` execution targets | No | The workspace is one read-write bind into the image; the rule is not expressed per path today. |
| `cloud` execution targets | No | The filesystem boundary belongs to the remote adapter, not to this runner. |
| `provider` | Native Linux selected runner-owned worktrees only | Those launches require `bwrap` and fail before provider start if it is unavailable. Other provider-mode launches keep their existing provider-owned boundary. |

The native Linux managed-worktree boundary mounts the immediate parent read-only, then rebinds the
selected child writable. It also protects the `.git` link, Git registration files, and the
per-worktree Git config file, creating that config file empty if it is absent. It preserves
the root and registration, not the contents of the writable child. Attached worktrees, other OSes,
and sessions outside that selected managed cwd retain their existing boundaries.

Provider-mode managed Linux Claude background work runs inside a namespace tied to the runner.
If the runner dies or restarts, unfinished work is killed and its result cannot be recovered.

When a `provider`-mode managed Linux launch is forced into `bwrap`, its existing provider transcript
and credential directory remains writable, together with these default HOME cache directories:
`.cache`, `.npm`, `.cargo/registry`, `.cargo/git`, `.local/share/pnpm/store`, and `go/pkg/mod`.
Every writable mount is canonicalized and refused if it aliases a protected worktree root or shared
Git administration; a cache symlink to separate safe storage is allowed. The whole HOME is never
writable. The runner creates these cache directories before mounting them; an unusable path (for
example, a file in place of `~/go`) prevents launch until the operator fixes it. Custom caches and
other HOME writes, including top-level provider config files, can still fail with a read-only
filesystem error; configure those
builds to write inside the worktree or another authorized scratch path.

An ACP provider in a selected managed Linux worktree cannot launch under `provider` mode because
the runner does not know which provider state root to preserve. Git commands that write shared
administration outside `objects`, `refs`, and `logs` can also fail inside this boundary. These
include deleting a ref (see [Deleting the Session's Own Refs](#deleting-the-sessions-own-refs)),
repository config changes, setting an upstream with `git push -u`, and creating a worktree
directly with Git; use the runner's managed worktree operation for the latter. Git layouts that
cannot supply canonical linked-worktree administration and all four narrow writable Git roots fail
before provider launch, including a linked-worktree Project Location, missing Git logs, and
symlinked Git object storage.

**The rule is bound at launch, like every other filesystem boundary here.** A `bwrap` or Seatbelt
sandbox is constructed when the provider starts, so the read-only entries are the ones that exist
then. When launched in the original worktree, a worktree the provider requests *during* a turn is
created inside the session's requested-worktree boundary, which is already writable, and a switch
schedules a relaunch rather than rebinding a live sandbox — so that new worktree's link is writable
until the relaunch, exactly as the **Attach** notice already reports for the worktree root itself.
Unlike the sandbox rule, the command-approval boundary does not share this window on a guarded
launch: since [#1303](https://github.com/picoduck/wollipog/issues/1303) /
[PR #1342](https://github.com/picoduck/wollipog/pull/1342), the runner installs the managed-worktree
guard (`apps/runner/src/managed-worktree-guard.ts`) from spawn with a live protection list that
refreshes when the session's attributed worktrees change, so on a guarded launch the
command-approval boundary covers a worktree created mid-turn while the launch-bound sandbox rule
does not until the next relaunch. Closing the sandbox window itself still means retiring the
provider at creation time rather than changing the sandbox rule; the residual case where a running
launch carries no guard is tracked in [#1345](https://github.com/picoduck/wollipog/issues/1345).

For a native Linux provider already launched in a *selected requested worktree*, its requested-
worktree boundary is the read-only parent of that selected child. A newly requested sibling is
therefore not writable during the current turn. Select it and relaunch before editing it. This
keeps the selected root and Git registration intact; it does not preserve writable file contents.

Create, attach, and select results report this as `isolation.writableNow`, read from the live
process's boundary rather than the configured mode, so a `provider`-mode runner whose provider runs
in this boundary reports it too. A worktree counts as writable only when its Git admin directory is,
which this boundary grants only to the launch worktree and the worktrees bound with it. When the
session's own turn makes such a switch, the result also reports `continuesAfterRelaunch` (protocol
v255, #3810). Check this flag independently of `writableNow`. Google Antigravity binds a conversation
to its starting folder, so even a writable worktree can require a new conversation with the prior
context (#5282). The turn's end relaunches the session in that worktree, and the runner submits one
automatic continuation turn there. It does not when a prompt is already waiting (that prompt runs
instead), the turn was interrupted or stopped, the relaunch failed, or the session is held. A switch
made by a person or another session relaunches the same way and then waits for the next prompt.

### Other Managed Worktrees of the Session

A protected launch also binds every other runner-created worktree the session owns in the same
repository (#3316), as it existed at launch: its root and its own admin directory are writable, so
the session can commit in it and fast-forward it, and its `.git` link and `gitdir`, `commondir`, and
`config.worktree` registration files stay read-only like the selected worktree's. Each root is a
mount point, so it cannot be renamed or removed from inside. A worktree is bound only when its admin
directory's `gitdir` back-pointer names it, so a rewritten `.git` link cannot claim another
session's admin directory. Attached worktrees and every other session's worktrees are never bound.
Codex App Server's own workspace sandbox grants the same set: each turn's `writableRoots` add the
root and admin directory of every worktree this launch's boundary binds, and only those, so a Codex
turn can commit there too. Codex keeps each root's `.git` link read-only. A worktree retired since
launch is left out of the turn's roots.

### Codex's Sandbox Inside This Boundary

Protocol v361 catalogs `AgentDefinition.providerCommandHomeWriteSeparation`, and launches log
the fixed `provider_command_home_write_separation` diagnostic to the runner log without adding
session-history events. Remote-target launch diagnostics remain unknown. Both describe only runner-enforced
separation of provider credential-home writes from model command subprocess writes. Current native
Linux/macOS harnesses report unprotected: unsupported command mediation for Claude/Codex/Pi,
incomplete adapter coverage for ACP. Other native hosts and WSL report unavailable. An older
runner's missing report is unknown. None of these reports asserts that the provider's own nested
sandbox is ineffective. `externalSandbox`, ACP client-terminal support, isolation configuration,
and failed probes never establish protection. Provider refresh, transcripts and configuration
writes retain their existing behavior. The [enforcement plan](provider-command-home-write-separation.md)
and [ADR 0003](adr/0003-runner-owned-execution-isolation.md) describe remaining #3922 work.

Codex App Server's workspace sandbox starts its own bubblewrap. On a host that restricts
unprivileged user namespaces, such as recent Ubuntu with `kernel.apparmor_restrict_unprivileged_userns=1`
and the stock `bwrap-userns-restrict` AppArmor profile, a bubblewrap started inside this boundary
cannot create its namespace. Every command then fails before it runs and asks to run outside the
sandbox (#3843).

Before a native Linux Codex session starts its thread, the driver runs a probe through the App
Server's `command/exec` under the same policy its turns will send. Nothing a session can write
decides the result:

- The probe is a system `printf` that prints a sentinel, by absolute path (`/usr/bin/printf` or
  `/bin/printf`). At every launch the runner walks that path component by component as the kernel
  does. It follows each symlink, intermediate directory links included, up to 16 links. Every
  directory, link and the final file it visits must be owned by root, and every directory and
  the file must be writable by no one else. None may lie under `/proc`, `/dev`, `/tmp` or `/sys`,
  which the boundary mounts afresh. The final file must be an executable under `/usr` or `/bin`.
  It runs the original path, not the resolved target, so a `printf` that links to a multicall
  binary such as BusyBox still selects its `printf` applet.
- No path the walk visits may lie under a root this boundary makes writable.
- It runs with `PATH=/usr/bin:/bin` and with `LD_PRELOAD`, `LD_LIBRARY_PATH` and `LD_AUDIT`
  unset.
- A failure counts only when the sentinel never printed (the command never started) and stderr,
  apart from the Codex CLI's own `WARNING:` notices, is exactly one line: bubblewrap's namespace
  refusal.

Without a trusted `printf`, as for a runner that itself runs inside a user namespace, the probe
does not run and nothing changes. Otherwise:

- If the command runs, nothing changes.
- If it fails because bubblewrap may not create a user namespace, and this boundary encloses the
  process, the turns send `externalSandbox` in place of a workspace-write policy. This boundary is
  then the single sandbox. It already limits writes to the roots described above and keeps the
  runner's entries read-only. Network access follows the runner's `executionIsolation.network`:
  `deny` keeps `--unshare-net`, and `inherit` allows it. Codex does not enforce
  `networkAccess: "restricted"` itself (measured with codex-cli 0.165.0); the value only tells the
  model what to expect. The approval policy, the reviewer, the guard hook and Full Control's tool
  rules are unchanged, so an escalation or permission request still reaches them. A read-only
  turn keeps its own policy, because this boundary would let it write. The runner logs the
  switch as `codex_command_sandbox_outer_boundary`.
- Under that fallback, and only then, Codex's commands can write everything this boundary binds
  writable for the provider process, as Claude Code sessions' commands already can in this
  boundary (`~/.claude` included). In the default `provider` isolation mode that is the whole Codex
  credential directory (`~/.codex`, with its `auth.json` and `config.toml`) and the managed Linux
  caches. In configured `bwrap` mode it is the per-session transcript directory. It also includes
  `.git` or `.codex` entries inside the worktree that are not runner-owned, which Codex's own
  sandbox kept read-only. A writable `config.toml` can change later sessions. Binding it read-only
  is not done: the App Server writes it at runtime (`config/value/write`, `config/batchWrite`,
  `skills/config/write`), and its temp-file-and-rename writes would fail on a bound file.
- Any other probe failure keeps Codex's policy and is only logged, inside this boundary or not. It
  is not proof that the sandbox cannot start.
- On a namespace denial without this boundary, the launch fails. Its `failed` status carries `launchFailure:
  "codex_sandbox_unavailable"` (protocol v259), and a campaign shows that child as blocked work
  for the person (`replace_worker`, reason `unsupported_capability`) rather than as a retry. The
  runner keeps the reason with the failed state and reports it in the session snapshot, so it
  survives a runner restart and reconnect hydration. A failed status that arrives after
  hydration has already marked the session failed still records it.

Discovery runs the same probe through `codex sandbox` on the host as well. When it reports the same namespace
denial, the Codex installation is unsupported with failure code `codex_sandbox_unavailable`. Its
`unavailableReason` names the fix and appears in Machine settings and `get_agent_capabilities`,
and `create_session` refuses it with that reason. Contexts other than native Linux are unchanged.

### Ordinary Git in This Boundary

The boundary makes the worktree, its admin directory and the shared `objects`, `refs` and `logs`
writable. The shared Git directory itself stays read-only, with its `config`, `packed-refs` and
`rr-cache`, and so does every other session's admin directory. What that means for everyday commands,
measured with Git 2.43:

| Command | Inside the boundary | Supported Way |
| --- | --- | --- |
| Conflicted `git merge`, then `git commit` | Works | |
| Conflicted `git rebase`, `git cherry-pick` | Finish with exit status 0, printing a `packed-refs.lock` error | Clear what they leave (below) |
| `git push -u` | The push lands and exits 0, but prints `could not lock config file` and records no upstream | `git push origin HEAD:refs/heads/<branch>` |
| `git branch --set-upstream-to`, `git config` | Fail: the shared `config` is read-only | None inside the boundary |
| `git fetch origin main` | Moves `origin/main` as well as `FETCH_HEAD` | |
| `git fetch --prune`, `git branch -d`, `git update-ref -d` | Cannot delete a ref | `delete_worktree_refs` (below) |
| `git stash pop`, `git stash drop` of the last entry | Work, printing a `packed-refs.lock` error | |
| `git switch` on the selected worktree | Works, and the next turn is held for worktree recovery unless the branch is restored first | `create_worktree` for a new branch |
| Committing in a worktree created this turn | Fails until the session relaunches there | End the turn (`isolation.nextStep`) |

**Rerere stays off.** A protected launch sets `GIT_CONFIG_PARAMETERS='rerere.enabled=false'` for
everything in the boundary. Rerere's shared `rr-cache` has to stay read-only, because Git replays
what it holds into other merges, so anything a session wrote there would reach another session's or
a person's merge. With rerere on, the boundary already denied its writes: a conflict made `git commit`
crash after the commit landed (exit status 139) and left `MERGE_RR.lock` in the admin directory, so
every later commit in that worktree exited 128 even though it landed, and `git rebase --continue` and
`git cherry-pick --continue` died the same way. The setting makes nothing writable, and a lock left
by an earlier launch stops mattering because Git no longer takes it. A provider that filters this
variable from its commands gets the old behavior back, not a new failure. The Git the runner itself
runs on the host is unaffected. This applies to native Linux managed worktrees only: every other
execution context has no such boundary, so its repository's `rerere.enabled` applies as before.

**SSH stalls are not this boundary.** The boundary shares the host's network. Fetches and pushes
over SSH can stall or time out when port 22 is throttled, usually after a few quick connections,
with or without a sandbox. HTTPS through `gh` keeps working then:
`git -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch https://github.com/<owner>/<repo>.git <ref>`.

### Deleting the Session's Own Refs

Git takes `packed-refs.lock` in the shared Git directory before it deletes any ref: a worktree's
own `CHERRY_PICK_HEAD` or `AUTO_MERGE`, and a ref that exists only as a loose file, included. Inside
the boundary that directory stays read-only, because making it writable would let the sandbox
create files host Git reads, such as `commondir` or `config.worktree`. No layout that Git 2.43
through 2.55 accepts lets the sandbox take the lock without such a path: a bind of `packed-refs`
still needs the lock beside it and pins a stale copy once host Git repacks, a symlinked
`packed-refs` fails `git fsck`, and `git refs migrate` to reftable refuses repositories with
worktrees. So, inside the sandbox, `git rebase` and `git cherry-pick` still print
`Unable to create '…/packed-refs.lock'` and leave `CHERRY_PICK_HEAD` or `AUTO_MERGE` behind, and
`git cherry-pick --quit`, `git branch -d` and `git update-ref -d` fail with the same error (#3316).
A finished rebase also leaves `REBASE_HEAD`, which the runner does not delete. `git status` ignores
it once the rebase has ended.

The runner deletes those refs instead, outside the sandbox, through `delete_worktree_refs` (CLI
`wollipog worktree delete-refs`, protocol v227). Only the session's own credential can call it,
and only for the session's runner-recorded, runner-created worktrees:

- the worktree's `CHERRY_PICK_HEAD`, `REVERT_HEAD` and `AUTO_MERGE`, cleared as
  `git cherry-pick --quit` would. It is refused while a rebase or merge is in progress there, and
  while a cherry-pick or revert sequence is recorded: run `git cherry-pick --quit` (or `--abort`)
  first, which removes the sequence and leaves only the refs it could not delete;
- `refs/heads/<branch>` for a branch the runner recorded for one of the session's worktrees, while
  no worktree has it checked out or is rebasing it;
- `refs/remotes/<remote>/<branch>` for such a branch and a configured remote.

Every ref names the object id the caller expects, and one `git update-ref --no-deref --stdin`
transaction deletes all of them or none; a ref already gone is reported as absent, so a repeated
call succeeds. A call names at most 16 refs. Host Git runs as plumbing with explicit `GIT_DIR` and
`GIT_COMMON_DIR`, no hooks, no fsmonitor, no global or system config and a minimal environment, and
a ref path the sandbox redirected through a symlink is refused before Git runs. Because the session
could still swap a directory after that check, the runner runs this Git only in its own bubblewrap
mount view: only the shared Git directory's `refs`, `logs`, `packed-refs` and lock files and the
worktree's own admin directory are writable, so a redirected path reaches nothing the session could
not already write. A runner that cannot build that view refuses the operation: every non-Linux
runner, including macOS, and a Linux runner without `bwrap`.

While it deletes a branch, the runner holds every worktree's `HEAD.lock` and `index.lock`, the main
worktree's included. Git moves a HEAD only through `HEAD.lock`, and a checkout holds `index.lock`
while it rewrites the working tree, so a checkout of that branch in another worktree fails until the
deletion finishes, and a lock that already exists refuses the deletion. If a HEAD is pointed at the
branch anyway, by a writer that ignores Git's locks, every ref the call deleted is restored and the
call is refused. Each lock file the runner creates holds a marker naming the runner and the
operation, and is listed in a journal under the runner's data directory before it is created:

- runner shutdown stops admitting deletions and cancels running ones: a cancelled deletion creates
  no further lock and starts no further Git step before its transaction (one already committed
  still finishes its check). Shutdown waits up to five seconds for them to stop and release their
  own locks. One that does not stop in time keeps its journal entry, and the runner exits;
- at startup the runner removes only the marked locks that a journaled, no-longer-running operation
  of its own left behind. A lock Git created, or one marked for another runner or operation, is never
  touched.

One window remains: a checkout that has written its index but not yet taken `HEAD.lock` when the
runner locks. That checkout's HEAD update then fails on `HEAD.lock`, leaving its worktree with the
branch's files while HEAD still names the previous branch, and the branch is deleted. The operation
returns, and its audit event records, every deleted ref with the object id it held, so the branch
can be recreated with `git branch <branch> <object-id>`.

Each call, refused
or not, records a `worktree_refs_deleted` session event with every deleted ref and the object id it
held (`deletedRefs`), including any a refusal could not restore; its refusal reasons are fixed
runner strings that never echo repository content.

## Runner Hook State at the Sandbox Boundary

> **Two separate rules, by execution isolation mode.** Where the runner sandboxes its providers
> (`executionIsolation.mode` of `bwrap` or `seatbelt`), the runner's own sandbox hides the directory
> from every provider. In `provider` mode outside a selected managed Linux worktree, the runner
> sandboxes nothing, and **no provider has an OS boundary there today**: the directory stays readable
> and writable to anything running as the runner's user. Codex's own permission profile can deny it — the machinery to do so
> ships and is proven per launch — but on codex-cli 0.155.1 a `deny` entry also disables every
> APPROVED network escalation, so no launch selects one (#1464). See "Codex in `provider` Mode". What changed there (#1336 slice 3, native Linux only) is that **nothing in
> the directory decides the guard's verdict any more** — see "The Guard's Verdict in `provider`
> Mode" — and, since #1472, that **it holds no manager policy hook credential and no circuit the
> runner honours** — see "The Manager Policy Hook in `provider` Mode". Reading it is still possible,
> so issue #1336 stays open for Claude in `provider` mode and for MCP servers under every provider.
> The veto and its history are in [ADR 0012](adr/0012-managed-worktree-guard-hook.md).

The managed-worktree guard keeps its protection list in the runner's hook state directory
(`<data dir>/hooks/<runner key>`), and the provider runs as the same OS user as the runner. A veto on
tool calls cannot see indirection: a script, an interpreter, a command held in a variable, a
recursive walk started from an ancestor directory, or an MCP filesystem tool. So a runner-owned
sandbox hides the directory from the provider **and from everything it spawns**, including its
tools, its MCP servers, and the guard sidecar itself:

- **`bwrap`** mounts an empty tmpfs over the directory, after every other bind, and remounts it
  read-only. It then binds back, read-only, only the session's own settings documents (Claude reads
  them at start) and the session's own verdict-socket directory. Reads get `ENOENT`, walks from an
  ancestor see an empty directory, and writes get `EROFS`. This includes `git clean -dfx` run from a
  repository that contains the data directory.
- **Seatbelt** denies `file-read*` and `file-write*` on the directory. The deny comes after the
  allow that makes the data directory writable, and Seatbelt takes the last matching rule. It then
  re-allows reading those same entries, plus an outbound connection to the session's socket when the
  network is denied. It also grants back the session's manager policy hook state (see the known
  limits below).

The guard sidecar can no longer read its list, so a guarded launch in these modes carries
`--guard-socket`. The sidecar sends the hook payload to a per-session Unix socket that the runner
serves from outside the sandbox. The runner judges it with the same function a file-mode sidecar
runs, against the list of the session that owns the socket:

- **One socket per session.** Each socket sits in an owner-only directory. A request carries no
  session identity, so a caller cannot name another session's list, and the sandbox binds only that
  session's socket directory back into view.
- **The sidecar never falls back to the file.** A missing socket, a refused or reset connection, a
  30-second timeout, or a malformed answer all exit 2, which blocks the tool call.
- **No socket means no guard.** If the socket cannot be established (for example, its path would not
  fit in `sun_path`), the launch gets no guard and the driver mediates the permission mode. A
  file-mode guard would refuse every matched tool call instead.
- **The launch proves the guard from inside its own sandbox.** Before the provider starts, the
  runner runs the real sidecar through the launch's exact sandbox wrapper. The probe payload names
  the session's own protections file, which the guard refuses only after loading the list. If the
  mask would hide the socket or stop the sidecar starting, the **launch fails** with the reason. It
  never starts a provider whose every matched tool call would be refused.

| Launch | Hook state directory hidden | How the guard gets its verdict | Verified by |
| --- | --- | --- | --- |
| Runner `bwrap`, native Linux | Yes: reads, enumeration, writes, `git clean` | Verdict socket | Real-kernel test in the Platform Isolation Ubuntu job (`managed-worktree-guard-sandbox.integration.test.ts`) |
| Runner `seatbelt`, native macOS | Yes: reads, enumeration, writes | Verdict socket | **macOS CI only** (`managed-worktree-guard-seatbelt.integration.test.ts`), not verified on a developer machine |
| Runner `provider` (the default), Codex structured launch | **No** at the OS level: the permission-profile deny works but costs every approved network escalation, so it is withheld (see below). The `PreToolUse` guard hook IS carried since #1499, which vetoes a command targeting a managed worktree whoever reviews the approval | The guard hook, trusted by hash and proven from the launch's own inventory; the driver's structured protection remains as a second layer | `codex-permission-profile*.test.ts` and `codex-guard-reviewer.test.ts`, over behaviour measured by `pnpm probe:codex-escalation` and `pnpm probe:codex-guard-hook` |
| Runner `provider` (the default), Claude, native Linux | **No.** Readable and writable by the runner's OS user | **Runner memory, over an abstract verdict socket; the settings document is passed inline.** No file in the directory is consulted | `hook-settings.test.ts`, `managed-worktree-guard-socket.test.ts`, and a real claude 2.1.278 run (see below) |
| Runner `provider`, Claude, macOS and Windows | **No** | Protections file plus file-form settings. Before every spawn the runner compares the live, heal-template, and guard-only documents with the exact set it provisioned; any changed copy drops the settings argument and restores driver mediation | `hook-settings.test.ts` and `claude-code-managed-worktree.test.ts`; measured with the same file form against real claude 2.1.278 on Linux. The identity check is platform-independent, so the ordinary macOS runner tests cover the same branch |
| Direct WSL `bwrap` | No | No guard (WSL hook paths are not translated) | Unchanged |
| `windows-job` | No: Job Objects do not restrict the filesystem | Protections file, unchanged | Unchanged |
| `container` and `cloud` targets | Not reachable: the hook state directory is not in the workspace bind or snapshot | No guard (not provisioned there) | Unchanged |
| Native TUI launches | Not by the runner, which does not sandbox a TUI. A native **Codex** TUI could deny it through Codex's own permission profile, but that is withheld on codex-cli 0.155.1 (see "Codex in `provider` Mode"); neither a Codex nor a Claude TUI denies it today. A Codex TUI does carry the `PreToolUse` guard hook (#1377), now trusted by hash and proven from the inventory rather than by passing a flag (#1499) | In `provider` mode on native Linux, Claude and Codex alike: runner memory over the abstract verdict socket. Elsewhere the protections file, or the session's path socket when a sandboxed launch already provisioned one. Claude ordinarily re-provisions its file-form set before a TUI spawn; any mismatch detected afterward refuses a TUI whose session owns a managed worktree instead of opening it unguarded | `agent-tui-memory-guard.test.ts` and `agent-tui-managed-worktree.test.ts` (real provisioning, real socket/sidecar entry points), and a real Claude TUI under a pty. Codex deny: `agent-tui-codex-permission-profile.test.ts` |

What the providers' own sandboxes can do in `provider` mode was measured (Linux, Claude Code 2.1.278,
codex-cli 0.155.1). Neither is used by this rule today:

- **Claude Code's sandbox** covers only Bash and the processes it starts. Hooks and MCP servers run
  outside it. It needs `bubblewrap` and `socat`; without them it warns and runs commands
  **unsandboxed** unless `sandbox.failIfUnavailable` is set. Enabling it also confines writes to the
  working directory and puts the network behind a domain allowlist for every session.
- **Codex's sandbox** enforces a `deny` entry in a named permission profile at the OS level, for
  reads, walks from an ancestor, writes, and renames. Hooks and MCP servers run outside it. #1464
  used this in `provider` mode; it is withheld again because the same `deny` entry disables every
  approved network escalation — see "Codex in `provider` Mode" below.

  An earlier version of this page said Codex *refuses* to combine the legacy
  `sandbox_mode`/`sandboxPolicy` with a permission profile. **That was wrong.** Re-measured on
  codex-cli 0.155.1: Codex accepts both and silently ignores the profile. `codex exec -s
  workspace-write` read a denied file at exit 0 while the profile was the configured default, and
  the app-server behaved the same way for every `sandboxPolicy` shape. A silent fail-open, not a
  loud refusal — which is why the runner never sends both, and proves the deny before each launch
  rather than trusting that the configuration was accepted.

Known limits of the runner-sandboxed form:

- **A stalled runner delays verdicts.** The verdict is served by the runner's main event loop, so a
  long synchronous operation there (the guard's own host-side self-test is one, typically about a
  second) delays every guarded tool call behind it. A stall longer than 30 seconds refuses the call;
  it never passes it.
- **Manager policy hooks keep their own state under Seatbelt only.** The manager policy hook is
  also a re-entry the provider spawns. It reads its credential and acknowledgement and rewrites its
  circuit file on every call, all inside the hidden directory. Seatbelt grants exactly those paths
  back (the circuit, its lock, and the circuit's atomic-write temporaries), so the hook keeps
  working, while the protection list and every other session's files stay hidden. That grants
  nothing new: before this rule the whole directory was readable and writable there. `bwrap` cannot
  grant a write inside its read-only data root, so the runner omits manager policy hooks from those
  launches and reports the reason in the session. The socket-backed managed-worktree guard remains
  available. Use native Linux `provider` isolation to run the manager policy hook through the
  runner-memory relay.
- **The mask is bound at launch.** Like every other filesystem boundary here, it covers the entries
  that exist when the provider starts. The hook state directory is created before the sandbox is
  built, so nothing written into it later becomes visible.

### The Guard's Verdict in `provider` Mode

In `provider` mode nothing stands between the hook state directory and a process running as the
runner's OS user: an MCP filesystem server, an interpreter under Claude, or a Codex launch that
keeps its legacy policy. Until #1336 slice 3 that directory was also the **authority** for the
guard. Two things in it decided whether a protected worktree could be removed:

- **The protections list.** Rewriting it removed a protection for every later tool call. The digest
  tripwire noticed only at the next spawn or refresh.
- **Claude's settings document.** Measured with the runner's own functions: with the hook `command`
  rewritten to `/bin/true` in the live file, the heal template, and the guard-only copy, and the
  arguments left alone, `prepareClaudeHookArgs` still reported `guardActive: true`. The
  self-description reads the arguments, never the command, and **no tripwire ever covered these
  documents**. The next Claude spawn ran with a no-op hook and with mediation switched off.

On a native Linux host launch in `provider` mode, neither is an authority now:

- **The list lives in runner memory.** Provisioning and the live refresh write a map in the runner
  process. No protections file is written for such a session, and one planted there is never read.
- **The verdict comes over an abstract-namespace Unix socket.** The hook command carries
  `--guard-socket @wollipog-guard-<name>`, and the sidecar sends the hook payload **and its own
  environment** to the runner, which judges with the same decision function the file form runs.
  Slice 1's path socket was not reused, because it does not hold here. Measured: a second process
  of the same OS user unlinked the `0600` socket inside its `0700` directory, bound its own listener
  at the same path, and the sidecar's next request got the forged answer. Under `bwrap` and
  Seatbelt the sandbox binds that directory read-only, so the path form is sound there and is
  unchanged. An abstract name has no filesystem entry to unlink, and a second bind while the runner
  listens failed with `EADDRINUSE`. The name carries 192 random bits, is generated once per session
  per runner process, and is never logged or written to disk.
- **Claude gets its settings document inline.** The persisted launch arguments still name the
  settings path, which keeps every path-keyed mechanism working. For the spawn itself,
  `prepareClaudeHookArgs` replaces that path with the document the runner holds in memory
  (`--settings <json>`, measured on claude 2.1.278: the hook ran and exit 2 blocked the call). Claude
  therefore opens no file in the hook state directory, and nothing written there changes the hook
  command it runs. The files still written there are the same documents **without** the socket:
  if one were ever launched, its guard would find no list and refuse every matched call. Codex's
  hook command was already argv-only (`-c hooks.PreToolUse=…`).
- **Every failure to reach a verdict exits 2.** A closed socket (`ECONNREFUSED`, measured against a
  real Claude run: `echo` was blocked), a timeout, an oversized or malformed answer, a request that
  is not the sidecar's envelope, or a session for which the runner holds no list. The sidecar never
  falls back to a file.
- **The socket is proven before it is relied on.** Once per address, the runner runs the real
  sidecar against the real socket with a payload the guard refuses only after loading the session's
  list. If that fails, or the socket cannot be created, the launch keeps the file form exactly as it
  was before this slice, and the runner log says so.

Measured against the real CLIs with the runner's own provisioning (claude 2.1.278, codex-cli
0.155.1, a throwaway repository and worktree). Before the Claude run, every document on disk had its
hook command rewritten to `/bin/true` and an allow-everything list was planted:

- Claude `-p` in `bypassPermissions`: `git worktree remove --force <worktree>` was refused with the
  managed-worktree refusal, at the top level **and from a subagent**; `git status` and the
  subagent's `echo` ran; the worktree was still there afterwards.
- A real interactive Claude TUI under a pty, with the argv `prepareAgentTuiLaunch` builds: it
  started with no settings error, ran the `PreToolUse` hook, showed the refusal, and left the
  worktree in place.
- `codex exec` with the arguments `provisionCodexGuard` builds: the removal was refused
  (`Command blocked by PreToolUse hook`), `git status` ran, and the hook state directory stayed
  **empty**.
- A user's own settings combine exactly as they did with a file. Run both ways, a project
  `.claude/settings.json` hook and the runner's hook both fired, and a hook from an earlier
  `--settings` argument did not: Claude applies only the last `--settings`, inline or not. The #1303
  rule that leaves a user-supplied `--settings` unshadowed while the session owns no worktree is
  unchanged.

What this does **not** deliver, stated plainly:

- **It is not an OS boundary.** The #1336 criteria about reads failing at the OS level, walks from
  an ancestor, `git clean -dfx`, and MCP filesystem tools are still **not met** for Claude in
  `provider` mode. The directory can be read, enumerated, and deleted. Deleting it no longer
  disarms or blocks a memory-held guard; it still disturbs the manager policy hook, below.
- **Any local user can ask for a verdict.** An abstract socket has no permission bits, and its name
  is listed in `/proc/net/unix`. A caller that connects learns deny or allow for a payload it
  supplies, which is to say which paths are that session's managed worktrees. The protocol has no
  request that changes anything, and a request names no session, so a socket answers only for the
  session it was created for. A process of the runner's own user can query every session's socket;
  that cannot be prevented against the same UID, and it is no more than reading the list file gave.
- **The name is visible in the provider's own argv and errors.** It is in the inline document, so in
  `/proc/<pid>/cmdline` of that session's provider. On an exit-2 refusal Claude itself prints the
  whole hook command, name included, into the error the model reads, and so into that session's own
  timeline. The sidecar's own message does not repeat it. Both disclose nothing beyond
  `/proc/net/unix`.
- **The manager policy hook kept its state there until #1472.** See "The Manager Policy Hook in
  `provider` Mode" below for what a native Linux launch does now. On macOS and Windows its
  credential, acknowledgement, and circuit files are still read and rewritten by a provider-spawned
  re-entry: a reader gets that credential, and a writer can open the circuit, which drops the
  manager hooks for the next spawn.
- **Not the runner itself.** A process of the same OS user can still kill the runner (every verdict
  then refuses), rewrite the runner's own code on disk, or remove the worktree directly. None of
  that is new, and no file-level design can close it; only an OS boundary or a separate user can.
- **macOS, Windows, WSL, container, and cloud launches are unchanged.** There is no abstract socket
  namespace outside Linux, and the file form with its list tripwire remains. The settings documents
  there are still untripwired.
- **An inline document must fit one argv string.** Linux caps a single argument at 128 KiB; the
  documents are about 1 to 4 KiB. One above 96 KiB is not launched, and the driver mediates.

### The Manager Policy Hook in `provider` Mode

The manager policy hook (`WOLLIPOG_CLAUDE_HOOKS=1`) is a sidecar the provider starts for every
`PreToolUse`, `PostToolUse`, and `UserPromptSubmit`. In its file form it reads a bearer **token**
and the **ready** file that says the control plane acknowledged it, and it reads and rewrites a
**circuit** under a **lock**: three consecutive transport failures open the circuit, after which
the sidecar stops denying and the next spawn drops the manager hooks, so an unreachable control
plane does not brick the session. All four files sit in the hook state directory. In `provider`
mode the provider can read and write them, so a reader had the credential and a writer could drop
the manager hooks for the next spawn, with nothing saying why (#1472).

A sidecar the provider starts cannot read a credential the provider cannot, so on a native Linux
host launch the runner does not sandbox, **the sidecar holds nothing and the runner relays**:

- **The credential, acknowledgement, and circuit are in runner memory.** No token, ready, circuit,
  or lock file is written; ones left by an earlier file-form launch are removed; ones planted later
  are never read, by the runner or by the sidecar.
- **The sidecar hands the event to the session's abstract verdict socket**, the same one the guard
  asks. The runner runs the same evaluation the file-form sidecar runs, makes the control-plane
  request with the credential it holds, and returns the hook response for the sidecar to print.
- **A relay request carries a key from the spawn environment.** A relayed event reaches the control
  plane, unlike a guard verdict, and an abstract socket has no permission bits. The key (256 random
  bits, per session per runner process) is in the provider's environment, which is owner-only in
  `/proc`, and never in its argv, which is world-readable. A request without it gets the
  fail-closed response and reaches neither the control plane nor the circuit.
- **A circuit file written by the provider is ignored.** Only the runner's own circuit chooses
  between the combined settings document and the guard-only one. When the runner opens it, the next
  spawn reports it through the existing policy-transport notice.
- **No answer is the existing fail-closed response.** `PreToolUse` denies; the other two events do
  not block. The sidecar never falls back to a file. An approval that parks for a human holds its
  connection open without a deadline; a sidecar that goes away ends the runner's polling for it.

| Launch | Manager hook credential and circuit | Verified by |
| --- | --- | --- |
| Runner `provider`, Claude, native Linux | **Runner memory, relayed over the abstract socket.** Nothing in the hook state directory is a credential, and a circuit written there is ignored | `policy-hook-relay.test.ts` (real provisioning, real socket, real sidecar entry point), and a real claude 2.1.278 run |
| Runner `seatbelt`, native macOS | Files, granted back through the mask's `managerTransport` rules (#1447), unchanged | **macOS CI only** (`managed-worktree-guard-seatbelt.integration.test.ts`) |
| Runner `bwrap`, native Linux | Manager hooks are unavailable; with manager hooks enabled, fixed-rule Claude turns fail closed. Switch to `provider` isolation for the manager policy relay, or use Default or Auto. The separate managed-worktree guard remains available through its verdict socket | `hook-settings.test.ts` |
| Runner `provider`, Claude, macOS and Windows | Files, unchanged: readable and writable by the provider | Existing `policy-hook.test.ts` and `hook-settings.test.ts` |
| A launch whose abstract socket could not be created or proven | Files, as before, and the runner log says the guard reads its file | `policy-hook-relay.test.ts` |
| WSL, container, and cloud launches | No manager hooks (not provisioned there) | Unchanged |

With manager hooks enabled, native host Claude turns in Accept Edits, Plan, or Bypass Permissions
also fail closed when the registered control plane is too old or the agent does not support that
mode's hook transport. Restore hook support or use Default or Auto. An unknown control-plane
protocol waits for registration during launch preparation; a disconnected live turn is refused
until registration completes.

Measured with the runner's own provisioning, the real socket and sidecar, a stand-in control plane,
and claude 2.1.278 in `bypassPermissions`: all three events arrived with the runner-held bearer, a
policy deny blocked the tool call, and the hook state directory held only the three settings
documents before and after. With an open circuit and a token planted there first, the run was
identical.

What this does **not** deliver:

- **The provider can still use the hook it starts.** A process of the runner's OS user that reads
  the key from its environment can submit hook events for that session, and enough rejected ones
  open the circuit. That is what the token allowed, without the token, and an opened circuit is now
  always announced at the next spawn. The key is in the environment of every process the provider
  starts, MCP servers included.
- **It is not an OS boundary**, like everything else in `provider` mode.
- **A runner restart forgets the credential and the circuit.** A provider that outlived it is denied
  on every `PreToolUse` until its next spawn provisions afresh, as with the guard's verdicts.

### Codex in `provider` Mode

Where the runner sandboxes nothing, a Codex launch **can** deny the hook state directory through
Codex's own sandbox: a named permission profile carries one `deny` entry for the directory, and the
launch sends **no legacy sandbox policy at all**, because Codex silently ignores a profile whenever
a policy is also present.

> **Withheld on codex-cli 0.155.1.** A `deny` entry also disables approved sandbox
> escalation's network access. Measured with `pnpm probe:codex-escalation`: with the profile
> active, a `sandbox_permissions: "require_escalated"` command approved by the user ("Allow Once"
> and "Allow for Session" alike) or by Codex's own Guardian under `auto-review` still ran without
> the network, while the identical turn on the legacy `sandboxPolicy` reached it. Codex keeps the
> escalated command sandboxed so the deny stays enforced, and that retained sandbox has no network;
> the approval buys the filesystem escape and not the network, reporting nothing. `gh`, `git fetch`
> and every other approved network command then fails as though it had never been approved.
>
> Granting network in the profile is not a repair: `network = { enabled = true }` gives the network
> to ordinary sandboxed commands too, and sending the legacy policy alongside it takes the network
> back from the escalation as well. So the deny and an approved network escalation are mutually
> exclusive on this build, and the escalation wins. Every mode that could migrate can reach an
> approval, so **no launch migrates**; each keeps the legacy policy it had before #1336 slice 2,
> and spawns no proof. Everything below describes machinery that stays in place, tested, for a
> codex-cli whose escalation survives a deny — re-measure with the probe before re-enabling it.

- **The mode is unchanged, and each launch proves it.** With nothing in the user's Codex
  configuration adjusting the sandbox, the legacy policies the runner sends ARE the built-in
  profiles: `thread/start` projects `:read-only` to `{readOnly}` and `:workspace` to
  `{workspaceWrite}` with every field at its default, and a deny entry does not move that
  projection. But a user's `[sandbox_workspace_write]` settings (network access, extra writable
  roots, tmp exclusions) are honoured by the legacy launch — measured under `-s workspace-write`,
  under the app-server's explicit `sandboxPolicy`, and under Codex's implicit default — and NOT by a
  profile extending the built-in. So before each launch migrates, the runner asks a throwaway
  `codex app-server`, started with that launch's own arguments, environment, and working directory,
  which sandbox the launch resolves (an ephemeral thread, no turn, nothing reaches a model). It
  migrates only when that is exactly the plain built-in; otherwise it keeps its legacy policy.
- **Managed linked worktrees keep an explicit policy.** An App Server turn whose cwd is the
  session's runner-created linked worktree adds only the canonical linked-worktree admin directory
  and the common `objects`, `refs`, and `logs` descendants as writable roots. Codex automatically
  makes the `.git` pointer and its resolved target read-only; the exact admin-directory root
  reopens ordinary staging, commits, status, and branch operations beneath that carveout while the
  pointer stays protected. The common `.git` root, the primary checkout, and unrelated host paths
  are never granted. Runner-owned filesystem isolation re-applies read-only mounts to the static
  linked-worktree registration files `gitdir`, `commondir`, and `config.worktree` (created empty if absent)
  beneath that writable admin directory. Without the outer filesystem boundary, the managed
  `PreToolUse` guard refuses direct command-text writes, removals, renames, and replacements under
  the repository's worktree registry. That has the guard's existing same-user, command-text
  strength: runtime indirection still requires the runner-owned filesystem layer. Because these are
  non-default roots, such a turn does not ride on a plain built-in permission profile.
- **A launch that never sent a legacy mode is compared with Codex's own default.** A native TUI and
  a resumed `codex exec` turn have always passed no `-s`, so they ran under whatever the user's Codex
  configuration selects — not the session's structured mode. They migrate only when that default is
  the plain `:workspace` built-in, and then as `:workspace`, so a `read-only` session's TUI keeps the
  write access it has always had.
- **The profile is argv-only.** Both keys travel as one `-c` each
  (`permissions.wollipog-runner-guard={extends=…,filesystem={"<dir>"="deny"}}` and
  `default_permissions="wollipog-runner-guard"`), placed last because the last override of a dotted
  path wins. Nothing is written into the user's `config.toml`.
- **Each launch proves the deny first.** Before the provider starts, the runner writes a marker file
  into the hook state directory and reads it back with `/bin/sh` and `cat` through `codex sandbox
  -P`, with the launch's exact profile arguments and the provider's own environment. Only a
  **positive denial report** from inside the sandbox counts. An exit code cannot tell a denial from
  a CLI that never ran the probe: a genuine deny exits 1, and a build predating permission profiles
  exits 1 or 2 with an argument error. Such a build silently ignores the unknown keys, so this probe
  — not a version string — is what catches a mixed-version host. A launch that cannot prove the
  deny keeps its legacy policy; it never runs claiming an enforcement it does not have.
- **Proofs are asynchronous, shared, and short-lived.** Neither probe blocks the runner's event
  loop, and concurrent launches share one proof while it runs. A proof is keyed on the executable's
  resolved file (so a replaced binary is proven again), the launch arguments, the working directory,
  `CODEX_HOME`, `HOME`, and `PATH`, and it expires after five minutes either way, because the user's
  Codex configuration can change under a running runner.
- **Only native Linux host launches.** Only Linux was measured. A WSL, container, cloud, or
  runner-sandboxed launch runs a different binary on a different filesystem, where a host-side proof
  would say nothing, so it keeps its legacy policy. macOS and Windows keep theirs too until measured.

The table below is the shape a build without the escalation cost would get. On codex-cli 0.155.1
every row reads **No**, because the escalation gate refuses them all.

| Codex launch in `provider` mode | Hook state directory denied |
| --- | --- |
| `auto-review` (the default), `on-request`, `untrusted`, `on-failure`, `workspace-write` | Withheld. Otherwise: through `:workspace`, when the launch's configured sandbox is the plain built-in |
| `read-only` | Withheld. Otherwise: through `:read-only`, on the same condition |
| A launch whose own Codex configuration adjusts its sandbox (`[sandbox_workspace_write]`, a selected `default_permissions` profile) | **No.** A profile would drop those settings, so the launch keeps its legacy policy |
| An App Server turn in a runner-managed linked worktree | **No.** Its operation-specific Git metadata roots require an explicit legacy policy |
| `danger-full-access` | **No.** It has no sandbox, and `:danger-full-access` cannot be extended. Narrowed to `on-request` while a managed worktree is live, and then it is denied |
| Orchestrator preset | **No.** Its policy has non-default writable roots that no projection reads back, so equivalence cannot be asserted |
| Native Codex TUI, and a resumed `codex exec` turn | Withheld: Codex's own default is approval-capable too. Otherwise: through `:workspace`, when that default is the plain `:workspace` built-in. Neither ever passed `-s` |
| Any launch that is not native Linux on the runner host | **No.** Nothing proves the deny there |
| Generic `acp` driver (an ACP-bridged Codex) | **No.** It spawns the catalog's command and arguments verbatim and injects no `-c` |
| A launch whose own arguments carry `-s`/`--sandbox` (in any spelling, including `-svalue`, `-s=value`, and `--sandbox=value`) or `--dangerously-bypass-approvals-and-sandbox` | **No.** Those defeat a profile, so the launch is left on its legacy policy rather than having the user's flag stripped |
| A launch whose own arguments carry `-C`/`--cd`, `--remote`, or `--worktree` | **No.** They move where configuration resolves, or run the session elsewhere, so the proof cannot read the right configuration |

### Who Reviews an Escalation in a Structured Codex Session

`auto-review` routes escalations to Codex's own Guardian. Until #1499 the runner overrode that to
`user` whenever the session owned a runner-created worktree — which is every issue-workflow session
— so the default mode silently became manual review in exactly the sessions doing the most work.

That override was load-bearing rather than cautious. Guardian cannot know which host paths belong
to the runner lifecycle, so the request was routed to the driver, where `commandTargetsManagedWorktree`
could veto a command targeting a managed worktree before any grant was returned. For a structured
Codex session that veto was the ONLY managed-worktree protection: a Claude session carries the
`PreToolUse` guard hook, a Codex TUI has carried it since #1377, and a structured Codex launch
carried none.

It now carries one. With the guard proven for the launch, the veto runs at the tool-call boundary
whoever reviews — measured, a protected command is denied before the approval is even raised, under
a client `accept` and under `approvalsReviewer: "auto_review"` alike — so Guardian owns the review
again and the driver-side veto becomes a second layer instead of the only one.

- **The relaxation is gated on proof, not on intent.** `codexGuardActiveInArgs` re-derives the
  answer from the argv each spawn uses, and requires both the hook override and the trust override.
  A launch that cannot prove the guard keeps routing escalations to the human, which is the
  pre-#1499 behaviour rather than a new failure mode.
- **Trust is by hash, because the flag does not work here.** `--dangerously-bypass-hook-trust`
  carries a TUI and `codex exec`; on `codex app-server` it does nothing at all, and the hook is
  skipped silently. The runner reads Codex's own `currentHash` from the launch's inventory, trusts
  by it, and reads the inventory back to confirm `trustStatus: trusted`.
- **A failed provisioning is not a refusal.** Unlike a TUI, a structured session still has the
  driver's approval-time veto, so it launches with escalations routed to the human and the runner
  logs why.

Known limits of the `provider`-mode form:

- **It is not in force at all on codex-cli 0.155.1.** See the callout above. `provider` mode is
  back to the command-text veto for Codex as well as Claude, and #1336 stays open for both.
- **MCP servers still reach it.** A configured stdio MCP server read the denied file at startup, so
  a user-configured filesystem server with a root above the hook directory is unaffected. This is
  the one #1336 acceptance criterion the mechanism does **not** meet, and #1336 stays open for it.
- **The guard hook is unaffected, by design.** Codex hooks run outside the sandbox: in a single run
  the model's own shell call reached the directory indirectly through a script and got
  `Permission denied`, while the `PreToolUse` hook process read its protection list normally. So the
  sidecar did not NEED a verdict socket here. A Codex TUI on native Linux now asks the abstract
  socket anyway (see "The Guard's Verdict in `provider` Mode"), because the deny does not cover the
  unenforced launches in the table above, MCP servers, or anything else outside Codex's sandbox.
- **Codex tells the model the path is denied.** Asked directly, it declines before issuing any tool
  call, naming the directory. Indirection through a script still runs and still hits the OS deny.
- **The app-server binds one base per process.** A profile is selected by configuration and
  `turn/start` carries no per-turn selection, so the base is fixed when the app-server starts. A
  turn whose mode that base does not express (a mid-session switch between `read-only` and the
  workspace modes, or to an unmigrated mode) sends its legacy policy instead, exactly as before this
  change. Because `sandboxPolicy` applies to a thread's remaining turns, a thread that has received
  one keeps receiving its legacy policy — even after switching back — until a new thread starts; it
  never drops back to profile-only while an old policy is still in force. A thread resumed in a
  fresh app-server is not affected: measured, `thread/resume` there reports the configured profile,
  not a policy an earlier process had sent.
- **A `-c sandbox_mode=…` override does not defeat the profile.** Measured in the separated and the
  attached spelling and in `config.toml`: the deny held, because `default_permissions` outranks the
  legacy key. Only the `-s`/`--sandbox` flag and `--dangerously-bypass-approvals-and-sandbox` do,
  and a launch carrying either keeps its legacy policy.
- **The projection is what equivalence rests on.** Everything Codex reports for a launch's sandbox
  is compared. A setting that changes enforcement without appearing in that report would not be
  caught; the legacy `sandbox_permissions` key is one that does not appear, and whether 0.155.1
  still honours it was not measured.
- **Claude in `provider` mode has no OS boundary.** Claude's own sandbox covers Bash only, needs
  `socat`, and would confine writes and network for every session, so it is not used. The
  command-text veto remains the only control over READING the directory; what the directory no
  longer does, on native Linux, is decide the guard's verdict.

### Parameter Operators in the Hook-State Veto

The hook-state command-text veto refuses shell parameter operators it cannot inspect (#4031),
including pattern removal/substitution, substring/length, default/alternate/assignment/error,
case conversion, indirection/name enumeration and `@` transformations (including prompt expansion).
Only plain identifiers, positional digits and single special parameters retain the existing
variable treatment. Operator expressions refuse even in non-path positions such as `echo ${#x}`;
this conservative restriction avoids emulating Bash and covers partial operands and nested forms.
Single-quoted or escaped literal text and already admitted inert copy-only heredoc bodies retain
their existing treatment. No new command allowance is introduced.

The veto also checks the body of a double-quoted command substitution when it can delimit the
body, including ordinary pipelines and redirects and whitelisted copy heredocs. It refuses nested
or otherwise uninspectable quoted substitutions (#3322).

Sessions without OS isolation rely on this best-effort text veto to protect hook state. This
includes Claude in provider mode and Codex launches whose provider boundary is not enforced, as
described above; native Windows and WSL launches must likewise not assume a filesystem deny unless
their selected isolation boundary enforces one. OS-isolated launches retain the veto as defense in
depth. Plain unknown variables and script-file indirection remain limitations of the text veto.
The OS boundary is tracked in #1336. The separate
misleading managed-worktree refusal wording tracked under #1734 is unchanged here.

## Typed Parent Control Decisions

An Orchestrator that cannot continue without a human response must create a structured blocking
request: `request_user_input` in Codex or `AskUserQuestion` in Claude. Writing the question only in
prose does not create attention and must not be treated as a fallback. A provider that cannot expose
its structured question action reports a visible compatibility failure and stops. The campaign
projection derives ownership from durable request and policy records; it never parses transcripts.

The root campaign surfaces human-owned descendant requests as one **N Child Requests** status in
its parent's session bar and lists them under **Waiting for You** in its Requests panel, even while
its lifecycle remains **Awaiting Prompt**. Those requests use the parent's ordinary Inbox, reminder,
push, and browser-notification paths. Requests assigned to the Orchestrator are listed separately
under **Orchestrator Is Handling**, read-only, have no status in the bar, and do not notify the
human. Human clients can inspect both groups. A session-scoped credential can list and resolve only its own
Orchestrator-assigned group; human-owned questions and approvals remain unavailable through agent
credentials.

Protocol v139 lets a human assign five workflow decisions independently to the human or the
controlling Orchestrator: implementation questions, pull-request merge approval, deletion of an
already-merged branch, publication of a sanitized follow-up issue, and UI-evidence approval. The
policy is revisioned. Every request records the exact controlling ancestor, child, category,
authority, policy revision, and a digest of its validated resource snapshot. A policy change,
ancestry change, audience loss, changed resource snapshot, duplicate response, or superseding
request fails closed. Approval is one-shot: the child must consume it against the same snapshot
immediately before starting the action. Protocol v142 gives PR merge consumption a narrower
two-step boundary. The child supplies the canonical command
`gh pr merge https://github.com/<owner>/<repository>/pull/<number> --squash --match-head-commit <approved-head-sha>`; the control plane
arms that exact command while the decision remains approved. The matching one-shot Bash or Codex
command permission is then admitted and the decision is marked consumed only after the allow
response is delivered to the runner. A changed command, failed delivery, stale policy, changed
ancestry, ambiguous match, persistent grant, or unsupported provider cannot consume the grant.

Protocol v344 (#4242) exposes `approvedAction: {kind: "pr_merge_enqueue", command}` on approved
merge decision reads (including `get_workflow_decision`) and resolution results, and includes the
same exact action in the child's approval prompt. Copy this server-derived action unchanged into
consumption alongside the approved `resourceSnapshot`; do not reconstruct the shell command.
Discovery does not arm or execute it. The existing consumption checks and one-shot admission still
apply. Other decision categories and non-approved statuses have no approved action. Older servers
omit this optional field; its absence never authorizes a guessed command or an external merge.

Protocol v239 (#3602) adds GitLab merge requests. The snapshot's `repository` is the project with
its host and full namespace (`<gitlab-host>/group/subgroup/project`), `pullRequest` is the merge
request IID, and three fields exist only for GitLab and are then required: `mergeMethod`
(`merge_train` or `merge`), `squash`, and `removeSourceBranch`. GitHub snapshots and their digests
are unchanged. The canonical command is one `glab api` call pinned to the approved head with `sha=`
and always naming the host:

- `merge_train`: `glab api --method POST projects/<url-encoded project>/merge_trains/merge_requests/<iid>
  --hostname <host> -f sha=<approved-head-sha> -F squash=<true|false>`. It omits
  `when_pipeline_succeeds`, which GitLab 17.7 rejects for a merge request that is already mergeable.
- `merge`: `glab api --method PUT projects/<url-encoded project>/merge_requests/<iid>/merge --hostname
  <host> -f sha=<approved-head-sha> -F squash=<true|false> -F should_remove_source_branch=<true|false>`.

Before arming it, the control plane asks the child's runner (v239) for `gitlab_merge_preflight`,
which reads GitLab through the child's own `glab` login and context. A merge request that is not
open or is a draft, a head that moved since approval, a direct merge on a project that runs merge
trains (GitLab would merge it straight past the train), a train merge on a project without them or
on an instance older than the merge-train API (15.11), squash outside the project's squash option,
or a train whose merge request deletes its source branch differently from the approval revokes the
decision. GitLab being unreadable proves nothing, so nothing is armed and the child may try again.
The forge proof reads the merge request's own URL through `glab`. A failed train pipeline is not
retried: `wait_pull_request` reports it as `queue_failed`, and the child requests a new decision.

### Closing References in GitHub Merges

GitHub closes an issue when a merged pull request's description puts a closing keyword (close, fix
or resolve, in any tense, any case, optionally followed by a colon) directly before the issue's
reference, whatever the sentence says. "This PR does not close #3635" closed #3635 on 2026-10-26,
"does not resolve #3157's" closed #3157, and "must not auto-close #N" would have closed #N. An issue
linked by hand in the pull request's Development section closes the same way. A campaign that closes
issues through the typed `issue_closure` route therefore writes "Refs #N" and never puts a closing
verb before a reference that must stay open (#3713).

Protocol v242 checks this before a GitHub merge is reviewed and again before it is armed. A GitHub
`pr_merge` snapshot may carry `intendedClosures`: every issue the merge is meant to close, as `#N`,
`owner/repo#N`, or an issue URL, normalized to sorted unique `owner/repo#N`. It is omitted when the
merge must close nothing, so earlier digests are unchanged. When the
child's runner is v242, the control plane asks it for `github_merge_preflight` before creating the
decision. The runner reads the open pull request through the child's own `gh` login: its head, its
description and GitHub's `closingIssuesReferences`. It reports every issue either would close, with
the description's line for each. The decision is created only when those issues are exactly the
declared ones. Otherwise the request is refused, naming each undeclared issue with its line (or as
linked on GitHub) and each declared issue the merge would not close, and nothing is pending for a
reviewer. The created decision records the read as `closingReferenceCheck`, which the request card
shows as **Closes on Merge**. Consuming the approval reads GitHub again, because the description can
change after approval: a different set of closures, a moved head, or a pull request that is no
longer open revokes the decision, and GitHub being unreadable arms nothing and may be retried. A
pre-v242 child runner is not asked; its decisions carry no `closingReferenceCheck`, and the card says
the closures were not checked.

The description matcher follows GitHub's measured behavior (each case was checked against
`closingIssuesReferences` on a draft pull request): `#N`, `GH-N`, `owner/repo#N`, an `https` issue or
pull URL, and a Markdown link to one all count, in any block outside code; inline code, fenced and
indented code, HTML comments, a line break or no-break space between keyword and reference, a missing
space, a parenthesis, emphasis that ends between the two, and a second reference after one keyword
(`Closes #1, #2` closes only #1) do not. Where the matcher is unsure it reports rather than hides:
an unclosed fence, a fence left by its quote or list item, fences and backticks inside raw HTML
blocks, code spans and inline comments that cross a line, comments only one of cmark-gfm and the
HTML parser would hide, and indented code are all read as visible text. The
title and commit messages are not read: GitHub never links from the title, and a merge-queue squash
commit headed "(Closes #3705)" left #3705 open. `wollipog pr closures` runs the same read locally for
an open pull request, or for a draft description with `--file`, compared with `--intended`.

Protocol v295 applies the same contract to GitLab merges (#3762). A GitLab `pr_merge` snapshot may
carry `intendedClosures` as `#N`, `group/project#N`, `<host>/group/project#N`, or an issue URL on the
project's instance, normalized to sorted unique `<host>/group/project#N`, lowercased. When the
child's runner is v295, the control plane asks it for `gitlab_merge_closures` before creating the
decision, and again when arming, alongside the GitLab merge preflight. The runner reads the open merge
request through the child's own `glab` login with two read-only GETs naming the host: the merge
request (state, head and description) and `closes_issues?per_page=100`. It reports every issue either
source would close; the comparison, refusal, recorded `closingReferenceCheck`, revocation and
retry rules are the GitHub ones above. A pre-v295 child runner is not asked, and its card says
**Not checked**. Unlike GitHub, a GitLab merge whose closures cannot be read on a current runner is
refused rather than created: a current runner's GitLab decision always carries its check, which is
what Full Control's ownership of it rests on (see campaign-issue-scope.md).

Protocol v330 keeps checking after approval (#4323). The forge closes issues when the merge lands,
from the description it has then, which in a merge queue or merge train is often much later than
the last check. So once a `pr_merge` decision is consumed (or Wollipog performed its enqueue), the
control plane sends `merge_closure_watch` to the child's runner about once a minute (every ten
minutes after six hours) until the pull or merge request merges or closes. `read` runs the same
inspection as `github_merge_preflight` and `gitlab_merge_closures`, from a neutral directory with the
child's own login, but answers in any state with `open`, `merged` or `closed`; `dequeue` removes an
open pull request at the approved head from the merge queue with `dequeuePullRequest` (and turns off
auto-merge), or a merge request from its merge train by cancelling its auto-merge, and writes nothing
in any other state. The decision records the result as `closureWatch`:

- An unchanged pull request is only read; nothing is refused, dequeued or reported.
- Open at the approved head with closures that differ from `intendedClosures`: the watch becomes
  `invalidated` and never returns, an approved but unconsumed decision is revoked, the pull request
  is dequeued and dequeued again whenever it is re-enqueued while it stays at that head, and the child
  is told once. The decision no longer counts as a merge that proves delivery for issue closure. A
  newer `pr_merge` for the same pull request takes over only once it is itself consumed.
- Merged: each issue it closed that `intendedClosures` does not list makes the watch
  `landed_unapproved`, and the campaign's owner gets an Owner Question on the campaign's root naming
  the pull request and quoting the text that closed each issue as a single line. Wollipog reopens
  nothing, and the decision no longer proves delivery. A merge with exactly the approved closures is
  `verified`. A report is stored as owed (`reportPending`) in the same write as the state that owes
  it, and retried every read interval until delivered, also after a restart or while the campaign's
  root has ended; a retry finds the question it already asked. For an ended or archived root,
  a durable Campaign Reports entry in the human Inbox replaces the question (#4551). This also
  transfers a question still waiting when its root ends. The existing sanitized report material
  names the pull request and issues. Acknowledging the entry records who was told and clears
  `reportPending` atomically, without acting on the forge or restarting the root. Only humans
  with campaign access may read or acknowledge it; agent sessions cannot create or settle it.
  The receipt is unique per merge decision and report kind, persists across control-plane
  restarts, and prevents another question if the root later runs. Running roots keep today's
  Owner Question, including for older web clients. Delivery and acknowledgement emit
  `merge_closure_inbox_report_created` and `merge_closure_inbox_report_acknowledged` with the
  occurrence and campaign ids; report text is not logged.
  Inbox entries name the campaign, pull request and issues from the original receipt. All
  unacknowledged entries remain visible; acknowledged entries stay in the Inbox for seven days,
  while their durable acknowledgement record is retained.
- An unreadable forge or an offline runner never counts as unchanged: after 30 minutes the owner is
  told the merge cannot be checked, and after a day the watch ends `unverified`. Failing dequeues are
  retried up to ten times, then reported to the owner.
- A pull request closed without merging ends the watch. One moved to another head is still read,
  because the decision never covered that head, and is reported if it lands with unapproved closures.

A child runner below v330 is never sent `merge_closure_watch`; its merges keep the checks they had
before, and their decisions read `not_watched`. Merges consumed before the control plane added the
watch are marked `not_watched` once, so none of them is read or reported.

GitLab closes an issue when a merge request lands on the default branch and its title, description
or a commit message matches the instance's closing pattern, and scans the raw text, so code spans,
code blocks and HTML comments hide nothing. The description matcher reads GitLab's documented default
pattern generously, never more narrowly: close, fix, resolve and implement in every form, including
"-ing" forms and "Implements", in any letter case (GitLab requires only an initial capital), an
optional colon, then one or more references, each optionally after "issue" or "issues", joined by
commas, spaces or "and", so "Closes #1, #2 and group/project#3" closes all three. An external
tracker's key (`ABC-12`) continues the list but names no GitLab issue. `#N` is this project,
`project#N` a project in its namespace, `group/project#N` a full path, and an `http(s)` issue or work
item URL on the same instance counts; a URL on another host does not. An instance may configure a
different closing pattern, which no client can read, so GitLab's own `closes_issues` list, which also
covers the title, the commits and such a pattern, is authoritative: every issue it reports is a
closure whether or not the description matcher found it. A description match it does not report is
still reported, because a false report costs a reworded sentence. A list that fills GitLab's largest
page (100), or that names an external tracker's issue, is not checked and is refused as unreadable.

Other categories retain immediate consumption. Consumption records that the external action may
have started. A UI-evidence approval gates a later action rather than authorizing one, so campaign
child verification settles an approved evidence decision as consumed instead of requiring the child
to consume it first; a pending evidence decision, and every other approved category, still blocks
verification. A later policy change can revoke only approvals that have not been consumed; it does
not claim to roll back an action already in progress.

An injected child without the management MCP server uses the same shared handlers through
`wollipog decision request`, `wollipog decision get`, `wollipog decision consume`, and
`wollipog decision reconcile`. The exact
resource snapshot (and PR-merge action, when applicable) is passed as JSON. These commands are
self-scoped: they reject `--session`, send the injected session principal on every request, and do
not expose any resolution operation, so a child cannot target another session or approve itself.
The first three require protocol v139; reconciliation requires v153. Each fails before sending
its operation to an older control plane.

`--body-file` on request and consume reads a `follow_up_issue_publication`'s `sanitizedBody` from a
file as its exact text (#2380), so a body holding backslashes is not retyped as JSON. Before a request
is sent, the CLI refuses anything but a regular file, invalid UTF-8, a blank body, control characters,
a body over the existing 65,536-character limit, a snapshot that already has `sanitizedBody`, and any
other category. A `pr_merge` snapshot stays inline. The request and
get results of both the tool and the CLI add `storedBody` (`sha256`, `sizeBytes`), which the runner
computes from the snapshot the control plane returned, so it needs no protocol version. It only tells
the requester what was stored; authorization still uses the server's `resourceDigest`.

Protocol v150 adds a read-only reconciliation path for a PR merge that completed before its exact
armed occurrence was consumed. The child must be resumed on the same App Server thread and submit
the unchanged resource snapshot. Full provider history proves the exact successful command followed
its exact completed Wollipog admission call in the same turn, and the forge proves the approved
merged head. Only then does the control plane consume the original occurrence with
a content-safe audit receipt. Reconciliation never executes the command, and unavailable history,
duplicate commands, failed execution, forge mismatch, or mixed-version peers leave the occurrence
approved and retryable. Stale policy, ancestry, authority, or resource evidence revokes it.

Protocol v151 separates Wollipog's runner turn from the App Server's provider turn throughout
action admission. The control plane binds retries to the runner turn while the runner records the
provider turn returned by App Server; neither identifier may be substituted for the other. This
lets the ordinary `commandExecution` and Guardian auto-review paths consume the same exact typed
occurrence without a second decision. It also extends read-only reconciliation for CLI-arm paths
that do not appear as native provider MCP items: one exact durable arm marker must precede exactly
one allowed Guardian receipt for the canonical command in the same runner-history generation, and
provider history must contain exactly one successful command with those exact thread, turn, and
item coordinates. No later arm for the same command may intervene, and the provider item retains
one shared claim across live consumption and every reconciliation proof. The forge, snapshot,
policy, ancestry, and authority checks remain unchanged.
Missing, reordered, duplicated, cross-generation, replayed, or mismatched evidence fails closed.

Admission never arms against an unconfirmed provider turn (#4054). When `turn/start` answers
without a turn id, the runner confirms the turn from the first notification for its thread that
names one. If none does within 60 seconds, it interrupts the thread and ends the turn with a
visible error. It never leaves the turn running without an owner. A refused admission relays the
runner's specific cause, arms nothing and revokes nothing. The child can consume the same approval
again in this turn or the next one, so it never has to stop the session, which would revoke it.

Protocol v153 keeps that proof available across provider and session restarts. An ordered durable
runner sequence—arm, exact Guardian receipt, and one successful terminal update for the receipt's
item—can prove completion without asking the restarted App Server to reconstruct an old turn. A
legacy CLI admission that predates those runner fences may use only the exact Codex rollout for the
stored provider thread: one successful consume call for the occurrence and one later exact command
must appear uniquely in the same completed turn. The runner does not relay rollout contents, and
all existing snapshot, forge, policy, ancestry, authority, and receipt-replay checks still apply.
If `thread/read` retains the successful command but cannot represent that old CLI admission, the
rollout proof is accepted only when its thread, turn, and command item exactly match the live
successful item; a failed, duplicate, partial, fenced, or natively mismatched live item still blocks
the fallback.

Protocol v390 adds `externalMerge: true` to reconciliation (`wollipog decision reconcile
--external-merge`). Use it for a merge that a person performed outside the session. The server
reads the campaign's forge directly and requires the exact approved head in the merged state and
a forge merge time after approval. It records the observed merge without a provider receipt,
arming, or enqueueing. Standard Codex command reconciliation still requires provider proof.
An armed merge superseded by an unarmed same-head request can be reconciled with its original
proof; the transaction also settles the outstanding unarmed replacement. A later armed occurrence
retains precedence. When a Claude Code child stops before a merge lands, the server revokes the
grant and can retry its read for up to 24 hours, independently of the child's lifecycle.

The native Google Antigravity profile can also arm the exact approved merge on a compatible
runner (Refs #4974). For a GitHub pull request, the child can use
`execute_workflow_decision` once the enqueue is armed. This uses the runner's pinned merge command
and avoids a separate provider command permission request. If the decision remains armed, reconcile
after the forge reports `MERGED` at the approved head. The proof comes from the forge. Stop or
restart revokes the grant before the server checks the forge. The same read-only retry window
applies whether an Orchestrator or a human approved the original merge.

Protocol v166 lets the resolver tell the child why. `resolve_descendant_workflow_decision` accepts
an optional `childMessage` of at most 2,000 characters, separate from the audit-only `rationale`.
The rationale is still never retained. The message is: its audience is the child, so it is stored
on the resolved occurrence, returned in the child's own `get_workflow_decision` view, and delivered
to the child as an ordinary prompt that wakes an idle child or queues behind a turn still in
progress. The governance audit records only the message's digest. The runner's tool refuses a
message when the connected control plane predates v166, because an older control plane would drop
the field and resolve the decision anyway. The message is part of the resume the resolution owes, so
a child whose runner was offline at resolution receives it once the runner returns (#1759); a child
whose resume a guardrail card refused still finds it on the decision record.

Every approval or denial resumes the child, whether or not it carries a message. A typed decision
does not suspend the provider turn, so a child that ended its turn behind the card has nothing else
to wake it. Resolution therefore delivers a short system-authored prompt naming the occurrence,
category, resource, outcome, and any selected option (followed by the message, when there is one)
through the same ordinary prompt path. A child still polling inside its turn receives that prompt
after the turn ends; the prompt tells it the decision record is authoritative and to continue if it
has already acted. Revocation and supersession do not send a prompt.

### Held Children

A child can be unable to start its next turn while nothing is asking a question. The case that
motivated this (#1650) is worktree recovery: the runner re-proves the selected worktree before
every turn, and a child that switched its worktree to another branch is parked `input_required`
with no pending request. Before, its decision resume was dropped and nothing told its parent.

With protocol v429, **Worktree Branch Changed** names both branches. **Switch Back** restores
the recorded branch in the same clean checkout. To keep working on the current branch, give it
its own worktree. The runner restores the original checkout, checks out the current branch at
its existing local tip in a new managed worktree and selects it. This links the branch for pull
request review. Neither action stashes changes or moves a branch tip. If Git refuses the switch,
resolve the reason in the notice first. **Create New** and **Use Existing** are still available.
An absent checkout keeps the **Worktree Missing** notice.

- **The resume is kept.** On a runner at protocol v161 or later, the resolution prompt travels the
  durable prompt lane and its progress is recorded on the decision. The resume is owed from the
  moment the decision resolves: the write that records the outcome also records the resume as held
  (#1759), so a control-plane stop between resolving the decision and staging its prompt cannot
  lose it. The next boundary finds the resume held, settles the card the stop left on the child, and
  delivers it. If the control plane already knows the child is in recovery, or the child's runner
  is offline, the resume stays held unsent. If the runner reports it not sent with
  `WORKTREE_RECOVERY_REQUIRED`, it is held the same way, and the not-sent row is retired so a
  manual Retry cannot deliver it a second time. The first boundary that can deliver it — a runtime
  update, the runner's registration sweep or hydration on reconnect, or the prompt-maintenance
  sweep — delivers it once, as a fresh durable command with the same text. Staging that command and
  recording it on the decision happen in one transaction, conditional on the resume still being
  held. Holding a resume and retiring its not-sent row are also one transaction, and the sweep
  applies any receipt a restart left unapplied, so a restart can neither lose an owed resume nor
  send it twice. A resume held for a child that stops, or for a decision later revoked or
  superseded, is abandoned. Revocation or supersession also withdraws a resume still waiting in the
  outbox. One already handed to the runner cannot be recalled, but its text defers to the decision
  record, which now says revoked. Settling the card leaves a recovering child's status as the
  runner reported it, instead of marking it running or idle. A runner disconnect provisionally
  stops every session it hosted, and reconnect hydration restores them; a child that reads
  `stopped` while its decision is still pending was stopped that way, so resolving the decision is
  accepted and its resume waits, still owed, for hydration to restore the child. The registration
  sweep that precedes hydration leaves it alone. An archived child is ended regardless: the
  runner's return stops it rather than restoring it, so archiving a stopped child revokes its
  unconsumed decisions and abandons the resume it was owed at once, and resolving its decision is
  refused, as before. An offline runner is not shown as a hold, since the
  runner's own status already says so. Every authoritative end of a child — a runner-reported
  terminal status, a session the runner no longer holds at reconnect (whatever status the control
  plane had stored for it), an explicit Stop or restart, a guardrail Stop — revokes its unconsumed
  decisions and abandons every resume it still owed, so an ended child is never resumed. A restart
  is the one end the child continues past, so the control plane then queues one durable notice for
  it, `[Wollipog Session Restart]`, naming each occurrence the restart revoked and whether it was
  approved or still pending; the child requests again what it still needs (#1779). A guardrail that
  refuses the notice, such as a daily budget or worktree recovery, is not bypassed for it: the
  session's timeline records the revoked occurrences at once, and the notice stays owed. The first
  boundary that finds nothing refusing it — a runner snapshot after recovery, Continue on the budget
  card, or the prompt retry sweep — sends it once, while the session is between turns, naming every
  occurrence still owed; a later restart adds to it rather than replacing it. The child's worktree
  needing recovery after the notice was queued holds it again the same way. Every other authoritative
  end abandons an owed notice, so an ended child is never sent one (#1861). A resume refused behind a cost-budget or policy-hook card is
  recorded `failed` and not retried: the outcome, and any message, stay on the decision record for
  the child to read once the human resolves the card. Older runners keep the ordinary prompt path.
  A resume held before its runner downgraded is settled on that path rather than held on a recovery
  record the older runner never clears.
- **The parent sees the hold.** A session's `holds` list what keeps its next turn from starting,
  with a stable `holdId`, a reason, the `recoveryAction` that clears it, and any `heldResumes`.
  MCP `get_session` returns them together with `worktreeRecovery`. `list_descendant_requests` lists
  held descendants as `blockedChildren`, beside `requests` and never as a request, since there is
  nothing to answer. This is not gated on Parent Control. The campaign projection counts a held
  child as `blocked` rather than `active` and names it, with its holds, in `heldChildren`.
- **A human sees it too.** The campaign parent's session detail lists `heldChildren` under
  **Held Children** (#1760): each child's title and link, and for each hold its kind, reason,
  recovery action, and held decision resumes. The list reads the same projection as the `Blocked`
  count, so an entry leaves when its hold clears. It sits apart from the request inbox and offers no
  answer or approve control. Hold kinds render from their own fields, so a new kind needs no UI change.
- **The parent is woken.** Each new hold records one `child_blocked` campaign event, keyed by the
  hold's id, so an idle Orchestrator gets a continuation turn. The continuation tells it to clear
  each blocked child with the recovery action its hold names.
- **Refusals name the recovery step.** Prompting a held session, retrying its not-sent message, and
  attaching or selecting a worktree now on another branch all return a 409. The message says to
  restore the expected branch in the named worktree and select that worktree again with
  `select_worktree`, or to select or create another worktree. The same text reaches people in
  Campaign Status, so it names the branch and path, not a shell command to run inside the
  agent-managed worktree.

The mechanism is not specific to worktrees. A hold is one `SessionHoldView` kind, derived in one
place (`sessionHolds` in the protocol package, fed by the control plane's session row). The
session view, the descendant view, the campaign projection, and the `child_blocked` wake event all
read that shape. A runner-side hold adds a kind and its derivation, and every surface picks it up.

#### Queue Holds

The second case (#1651) is a prompt the runner has accepted but cannot start. The runner defers a
worktree or provider-account handoff while the provider's detached background work is unfinished,
because retiring the provider would end that work, and every ordinary queued prompt waits behind
the deferred handoff. A background job that never reaches a terminal status — a `Monitor` whose
condition never fires, say — therefore held every queued prompt, including a decision resume, for
as long as the provider lived. Nothing said so: the control plane had written `running` when it
admitted the resume, the runner emitted no event, and `prompt_session` reported the next message as
queued behind a turn that had never started.

- **The runner reports the hold.** On protocol v187, when a queued prompt waits behind a handoff
  that only unfinished background work is holding back, the runner sets the session to `queued`
  and reports a `queueHold` in its snapshot: the kind (`worktree_rebind` or
  `provider_account_switch`), the handoff target, how many prompts wait, how many listed jobs have
  no terminal status, and the oldest of them. Every other reason a handoff waits — a guardrail card,
  an interrupt, an unanswered question — already shows on the session and is not a hold. The hold
  is cleared explicitly, with `queueHold: null`, when the work ends, the prompt runs, or the queue
  empties, and a reconnect re-sends the current truth, so a stale hold cannot survive a restart.
- **The control plane derives the hold.** `sessionHolds` turns the snapshot field into a hold with
  the same `holdId`, `reason`, and `recoveryAction` shape as worktree recovery, and lists the
  decision resumes the runner has accepted but not started under `heldResumes`. It reaches MCP
  `get_session` (with `queueHold` beside `worktreeRecovery`), `list_descendant_requests`'s
  `blockedChildren`, the campaign projection, and one `child_blocked` wake event per incident.
- **Status follows the runner.** A decision resume delivered through the durable lane to a child
  that had settled idle is admitted as `queued`, and the runner's started receipt (or its own
  running status) is what makes the child `running`. A refused resume returns the child to `idle`
  unless the runner itself queued it. `prompt_session` names a hold when one exists, and when the
  session reads `running` but its runner reports no active turn it says the message waits for a
  turn that has not started, not behind one already running.
- **The wait is bounded (#1778).** When the provider can end its background work — Claude Code,
  by retiring the process that owns it — the runner bounds the hold. The hold carries `endsAt`,
  one bound after it began (`WOLLIPOG_CLAUDE_HANDOFF_WAIT_MAX_MS`, default one hour; see
  [DRIVERS.md](DRIVERS.md)). If the work is still unfinished then, and no turn is running, the
  runner ends it: each job is recorded as `killed` with who ended it and why, and the timeline gets
  a notice naming the jobs and the handoff that waited. The ended jobs are not handed to orphan
  recovery, whose one recovery turn could relaunch them. A finished sibling from the same turn is
  then unblocked, and its result is delivered once through its managed continuation, which names
  the killed job. The handoff follows, and then every queued prompt, decision resumes included, in
  its original order. Nothing is discarded. A job that ends on its own first is left alone, and
  the bound is counted from when the hold began — a prompt waiting between turns behind a handoff
  that background work holds back — so work nobody waits on is never ended by it, and a job
  launched late in a long turn gets the whole bound. A turn in between (one the provider starts on its own, or a continuation) interrupts the
  hold but not the wait: the hold keeps its identity and deadline, and the work is ended as soon as
  that turn settles if the deadline has passed. Orphaned work is not bounded: its one recovery turn
  already crosses the barrier.
- **It can be released now (#3752).** On protocol v247, a hold whose live provider can end its
  background work carries `canRelease`, whether or not the bound is enabled. MCP
  `release_queue_hold` with the session and the hold's `holdId` (CLI
  `wollipog session release-hold <session-id> <hold-id>`), `POST /api/sessions/:id/queue-hold/release`
  with `{ "holdId": "..." }`, or **Proceed Now** beside the queued messages runs the deadline's path
  at once: every unfinished job ends and is recorded as `killed` with `endedBy` naming the requester
  and the reason `stop_request`, the timeline notice names the jobs and who released the hold after
  how long, a finished sibling's result is still delivered, and the handoff and the queued prompts
  then run in their original order. The conversation keeps running. The answer lists the ended
  `jobIds`. Releasing takes exactly the authority of stopping one job (#1780): the session owner or
  its controlling Orchestrator (the direct parent), never the session itself, and the reader's
  `canStopJobs` verdict covers both. The `holdId` must be the hold the requester read, so a request
  that raced a cleared or replaced hold ends nothing. The request is refused with 409 when the hold
  changed (`hold_changed`), no hold remains (`no_hold`), a turn started meanwhile (`turn_active`),
  the work is already being ended (`in_progress`), no live provider process owns it
  (`no_live_process`; only orphan recovery or a restart clears that hold), the provider reported
  nothing to end (`nothing_to_end`), the harness cannot end its work (`unsupported`), or the runner
  is offline or older than v247; with 504 when the runner does not answer in time.
- **It names work Background Work does not list (#3752).** On protocol v250, a pending id with no
  unfinished job record is listed in the hold's `unlistedJobs` (at most 20, sorted; the count still
  covers all of them): `provisional` for a launch the provider has not confirmed as a task yet
  (`tool:<tool-use-id>`), `unregistered` for a task id the runner tracks without a job record. The
  hold's reason says how many of its jobs Background Work does not list, and Background Work shows a
  **Handoff Waiting on Unlisted Work** notice naming each one and, for a reader who may take it,
  Proceed Now. A pending id whose job this conversation already recorded as ended no longer counts:
  it cannot be running, so it holds no handoff and no queued prompt.
- **The way out is stated.** A releasable hold's recovery action, for a reader who may stop jobs,
  names `release_queue_hold` with its hold id and **Proceed Now** first, then stopping a single job
  where the runner can. For a bounded hold, or one whose runner can stop a single job, the
  recovery action says to wait or stop that job and advises against a restart. Otherwise — an older
  runner, a disabled bound, or a provider that cannot end its work — it says to wait for the job,
  or, if it never ends, to restart the session, and what that costs. What a restart costs depends
  on the runner, and the hold says which applies (`restartKeepsQueue`, v191):
  - **A v191 runner keeps the queued work (#1779).** Every prompt still in the queue, decision
    resumes included, runs after the restart in its original order and can still be removed
    before it starts. Restart ends the old provider process with every job it ran, so the runner
    carries the job records instead of dropping them: an unfinished job, and a pending or orphaned
    task id with no record, is recorded as
    `killed` by the restart, and its result is unrecoverable. A finished job whose result still
    waited for its continuation joins one managed continuation after the restart. Current runners
    resume established Claude Code, Codex App Server and Pi conversations; the session-scoped
    `agentCapabilities.restartResumesConversation` capability (v263) advertises that guarantee.
    A session without an established provider id starts fresh. Older runners omit the capability,
    so clients keep Retry Turn disabled for terminal sessions rather than assuming continuity.
    The continuation names each job, its status, and a finished job's provider output file, under
    the ordinary at-most-once fences and governance holds. A continuation already submitted to the
    old conversation is never repeated; it is recorded as missing its result, as is an owed result
    when the restart moves the session to another provider. Prompts the overtaken launch of a
    rebind or account switch had queued are kept the same way. The timeline gets a notice naming
    the ended and reported jobs by type and id, never a provider path. Approved
    decisions the session has not consumed are still revoked, and the restarted child is told which.
  - **An older runner discards it.** It builds fresh session metadata, so the provider's background
    jobs end with it and no undelivered result is recovered; it discards the prompts still in its
    queue (they must be sent again); and approved decisions the session has not yet consumed are
    revoked and must be requested again.
- **The job is reported, too.** A listed job with no terminal status for more than an hour carries
  `stalledSince` in the session's job inventory. That is a control-plane fact for campaign safety,
  not proof it ended and not a badge: past it the job no longer counts as a campaign child's wait.
  The Background Work panel reads the job **Running** at any age while the connected runner lists
  it and the session's background work is current, **Unverified** once that evidence is gone, and
  **Lost** when a runner restart orphaned it (see Tracked Waits and Their Liveness Contracts). A
  finished job whose result cannot be returned because a sibling from the same turn is unfinished waits passively (the session reads **Waiting on External
  Job**) while its parent turn runs and until an hour has passed since it finished
  (`BACKGROUND_HANDOFF_WAIT_MAX_MS`, the runner's default handoff bound; #3073). After both, it is a
  `continuation_blocked` delivery, shown as **Result Blocked**. A dashboard's **Acknowledge** clears
  attention for the exact currently reported result snapshots without ending jobs, discarding
  results, granting retry authority or releasing execution barriers (#3408). The acknowledgement
  persists in the control plane and is independent of runner snapshots; a new held result gets a
  different snapshot identity and raises fresh attention. Background Work keeps acknowledged
  entries inspectable. Recovery remains separate (ask the
  session to stop the unfinished job; a stop or a restart ends every job, a stop discards the result,
  and a v191 restart reports it after the relaunch), rather than **Result Pending** with "No
  action is needed".
  Older runners leave all of this absent, and a queued prompt behind such a barrier stays invisible
  to them as before.
- **Who ended a job is shown (#1849).** A job Wollipog ended carries `endedBy` in the session's job
  inventory (v192): the actor (`runner`, a `user` named by role only, or the controlling
  `orchestrator` session), the reason (`stop_request`, `handoff_wait_bound`, `session_restart`),
  and when. The Background Work panel shows it as **Ended By** and **Reason** on the killed row. A
  stop the provider carries out after the request was answered `unconfirmed` is still recorded as
  that actor's stop, with a timeline notice saying it was confirmed late; a stop in flight for
  another job at that moment does not take it over. A job that ended on its own carries no
  `endedBy`, and a v191 or older runner sends none, so its killed row names no actor.
- **The advice is written for its reader (#1857, #1863).** The server's copy of a hold's recovery
  action names every way out. An agent credential reads a copy that names only the tools its
  routes admit: `stop_background_job` and `release_queue_hold` only for the controlling
  Orchestrator (the direct parent),
  restarting only for an ancestor (a session cannot restart itself), and `select_worktree` and
  `create_worktree` only for a credential that may manage that session's worktrees (a worker its
  own session; an Orchestrator its descendants, and itself unless Strict Project Isolation is on).
  Otherwise the advice says to wait, or to ask the session owner or its controlling Orchestrator,
  and a worktree hold still names the branch and path to restore. This applies to `get_session`,
  `list_sessions`, `list_descendant_requests`'s `blockedChildren`, the campaign projection's
  `heldChildren` (which spans every campaign descendant, so a grandchild's jobs are not offered to
  the Orchestrator), and `prompt_session`'s delivery report and worktree-recovery refusal. The
  controlling Orchestrator reading its direct child reads the server's copy unchanged. A person
  reads the server's copy too; the dashboard rewrites queue-hold advice for them from their command
  permissions.

The control plane owns this lifecycle. A generic question answer or provider permission response
cannot satisfy a typed workflow decision. Authentication, identity, governance-policy changes,
secret access, and persistent permission grants are not typed categories and remain human-only.
The merge snapshot binds the repository, pull request, exact head SHA, cross-model review result,
and passing required checks from that same head. Branch deletion binds the merged branch and merge
commit and requires an explicit empty dependent-pull-request check. Follow-up publication binds the
sanitized repository, title, body, and labels. UI approval binds immutable evidence identifiers,
optional HTTPS URIs, artifact identities, and SHA-256 digests, and resolution records which evidence
was actually inspected.

### Orchestrator Review of UI Evidence

**UI Evidence Approval** is the one category whose saved owner is not automatically effective.
Assigning it to the Orchestrator is the human's opt-in to both decision ownership and the narrowly
scoped evidence access needed to exercise it; there is no separate access toggle. The Orchestrator
owns a decision only when all of the following hold, and otherwise the decision is created
human-owned with a `humanFallback` code and reason shown on the request card:

- the Orchestrator's runner speaks protocol v179 (`orchestratorImageToolResults`), which includes
  the v167 evidence reader;
- its harness is one whose MCP image path has been audited (Claude Code, Codex App Server), and its
  installation attests `imageToolResults`: the MCP client hands a tool's image content to the model.
  Unknown is treated as unsupported (`harness_unsupported`). Prompt-image support (`supportsImages`)
  is a different path and decides nothing here. The runner attests it only from live discovery — a
  Claude Code release at or after the one `pnpm probe:claude-mcp-image` verified, or a Codex App
  Server whose app-server contract is supported — never from agent configuration, and never for a
  configured wrapper or custom argv that matches a discovered installation only by name;
- its exact model is in the installation's catalog, and does not list input types that exclude
  `image` (`model_unsupported`). A model that lists none, as every Claude Code model does, is covered
  by the installation's attestation; a selected model missing from the catalog never inherits it;
- every evidence item names an `artifactId` of a `screenshot` Session artifact owned by the requesting
  child, declares an allowed image `mediaType`, and matches that artifact's type, size, and SHA-256.

Video (`media_video_unsupported`), an image type the Orchestrator's client does not accept, such as
GIF for Codex App Server (`media_unsupported`), and evidence that lives only behind a URI
(`provider_untrusted`) normally go to the human. The control plane never fetches a child-supplied
URL; the URI is display material for the human reviewer only. A screenshot Session artifact can be
submitted without a URI when it names its `artifactId`, raster `mediaType`, and SHA-256. A first-class
MP4 or WebM Session artifact can also be submitted without a URI, but video remains human-owned by
default: an artifact and a matching digest alone cannot create a review receipt.
Protocol v189 has a candidate short, silent WebM/VP9 path that derives every presentation frame from
the verified original Session artifact and requires an ordered, acknowledged image receipt for each.
It is **off** unless a control-plane operator sets
`CONTROL_PLANE_VIDEO_FRAME_REVIEW_VALIDATION_SESSION_ID` to one exact controlling Session ID
before startup. The operator must create that dedicated Session before selecting it. Any malformed
value fails startup; the exact Session remains subject to the existing
human-set UI Evidence Approval policy and runner/model/client checks. Other Sessions stay human-owned.
The operator must not set this for ordinary campaigns until the real App Server frame handoff and
model-cost ceiling have been validated. Removing or changing the value on restart revokes pending
delegated video decisions for the old Session. This is a dogfood validation scope, not a general
video capability claim. An item that names an `artifactId` must declare a media type the human review
card can show (a raster image, MP4, or WebM); any other or missing media type is refused when the
decision is requested, with or without a URI. URI-only evidence still requires a safe HTTPS link.
Campaign-level
unavailability is reported as `uiEvidenceReview.reasonCode` and `reason` on the campaign projection.
A human fallback is scoped to that one decision: other children and other assigned categories are
unaffected.

#### What the Human Reviewer Sees

The human review card shows an artifact-backed raster image in place rather than linking out, so the
human and an assigned Orchestrator review the same bytes. The card fetches the artifact through the
authenticated export route with the reviewer's own session access, recomputes its SHA-256 in the
browser, and compares it with the digest in the decision snapshot before displaying anything. A
mismatch, a missing artifact, and an artifact the reviewer may not access each show their own state,
display no image, and cannot be marked reviewed, so approval stays blocked while rejection stays
possible; a reviewed mark saved on an earlier visit does not survive the artifact turning out wrong.
Images load as they approach the viewport, a few at a time, and are held only as short-lived object
URLs that are released when the card closes. Each shown item says who checked it: "Checked by this
browser against the request's digest." Nothing else on the card claims a check.

The `uri` is the reviewer's route only for an item with no artifact, and that link is labelled as
external. An artifact-backed item never falls back to its `uri`, even when it has one: the reviewer
approves the checked artifact or nothing. The control plane refuses a new request naming an artifact
the card cannot show. A decision stored before that check can still name one, and the card shows it
as blocked with its media type and no link, so it cannot be marked reviewed; Deny still works, and
the control plane refuses a human approval of such a decision. One already approved before the check
can still be consumed with its unchanged snapshot.

**A link that cannot be opened is unavailable evidence, not a working link (#1329).** An item with no
artifact is judged by its link's host, its query string and the clock; nothing is ever fetched. It is
unavailable when:

- its host is a private storage API and its query holds none of the parameters that authorize a
  request there. Hosts are matched exactly: the Amazon S3 REST endpoints (virtual-hosted or path
  style; regional, dual-stack, FIPS, acceleration, access points of every kind, directory buckets
  and VPC endpoints; the commercial, China and GovCloud partitions), `storage.googleapis.com`, Azure `*.blob.core.*`, and the Cloudflare R2 S3
  API; or
- on any host, it carries a signature whose own readable expiry has passed.

Every other link is presented as before, including one whose signature is partial, malformed or of an
unknown kind, S3 website endpoints, `r2.dev` and custom domains.

A new request with such an item is refused, naming the item, the field and the reason, never the link:
attach the capture as a Session artifact, or use a signed link that has not expired. Repeating a
request that is already stored still returns its decision. A new link that carries a signature or
access token must also be percent-encoded: with raw whitespace, a control character, a double quote, an
angle bracket, a backtick, a backslash, or a single quote that would end the link in text, it is refused
the same way, because records could not find all of it to leave its query out. An ordinary link is not,
and stored decisions stay as they are. The control plane judges every link again,
by its own clock, when an approval arrives: it refuses the approval and leaves the decision pending.
Deny always works. The review card marks the item Unavailable with its reason, offers no link and no
Reviewed mark, and changes on its own when a link expires while it is open.

**A public object in one of these storage services reads the same as a private one**, because the two
cannot be told apart without a request. So a pending decision whose only copy of a capture is an
unsigned link to a public storage object can no longer be approved: deny it, and ask for the capture
as a Session artifact or behind a signed link. A decision that was already approved is still consumed
with its unchanged snapshot, and no stored snapshot or digest changes.

The control plane tells the web client that it judges links (`evidenceLinkValidation` among the
capabilities it sends on every connection). The review card judges them only then. Beside an older
control plane, which takes such an item as reviewed, the card offers every link as it did before,
also in a tab that stayed open while the control plane was rolled back.

A denial records which items were unavailable when it was made (`evidenceUnavailable`: evidence ids
with `no_authorization` or `expired`) on the decision and in audit, whoever denied it. The requester's
outcome message and Decision History state it as a fact at that time, never as the reason for the
denial. The list is empty when every item could be opened, and absent on a decision that was denied
before this was recorded or by an older control plane. An older web client shows its card as before
and gets the refusal as its error message.

**Signed links stay out of records.** A signed link's query is a credential. The runner removes it from
the recorded text of tool calls and their results, including imported transcripts, and leaves the rest
of the link with `?[redacted]`. In output that is still arriving, an unfinished link's query is held
back until the link ends or proves to be signed. A link counts as signed when a parameter of its query,
or of a link inside one of its values, holds a signature; an encoded value that only mentions one is
ordinary text. A signature is found in every spelling the server takes for a new evidence link
(`https:host/…`), also when JSON wrote its slashes, host or query in `\u` escapes; the letters of
`https:` themselves have to be there. In other text, a link ends at raw whitespace, so one wrapped
across lines is cut at the break, at a quote, and in its query at a raw backslash; a signature after
that is not found. A single quote with `&` or `;` right after it can belong to a link, so a command that
goes on there without a space (`'https://…?sig=…'&&echo done`) is recorded without the text from the quote
to the next space. Only the recorded copy is affected, not the command that runs or its approval.

An ACP agent can read terminal output that holds only a part of a signed link, because the output limit
cut it off or the command's other output stream printed in the middle of it, and copy that part into a
tool call. Nothing in the part shows what it is, so the runner does not look for it. Once a read handed
out such a part, the text and titles of tool calls are recorded without any run of 16 or more characters
that are not whitespace ("…"), until that ACP session ends. A link that is still being printed counts as
signed until it is decided, and for good if its terminal is released first; so does one whose query, or
whose host before it is complete, is longer than 16,384 characters. The limits: a part shorter than 16
characters is kept; long paths, hashes and plain links are left out too for the rest of that session;
and a session loaded again later starts
without the rule, although the agent may still remember the part. Recorded terminal output, diffs and
approval requests are not affected, nor is what the agent receives.

A query that terminal output held back is recorded when it is known. If the command ended there, the
link was ordinary, unless it shows that a signature was coming. If the terminal was released or the session
stopped first, "…" stands for the query. New terminal output is left out of the record only when the tool
call's stored text already has it exactly as it would be recorded. So output around a link that was
unfinished at a read, or that is signed, can be recorded twice: in the tool call and as output.

A link that an agent shortened itself before reporting it can't be recognized, and one that a tool call
in progress cut off before anything showed a signature was coming keeps the parameters it has so far. What
is sent to a tool, provider or forge is unchanged, and so are approval requests, the commands and
receipts approvals are proven by, agent messages, file diffs and worktree setup output. Agents that read
another session's UI evidence decision get such links the same way, marked `uriRedacted: true`, with the
stored `resourceDigest`; the requester still reads its own exact snapshot, and people still get the link.
History that is already stored is not rewritten, and an older runner records tool text as it did.

**Reviewing artifact evidence requires HTTPS or localhost.** Browsers provide SubtleCrypto, which
the digest check needs, only in a secure context: an HTTPS page, or `localhost` on the machine that
runs Wollipog. On any other page, such as `http://<LAN or Tailscale IP>:4317` opened from a phone,
the card does not fetch artifact evidence, shows no image, and cannot mark it reviewed, so Approve
stays unavailable while Deny still works. A notice on the card names the page's origin and the way
out: reopen Wollipog over HTTPS, for example with `tailscale serve` (see
[Headless Deployment](headless-deployment.md#exposure-tailscale-or-https)), or on localhost.

This is deliberate. Over plain HTTP an on-path attacker can change the artifact bytes, the digest in
the decision snapshot, and any server-reported result together, and the session's own credentials
cross the same connection, so no browser-side or server-side check could restore what the missing
transport integrity takes away. A pure-JavaScript SHA-256 fallback was considered and not adopted:
it would still catch a swapped stored artifact, but it would make plain-HTTP review a supported flow
on a connection Wollipog already treats as unprotected.

An artifact-only human approval also carries the exact decision digest from the updated review
card. A tab kept open from an older web build lacks that field and is refused with a reload prompt
instead of approving evidence it may not have shown.

#### Attaching Evidence From a File

A child makes an item reviewable by attaching the capture to its own session with
`attach_session_artifact` (`path`, optional `name`), or from a shell with
`wollipog artifact attach --file <path>`. Protocol v169. The file is read on the runner host and
uploaded directly, so its bytes never enter the model's context.

Use the returned `artifactId`, `mediaType`, and `sha256` in a `ui_evidence_approval` item's
snapshot. For a raster screenshot artifact, the item does not need a `uri` or an evidence-bucket
upload. Older runners whose tool schema still requires `uri` continue to use the existing linked
form, and an older control plane rejects the new shape rather than accepting an unverifiable item.

The tool takes an absolute path because the management server's working directory is the provider's
launch directory, not the agent's; the CLI resolves a relative `--file` against its own. It accepts a
regular file of at most 8 MiB whose **content** is PNG, JPEG, GIF, or WebP — the media type is sniffed
from the bytes, never taken from the name — and refuses a missing, unreadable, empty, oversized, or
non-regular file without creating anything. It answers with `artifactId`, `mediaType`, `sizeBytes`,
and `sha256` only, after checking that the control plane's digest of the stored bytes equals the
file's. Those are exactly the values to cite in the evidence item.

The upload goes to `POST /api/sessions/:id/artifacts/screenshots`, where the session is the route
parameter and the kind and encoding are fixed, so a body cannot redirect or retype it, and the
response never echoes the bytes. A session credential may attach only to its own session: not to a
descendant, an ancestor, or any other session it can see, because an artifact's session is what
proves who produced it. The route is outside the Orchestrator allowlist, since an Orchestrator
reviews evidence rather than producing it. Because attaching is cheap, what agents attach to one
session is bounded at 256 screenshots and 512 MiB, refused with `409` before anything is stored;
prompt images and a human's own uploads are neither counted nor limited.

Attaching is idempotent. The same bytes, name, and type attached again to the same session by the
same author return the existing artifact with `200` instead of creating another, and are answered
even when the session is at its bound. An upload of several megabytes can time out after the control
plane has committed it; the tool then reports that the outcome is unknown and that attaching the same
file again is safe. Uploads get a three-minute deadline rather than the ordinary RPC one. The reader
takes one byte more than the size it checked, so a file that grows after the check cannot make it
allocate without bound, and a file whose size changes either way during the read is refused. Against a pre-v169 control plane the tool refuses with the
version to upgrade to instead of falling back to a base64 argument.

For a later audit, see [Historical UI Evidence](historical-evidence.md). That read requires
separate access and cannot satisfy the live approval gate below.

The Orchestrator inspects evidence with `review_descendant_ui_evidence` (`sessionId`,
`occurrenceId`, `evidenceId`). Delivery re-runs every gate that guards resolution — root campaign
controller, ancestry, audience, pending status, policy revision, and current authority — then reads
the artifact bytes, recomputes their SHA-256 against the digest in the decision snapshot, and revokes
the decision on mismatch instead of showing anything. The runner recomputes the digest again, then
acknowledges the exact receipt id and digest; only then does it return the image as MCP image
content. An unacknowledged receipt supports no approval, and a failed acknowledgement withholds the
image, so a dropped response or refused bytes can never stand in for a review. The text block carries only the receipt, so the CLI path,
transcripts of tool text, campaign projections, and audit never hold evidence bytes or signed query
parameters.

Each delivery records a server-side review receipt bound to the reviewer, child, occurrence, policy
revision, evidence identifier, artifact, and digest. `resolve_descendant_workflow_decision` approves a
UI-evidence decision only when an acknowledged, unexpired (one hour), unrevoked receipt exists for every
item; repeating `evidenceReviewed` identifiers is not sufficient. Denial needs no receipts and must omit
`evidenceReviewed`, which accompanies only an approval. Receipts
are spent by resolution and revoked with the decision. A policy-revision or ownership change or
explicit revocation invalidates them; byte-identical images can retain delivery proof after
supersession as described below. The resolution audit lists evidence identifier and
digest pairs and the receipt ids spent; each delivery is a `review`-stage audit entry.

With runner protocol 356 or later, an acknowledged image delivery can also support a new occurrence
without delivering the image again (#4405). The server matches the controlling Orchestrator,
reviewer Session, child Session, artifact id, SHA-256 and policy revision, and rehashes the stored
artifact bytes. Its original one-hour expiry still applies. Resolution spends the old occurrence's
receipt without erasing this delivery proof; supersession alone also preserves the proof, while
explicit revocation, denial, missing acknowledgement or any mismatch requires fresh review.
Only missing images appear in the approval refusal for a mixed set. The resolution audit lists
`reusedReviewReceipts`, including each original receipt id, occurrence, reviewer and review time.
No receipt is copied or given a fresh expiry. Video frames never use this path; older runners
retain per-occurrence behavior.

Delegated image review may reuse its original approving verdict only with that same reviewer
Session's matching receipts and current audience checks. The current preparation must also have
the same claims-and-criteria brief hash; the server binds that preparation to the new occurrence
and resource digest, so forwarding an old reference cannot bypass a changed brief. Preparing an identical set returns the
original review reference rather than launching another reviewer. A different reviewer receives
fresh images; it cannot inherit deliveries to another Session. A changed set needs a fresh
delegated review because the existing reviewer is restricted to its one pinned review task.
Reusing a verdict does not consume the original occurrence's verdict while that occurrence is pending.

Video evidence is reviewed by a separate managed reviewer, never by the Orchestrator itself.
`prepare_descendant_video_evidence_review` (`sessionId`, `occurrenceId`, `evidenceId`) asks the
control plane to admit, derive and dispatch a media-only Claude Code reviewer for one video item of a
pending decision this Orchestrator owns; it returns the review id, frame and window counts, or a
specific refusal (`custom_fallback`, `mixed_peer`, `live_validation`, `reviewer_unavailable`,
`allowance`, `preparation`, `reviewer_busy_exhausted`), or `pending` with reason `host_busy` while a
busy reviewer host is retried. `get_descendant_video_evidence_provenance` (`reviewId`) returns
`pending` until the reviewer finished and its priced usage settled, then the verdict with its
observations. An accepted verdict also carries the exact `delegatedVideoEvidence` reference to pass
to `resolve_descendant_workflow_decision`; a rejection is evidence for denying. Neither tool
sends anything unless `/api/compatibility` declares the paced video review contract, and both are
listed only for Orchestrators. See `docs/video-evidence-production.md`.

#### Delegated Image Review

Protocol v276 (#4074) lets an Orchestrator review a decision's images without loading them into its
own conversation. With direct review, each image stays in the Orchestrator's context for the rest
of the campaign, and every later turn pays to read it again.
`prepare_descendant_ui_evidence_review` (`sessionId`, `occurrenceId`, `brief`) instead hands every
image of a pending decision this root Orchestrator owns to a **delegated image reviewer**. The
reviewer is a managed Session with a fresh context. The `brief`, at most 16,000 characters, holds
the child's claims and the UI acceptance criteria. It is the reviewer's only context besides the
images.

`get_descendant_ui_evidence_review` (`reviewId`) returns the review's state. Once the reviewer
finishes, it also returns a bounded verdict:

- a pass or fail for each image, with at most 10 observed defects of 500 characters each;
- a summary of at most 2,000 characters;
- an approve or deny recommendation.

The Orchestrator resolves the decision as before, with `resolve_descendant_workflow_decision`. It
lists every evidence id in `evidenceReviewed` and passes the exact `delegatedImageReview`
reference (`reviewId`, `verdictId`, `reviewerSessionId`) the read returned.

The reviewer follows the video reviewer's provenance pattern, but for images:

- **Same gates as direct review.** Preparing, each delivery, each acknowledgement and the verdict
  re-run every gate direct review runs: root campaign controller, ancestry, audience, pending
  status, policy revision and current authority. Only a decision whose evidence is all
  artifact-backed images can be delegated, and only one the Orchestrator could inspect directly
  right now. Delegation therefore never reaches evidence or a provider that direct review would
  not.
- **Audience is rechecked on every call.** As direct review does on every delivery, each reviewer
  call requires the reviewer's own credential to reach the root and the child. The reviewer's
  audience must also sit inside both of theirs. An Orchestrator whose audience reaches beyond the
  child's cannot delegate. A later scope change that breaks containment ends the review before
  any bytes or receipt are produced, and blocks approval on its verdict.
- **Created by the server.** The reviewer runs on the root's own runner, agent and model, as a
  child of the root. It gets a server-pinned review prompt and no campaign assignment. Its cost is
  bounded at $10 and two tool calls per image plus eight. Under a campaign allowance it is a budget
  member like any child, so its cost is reserved against the allowance and shows in campaign
  accounting. Like a review session, it holds no concurrency slot.
- **Separate admission for evidence review (#4245).** Only this server-created reviewer of an exact
  pending Orchestrator-owned decision bypasses implementation child harness/model/effort, placement
  and capacity rules. It stays on the root's disclosed provider/model and runner; ordinary session
  requests cannot select this exemption. At most one active image reviewer per root is admitted,
  independently of implementation slots, and at most one live review per occurrence. On a review
  read or preparation after 15 minutes, a stalled reviewer is stopped; a replacement waits for
  confirmed retirement. Idle reviewers cannot receive more work. Reviewers remain subject to all
  parent and campaign cost/tool ceilings, unpriced-stop admission and accounting, and are excluded
  from implementation child verification, occupancy and Stop and Archive completion.
- **Two tools only.** The runner launches it as a native Claude Code session with no built-in
  tools, no slash commands, no user or project settings, and only the runner's management MCP
  server. That server exposes exactly `review_evidence_image` and `submit_evidence_verdict`. The
  control plane narrows the reviewer's credential to the matching three routes under
  `/api/sessions/:id/delegated-image-review/` (`image`, `acknowledge`, `verdict`) plus
  `GET /api/compatibility`. It also refuses prompts, steering, configuration, restarts and
  children for a reviewer. Stop and archival still work.
- **Never relaunched.** A runner never relaunches a reviewer, and it refuses the marker for any
  other harness, an Orchestrator launch, a non-native context or an older control plane, before a
  credential exists.
- **Receipts recorded against the reviewer.** `review_evidence_image` uses the same digest-verified
  handoff as `review_descendant_ui_evidence`. The server reads and re-hashes the bytes, revokes
  the decision on a mismatch, and records a receipt bound to the reviewer, child, occurrence,
  policy revision, evidence identifier, artifact and digest. The reviewer's runner re-hashes the
  bytes and acknowledges the exact receipt before the image reaches the model.
- **One verdict, only after every image.** The verdict is accepted once, and only when the
  reviewer holds a current acknowledged receipt for every item. Nothing is delivered after it.
  The child that produced the evidence, and the Orchestrator itself, can never be the reviewer.
- **Approval checks everything again.** An approval on a reviewer verdict re-checks the
  following against the server's own records:
  - the review, the verdict and its digest;
  - the reviewer identity, which must be neither the child nor the root;
  - the occurrence, policy revision, resource digest and evidence digests the review was
    prepared against;
  - an approve recommendation;
  - an unexpired, unconsumed and unrevoked reviewer receipt for every item, as named by the
    verdict.

  Repeated identifiers, a plain message forwarded from the reviewer, a deny recommendation, or a
  reference with a single field changed are all refused. Approval spends the receipts and the
  verdict. The resolution audit lists the receipt ids and the reviewer's identity, verdict id,
  recommendation and verdict digest. The decision records the `delegatedImageReview` it rested on.
- **Stale evidence fails closed.** Anything that revokes or supersedes the decision ends its review
  with the reviewer's receipts: supersession, a policy or ownership change, an authority loss, or
  a digest mismatch. A resolved decision ends any other live review. Receipts expire after an hour,
  as they do under direct review, so an old verdict has to be prepared again.
- **Automatic reviewer retirement (#4187).** Once a review is `consumed` or `ended`, the control
  plane stops and archives its reviewer through the normal durable lifecycle. Maintenance and
  runner reconnects recover reviews that ended before an upgrade. A `running` review or an
  unconsumed `verdict` still blocks campaign completion. A terminal review requires no report
  verification from the Orchestrator; unconfirmed stop or archival remains visible as automatic
  cleanup and prevents verified completion. Review records, receipts, verdicts and usage stay
  available after archival. The maintenance query advances in batches of 64; existing Stop
  intents own bounded retries, and a reconnect rearms a failed retirement.
  `delegated_image_reviewer_retirement` logs identify each requested retirement by review, root and
  reviewer, with its review state and archive state. Check the Session's durable Stop state for a
  pending or failed runner confirmation; no evidence bytes or transcripts are logged.
- **One review at a time.** An occurrence has at most one live review, and preparing again returns
  it. Some reviews can no longer back an approval: the reviewer ended its turn or Session without a
  verdict, or one of its verdict's receipts expired. Such a review is retired, and preparing again
  starts a fresh reviewer.

The path adds no setting, form or confirmation. It uses the existing UI Evidence Approval
authority, and decision ownership does not change. Direct `review_descendant_ui_evidence` keeps
working, and remains the route for one image or a targeted follow-up look.

Where the path is unavailable, the Orchestrator keeps direct review and preparing refuses with the
reason:

- a runner before v276, refused with the shared capability sentence;
- a control plane before v276, where the runner tools refuse before sending anything;
- an Orchestrator not on Claude Code;
- an offline runner.

This boundary governs actions performed through Wollipog's workflow-decision tools. It cannot
intercept a separate shell, forge client, browser, or other credential that can independently
perform the action. Orchestrator instructions must therefore require `request_workflow_decision`,
the assigned authority's exact resolution, and `consume_workflow_decision` immediately before
using a supported mutation path. For PR merge, the command returned in the durable action admission
must be executed byte-for-byte. The GitHub CLI rejects enqueue if the PR head changed after review;
a generic or altered forge command deliberately falls back to its
ordinary human-only permission boundary. Audit entries correlate the typed decision occurrence and
matching permission through content-safe digests and outcomes without retaining raw rationale or
credentials or recording a second user decision.
For the exceptional case where that exact command already succeeded but the armed occurrence was
not consumed, `reconcile_workflow_decision` performs the v150/v151 proof above against the original
occurrence and snapshot. It is not a retry mechanism and must never be followed by replaying the
merge command.
A Claude Code child has no correlated command receipt: in auto or Full Access mode the enqueue runs
without a permission prompt, so nothing consumes the armed occurrence live. For such a child the
proof is the forge alone: the runner reads the pull request and reconciliation succeeds only when
it reports the approved head merged. One merged head settles one occurrence. When the child stops,
restarts, or its provider session ends with an armed merge still approved, the occurrence is revoked
at once as before, so a relaunched provider cannot reuse it; the control plane then reads the forge
and moves it to consumed if the approved head merged.

A follow-up publication in another of a campaign's repositories than the one its requester works in
(protocol v327, #4119) always takes this route and can't be consumed: the control plane sends the
action, with a `location`, to the runner of a Location of that repository, and that runner creates the
issue with its own `gh` login after checking the Location's origin names it. See
[Campaign issue scope](campaign-issue-scope.md).

A provider's own permission check can refuse an approved command: Claude Code's `auto` classifier
decides inline, so a refusal never reaches the runner's permission channel. Wollipog then performs
the one approved forge action itself (protocol v284, #4067) through `execute_workflow_decision`
(CLI `decision execute <occurrence-id> --resource-digest <sha256>`,
`POST /api/sessions/:id/workflow-decisions/:occurrenceId/execute`). The classifier is not
changed or worked around, and the agent's own commands stay subject to it. Only the requester may
execute. It may execute its approved `merged_branch_deletion` when the snapshot names the merged
`pullRequest` and `headSha`, whether or not it consumed the approval before its own command was
refused. It may also execute its approved and armed GitHub `pr_merge`. Every consumption check
applies again: live ancestry, the policy revision, current authority, and, for a merge, review
evidence, the reviewed head, and GitHub's closing references re-read before dispatch. The control
plane then sends `forge_decision_action` to the child's runner. The runner acts through the
child's own `gh` login, using only `gh api` and `gh pr merge` against the explicit repository, run
from the filesystem root. No `git` runs in the child's worktree, so no repository configuration the
agent can write (hooks, `core.sshCommand`, credential helpers, URL rewrites, a changed `origin`) is
read or executed on its behalf:

- A deletion first proves that the pull request merged the approved head from that branch in the
  same repository with the approved merge commit, and that no open pull request targets the
  branch. It then deletes the ref with GitHub's `updateRefs` mutation, with `beforeOid` set to the
  approved head and an all-zero `afterOid`, so GitHub itself refuses the deletion if the tip moved
  after the read.
- An enqueue first proves that the pull request is open at the approved head (already queued or
  already merged at that head counts as done). It then runs
  `gh pr merge <url> --squash --match-head-commit <sha>`, never `--delete-branch`.

The decision records `forgeAction` (`kind`, `attempts`, `outcome`, `refusal`). A success consumes
the approval once. A deletion uses ordinary consumption, an enqueue uses a receipt unique to its
occurrence, and an already merged head uses the forge receipt that no other occurrence can reuse.
A refusal proving the snapshot stale (`tip_moved`, `dependent_pull_request_open`,
`pull_request_mismatch`, `closure_mismatch`) revokes the approval. Any other refusal changed
nothing and leaves the approval in place, armed for a merge, so it can be retried or reconciled, up
to five attempts. An uncertain enqueue is never replayed; reconcile it once the forge reads MERGED.
An enqueue Wollipog ran left no provider receipt in any harness, so for every harness, Codex App
Server included, reconciliation and a lifecycle end settle it from the forge alone. The runner
reads the pull request (a separate `pr_merge_observe` action, from the filesystem root, which a
runner that does not know it refuses) and never enqueues.
An uncertain deletion may be executed again, because a compare-and-delete pinned to the approved
head cannot do more than the approval allowed. The consume result for a merge or deletion names
this fallback (`forgeActionFallback`).

When Claude Code reports a structured permission denial for an exact approved GitHub command or
for `execute_workflow_decision`, v393 records one notice in the child's session and one campaign
continuation per decision and attempt path. Raw provider output is excluded. The notice identifies
the occurrence and the applicable recovery. Managed execution and campaign cleanup keep their
existing approval, ancestry, and forge checks. The refusal report itself authorizes no action.

`get_campaign` reports `mergedBranches` from v284. For each GitHub pull request a campaign child
merged through a consumed `pr_merge`, or whose enqueue Wollipog performed (a success or an uncertain
attempt, even if a new request superseded or a revocation ended that occurrence while it ran),
it gives the head branch the forge last reported as
`deleted`, `retained` (its work item is handed to `human` or `external`, with the handoff's reason),
or `pending`. The projection also includes still-armed approvals and approved or consumed typed
deletions that name an exact merged head, even if the merge ran outside Wollipog. A pull request
awaiting a read or still open under an armed or consumed approval remains `pending`. A handoff can
retain the branch before the first read. Pending and retained branches keep a settled campaign in
`complete_needs_cleanup`. The forge observer keeps re-reading pending pull requests and branches,
and `get_campaign` refreshes pending ones before answering.
A merged pull request whose branch the forge does not name usably, including one read before branches
were reported, stays `pending` with no branch name. A handoff can retain it, but a deletion cannot
be pinned to it. The background pass keeps re-reading it too, so a read stored before the upgrade
settles after one read by the upgraded runner, without an on-demand read (#4145). A pull request closed without merging, a fork's branch (`crossRepository`), and
every campaign observed by a runner older than v284 are not tracked, so those campaigns complete
as before.

An occurrence that is no longer needed is retired with `withdraw_workflow_decision` (CLI
`decision withdraw`, `POST /api/sessions/:id/workflow-decisions/:occurrenceId/withdraw`, protocol
v269, #3917) and a required reason, rather than by consuming it with a stale snapshot. `:id` is
always the caller's own credential session. The requester withdraws its own pending or approved
occurrence; its controlling Orchestrator names the child in `sessionId` and may withdraw only one it
owns, under the same ancestry and current-authority checks as resolution. The write is conditional
on the occurrence still being pending or approved, unconsumed and unarmed, so it never approves,
consumes or re-arms anything. The occurrence ends `revoked` with `withdrawal` provenance naming the
withdrawing session and its reason; the governance audit records that session as the resolver and
only the reason's digest, without the `revocation` cause a server revocation carries. It no longer
blocks `verify_campaign_child`, archival or role changes. A child still waiting on a pending
occurrence is resumed with the reason; one already holding an approval is not woken. A withdrawal
the campaign's own Orchestrator did not make reaches it as `request_resolved` with outcome
`withdrawn`, the withdrawing session and the reason. Consumed occurrences, an armed `pr_merge`
(reconcile it instead), another session's occurrences, a person-owned occurrence the caller did not
request, and person-owned issue closure, follow-up admission and automation requests are
refused. Only the requesting root may withdraw its own pending campaign issue-scope request before
a person acts; other scope requests remain protected. Older control planes may refuse this exception.

Before creating a child, an Orchestrator can call `get_agent_capabilities` with an exact `runnerId`
and `agentId`. The matching CLI command is:

```sh
wollipog session capabilities --runner <runner-id> --agent <agent-id> --limit 50 --json
```

The response returns a bounded page of exact model identifiers and advertised display names,
defaults, descriptions, context windows, input modalities, and effective reasoning efforts.
`effortSource` says whether each model uses its own efforts, the harness-level fallback, or has no
configurable effort. Discovery is separately labeled available or unavailable, and known model
sources are labeled `live` or `cached`. An unavailable result identifies whether discovery was not
advertised or is negotiated only after starting an ACP session. Hidden models are excluded by default; use
`--include-hidden` to page through them or `--model <exact-model-id>` to inspect one persisted
hidden selection. Continue a truncated page with its `page.nextOffset`. The lookup is advisory:
`session create` revalidates the requested model and effort against the installation's current
capabilities immediately before launch, so capability drift fails closed.

Protocol v124 completes that contract for structured Direct WSL sessions. Discovery must resolve an
absolute, root-owned Linux Node 22+ runtime plus distro-owned compiler and bubblewrap runtimes with
the fd-bind contract. Before each provider launch, the Windows
runner rotates and registers the exact-session credential, waits for the control plane's positive
hash acknowledgement, and atomically installs a root-owned, mode-0555 helper and compiled native
launcher at fixed paths in that distro. The launcher uses `openat2` without following symlinks,
reopens and fingerprints the authoritative cwd, HOME, and every writable bind, and retains their
directory descriptors through bubblewrap exec. Session provider state and relay files live below a
root-owned runner/session hash anchor; only their exact leaves are writable. A target-local shared
HOME lease remains held until the sandbox is gone. The provider receives only a mode-0600 token and
MCP configuration in its private bwrap `/tmp`.

The helper connects to a per-launch mode-0600 Unix socket. A sibling relay outside bwrap is entered
through the same native launcher's held directory descriptor; its Node and helper files are opened
without following links and pinned through exec. It carries versioned bounded frames over that process's
standard input/output to the Windows runner, which checks the
session, token, readiness marker, and CLI command family before reusing the existing Orchestrator
tool table. The bwrap process sees only the one socket directory; it never sees `wsl.exe`, `/init`,
a TCP listener, or a general process-execution RPC. Relay exit removes the socket, provider stop
reaps both processes, restart rotates the token, and terminal/delete/startup cleanup removes
credential files. Direct WSL conversation fork/state adoption, provider-mode sessions, non-Orchestrator
sessions, WSL Native TUI, generic ACP, container, and cloud targets remain fail-closed.

## Authorization and compatibility

The general surface has a closed method-and-canonical-route allowlist. The control plane converts a valid exact-session claim into an `AgentPrincipal`, applies
the session's delegated resource scope, and records authorized mutations in the content-free
mutation audit under that session id. New API routes remain denied until explicitly added.

The CLI reads the authenticated `/api/compatibility` endpoint before a command and rejects a
control plane older than the protocol required by that command. The public `/healthz` probe keeps
only service-readiness metadata and does not expose the protocol version. During the unreleased
protocol-v100–v102 compatibility window, a 404 from the authenticated endpoint falls back to the
legacy health version; authentication failures remain fail-closed, including API-only peers that
answer 401 before routing the missing endpoint.
Runners connected to older control planes do not inject the general surface. WSL runners also
withhold the Orchestrator capability unless both peers negotiate v124 and fresh discovery proves the
complete target-local launcher contract.

See [Using Wollipog](../skills/using-wollipog/SKILL.md) for the compact agent-facing skill.

### Protocol 335 Rollback Constraint

Concurrent reviews replace the requester-wide unique index with a per-pull-request index. Before
rolling back to a control plane below protocol 335 against the same database, let all active reviews
settle (or cancel them and wait for terminal states). An older binary cannot recreate its unique
index while multiple reviews of one requester remain active. Restoring the pre-upgrade database
backup is the alternative; do not restart the hosting stack from a hosted agent session.


### Retiring an Ejected Armed Merge

When `verify_campaign_child` names an armed, unmerged `pr_merge`, use
`retire_workflow_decision` (`wollipog decision retire <occurrence> --reason <reason>`).
The requester may retire its own approval; its controlling Orchestrator may pass
`--session <child>` for an occurrence it owns. Protocol 369 is required. The server asks the
child's runner for a fresh read through its existing GitHub login. Only an open pull request
outside the queue at the approved head qualifies. Merged, closed, queued, moved or unreadable
pull requests refuse without changing the decision. GitLab retirement is not supported yet.

The public status becomes `retired`, with the observer, time, reason and exact forge evidence.
Storage uses the existing revoked terminal state plus retirement provenance so older SQL readers
also exclude it from live approvals. The original admission remains historical evidence: no
consume, execution or provider permission route can use it. A new enqueue needs a fresh approval.
If that exact head later merges, the requester can reconcile the retired occurrence using the
original snapshot; the server records the forge-proven merge without replaying any command.
Ordinary withdrawal retains its refusal of armed actions. This does not change request-time
supersession (#4192) or reconciliation of a human-run enqueue (#3492).
