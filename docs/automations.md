# Durable automations

Automations are control-plane-owned schedules and signed triggers for unattended session actions. They
persist in the same SQLite database as sessions, expose their execution history in the Automations
view, and use the existing paired-device authentication boundary for every API mutation.

## Schedule contract

- Cron expressions have exactly five fields: minute, hour, day of month, month, and day of week.
  Names and seconds fields are rejected. Lists, ascending ranges, and steps are supported; `0` and
  `7` both mean Sunday.
- The timezone must be an IANA name such as `America/Chicago`. Nonexistent spring-forward wall times
  are skipped. A repeated fall-back wall time fires once.
- `skip` records one skipped receipt and advances beyond the missed backlog. `fire_once` executes one
  action for the oldest missed occurrence and advances beyond the backlog. `catch_up` runs bounded
  batches and leaves unprocessed occurrences durable for later ticks. Extremely large backlogs are
  limited to a 10,000-occurrence enumeration window per tick. Skip/fire-once advance beyond older
  overflow; catch-up retains the next unprocessed occurrence and continues in later bounded batches.
- Each claimed occurrence has a unique `<automationId>:<scheduledFor>` key. The schedule advance,
  immutable schedule revision/spec snapshot, execution receipt, and audit event commit in one SQLite
  transaction, so duplicate scheduler ticks cannot claim the same occurrence.

Editing creates a new monotonic revision. Existing execution receipts retain the exact prior spec.
Pause clears the next fire time; re-enable calculates a fresh future fire. Delete is soft: the
schedule disappears from CRUD results while its execution and actor-attributed audit history remain.
The same enabled switch is the master pause for signed webhook and chat-ops triggers. See the
[signed trigger contract](./automation-triggers.md).

## Actions, availability, and limits

An automation can create a session or prompt an existing session. Stored actions are secret-free
and image-free and must define finite positive cost and tool-call ceilings. A prompt action never raises
an existing session ceiling; the strictest existing, per-action, or automation ceiling wins, and an
already-exhausted session fails without a prompt.

### Capability admission at save

Creating a `create_session` automation checks capability settings even if the new schedule is
disabled. Updating one checks when the resulting schedule is enabled. The control plane checks
explicit `request.config` settings against the advertised capabilities of the agent installation
on the primary target and on every configured alternate. It uses the saved installation binding
when present and the target's agent ID otherwise. Each installation must support the configured model, reasoning effort
and permission mode. The check uses model-specific efforts when available and the installation's
effort list otherwise. It also checks an explicit service tier.

A **Latest** model family must resolve on every target. Campaign automations and automations using
the `orchestrator` role, settings, or permission preset require a specific model. A **Latest**
selection with an explicit execution target requires that target to be advertised as a host on
every configured runner. These refusals also return HTTP `409`.

An advertised incompatibility rejects the save with HTTP `409`. This example uses synthetic IDs
and shows what the response includes for an unsupported effort. It omits prompts, credentials,
and workspace paths.

```json
{
  "error": "automation target \"runner-2/ws-1/agent-1\" cannot honor config: effort \"high\" is not supported by this agent installation"
}
```

For mixed-version compatibility, missing capability metadata leaves ordinary settings permissive
at this check. The `orchestrator` permission preset requires explicit advertised support when the
installation is found. Separate launch requirements still apply. An existing schedule can be
disabled with `enabled: false` after capability drift because that update skips capability
admission. Re-enabling checks the settings again.

Save-time admission uses the metadata available at the time of the edit. At dispatch the control
plane resolves the selected target again and the session launch validates against current
capabilities. If a saved setting has become unsupported, the launch can fail safely before
starting the session and Run History records the failure. A target that becomes unavailable is
handled by the configured runner policy.

### Retired workflow-run action

On versions that supported `workflow_run`, admission checked the effective worker installations
and any configured orchestrator on the primary target and every alternate. An alternate's worker
bindings overrode the request bindings for those roles, and an unbound role used its own agent ID.
The alternate's orchestrator selection took precedence when present. Saved installation pins
resolved to the installed agent IDs on each target.

Current versions reject `workflow_run` on save. Existing workflow schedules were paused and retain
their execution history. To replace one, create a scheduled Orchestrator campaign. See the
[v0.37.0 release notes](./release-notes-v0.37.0.md).

### Scheduled Orchestrator campaigns

Choose **Start a Session → Session Role → Orchestrator** to start a fresh campaign for each
occurrence. Select the parent installation, model, effort, provider account and supported provider
settings independently of the children. **Customize…** opens the same policy editor as New Session:
Child Harness, Child Model, Child Effort, concurrency, follow-ups, completion, review policy,
execution isolation and decision owners. No model or harness is special-cased.

Set **Campaign Repository** to the repository this automation may operate in. Each launch inspects
that origin again before admitting work; changing a workspace's origin does not authorize a different
repository. The selected Location is the initial boundary. Broader repository or issue scope still
uses the campaign's existing authorization gates.

Add **Recurring Child Tasks** to group several daily checks under one parent. The server records
their stable keys in the occurrence's work ledger before dispatch. The Orchestrator delegates them,
reviews their reports, deduplicates findings and takes accepted recommendations through the existing
publication, scope-admission, implementation, review and delivery gates. **Recommend Only** retains
that stopping point; **Execute Approved** permits eligible follow-up work. Full Control does not
override mandatory human decisions or repository rules. **Maximum Issues** and **Follow-Ups Without
Approval** can narrow or expand the configured limits through the human's schedule edit, within the
existing campaign schema.

The automation's finite cost and tool-call ceilings are an aggregate allowance for the parent,
children, managed reviews and follow-up implementation. Full Control overrides may narrow those
ceilings, never increase them. Account-level limits, provider permissions and governance still apply.
Native review requires the same compatible managed reviewer as an interactive campaign; an
unsupported reviewer never becomes an unaccounted subprocess.

Wait/skip overlap policies remain held through unfinished child work and cleanup, even while the
parent is idle or waiting for a human. A stopped parent does not release the slot while children
remain unfinished. Run History offers **Open Campaign** and reports human waits, stuck work and
pending cleanup. Success requires the campaign's verified completion, rather than one idle turn.

The API retains `action.kind: "create_session"`, with `request.role: "orchestrator"`, ordinary
`request.orchestrator` overrides and `request.campaign`:

```json
{
  "controlMode": "full_control",
  "repository": "example/project",
  "tasks": [
    { "key": "maintenance", "title": "Maintenance Review", "prompt": "Investigate and report actionable maintenance findings." }
  ],
  "fullControl": {
    "issues": { "maxIssues": 10 },
    "budget": { "acceptedFollowUps": 5 }
  }
}
```

`fullControl` accepts the existing launch overrides except `session`; the root's settings live in
the session request. `request.orchestrator` is an object of optional `behavior`, `delegation` and
`execution` overrides, never a boolean; omitted fields use the owner's Orchestrator defaults. Each
refused field is named in the error. Use `custom` to keep the configured individual decision owners. The Custom
aggregate allowance covers children in the inspected root Location. Agent-created schedules still
require human approval of the complete configuration through the existing automation proposal flow.
Signed triggers can fire the saved campaign but cannot replace its prompt, parameters or task scope.

To switch a saved schedule to Custom, open **Customize…** and select **Custom** under **Decisions**.
Choose the owner of each decision, apply the policy, then review the removal of Full Control overrides
when saving. Each scheduled machine must support the fixed child choices together. If a machine
cannot run the selection, return to **Behavior** and change the indicated setting or choose
**Automatic**. A refused save keeps the draft and brings the error into view.

Open **Campaign Authority** on a saved automation to check decision owners without starting a run,
even while the schedule is paused. The approval preview uses the primary target. The saved schedule
uses the machine the scheduler would choose now. In Full Control the operations list overrides
individual owners in either direction. Extra review rounds use a separate delegation and per-PR
limit. In Custom mode, UI evidence approval falls back to a human if the Orchestrator cannot inspect
images. A preview leaves the saved settings unchanged. Launch and individual requests still check
current capabilities and authority.

Scheduled authority is attributed to the schedule's sole human author while that person remains
active and authorized. Another person's edits or trigger credentials invalidate unattended campaign
launches; review and recreate that schedule to establish a new author. Capability drift, unsupported
accounting and repository changes fail visibly instead of falling back to ordinary sessions.
Older control planes reject the added fields; supported runner campaign/accounting capabilities are
checked at save and launch.

The root, authority, allowance, original task ledger and exact durable launch command commit in one
transaction. Recovery activates that retained command and allowance generation without recreating
the campaign or resetting spend. Diagnose launches with the `automation_campaign_launch`,
`automation_campaign_admitted`, `automation_campaign_refused` and
`automation_campaign_recovery_pending` events, correlated by automation and execution identifiers.
Task prompts and credentials are not included in those events.

Runner policy is explicit:

- `wait` leaves the occurrence unclaimed until the configured runner is online and compatible;
- `expire` does the same until its bounded age, then records an expired receipt;
- `alternate` considers the primary target followed by the configured runner/workspace/agent
  mappings and expires after its bound. Prompt actions cannot move provider state to another runner.

Concurrency can wait, record a skip, or run parallel actions. Parallel prompt-existing-session is
rejected because two turns cannot safely share one provider session, and a prompt occurrence remains
unclaimed until its target session is idle. Accepted actions reconcile to
success or failure from their durable session status. A validated runner governance
report instead records `ceiling_paused`, with `governancePause` naming its session, trip ID,
`cost_budget` or `max_tool_calls`, configured threshold and observed value. This is a receipt of
interrupted work, not a claim that no output exists; the session's approval card remains available
to continue or stop it. Run History and Run Details show a warning and the configured ceiling.
Matching requires a started command and the exact
runner trip's authenticated audit record at or after that start and the execution claim. Retained
cards from earlier work cannot classify an undelivered occurrence, and later turns' reports cannot
classify a completed command. Terminal executions cannot gain
provider-retry replacement commands from trailing receipts.
Only runner evidence establishes this distinction: pre-v129 runners and generic provider
cancellations retain their existing settlement, and already terminal receipts are never rewritten.
The additive `governance_pause_json` column preserves the original SQLite status constraint;
pause rows use its legacy `failed` terminal slot and project as `ceiling_paused` on authenticated
reads and in the status audit event. No table rebuild or historical-row backfill is needed.

### Skipped and expired runs

An occurrence is skipped or expires as it is claimed, before any command is prepared, so its receipt
records that nothing was sent. In `GET /api/automations/:id`, for runs claimed since these fields
were added:

- `deliveryMode` is `never_sent` when the run was skipped or expired, whether it was scheduled or
  signed. A run that was claimed for delivery is `receipted_v53`, including one that failed because
  its runner stayed unreachable: that runner may already have accepted it.
- `skipReason` is present when the run was skipped, and only then: `concurrency` when an earlier run
  was still active, or `misfire` when its scheduled time was missed. Run History takes its sentence
  from this field.

Older rows keep what they were stored with. `legacy_at_most_once` marks runs claimed before delivery
receipts existed, and also older scheduled runs that were skipped or expired and so never sent.

**Mixed versions.** Both are additive and need no protocol version: runners never receive them, and
the scheduler acts on the delivery mode only of runs that are still active. The nullable
`skip_reason` column needs no table rebuild, and an older control plane can open the upgraded
database after a rollback. Runs stored before the upgrade are not rewritten: a skipped or expired
run keeps `legacy_at_most_once` (or `receipted_v53` when a signed trigger claimed it) and has no
`skipReason`, so a client must not infer from either value alone that such a run was sent. Read
`status` first. Against an older control plane, or for those rows, the dashboard still reads a
skip's cause from its message. A dashboard that predates these fields ignores `skipReason`, reads the
message, which is unchanged, and shows no delivery notice for `never_sent`. Clients must tolerate
delivery modes and skip reasons they don't know; the dashboard shows an unknown reason as "Skipped."

### Delivery guarantee

The control plane persists the exact session command, digest, selected runner, downstream resource
IDs, and stable command ID before materializing or sending work. It retries that command across
socket and control-plane restarts until a protocol-v53 runner durably acknowledges ownership. The
runner journals the command identity and a keyed payload digest before acknowledging it, so the same
ID and payload reports the existing state rather than executing twice; the control-plane outbox
retains the exact payload needed to recover an accepted-but-not-started command after runner restart.
Every transport attempt has a separately persisted request ID. Direct receipts must match a recorded
attempt plus the assigned runner, command, and session; malformed or crossed receipts are ignored.
Staged recovery materializes from that persisted payload snapshot, so a runner discovery update
cannot silently change the launch contract after the command was committed.

This is **exactly-once runner acceptance**, not an overclaim of exactly-once provider execution.
Acceptance, actual start, and exact-command completion are separate monotonic receipts. If a runner
dies after provider submission begins and provider evidence cannot prove the outcome, the receipt
becomes `uncertain` and is never automatically replayed. Prompt automations settle only from their
matching command receipt, not from an unrelated session becoming idle.

The box-wide journal serializes ownership with a per-command lock and a live process lease. It
fsyncs new records and parent-directory entries before acceptance, and fsyncs the command-tagged
session event before advancing to `started`. A live process therefore does not lose a long-queued
command merely because a time window elapsed, while a stale owner can be reclaimed safely. If the
event-to-receipt boundary cannot be proven after an I/O failure, retry settles as `uncertain` rather
than submitting the provider turn again.

Pre-v53 runners fail closed before an occurrence is claimed; an explicit alternate may be selected
only if it is compatible. If an assigned runner reconnects without v53 after staging or acceptance,
staged/pending commands are rejected, while sent or accepted commands become uncertain instead of being sent as
legacy fire-and-forget work. Legacy executions created before this contract retain their original
at-most-once recovery behavior and are labeled separately in execution history. Runner receipt
journals do not retain prompt, environment, path, or launch content. The exact nonterminal payload
remains in the control-plane database under the existing sensitive runner-config storage boundary
and is redacted from the outbox row when the command becomes terminal; its digest and audit metadata
remain for deduplication evidence.

## Notifications and API

Each schedule selects any of `started`, `succeeded`, `failed`, and `expired`. Selected events use the
existing encrypted Web Push channel with a per-automation coalescing key and open the Automations
view. Started and succeeded cards retain the automation name, while failure and expiry cards use
fixed, content-free status text. Authenticated execution history retains diagnostic details for
inspection in the Automations view. Push endpoints and credentials stay in the device subscription
tables, never in a schedule.

An existing `failed` subscription also receives a governance pause, using the content-free
“Automation Paused” card at normal urgency and explaining that partial or complete output may be
available. Ordinary provider failures retain the high-urgency “Automation Failed” card. The
`execution_status_changed` audit event records the distinct pause status, source session, trip ID,
ceiling, threshold and observed value, so operators can distinguish a crash from a governance stop
and identify the exact bound without reading provider content.

Authenticated routes are:

- `GET /api/automations`: each automation also carries an optional `latestExecution`, its newest
  execution's `status` and `at` (completion, else start, else creation), with no error text. It is
  absent for an automation that has never run and from control planes that predate it; the
  Automations list then shows no Last Run Failed badge, and the automation's page still does.
- `POST /api/automations`
- `GET /api/automations/:id`
- `PUT /api/automations/:id`
- `DELETE /api/automations/:id`

See [capability admission at save](#capability-admission-at-save) for the compatibility checks and
HTTP `409` response on create and update.

Trigger management adds authenticated routes under `/api/automations/:id/triggers`. Signed delivery
uses the separate `/hooks/v1/automation-triggers/:triggerId` HMAC boundary; it does not use the
paired-device bearer token. The exact signature, idempotency, request bodies, bounds, one-time secret
handling, and response contract are documented in [signed automation triggers](./automation-triggers.md).
Signed outbound callbacks are managed separately. Their event schema, HMAC verification, privacy
opt-ins, retry limits, and SSRF boundary are documented in [outbound events](./outbound-events.md).

Every dashboard, including loopback, presents either the local startup credential or an ordinary
paired-device bearer token; see [device auth](./device-auth.md).

## Always-on deployment and laptop-off limits

The scheduler runs inside the control-plane process. It is useful for unattended work only when all
of these remain online:

1. exactly one control-plane process owns a given `CONTROL_PLANE_DB` file;
2. that credential-bearing database is on persistent local storage and is encrypted, access-controlled,
   and backed up with SQLite-aware tooling;
3. the selected runner is reachable and its agent authentication remains valid;
4. HTTPS or a private authenticated network keeps remote UI and Web Push enrollment available.

On Linux, `wollipog service install` sets this up as systemd units with the properties below; see
[headless deployment](./headless-deployment.md). Otherwise build the repository, set a non-default
`CONTROL_PLANE_TOKEN`, an absolute persistent `CONTROL_PLANE_DB`, and the intended host/port, then
supervise `pnpm --filter @wollipog/control-plane start` with the operating system's service manager. Run it as a
dedicated unprivileged account, restart on failure with backoff, preserve graceful termination, and
monitor process health, free disk, database backups, runner connectivity, and failed/expired
execution history. Rotate logs and keep the host clock and IANA timezone data current. Use SQLite's
online backup API or `VACUUM INTO`/a coordinated WAL checkpoint rather than blindly copying a live
database. Do not place SQLite on a network filesystem and do not start active replicas against one
file; leader election is not part of this scheduler. Expose only the HTTPS dashboard/control-plane
surface through Tailscale or a correctly configured reverse proxy—never expose runner or ACP ports.

Turning off or suspending the laptop that hosts the control plane stops schedule evaluation and push
delivery. On restart, explicit misfire policy decides what happens. An always-on control plane can
keep a dashboard-supervised SSH tunnel alive, but that runner still exits whenever the owning
control plane or tunnel exits; it is not independently durable. Use an independently supervised
native runner against the reachable control plane, or accept the documented tunnel lifetime in
[SSH runner lifecycle](./ssh-runner-lifecycle.md). Web Push also requires the control plane to be
online; there is no hosted relay in this slice. Signed trigger ingress likewise stops when the
control plane is offline, though accepted deliveries remain durable while only their runner is offline.
