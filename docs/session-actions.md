# Session actions

Roadmap slice 13.3 adds explicit session rename and safe ways to reuse a historical user message.
These actions deliberately preserve the boundary between preparing a prompt and submitting work.

## Change Session Role

**More Actions → Change Session Role…** converts between Standard and Orchestrator while preserving
the session ID, transcript, provider conversation, account, Project, worktree, and provider permission
mode. The authenticated human confirms the change; neither role's agent credential can convert it.
The next message resumes the same provider conversation with freshly provisioned tools, instructions,
and credentials. Promotion starts from the current human-owned Orchestrator defaults, or inherited
campaign policy. Review and edit the supported child harness/model/effort, admission limit, follow-up
and completion behavior, ordinary requests, typed decision owners, and Integration Isolation before
confirming. These choices apply to this session and never update saved defaults. A nested session displays its
controlling campaign policy with locked controls; it cannot override campaign behavior or ownership. Strict Project
Isolation cannot be enabled during conversion; a strict default can be disabled explicitly here.

Both peers must support protocol v203. Conversion requires a quiet, resumable native Claude Code,
Codex, Codex app-server, or Pi session on the host with advertised additive-role support. Coupled
Orchestrator presets, Strict Project Isolation, unsupported permissions, workflow/side-chat sessions,
busy providers, open Native TUIs, queued/background work, account/worktree transitions, live descendants, and unsettled
requests or decisions refuse with actionable guidance. No permission or isolation setting is silently
changed. Completed children keep their parent links and remain human-accessible; pending ownership
stays with the current controller until resolved.

Claude discovery must additionally attest the installation's system-prompt recording/snapshot
`off` switch. Converted conversations keep that switch off so the current role's system instructions
are rebuilt on resume, instead of retaining the original conversation's recorded role.

The control plane durably records one correlated intent and fences submissions/configuration before
asking the runner to prepare. The runner confirms provider retirement, removes both management and
policy-hook credentials, and durably reports preparation. Only that session's owning runner and exact
conversion receipt can commit role authority. Old hashes cannot be registered again. A second,
idempotent command applies the exact selected launch policy; reconnect inventory reconciles lost replies. Downgraded
peers cannot advance the intent. The recorded policy is immutable during retries, even if saved defaults
change. Adopted Pi conversations retain their managed session directory on both conversions. Runner
instance nonces prevent a reused PID from skipping retirement validation. An unconfirmed surviving provider leaves it pending rather than
granting new authority. Stop during preparation abandons the conversion only after retirement is
confirmed, preserving the previous role.
After runner replacement, **Stop Session** can also cancel an unprepared intent whose old provider
cannot be identified. Cancellation leaves the original role and credentials unchanged and never
reports the provider prepared or grants the target role. Fresh conversion refuses a provider already
closing rather than recording it as absent.

Structured control-plane events `session_role_conversion_requested`, `_committed`, `_applied`,
`_refused`, and `_reconciliation_pending` carry the session/conversion identity and entry point, without
credentials or transcript content. They distinguish a refused preparation from a committed conversion
awaiting runner reconciliation. The dialog offers **Retry Role Change** for that same durable intent.

## Rename ownership

An explicit rename is control-plane-owned presentation metadata. The control plane normalizes
whitespace, requires 1–120 characters, records `titleSource: "user"`, publishes a normal
`session_upsert`, and accepts the mutation while the runner is offline. Mutation authorization,
resource scoping, and content-free audit attribution use the existing session-route middleware.

Runner and provider title snapshots cannot replace an existing user-owned control-plane title,
including when a stale runner snapshot also labels its older title as user-owned. Prompt-derived
auto-title applies only to generated ownership, so explicitly naming a session `Untitled session`
does not hand ownership back to the next prompt. An explicit Restart later carries the current
control-plane title into runner metadata; no runner protocol change or migration is required.

## Edit and resend

`Edit & resend` opens an accessible confirmation dialog with an editable copy of the stored user
message and its original image attachments. Confirming replaces the current composer draft and
focuses the composer. It is offered only while the session can accept a prompt, and it does not
call the prompt API. The user must review the draft and press Send, which is a deliberate new turn
rather than a retry of an ambiguously delivered operation.

Stored slash-command text is reused as text. The normal composer resolves it only against the
session's currently advertised commands; the action does not replay an old command operation.

## Edit in fork

Editing completed turn N means forking the provider conversation and files after turn N-1, saving
the edited message as the child session's composer draft, and navigating to that child. A bounded
one-shot memory handoff preserves the draft when both IndexedDB and localStorage are unavailable.
The action never submits the child prompt automatically.

The action is available only when all of these are true:

- the provider is Codex app-server, which supports historical provider-turn forks;
- both turn N and its exact predecessor N-1 have durable conversation checkpoints;
- the source has an actual isolated worktree path (requesting one is insufficient when a non-git
  workspace has fallen back in place);
- the runner is online and proves protocol-v28 conversation-fork support;
- the source is not queued, running, starting, or waiting for input;
- no prompt is queued and no other fork/action is in flight.

Turn 1 has no predecessor and is unavailable. A cancelled/refused predecessor has no conversation
checkpoint and cannot be silently skipped. Claude's verified `--fork-session` remains available
through the existing latest-conversation fork action, but it cannot remove an earlier message from
the transcript, so it is not presented as edit-and-fork. Native Codex and stable ACP likewise do
not advertise historical edit-and-fork.

## Retry boundary

Normal UI prompts and forks have no caller idempotency key. The UI therefore never retries or
automatically resubmits them after a network-ambiguous failure. A session-scoped fork lease survives
view remounts; an ambiguous network/5xx outcome retains that lease, disables the active dialog's
retry, and directs the user to wait and check the Board. A request that resolves after its source
view unmounts cannot hijack later navigation. Transcript history Retry remains safe because it
performs only an idempotent history GET. Timeline error rows remain informational because they do
not carry enough delivery correlation to identify a safe prompt retry.

## Queued edit recovery

A queued-message edit is written to browser recovery storage before Wollipog submits it. A failed
or interrupted request therefore retains the exact text, attachments, queue identity, expected
revision, idempotency identity, and displaced ordinary draft across page reloads and installed-app
restarts. An edit with changes that was not submitted is stored the same way when its Session leaves
the screen, and returns as a **Recovered Queued Message**. Nothing is submitted until you save or
send it. Each tab stores its own changes and replaces only what it stored or restored, so two tabs
with the same recovered edit keep both versions. The latest is offered first, and the other the next
time the Session is opened after that one is saved, reused or dismissed. Ending an edit in one tab
also ends copies of it in other tabs that have not changed it since.
Recovery is partitioned by organization user, control-plane instance, and Session. It is
removed after definitive success, explicit dismissal or reuse, an authenticated account change,
or instance removal. A temporary pairing interruption preserves it.

Recovered edits are retried only when an authoritative live queue still exposes the same prompt ID
at the same editable revision. Offline or incomplete projections leave recovery intact, while a
changed or missing target disables in-place retry and offers the recovered content as a deliberate
new-message draft. Durable recovery retains at most 20 entries and 2 MiB of serialized data per
instance. Entries expire seven days after their latest save; expiry is applied on every recovery
read or write. If the browser cannot safely store the recovery, Wollipog keeps the current editor
and does not submit the queued edit. A stored recovery is never rewritten in place. One that is
saved, dismissed or removed elsewhere while its separately stored displaced draft loads is not
restored.

## Stop Redelivery Policy

A Stop is a durable intent, not evidence that runtime capacity was released. Its operation ID stays
stable across every idempotent delivery. The session remains fenced, and an archive follow-up
remains uncommitted, until the owning runner reports a terminal lifecycle or authoritative reconnect
inventory proves that the runtime is absent. Command acceptance and socket writes do not meet that
bar. This is also the completion rule for accepted-but-slow Stops described by
[#175](https://github.com/picoduck/wollipog/issues/175): acceptance starts a bounded completion
window, but only terminal or absence evidence settles the intent.

Redelivery is protocol-dependent because only protocol v89 and later identify an individual
delivery attempt:

- Protocol v84 and earlier receive a compatibility Stop without a durable operation identity.
  They remain conservatively **Stopping** and are redelivered only after reconnect inventory or
  live runtime evidence shows that the session still exists.
- Protocol v85 through v88 receive the stable operation ID, but no delivery-attempt ID. They do not
  receive scheduled redelivery and cannot transition to Stop Failed from an uncorrelated result.
  While pending, reconnect inventory and live runtime evidence may replay the same idempotent
  operation. This keeps mixed-version recovery available without allowing delayed evidence to
  settle or fail a newer delivery.
- Protocol v89 and later receive bounded scheduled attempts with both identities. Scheduled
  attempts create a new delivery-attempt ID and advance `lastAttemptAt` and `attemptCount` before
  bytes are written. A reconnect or live reconciliation replay of an already-pending attempt is an
  idempotent rewrite of that attempt and does not create another correlation boundary.
- A v89+ timeout or retry-exhausted failure is recoverable. Reconnect or live evidence that the
  runtime still exists opens a new delivery-attempt ID and advances the attempt metadata before
  one replay, while keeping Stop Failed visible. Automatic recovery is bounded to that single
  correlated delivery per failure episode; later evidence does not create a replay loop. A
  matching acceptance may return the operation to its bounded completion phase; it still does not
  release capacity. If that accepted Stop later reaches its completion timeout, the timeout starts
  a new failure episode eligible for one recovery replay; attempt metadata may therefore grow
  across distinct accepted-but-stalled episodes without any one episode looping.
- `runner_rejected` is not recoverable automatically. No scheduled, reconnect, status, snapshot,
  transcript, or other live-reconciliation path may replay it. Only an explicit user Stop/Retry
  action can open a new attempt, and stale results remain fenced by delivery-attempt identity.

None of these delivery paths clears Stop Failed merely by sending, archives the session, admits a
replacement runtime, or reports capacity release. A failed Stop can still settle successfully when
later terminal status or authoritative absence proves the original intent took effect.

## Semantic Session Names

The prompt-derived title remains the immediate fallback. **Settings → Session Naming** offers
**Prompt Text Only**, **Use Session Agent Account**, and **Custom Model Endpoint**. Only an
organization owner or admin can change the mode or custom endpoint. Changes apply to later naming
requests without restarting Wollipog.

**Custom Model Endpoint** provisions one selected protocol-v94 Machine. Endpoint, model, timeout,
selected runner id, and secret-free readiness are persisted by the control plane. The API key is a
write-only value: the control plane relays it over the authenticated runner channel, never writes it
to SQLite, and never returns it to the browser. The runner stores it separately from endpoint
metadata under its leased, identity-bound data directory using a protected 0700 directory and an
atomically replaced 0600 file on POSIX systems; on Windows it inherits the runner data directory's
account ACL. Symlinked files are refused. **Replace API Key** and **Delete API Key** mutate only that runner-local value;
**Test Connection** returns a normalized status without provider text.

The endpoint must be an explicit HTTP or HTTPS OpenAI-compatible chat-completions URL without URL
credentials, a query string, or a fragment. Bearer keys require HTTPS except for loopback-only
endpoints. The model is required and the timeout is 250–30,000 ms.
Requests refuse redirects, bound the response to 64 KiB, request at most 40 output tokens, and
return only a normalized 120-character title. Missing configuration, an offline or old runner,
authentication failure, timeout, malformed output, and endpoint errors all retain prompt text.

Legacy deployments may continue using `WOLLIPOG_TITLE_MODEL_URL`, `WOLLIPOG_TITLE_MODEL`, optional
`WOLLIPOG_TITLE_MODEL_API_KEY`, and `WOLLIPOG_TITLE_MODEL_TIMEOUT_MS`; setting
`WOLLIPOG_TITLE_GENERATION=disabled` disables that legacy generator. An organization with no saved
choice or runner-local custom configuration inherits this environment behavior. Any saved mode
takes precedence. Once runner-local custom configuration is provisioned, it takes precedence over
the environment endpoint and fails closed to prompt text when its selected Machine is unavailable;
it never silently crosses back to the legacy provider. The environment path remains
control-plane-hosted for migration compatibility and its API projection still exposes only origin,
model, timeout, and key-present state.

**Use Session Agent Account** is available when an online protocol-v93 runner reports a verified,
authenticated native Codex or Claude account. Each naming request targets the session's existing
Machine and exact agent definition; an organization-wide selection never moves content to another
Machine or provider. Settings reports only provider, billing classification, and an aggregate
Machine count. It never reports account identifiers, credential values, credential paths, or raw
provider status.

The runner owns this metadata task independently of the agent turn and prompt queue:

- Codex runs through the verified app-server interface using an ephemeral thread, read-only
  sandbox, `never` approvals, no dynamic tools, and empty environment/capability roots. Wollipog
  does not read or copy cached Codex authentication tokens. General app-server sessions retain the
  repository's existing Codex version floor; this narrower naming surface requires Codex 0.149.1
  or newer and is advertised separately by runner discovery.
- Claude runs noninteractively with Safe Mode, Plan permissions, an empty tool set, strict empty
  MCP configuration, disabled setting sources, slash commands, browser integration, and session
  persistence. Authentication remains owned by Claude Code; an explicitly configured runner-local
  credential retains the same precedence as ordinary sessions.
- Both providers run from a disposable neutral temporary directory, receive at most nine completed
  semantic messages and 12,000 characters, have an 8 KiB output ceiling and a 15-second hard
  timeout clamp, and return only a normalized 120-character title plus a sanitized status. Provider
  processes also inherit the runner's configured execution-isolation, network, provider-HOME lease,
  and shared-store admission boundaries; an unavailable boundary fails back to prompt text.
- That 15-second budget is split rather than shared: preparation (neutral directory, provider
  authentication, process start) is capped at 3 seconds and the provider keeps the remaining 12 for
  generation, so ordinary preparation variance no longer shortens the provider's allowance.
  Preparation that overruns its own cap fails fast instead of handing the provider a fraction of a
  second. Each enclosing deadline is strictly larger than the one it supervises — runner budget 15s,
  control-plane runner request 16s, control-plane abort 17s, desktop remote retitle budget 60s — so no
  outer transport can expire before the naming deadline it wraps.
- Each runner admits at most two concurrent naming tasks and twelve starts per minute. Overload,
  timeouts, provider errors, missing accounts, unsupported providers, and older runners all fail
  closed to the prompt-derived title.

Initial automatic naming still sends only the first completed user message. The explicit
**Rename Session** action may send the bounded, redacted context described below. Neither path
alters the provider transcript or blocks the normal turn.

The reserved `/rename-session` command has the visible label **Rename Session**. It derives a title from the
original objective and recent completed semantic context. Images, reasoning, tool and shell output,
provider commands, partial messages, and queued prompts are excluded. Successful explicit results
are user-owned; manual renames and newer requests fence stale results. Disabled, malformed, failed,
or timed-out generation leaves the current title unchanged.
