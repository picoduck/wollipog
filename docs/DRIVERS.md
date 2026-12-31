# DRIVERS — concrete native-CLI driver specs

Companion to [`docs/SCOPE.md`](./SCOPE.md). This file pins the exact spawn commands/flags, the
stream/JSON event schemas, and the event→`SessionEventPayload` mapping tables for the
`ClaudeCodeDriver` and `CodexDriver`, plus the shared `Driver` interface every driver implements.

The normalized taxonomy (`SessionEventPayload`) lives in `packages/protocol/src/index.ts`. Drivers
emit it via a callback; everything upstream (hub, DB, web) is unchanged.

---

## 1. The `Driver` interface

`SessionManager` (`apps/runner/src/session-manager.ts`) depends on this and nothing else. `AcpClient`
already satisfies a near-identical shape; `AcpDriver` is a thin adapter.

```ts
// apps/runner/src/drivers/driver.ts
import type { PromptImage, SessionEventPayload } from "@wollipog/protocol";

export type StopReason =
  | "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

/** Resolved per-session knobs the driver applies at spawn / turn time. */
export interface DriverConfig {
  model?: string;          // alias or full id (claude --model / codex model)
  effort?: string;         // reasoning effort (claude --effort / codex model_reasoning_effort)
  permissionMode?: string; // claude --permission-mode / codex approvalPolicy
}

export interface DriverSpawnOptions {
  command: string;                 // resolved binary (or "wsl.exe")
  args: string[];                  // base args (may include "-d <distro> -- <bin>")
  cwd: string;                     // absolute; worktree path when isolated
  env: Record<string, string>;
  config: DriverConfig;
  /** For native CLIs: dirs to scan for slash commands/skills, auth hints, etc. */
  workspacePath: string;
}

/** The runner-side callbacks. Identical to today's AcpEvents plus nothing new required. */
export interface DriverCallbacks {
  onEvent: (payload: SessionEventPayload) => void;
  onStderr: (text: string) => void;
  onExit: (code: number | null) => void;
  /** ACP-only live session presentation; omitted by native drivers. */
  onAcpSessionState?: (state: { capabilities: AgentCapabilities; config: SessionConfig }) => void;
}

export interface Driver {
  /** PID of the underlying process (for process_status), if spawned. */
  readonly pid: number | undefined;

  /** Protocol handshake / auth check. Resolves when ready to accept newSession. */
  initialize(): Promise<void>;

  /** Begin a logical session at cwd; returns the agent-native session/thread id. */
  newSession(cwd: string): Promise<string>;

  /** Run one user turn to completion; resolves with the stop reason. */
  prompt(text: string, images?: PromptImage[], slashCommand?: string): Promise<StopReason>;

  /** Interrupt the in-flight turn (best-effort). */
  cancel(): void;

  /** Apply turn-scoped controls before prompt dispatch; may fail closed asynchronously. */
  setConfig(config: SessionConfig): void | Promise<void>;

  /** Answer a pending permission/approval request surfaced via onEvent. */
  resolvePermission(requestId: string, optionId: string | null): void;

  /** Kill the process tree and reject in-flight work. */
  dispose(): void;
}
```

Runner-owned isolation is resolved once per session before driver construction. Provider mode keeps
the driver mappings below unchanged. Bubblewrap, macOS Seatbelt, and Windows Job Object modes pass the same resolved boundary to Claude,
Codex exec/app-server, ACP, provider fork helpers, and ACP-created command terminals. On native Linux,
Bubblewrap makes `/`
read-only, overlays only the session/terminal root writable, supplies an ephemeral `/tmp`, and may
unshare networking. ACP filesystem calls remain independently constrained to the canonical session
root and explicitly activated additional-directory grants. A strict resolution failure is terminal;
drivers are never constructed outside the requested boundary. Seatbelt restricts writes and optionally
network on native macOS, but cannot provide bwrap's per-session transcript mount; its real provider
transcript leaf is shared, so admission enforces one live session per provider family across runner
processes sharing the data root; unknown ACP state is not serialized by guessing, and same-session
restart cannot overlap a fork helper. The Windows Job
launcher provides kill-on-close descendant containment only; it never claims filesystem or network
restriction, and `network: "deny"` is rejected for that mode.

The native-Linux bwrap profile maps Claude's `projects` and Codex's `sessions` stores to hashed
per-manager-session roots under runner data. Historical WSL partitions below
`~/.agent-manager/runner-instances/<attested-owner>/` remain attributable for cleanup and explicit
offline recovery, but are not used to launch new provider processes. Provider forks copy the completed source store into the child partition before
publishing the child, after polling for a non-empty size-stable provider-specific fork artifact; a
missing or continuously growing artifact fails the fork. Failed forks and session deletion remove only
their exact partition. Functional
resume/fork still depends on the installed CLI tolerating its other read-only indexes/history and is not
claimed without real-host conformance. Native pre-partition sessions copy the legacy provider-wide store once.
WSL v1/v2 state is not automatically adopted because runner-id-only or absent markers cannot prove a
control-plane owner; resume fails with instructions to stop pre-attestation runners and explicitly archive
the reported retained source paths, then manually migrate the intended session into the reported owner-scoped
target path. New sessions are marked at creation and never import it. Credentials/config remain read-only, ACP state is not guessed,
and existing provider-mode transcripts are not imported automatically. Failed exact cleanup is journaled;
startup GC expires runner-owned orphans and enforces the configured per-provider/context byte ceiling while
protecting every stored session. Pending cleanup/fork records claim short-lived failed partitions for exact
retry; a surviving session row or in-flight fork target keeps cleanup intent dormant, and a fresh record
has a one-hour cross-process grace. WSL GC additionally requires the current runner's ownership marker and
skips an offline distro without aborting other contexts. New WSL worktree directories and branches carry
the same attested owner namespace. A stored pre-attestation WSL session continues using its exact
registered legacy worktree so upgrade cannot strand uncommitted changes; an absent, unhealthy, or
unexpected legacy path fails closed for manual recovery instead of creating a replacement worktree.
The unowned legacy shared leaf is retained until provider-specific inventory can prove exclusive migration.
That same ownership boundary applies to pre-attestation cleanup journals: a current runner does not
delete a shared WSL leaf merely because an old journal names the session, because another runner may
own identically named shared state. A rollback to the preceding runner generation also cannot resume
the owner-scoped transcript of a WSL session created after this upgrade: it sees only the retained
shared leaf. No bytes are removed; roll forward to the current runner to resume that session.
Fork verification requires non-empty history
because a provider-native fork always starts from a completed source turn. Network denial is offline/local-model-only because it also
removes access to cloud model APIs. New checkpoint refs use
`refs/{wollipog,mam}/owners/<full-attested-owner>/<session>/<kind>-<turn>`; persisted legacy rows and
cleanup journals retain their exact unscoped layout until explicit offline adoption. Native provider
mode remains the broadest compatibility default but takes an exclusive whole-HOME lease shared by
Claude, Codex, ACP, Seatbelt, Windows Job, and Agent TUI launches. Protocol-v124 Direct WSL bwrap is
available only for freshly discovered Codex/Claude structured drivers in the Orchestrator preset:
the target-local launcher pins a session-private scratch cwd and writable sources through bwrap exec,
and a root-owned per-session state anchor plus a target-local HOME lease bounds provider state,
scratch, and relay lifetime. Direct WSL provider mode, generic ACP, conversation fork/state adoption, and WSL Native TUI
remain fail-closed. Use a supported native, container, or cloud execution target for those modes.

The Orchestrator role is advertised separately from optional Strict Project Isolation. Provider-mode
native Claude Code is eligible, including on Windows, only when discovery proves interactive Default
approval support and the session-scoped management tools are available. It keeps ordinary provider
edit and shell permissions, approval routing, and governance; this does not claim an OS read-only
filesystem boundary. The Codex drivers' *coupled preset* remains limited to platforms with Codex's
audited provider sandbox, because that preset forces `sandbox_mode="workspace-write"`; their
additive role does not (see the v162 section below).

Since protocol v160 the role is also independent of the provider permission mode
(`CreateSessionRequest.role`, ADR 0008). A non-strict native Claude Code Orchestrator with an
ordinary mode such as Default, Auto, or Accept Edits launches exactly like an equivalent normal
session and only gains the campaign tools on the general Agent Control MCP server, a
`mcp__wollipog__*` pre-authorization, the Orchestrator instructions, and Project Location read
access; hooks, settings sources, the built-in tool inventory, and configured MCP servers are left
untouched. Its launch does add the runner's stdio control channel on top of a fixed rule, because
that channel is the only place the routine-operation contract can run (see §2's per-mode table).
`permissionMode: "orchestrator"` now names the coupled Orchestrator preset, which remains
the only shape for Strict Project Isolation, Native TUI, ACP, and pre-v160 peers. The
control plane refuses the independent combination on older runners instead of degrading silently.

Protocol v162 extends the additive role to native Codex and Codex App Server (ADR 0009). A
non-strict Codex Orchestrator keeps the selected mode's sandbox and approval semantics, its apps,
plugins, hooks, multi-agent and multimodal tools, and every configured MCP server; the launch adds
only `-c mcp_servers.wollipog=<table>` (a dotted override that merges into the user's table, so no
`--strict-config`, no `--disable`, and no MCP isolation probe) and `-c developer_instructions=<the
Orchestrator instructions>`. Codex has no append form for instructions — the value is a plain
string, the last `-c` wins, and `additional_developer_instructions` is managed-configuration-only —
so a user's own top-level `developer_instructions` is replaced for the duration of an Orchestrator
session, exactly as today's coupled preset already does. Strict Project Isolation keeps the
restricted Codex preset and its MCP isolation probe. Each harness carries its own capability gate:
`orchestratorAdditiveRole` (v160) for Claude Code, `orchestratorAdditiveCodex` (v162) for the Codex
drivers; creation and restart refuse a combination the runner cannot enforce, naming the version.

The additive Codex advertisement is independent of the preset's preconditions (ADR 0012, #1308). The
runner publishes `capabilities.orchestratorAdditive` for any native Codex or Codex App Server
installation on the host, whatever the platform, the runner's execution isolation, or the
granular-approval probe reports — those two are what the coupled preset needs to impose its fixed
`approval_policy` and its forced sandbox, and the additive launch injects neither setting. Creation
and restart apply the audited Linux-or-macOS sandbox rule only to the coupled preset. On a platform
without that sandbox an additive Codex Orchestrator runs with exactly the sandbox and approval
behaviour its selected permission mode gives a normal Codex session there: parity with a normal
session, not a new boundary, and no platform restriction remains on the additive launch to state a
reason for. `withOrchestratorPreset` is untouched and still withholds the preset's permission mode
in both cases.

Protocol v163 extends the additive role to native Pi (ADR 0010), gated by `orchestratorAdditivePi`.
A non-strict Pi Orchestrator keeps its selected permission mode, extensions, skills, prompt
templates, context files, and built-in tool inventory; the launch adds only `--append-system-prompt
<the Orchestrator instructions>` plus the `WOLLIPOG_PERMISSION_PRESET` agent-environment marker that
exposes the campaign tools on the Agent Control extension every verified Pi session already loads.
Nothing else is injected — no `--no-extensions`, `--no-skills`, `--no-prompt-templates`,
`--no-context-files`, or `--exclude-tools`. Crucially the approval path is the ordinary one: every
permission branch in `pi-rpc.ts` keys on the coupled preset literal, so an additive Orchestrator
takes the ordinary project-trust path (see [Pi Project Trust](#pi-project-trust)), receives
`--no-approve` only when a normal session of that mode would, and is **never** blanket auto-confirmed — the preset's auto-confirm is safe only because
the preset also excludes `bash`, `edit`, and `write`. Measured against pi 0.85.0, repeated
`--append-system-prompt` values accumulate rather than displace one another, and the flag is matched
by exact equality (so `--append-system-prompt=TEXT` is an extension flag, not an append, and the
resume strip leaves it alone). Pi 1.4.0 keeps the accumulation but rejects the `=` form as an
unknown option and exits; it still never appends. `pnpm probe:pi-assumptions` re-measures these and
the rest of the Pi RPC contract; see [Pi Assumption Probes](pi-assumption-probes.md). The Pi bridge requirement reaches the control plane as `capabilities.orchestratorAdditive`, a
runner attestation published only for a discovery-verified bridge; `piAgentControl` itself is
cleared before publication and never persisted.

Protocol v164 adds a second, independent execution policy: **Integration Isolation** (ADR 0011),
gated by `orchestratorIntegrationIsolation`. It is configurable on its own in Orchestrator defaults
and per session, and it changes only the integration surface — the permission mode, built-in tool
inventory, sandbox and approval behaviour, and the project boundary are exactly those of the ordinary
additive launch, and with the policy disabled the launch is byte-identical to v163's. It removes
integrations the environment supplies implicitly; an integration named explicitly in the agent
definition's launch arguments is part of the harness installation and remains.

| harness | removed when enabled | deliberately not removed |
| --- | --- | --- |
| Claude Code | `--strict-mcp-config` only: configured MCP servers (user-scope and project `.mcp.json`, both measured) are not loaded, so Wollipog's `--mcp-config` server is the only MCP integration | Hooks — the user's **and** Wollipog's managed policy hooks — plugins enabled in settings, skills, and the user's `permissions.allow`/`ask`/`deny` rules; the built-in tool inventory; `--permission-mode`. Claude Code cannot drop hooks without also dropping either the permission rules or Wollipog's own governance hooks, so it under-delivers and says so |
| Codex / Codex App Server | `--disable apps --disable plugins --disable hooks`, plus the live `codex mcp list --json` probe that emits `-c mcp_servers.<name>.enabled=false` for every non-Wollipog server the agent definition does not itself declare | `multi_agent`, `browser_use`, `computer_use`, `image_generation` (built-in tool inventory, not user-configured integrations); MCP servers the launch arguments declare (the coupled preset still disables those); `--strict-config`; sandbox, approval, and reviewer settings |
| Pi | `--no-extensions --no-skills --no-prompt-templates --no-context-files` | `--exclude-tools` (tool inventory); the discovery-verified Wollipog Agent Control extension, which still loads because `--no-extensions` disables DISCOVERY and explicit `-e` paths still work |

Because the policy genuinely differs by harness, so does the disclosure: the dialog control, the
Provider Permissions summary, and the session detail row all read
`integrationIsolationDisclosure(driver)` for the agent the session will actually launch, and the
account-level Orchestrator settings panel — which has no selected harness — states the three
differences compactly. Plugin-contributed MCP servers are deliberately NOT claimed to be removed on
Claude: that case could not be measured (see ADR 0011), so the copy says "configured MCP servers".
Both peers must know the policy and they upgrade independently, so the dialog and the Orchestrator
settings panel additionally gate on the control plane: the Orchestrator settings payload echoes
`execution.integrationIsolation` only if the control plane knows it, and when it is absent the
control is disabled and the field is never sent. Strict Project Isolation and every coupled
preset already launch without integrations, so their effective value is `true`, shown as implied and
recorded with the provenance of the policy that implied it. An older runner would launch WITH the
integrations the human removed, so creation and restart refuse rather than degrade — for a saved
account default as well as an explicit override, because dropping this policy broadens the launch.

That flag is deliberately separate from the `"orchestrator"` entry in `permissionModes`. The latter
says the COUPLED PRESET is launchable, boundary requirements included; the former says the ROLE is
launchable with ordinary provider permissions. They diverge whenever a harness can do the second but
not the first — a bridge-verified Pi installation on the default `provider` execution isolation is
exactly that case, and conflating the two made additive Pi unreachable. `withOrchestratorAdditiveRole`
publishes the flag, and `advertisesOrchestratorAdditiveRole()` is the single rule that session
creation, session restart, and the New Session dialog all read; for Claude Code and Codex it falls
back to the preset advertisement so v160–v162 runners keep working, while Pi requires the explicit
flag. An installation offering only the additive role cannot provide Strict Project Isolation or
Orchestrator Native TUI, which still require the preset, and the dialog blocks both with a reason. The control plane has never admitted a coupled-preset Pi
Orchestrator, so the additive shape is the only Pi Orchestrator there is.

ACP deliberately has no additive shape. #1306 audited the provider-mode permission contract against
`claude-agent-acp` 0.75.1 and found it not sound; ADR 0010 records the full result. The adapter does
ignore `_meta.claudeCode.options.permissionMode`, but the mode is still observable and settable over
the standard ACP session-mode channel — `session/new` returns `modes`, `session/set_mode` applies
one, and `current_mode_update` reports changes — which `AcpClient` already speaks. What remains
unsound is that nothing can read the mode back on demand while the adapter's internal
query-recreation paths re-derive it from the user's settings without notifying the client, and that
who answers a bypass-immune permission request for an autonomous Orchestrator, and which client
fs/terminal services it should expose, are both still undecided.

The identity risk this paragraph used to describe is closed. `AcpClient`'s `orchestrator` flag still
couples the `_meta` injection, the client fs/terminal refusal, and permission-request cancellation,
but the exact-adapter identity assertion now keys on a separate `orchestratorRole` signal, so no
future additive shape can silently drop it.

Strict Project Isolation preserves the scratch-only boundary. Claude Bash-prefix rules alone are
insufficient because an otherwise read-only command can redirect output into a Project Location, so
strict native Claude Code and Claude Agent ACP require runner isolation mode `bwrap` on Linux or
`seatbelt` on macOS. Native Windows cannot enable strict mode. Direct WSL still requires its
target-local bwrap launcher. Unsupported strict combinations fail before provider launch with an
actionable compatibility error rather than silently falling back to provider mode.

To adopt legacy runner state, stop every pre-attestation runner for the OS account, run the
redacted `--state-doctor inventory`, then use the explicit adoption action. Adoption conditionally
copies legacy checkpoint or WSL provider state and preserves all source bytes; divergent targets fail
closed. Provider-home bytes remain operator-owned even though native mutable launches are cross-process
leased. Use a supported native, container, or cloud execution target for concurrent owners.

`makeDriver(spec, cb): Driver` (`drivers/factory.ts`) switches on `spec.driver`
(`"acp" | "claude-code" | "codex"`). `AcpDriver` (`drivers/acp-driver.ts`) constructs the existing
`AcpClient` and forwards 1:1. Stable ACP `available_commands_update` entries populate the
session-scoped slash palette; selecting one travels as typed `slashCommand` metadata and is rendered
into ACP's stable prompt-text command form only after the live session advertised that exact name.

`SessionManager` changes: replace `new AcpClient(...)` with `makeDriver(spec, {onEvent, onStderr,
onExit})`; all subsequent calls (`initialize`, `newSession`, `prompt`, `cancel`,
`resolvePermission`, `dispose`, `.pid`) already match the interface.

Drivers emit one `agent_message` or `agent_thought` per provider delta. `SessionManager` routes every
driver's callbacks through a `TextDeltaCoalescer` (`text-delta-coalescer.ts`, #2762), which merges
consecutive non-final deltas of one stream (same kind, `messageId`, and `parentToolUseId`) and emits
at most one text event per 75 ms window. The first delta after a quiet window goes out immediately,
so time to first text does not grow. Pending text is flushed first by every other driver event and
callback, by each event append and status change in `SessionManager`, by turn settlement, Stop,
interrupt, provider exit, and runner shutdown, and before a merge would pass 4,096 characters, so
merged text stays within the control plane's 8,192-character search document. History therefore
holds exactly the uncoalesced sequence with adjacent same-stream deltas concatenated, and event
shapes are unchanged.

---

### Background activity and delivery (Refs #5291)

The foreground session status answers whether the agent is taking a turn or needs input.
Background work has a separate lifetime. A request for a person still takes priority.
Sessions and the Board defer **Ready for Review** while work is active. Clearing activity
neither creates a result nor acknowledges one.

| Source | Evidence and behavior |
| --- | --- |
| Claude Code | Managed tasks, terminal receipts and the runner's durable continuation ledger support **Waiting on External Job**, pending, queued and blocked follow-ups, job controls and recovery. See §2 for the exact rules. |
| Codex App Server | A nonempty [string process id](https://github.com/openai/codex/blob/360319d8dee62d87e2d59fc0c21805d79519cfed/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L1243-L1277) from [`thread/backgroundTerminals/list`](https://developers.openai.com/codex/app-server/#clean-background-terminals) for the session's loaded root or an observed child proves a background terminal. This experimental method may be unavailable. The runner asks for one entry, never inspects OS processes and never calls clean or terminate. |
| Codex threads | A turn or thread status notification prompts a fresh `thread/read` without turns. Only an exact id match and `status.type: active` count. A root turn outside a runner prompt can show activity without adopting it for steering or permissions. Child reads require a successful structured spawn, resume or send-input from the root or a bound child on the same transport. The first 64 distinct children can be observed. Unrelated loaded threads, old transcript items and unbound children are excluded. |
| Antigravity via ACP | A live [client terminal](https://agentclientprotocol.com/protocol/terminals) belonging to the current ACP session that survives a prompt or wakeup counts until exit, release or teardown. Kill alone is a request. A retained output handle or a process left behind by an exited command does not count. Adapter-internal tools such as `run_command` can bypass the client terminal service entirely. Daemon flags, a tool id, a completed launch call and text about backgrounding cannot establish ongoing activity. |
| ACP wakeups | An unsolicited execution update or request can open a provider turn (**Running**, or awaiting input). Its lifecycle and cancellation remain as in §4.3. ACP v1 supplies no general detached-job inventory or advance guarantee that a wakeup will arrive. |
| Other drivers | Detached work stays untracked where there is no authoritative lifecycle. |

With protocol 431 on both ends, a positive observation reaches the dashboard as
`backgroundWorkState: provider_running` (**Background Work Running**, shortened to
**In Background** on list rows and Board cards). Only that aggregate
crosses the boundary. The provider's durable tracking capability remains `untracked`.
There is no inferred external wait, job control, blocked state, automatic prompt or delivery
receipt. Older peers retain their previous behavior.

Codex observations refresh after a turn, on resume and on owned lifecycle signals.
A three-second deadline bounds a sample, with at most two concurrent thread checks plus
the root terminal lookup. While activity is confirmed or there are still threads to check,
a five-second timer requests another sample, starting with any checks the deadline left
unfinished. A skipped or timed-out child terminal lookup gets one fresh deadline without
repeating the thread read. The timer never supplies evidence. Empty, malformed, unsupported
or failed reads clear the corresponding claim. Cancellation rechecks what survived.
An interrupted foreground turn alone cannot prove that a separate task ended.

Observations belong to the live driver. Disconnect and control-plane startup clear cached
activity. Reconnect republishes the live runner's aggregate. After driver replacement or runner
restart there is no restored claim until new evidence arrives. No job ids, commands, output,
working directories or credentials are included in the observation.

### Suggested Follow-Ups

After a turn that succeeded, a session can offer the person's likely next message. One driver reports
it through `onPromptSuggestion`, however it was made; `SessionManager` holds it, withdraws it when
the session moves on, and sends it to the control plane.

Claude Code decides for itself when to suggest and calls `onPromptSuggestion` directly. For every other
provider the runner asks, once per turn, with the parts in `apps/runner/src/prompt-suggestion-request.ts`:
one prompt, one parser for its JSON answer, and a 30-second limit without a retry. A driver adds two
methods:

- `canRequestPromptSuggestion()`: whether this process can answer now. It turns false for good once the
  provider shows it can't.
- `requestPromptSuggestion({prompt, signal})`: ask beside the conversation, without changing it, and return
  `{text, usage?}`. Return `text: null` for an answer that tried to use a tool. Stop at once when `signal`
  aborts, and never make the next turn wait. Report `usage` even when the answer is not used.

ACP turns never emit `token_usage`, so no turn's record would ever carry a suggestion's usage there. For
those sessions the runner reports it at once, or at its next start, in a record of its own.

Set `supportsPromptSuggestions` in the installation's capabilities, and add the agent to
`apps/web/src/prompt-suggestion-agents.ts`. A provider that reports background work some time after a
turn also implements `providerActivitySettled(signal)`, which answers only once it knows: a check that timed
out, failed or returned something unexpected is no answer, and until a later one tells, an automatic turn gets
no suggestion. `signal` aborts when that turn's offer is withdrawn: answer true then and drop the wait.
A driver that sends the whole conversation again, to a provider that may not cache it, also implements
`promptSuggestionModel()`. After two requests in a row for one model that report no cached input, the session
makes no more until that model changes, also after a relaunch. Antigravity's requests never read the cache,
but they send only a short excerpt, so its driver leaves this out.

The request needs protocol 450 on both ends:

1. The runner sends `prompt_suggestion_ready` once a turn has succeeded and nothing is queued, held or
   waiting for the person. A turn that started by itself must also leave no provider background work.
2. The control plane answers with `request_prompt_suggestion`, and only when the person's setting allows
   it and no budget over the session is reached. After a reconnect it first reads the history it missed,
   which alone says what the last suggestion cost: the session's own, and under a daily budget or a
   campaign's cost ceiling also that of the person's other sessions active today or of the campaign's
   members. A history that can't be read, for example on a machine that is offline, holds the request
   back. For a turn that started by itself, it also waits until no child session at any depth, no review
   the session asked for, and no parked pull request watch is still active. The control plane's 5-second
   sweep notices that they have ended.
3. Whatever withdraws a suggestion also aborts a request in progress. A late answer is dropped.

A request's usage counts toward the session's, the person's and the campaign's totals and nothing else:
context use, turn counts and last-turn figures ignore it, and it never pauses a session or raises a card
by itself, even without a rate. The runner stores it with the session, and the next `token_usage` event
of a turn's own carries it in `promptSuggestions`, beside that turn's figures: each entry has its own `id`,
the time it was spent (`at`) and its amounts. One event means one price and one budget check for both. If
that record can't be written, the turn's own figures are written alone and the suggestion's wait. When
the session ends first, or its turns report no usage, an event without usage of its own carries it (`promptSuggestionUsageOnly`), which
gates nothing. What it cost stays out of every later card and stop as well, such as those of a reconnect,
until the next real usage under that budget, or a message to that session, which meets the whole total. An idle session's totals can
lag by its last suggestion, and until that is reported no further request is made. The event is the only
record: the runner's own totals, snapshots and campaign checkpoints leave it out
(`docs/usage-cost-aggregation.md`). An older control plane stores it without counting it, and the next
version that knows suggestions counts it then.

**Codex** uses the experimental `thread/sample` on the session's own app-server, from Codex 0.179.0,
with the finished turn as `expectedTurnId`, `effort: "low"`, `disableMcp: true` and
`threadSource: "wollipog_prompt_suggestion"`. Codex answers from a hidden copy of the thread, runs no
tool, and returns no text when the model tried to use one. `thread/sample/cancel` stops a request. An
unknown method, refused parameters or an answer in another shape turns suggestions off for that
process; a declined turn does not. Codex does not report the tokens of a request that was canceled or
failed, so no total includes them.

Measured with codex-cli 0.179.0 and `gpt-6.3-astra` in a throwaway project, 2026-12-28: three requests
took 2.3 to 2.9 seconds, with about 14,220 input tokens (82% cached at first, then 99.98%) and 24
output tokens each. The saved history was identical before and after. A cancellation ended a request
within a millisecond, and `turn/start` was acknowledged in 4 ms while one ran.
`pnpm probe:codex-thread-sample` checks the same contract without an account.

**Pi** is asked through the runner's Agent Control extension, inside the session's own Pi process and with
its model, provider and credentials. It needs a bridge that discovery verified and Pi 1.10.0 or later, the
first release this was checked with.

1. When a run has settled, the extension opens an `input` dialog that carries this launch's security nonce.
   That is its offer, and Pi does not wait for the answer. The driver keeps it until the next message, and
   never shows it as a question.
2. Accepting it sends the prompt. The extension takes the session's messages from
   `buildSessionProjection()`, which include the system prompt and the tools, converts them with Pi's own
   `convertToLlm`, adds the prompt, and calls `modelRegistry.streamSimple` with the model, thinking level,
   thinking budgets and session id of the last reply. `disableContinuation` and the `sse` transport keep the
   conversation's own provider state out of it, and Pi does not retry it.
3. Once the request is built, a second dialog asks whether it is still wanted. Nothing is sent without a yes,
   so one that was canceled in the meantime never starts. A third dialog stays open while the request runs.
   Answering it cancels the request, and so do a new run and the end of the session.
4. The answer and its usage come back through `ctx.ui.setStatus`. A tool call is never run and gives no text.
   Pi has often counted nothing for a request that was canceled, so no total includes it.

Nothing is written to the Pi session.

**With any other extension loaded, Pi gets no suggestions.** Another extension can take content out of a
request by returning a different payload from `before_provider_request`. Pi 1.10.0 loads the runner extension
first and shows it neither that payload nor who has such a hook, so a suggestion could send what was removed.
At `session_start` the extension therefore asks which extensions Pi loaded into this session, and makes no offer
when there is another. Those built into Pi use none of the request hooks and don't count. The answer comes from
`getExtensionPaths()` of Pi's public `ExtensionRunner`, not from the disk, so files changed or deleted since don't
matter. No context hands that object out: the extension replaces `ExtensionRunner.prototype.hasUI` while it reads
`ctx.hasUI` once, and puts it back in the same step. A Pi where that finds no runner gets no suggestions.

Before the request, the extension also has Pi build the last one again from the session, stopping it in
`onPayload` before anything is sent. The payload and headers must equal those of the last request, or no
suggestion request is made: Pi compacted the conversation, or image blocking left something out.

Pi's package name does not resolve in an `.mjs` extension, so the extension loads Pi's public module from
beside its executable. Pi as a standalone binary, or started by another program, has none there and gets no
suggestions. `pnpm probe:pi-assumptions` compares the two requests of a real Pi.

**Google Antigravity** can't answer beside a conversation, and a second session with a copy of one read
nothing from the prompt cache. So `apps/runner/src/antigravity-suggestion.ts` makes each request in a
conversation of its own, from agy 1.6.7:

- It launches the executable and credential context a session would, as `agy acp --agent
  wollipog-suggestion`, in an empty folder under the runner's data directory. A file that changed since its
  version was checked isn't launched, and the setup checks it again. Sessions on a container or cloud target
  have another executable and account, so they get no suggestions. The agent's definition in that
  folder has no tools, no MCP servers and none of agy's default components. agy runs its default agent, with
  tools, when it doesn't know an agent's name. So any tool call, permission request or other request from
  agy is refused, cancels the prompt and makes the answer `text: null`.
- It sends an excerpt (`conversation-excerpt.ts`) with the shared prompt: the person's messages and the
  agent's own replies, at most 9 messages and 12,000 characters as encoded, marked as untrusted data.
  The end of the last reply is always in it.
- It selects `gemini-4-hydrogen-low` and goes on only when agy confirms that model and level. The row
  advertises `supportsPromptSuggestions` only when the setup's check found the model, and no other model,
  account or provider is ever used. When agy refuses the model all the same, suggestions stay off until the
  runner restarts.
- agy saves a conversation as soon as `session/new` opens it. Its id is written to
  `antigravity-suggestions/cleanup/<id>` in the data directory before the excerpt is sent. Once the process
  has ended, `agy conversations clean --yes <id>` deletes that conversation alone. The record goes only when
  agy says that it deleted one conversation or doesn't know that id. Until then the deletion is repeated
  after 30 seconds, 5 minutes, 30 minutes and then every hour, also after a runner restart. While 20 wait,
  no new requests are made. Deleting needs no sign-in, so it also works while the account is signed out.
  agy can't delete anything under runner-owned bwrap or Seatbelt isolation, where its state is read-only, so
  there are no suggestions there.

Measured with agy 1.6.7 and a signed-in account on Linux, 2026-12-31, with a harmless conversation: six
requests took 2.8 to 4.1 seconds from process start to answer, most of it spent opening the conversation.
A short conversation used 742 input tokens and one with a very long reply 2,052, with 91 to 151 output
tokens, mostly thinking, and nothing from the cache. agy's default agent used 13,948 input tokens for a
one-line prompt. A cancel ended a running prompt within 5 ms, with its usage once the model had started.
That account's saved conversations were read-only in the test, so deleting was checked with real agy in a
throwaway home with a local stand-in for the model: it took about 0.1 seconds, also worked after a killed
process, and left the other conversations. Looking up an id among many thousands of saved conversations took
1.2 to 2.9 seconds.

Known gaps: agy keeps a transcript of the request in `brain/<id>/` in its own state directory (about 16 KB,
with the excerpt), as it does for every conversation, and `conversations clean` doesn't remove it. A runner
killed between `session/new` and its answer leaves one empty conversation whose id nobody knows. One that
is stopped cancels the request and waits up to 3 seconds for its id and usage. Nothing is guessed at or
deleted by age, size or title.

## 2. ClaudeCodeDriver — native `claude` (subscription)

Drives the `claude` binary in streaming print mode. This is the priority driver: it makes
subscription Pro/Max Claude work without a Console API key.

### 2.1 Auth (per-spawn env)

Prefer subscription OAuth. Provision once on the machine with `claude setup-token` (mints a ~1-year
token); the driver spawns with `env.CLAUDE_CODE_OAUTH_TOKEN` set and **`ANTHROPIC_API_KEY` deleted
from the child env** (in `-p`, an API key, if present, always wins). Do **not** pass `--bare` (it
ignores `CLAUDE_CODE_OAUTH_TOKEN`). Discovery uses `claude auth status`, whose current output is
JSON, and retains only bounded auth-method/provider/subscription labels. Email, organization fields,
command output, and credential values are discarded.

### 2.1.1 Installed capability and readiness discovery

Protocol v30 probes the exact resolved launch in each native/WSL context with `--version`, `--help`,
and `auth status`. Effort levels and permission modes are advertised only when that installation's
help enumerates them. The stream-json input requirement is verified independently; the undocumented
stdio-control and image-block contract is enabled only at the regression-tested 2.1.205-or-newer
compatibility floor. Readiness also requires the driver's implicit `acceptEdits` fallback to be
enumerated. A stale value explicitly submitted by a client is rejected, while an older persisted
session is healed if a CLI update narrows its modes or effort levels. The runner checks the same
advertised capability immediately before constructing argv.
[Claude Code Assumption Probes](claude-assumption-probes.md) re-measure the floors, hooks, control
channel and transcript layout against each release without credentials.

`AgentDefinition.claudeCode` reports ready/unauthenticated/unsupported/unavailable state, how the
binary was resolved (ordinary PATH, common directory, version manager, or login shell), and a safe
billing classification: subscription, API, Bedrock, Vertex, gateway, or unknown. Explicit per-agent
auth environment changes the classification from safe presence/enablement checks; values never enter the
diagnostic. Rediscover refreshes the result, and the runner repeats discovery every five minutes so
a CLI self-update changes capabilities without a runner restart.

Cloud-provider flags follow Claude's documented credential precedence ahead of direct API/OAuth
configuration: [Claude Code authentication](https://code.claude.com/docs/en/team#authentication-precedence).

### 2.2 Effective Model and Effort

Before launching a session that advertises both model and reasoning-effort controls, Wollipog
resolves and persists a concrete pair. Explicit selections win, followed by a concrete
harness-advertised default, then the preferred driver pair (Claude Opus 5 with High effort or
GPT-5.6 Sol with High effort), then a deterministic compatible advertised fallback. Unsupported
persisted values are healed on the next configuration change or prompt. If no compatible concrete
pair exists, submission is rejected with a rediscovery or selection hint instead of launching an
ambiguous Default.

The resolved values are passed explicitly to the driver and shown in both the composer control and
pinned summary. Effort names use presentation labels such as **Extra High** rather than raw tokens
such as `xhigh`.

### 2.3 Spawn command and persistent process

The default is one persistent process per session. The `WOLLIPOG_CLAUDE_PERSISTENT=0` circuit breaker
uses one process per turn with this base argv:

```
claude -p \
  --output-format stream-json --verbose --include-partial-messages \
  --session-id <uuid> \                         # turn 1; --resume <uuid> on later turns
  --model <alias|id> \                          # from DriverConfig.model (omit if unset)
  --effort <discovered-level> \                 # from DriverConfig.effort (omit if unset)
```

plus per-mode flags (`claudePermissionArgs`). New sessions persist `auto` when the
connected installation advertises it, or `acceptEdits` as the compatibility fallback. Existing
sessions whose persisted `permissionMode` is unset retain the driver's `acceptEdits` fallback and
are not migrated automatically:

| `permissionMode` | extra argv | prompt delivery |
|---|---|---|
| `default` (ask everything) | `--input-format stream-json --permission-prompt-tool stdio --permission-mode default` (named explicitly: left flagless, 2.1.296 starts an auto-capable model in `auto`, #3849) | stream-json user message on stdin; stdin stays open for approvals |
| `auto` | `--input-format stream-json --permission-prompt-tool stdio --permission-mode auto` | same — mode rules classify first; the stdio channel catches escalations so a blocked headless turn settles gracefully |
| `acceptEdits` / `plan` / `bypassPermissions` | `--permission-mode <mode>` | plain-text stdin; with images: + `--input-format stream-json` (prompt as a stream-json message, stdin closed immediately — no approvals) |
| the same fixed rules, **structured Orchestrator** | `--input-format stream-json --permission-prompt-tool stdio --permission-mode <mode>` | same as the channel modes — the fixed rule still decides everything it can decide itself, and the channel catches only what a headless fixed-rule turn would otherwise refuse ("This command requires approval") |

The Orchestrator supplement (`claudeRoutineControlChannelMode`) exists because the routine-operation
contract is a runner-side classifier reached only over that channel: without it, `gh issue view` in
Accept Edits is refused for want of a human, which is what the role exists to avoid. It grants
nothing by itself — the CLI never consults the channel for a decision its own rule makes (an Accept
Edits file edit, a common file command, anything `bypassPermissions` allows), and a request the
contract does not authorize is answered with the refusal the mode would have produced, never with a
new approval card. `AskUserQuestion` is not a tool authorization and still reaches the human.

All argv tokens are quote-safe simple strings (no user prompt or JSON on argv). This keeps multiline
text and `cmd.exe` metacharacters out of the Windows command line.

- Spawned via `spawn.ts` (`shell:isWindows` handles the `claude.cmd` shim; `killTree` reaps the tree —
  for WSL-bridged agents it launches under `setsid` as a process-group leader and `kill -- -<pgid>`s the
  whole group inside the distro, since `taskkill` only sees the `wsl.exe` relay, not the Linux agent).
- `cwd` = worktree path when isolated, else workspace path. Session-id resume is scoped to cwd + its
  git worktrees, so always spawn from the same `cwd`.
- Configured-account switching preserves the same conversation id and working directory. Outside
  Bubblewrap, the runner copies that conversation's `projects/<project>/<id>.jsonl` and its exact
  subagent-history directory to the chosen account's `CLAUDE_CONFIG_DIR` after retiring the previous
  provider and before accepting another prompt. A durable runner-private source-home marker keeps
  interrupted transfers recoverable. Credentials, account configuration, and unrelated histories
  are not copied. Switching back refreshes the original transcript with intervening turns.
  Bubblewrap already mounts the same session-owned projects store across credential homes.
  Switching before the first turn pins history to the account where that turn will run. For a
  legacy failed switch, selecting an account that already owns the exact conversation can resume
  its existing history when the prior home has none. Configured home aliases and already shared
  projects stores continue to work without copying a store onto itself.
  Codex exec and app-server follow the same account-handoff lifecycle: copy the exact saved
  `rollout-…-<thread-id>.jsonl` from `sessions` or `archived_sessions`, plus descendant rollouts
  identified by their session metadata. Codex credentials, SQLite indexes/memory state, and
  `memories` files stay with their account. The selected CLI discovers the copied rollout under
  its own home; the runner does not transplant another account's database. App-server allocates
  an id before persisting its first rollout, so a durably marked, unused allocation can be
  recreated under the selected account before its first prompt. Once provider-visible activity
  exists, absent saved history fails safely and never becomes a fresh thread.
  This transfer does not opt accounts into sharing additional saved memories: native Claude
  project-memory directories and Codex memory files are not copied. Existing Bubblewrap storage
  remains session-owned; its shared Claude projects mount also contains project auto-memory,
  whereas Codex's memories remain outside the shared sessions mount. A future memory-sharing
  option must define consistent scope and behavior across these isolation modes. Conversation
  history still includes any memory already injected into it, and the selected provider can
  learn from that continued conversation according to its own memory settings.
- **stdio control protocol** (interactive modes): when claude needs permission for a tool it writes a
  `control_request` JSONL frame on stdout —
  `{"type":"control_request","request_id":"<id>","request":{"subtype":"can_use_tool","tool_name":"Bash","description":"…","input":{…}}}`.
  The driver stashes `request.input`, emits a `permission_request` event, and on `resolvePermission`
  answers with a `control_response` frame on stdin. Allow:
  `{"type":"control_response","response":{"subtype":"success","request_id":"<id>","response":{"behavior":"allow","updatedInput":<the stashed input, echoed verbatim>}}}`;
  deny: same envelope with `{"behavior":"deny","message":"The user declined this tool call."}`. An
  unrecognized `control_request` (unknown subtype) is never silently ignored — the driver emits a
  stderr canary and auto-declines with
  `{"subtype":"error","request_id":"<id>","error":"unsupported control request"}` so the turn cannot
  park (the stdio channel is the undocumented Agent SDK protocol; a CLI release could reframe it).
- **Interactive stdin lifecycle**: the prompt is written as a stream-json user message, then stdin
  stays open for control_responses; the `result` handler closes it. A deny does **not** end the
  turn — claude is told the user declined and adapts.

The Claude driver starts one
`claude -p --input-format stream-json --output-format stream-json` process per active session by
default and treats every terminal `result` as a turn boundary without closing stdin. The existing
SessionManager queue remains the single prompt serializer. All approval and AskUserQuestion
`control_response` frames share that stdin channel, and text, slash-command, multiline, and image
messages use the same user-message envelope. `WOLLIPOG_CLAUDE_PERSISTENT=0` opts out to the
one-process-per-turn `--resume` path.

Verified Claude Code installations (currently 2.1.241+) that advertise both stream-json input and
`--replay-user-messages` also expose active-turn steering. The persistent launch adds that replay
flag, and each steer uses a runner-minted top-level `uuid`. Only Claude's matching
`type:"user", isReplay:true` frame for the same session, turn, process, and transport generation is
an acceptance receipt. A pipe write is never acceptance: timeout, process loss, turn completion,
or lifecycle cancellation before the replay stays **Uncertain** and is never automatically
replayed. Persistent opt-out and a circuit fallback publish a process-generation capability
revocation so the dashboard stops offering Steer while that active transport is one-shot, without
overwriting the installation's durable discovery capability. If an unacknowledged boundary steer
makes provider-turn ownership ambiguous, the runner retires that process; any in-flight background
work follows the existing orphan-and-recovery path rather than sharing a potentially misaligned
transport with the next prompt.

The lifetime policy is quiescence-aware and fail-safe:

- Model, effort, permission-mode, cwd, or launch-arg changes reap the idle process and resume the
  same Claude session with new argv on the next turn.
- `WOLLIPOG_CLAUDE_PERSISTENT_IDLE_MS` controls quiescent idle eviction (default 60 minutes). `0` means
  never evict; any safe integer of at least 30 seconds is honored without an upper clamp. Invalid
  or sub-minimum values are rejected with a runner diagnostic.
- `Agent`/`Task`, `Monitor`, `Workflow`, and background shell launches enter a per-session pending
  set provisionally. A provider task lifecycle event or structured async-launch result promotes
  the entry; otherwise the launch tool's plain result releases it so tools without a lifecycle
  coordinate cannot pin the session forever. Provider task lifecycle messages clear promoted
  entries. Before eviction, the driver also reconciles
  Claude's `<temp>/claude/<project>/<session>/tasks/*.output` artifacts against the provider
  transcript. Startup fallback reads native and WSL stores in their own execution context;
  ambiguous, unreadable, or oversized ledger evidence keeps work pending.
- Each promoted managed job is persisted before the launch result can detach it, including its
  provider identity, parent runner turn, Machine/workspace/execution context, launch type, timing,
  and a bounded runner-local output reference. Jobs from one parent turn form a barrier. When the
  final job in that barrier becomes terminal outside its parent turn, the runner durably queues one
  synthetic continuation and the UI moves from **Waiting on External Job** to
  **Follow-Up Pending**. Claude's stdin-write callback is the acceptance boundary; definite
  pre-acceptance failures remain retryable, while accepted or uncertain submissions are never
  replayed. Cancellation before the write callback is treated as uncertain rather than replayed,
  because the provider may have received the bytes before local acknowledgement. A stable
  continuation id and durable structured delivery event let startup reconcile a persisted assistant result
  without submitting another provider turn; that bookkeeping marker is hidden from the rendered
  timeline. Protocol v82 also sends a projection-safe, bounded job inventory to the control plane;
  provider context, local paths, and output references stay runner-local.
- Protocol v83 sends bounded provider-neutral terminal summaries (`id`, launch type, status, and
  terminal time) in both the synthetic continuation prompt and the structured delivery proof.
  It also explicitly classifies every provider as **Managed** or **Untracked**. Untracked is a
  capability warning, not evidence that a detached process exists: Wollipog does not invent a job,
  cancellation result, timeout, or recovery promise when the provider exposes no lifecycle signal.
- The control plane mirrors job facts monotonically and keeps separate durable timestamps for
  runner result persistence, transcript projection, notification queueing, and authenticated
  dashboard observation. Managed completion also creates one durable Web Push outbox row per
  authorized subscription. Push-service 2xx acceptance, service-worker display, and user click are
  separate receipts; retries resend only the encrypted notification and never replay a provider
  continuation or arbitrary side effect. Each job mirror retains the exact Machine, workspace, and control-plane
  Location observed at registration without exposing its provider context or output reference.
  A present v82 inventory is authoritative: jobs missing from a later inventory become inactive
  audit tombstones, preventing stopped work from resurfacing as a watchdog after same-session
  restart. An absent inventory still means an older runner and preserves the last known facts.
  Structured delivery events are reconciled in the same transaction as
  live or hydrated transcript events, so reconnect and control-plane restart converge without
  resubmitting a provider continuation. Dashboard observation is only a receipt for the session
  projection; it does not claim an OS notification was displayed or a human clicked it. Incomplete
  required stages remain visible as **Background Delivery** watchdog badges. Dashboard observation
  frames are admitted through a bounded per-connection rate window before authorization and
  database work.
- `WOLLIPOG_CLAUDE_PENDING_MAX_MS` is a leak backstop for pending work (default seven days; `0` means
  unlimited). Hitting it writes a durable orphan marker before eviction.
- `WOLLIPOG_CLAUDE_HANDOFF_WAIT_MAX_MS` bounds how long a queued worktree or provider-account
  handoff waits on pending work (default 60 minutes; `0` disables the bound). It is counted from
  when a prompt began to wait behind the handoff, not from when the job started, so it never ends
  work nobody is waiting on. Past it, between turns, the driver reads task receipts (a job that
  already finished is recorded as completed), then retires the process with the same graceful stop
  and records every remaining job as `killed` and runner-ended instead of orphaned, so no recovery
  turn relaunches it. An ended job's task file never gets a completion marker, so its id is
  tombstoned in the driver and in the session's recovered-task ids: no later receipt read revives
  it as unfinished work. The driver's own tombstones end with its process, so every relaunch (the
  handoff's move, a restart) passes the new driver the ids of every job the ledger already records
  as ended. Claude can deliver the dead task's queued `stopped` notification to the new process;
  without those ids, the driver would record it as pending and observed, which lifts the session's
  tombstone and holds the next handoff on a job the session lists as killed (#3752). An
  agent-authored `hold.json` does not extend this bound: the prompts it
  would hold are someone else's. See Queue Holds in [agent-control.md](agent-control.md).
- Claude reports a stopped task as a `task_updated` patch to `killed`, then a `stopped`
  `task_notification`. It sends the same pair when the runner stops the task, when the model stops
  it with its own `TaskStop` tool, and when Claude kills every task because its stdin closed.
  A provider-initiated `killed` patch also ends a shell job (including an unclassified job moved
  to the background after a foreground timeout) while its persistent transport's stdin is still
  open. An explicitly classified shell job's `stopped` notification is sufficient at that same
  live boundary. Both provider and tool-use identities are tombstoned so trailing notifications,
  repeated launch results and markerless output files cannot revive it (#3204).
  A model stop counts when its report arrives while that `TaskStop` call
  naming the task has not yet returned. The job is recorded as `killed`, not runner-ended, and
  tombstoned like the jobs above, so the trailing `stopped` report and a restart's receipt read
  cannot revive it. A stdin-close kill, an unrequested agent/workflow kill, or an ambiguous
  `stopped` report for an unclassified task leaves the job pending for orphan recovery.
  A successful recovery turn that does not re-observe a seeded task records that task as killed
  without another continuation, rather than leaving an unfinished durable row. A live re-observed
  task stays pending. Historical `stopped` text alone remains insufficient proof of termination.
  Before returning an unconfirmed single-job stop, the driver inspects that job's durable terminal
  receipts. A receipt settles it as already finished with its actual terminal status, without
  attributing a stop to the requester. A concurrent live report or transport replacement invalidates
  that read; a bare successful `stop_task` response still proves nothing.
  Receipt-settled agent/workflow ids remain resumable. A later unexpected provider exit does not
  revive a shell job whose termination was already observed; it orphans only jobs without terminal
  evidence, while the killed shell's result remains due through its normal continuation.
  A report that carries out a runner stop already answered `unconfirmed` is marked
  `stopConfirmedLate`, so the job keeps the actor who asked (#1849); while a model `TaskStop` call
  naming the task is outstanding, that call counts as the cause and no actor is recorded.
  When the report arrives in the provider turn that made the `TaskStop` call, the model already
  knows the job ended. The job is then marked `stoppedByModel` and requires no continuation, even
  when an earlier turn launched it (#1855). It is settled when that runner turn completes, or at
  once in a provider-initiated turn. It is not named in its siblings' continuation, and it never
  starts an automatic turn of its own. If the runner turn is cancelled or fails, the model may never
  have seen its stop succeed, so the job gets its continuation back. It still waits for any
  unfinished sibling from its launching turn, and it gets a continuation id of its own, because a
  sibling's continuation may already be queued without it. A call that a cancelled or failed turn left without a result still ends the job, but it
  keeps the ordinary continuation rule.
  Historical reconciliation also recognizes a durable successful `TaskStop` tool result correlated
  by tool-use id with its assistant call and exact task id. Failed, missing-task, unmatched, quoted,
  or unreadable receipts prove nothing; a later launch/resume invalidates an earlier stop, including
  a resume racing the stop response. Startup and reconnect inspect retained unfinished rows even
  without task artifacts or aggregate background state. Confirmed model stops become killed and
  settled without launching a recovery turn. Existing orphan markers stay with normal orphan
  recovery, which inspects both pending task ids and retained unfinished job rows, then queues any
  finished siblings released by the stop. Unknown pending work stays unresolved until provider
  evidence settles it. When automatic recovery is disabled or blocked, receipt repair still runs
  read-only without queueing a return step or launching a provider. A retained parent turn id
  alone never authorizes historical resubmission. Results without a queued return step retain
  explicit recovery even when their parent turn is known. The Background Work notice explains
  this uncertainty and exposes an explicit, confirmed Restart Session recovery through More Actions.
  Restart ends every job and follows the existing result-carrying and at-most-once continuation
  rules. Repairs emit
  `historical_claude_jobs_reconciled` with entry point, correlation id, and job counts, without
  transcript contents.
- Eviction and runner-shutdown stops send EOF first and allow five seconds for a clean exit before
  `killTree` reaps the remaining native or WSL process group; explicit Stop and cancellation kill
  immediately. A stop with pending work writes the
  same orphan marker. Runner startup, session adoption, and client reconnect discover markers or
  incomplete task artifacts. Manager-owned sessions dispatch a synthetic continuation without a
  user prompt; a newly external-adopted session only shows the orphan state until its first
  explicit user prompt transfers recovery authority to the manager.
- Detached or external work is observable only when the agent leaves a harness-visible `Monitor`
  or background shell waiter. As an escape hatch, `<manager-session-dir>/hold.json` may contain
  `{"expiresAt":<future Unix epoch milliseconds>}`; valid holds suppress eviction until their TTL,
  bounded by `WOLLIPOG_CLAUDE_PENDING_MAX_MS` unless that ceiling is disabled, while expired, invalid,
  or unreadable holds are logged and ignored.
  Arbitrary provider-opaque detachment remains explicitly **Untracked** and is never promised an
  automatic continuation. This boundary is the same for local, SSH-hosted, native Windows, and WSL
  sessions; transport placement does not manufacture provider lifecycle evidence.
- A prompt write may restart/resume once only before Node acknowledges the stdin write. After that
  acknowledgement boundary, a terminated or malformed stream fails the active turn and the prompt
  is never submitted automatically again. The next distinct prompt gets one persistent `--resume`
  recovery attempt; another transport failure opens a per-session circuit breaker and later prompts
  use the proven one-process-per-turn `--resume` fallback.
- **Prompt suggestions (#5538).** When discovery found `--prompt-suggestions` in the CLI's help and
  the session may have suggestions, the persistent launch adds `--prompt-suggestions=true`. Claude
  does not start with a flag it does not know, so each process start checks that the executable is
  still the file discovery inspected. A configured wrapper, a container or cloud target, and a CLI
  replaced since discovery launch without the flag; the last one also asks for rediscovery. WSL
  sessions never have it, because the runner cannot check a file there without blocking on
  `wsl.exe`.
  The setting is read at each process start too and is not part of the reuse fingerprint, so a
  change waits for the next process. Claude then may send `{"type":"prompt_suggestion","suggestion":"…"}` after a
  turn's `result`; it decides when, and Wollipog adds no timing rule. The driver keeps the turn id
  at the `result` and reports the suggestion for that turn. A frame during a turn, or one that is
  not a single line of 1 to 240 characters, is dropped without a diagnostic. The one-shot transport
  closes stdin at the `result`, so it never asks. Measured on 2.1.354 with Haiku 5.5: frames came
  0.7 to 1.1 seconds after the result, with no other frame between turns. The suggestion's tokens
  and cost are in the next `result`'s cumulative `modelUsage` and `total_cost_usd`, but not in its
  per-turn `usage`; after a resume they are in the restored total. The checkpoint differences below
  therefore account each suggestion once, and nothing else may add it.
- Other events received without an active turn, including stray terminal results, are ignored with a
  diagnostic. Only the single active turn can consume its next terminal result, so output from turn
  N cannot settle turn N+1.
- Claude `modelUsage` and `total_cost_usd` include the whole query tree. In CLI 2.1.277+ they
  restore cumulative conversation totals on resume and fork; older CLIs scope them to the process.
  Each process's `system/init` `claude_code_version` decides that scope, overriding the version
  recorded at launch; a total whose baseline cannot be proven is marked incomplete rather than
  billed as a delta (#4069). The driver subtracts raw per-model checkpoints and reconciles the prefix a replacement process
  will restore with a zero-inference local `/context` probe. Against a v216+ control plane each
  completed top-level request is also published live as an unaccrued `provisional` record, closed by
  the next checkpoint or republished when none can cover it, so a running or interrupted turn is not
  invisible until a result, and cost guardrails count its estimate. See `usage-cost-aggregation.md`.
- All three lifetime controls are runner-only and are scrubbed from native, WSL, and standalone
  TUI child environments.

### 2.3.1 Per-session policy hook transport

`WOLLIPOG_CLAUDE_HOOKS=1` enables the default-off Phase 3 transport for native Claude Code agents in
fixed-rule permission modes (`acceptEdits`, `plan`, and `bypassPermissions`) after the connected
control plane acknowledges the required protocol version. Phase 3b does not advertise `hook` as an
elicitation transport because a matched `ask` cannot reach a user until Phase 4. Interactive
`default`/`auto` modes retain their stdio-control approval channel. WSL, container, cloud,
and old/unknown control planes do not receive this transport.

Before session persistence, the runner writes
`<dataDir>/hooks/<runnerHash>/<sessionId>.settings.json` with mode `0600` and appends
`--settings <file>`. The file adds `PreToolUse`, `PostToolUse`, and `UserPromptSubmit` command
hooks that re-enter the same runner executable as `--policy-hook`. SEA and Node/tsx launches share
the same runner-reentry resolver used by `--agent-control-mcp`; secrets never appear on argv. The
runner-wide credential is never exposed to Claude. Instead, the runner creates an independent
per-session hook token file, sends only its SHA-256 binding over the authenticated runner socket,
and the settings environment carries that file reference plus bounded control-plane/session paths.
The control plane accepts it only for the exact live Claude session and exact policy-hook route;
session deletion cascades the hash binding. It returns a positive or negative registration
acknowledgement. The first sidecar waits for a positive acknowledgement before sending HTTP.
A delayed acknowledgement from a negotiated control plane remains fail-closed; a negative
acknowledgement opens the local circuit and emits no permission decision. Until the current
credential's registration is answered, the runner sends it again each time it registers with a
control plane and every 2 seconds, so a frame lost in a reconnect does not leave the hook failing
closed and its circuit open. An acknowledgement or rejection stops the retry, as does removing the
session; a rotated credential replaces the superseded one, which is never sent again. An answer
that names a superseded or removed credential is ignored, so it can neither ready nor revoke the
current one. Old control planes never receive hook settings because they do not advertise the
required registered-frame capability.

The sidecar sends a content-minimized authenticated request to the exact active session. It drops
transcript paths, cwd, prompt content, arbitrary tool input, and credential values; only provider
session id, mode, tool-use id, tool name, and normalized path/network/branch selectors can cross.
No matching manager policy defers to provider behavior. A matched `allow` or `deny` round-trips to
Claude in every permission mode. A matched `ask` preserves the existing Claude stdio approval flow
in `default` and `auto`. In `acceptEdits`, `plan`, and `bypassPermissions`, the same `PreToolUse`
hook process polls a durable control-plane decision until a dashboard user allows or denies it.
The provider turn is not cancelled and no runner `resolve_permission` message is used.

Only one approval card is visible per session. Concurrent fixed-rule asks enter a durable FIFO queue;
other concurrent hooks wait behind the turn-wide barrier and re-evaluate when it clears. Identical
hook retries use a deterministic request id and cannot duplicate the card or audit. `askTimeout`
starts when a policy matches, is optional, and is reconciled by the control plane after restart as
well as during live polling. Expiry denies with a distinct `timed_out` audit outcome. Terminal
session/runner state aborts every open hook decision fail-closed. Terminal decision-cache rows are
pruned after seven days; the content-minimized governance audit remains append-only.

**Background Linux SSH (v452).** Only an opted-in service with a policy snapshot for the
session evaluates requests locally during an outage. The control plane filters the rules by
organization, machine, workspace and agent, sends replacements at registration and launch,
and refreshes connected runners when rules change. The runner keeps that last copy in memory.
Editing or deleting a rule during a partition cannot revoke an offline allow until rejoin.
A connected control plane remains authoritative. Older peers, connection-tied runners and
sessions without a snapshot keep the transport behavior below.

Codex and Claude provider requests use one-time options only. An unmatched request or an
ask stays with the original provider. Authentication and campaign permissions that need a
fresh check cannot be granted from the cache. A Claude hook uses its session credential at
the private tunnel even when the provider starts offline. A local deny stays in force on
every invocation. No match defers to Claude, except that campaign shell tools must wait
for the control plane to check merge holds. Fixed-rule asks poll on the same invocation
through the outage. A lost connection alone does not abandon a pending card. Explicit
deadlines still deny, and stopping the session ends the wait.

The runner saves decision receipts in its private data directory before answering. It
replays them on registration before buffered permission events and removes them after
acknowledgment. Decision History identifies decisions made while disconnected. The
control plane deduplicates repeated receipts and only restores a waiting hook for a live
invocation.

Acknowledged `PreToolUse` transport/malformed failures return a structured deny. `PostToolUse` and
`UserPromptSubmit` failures return an empty non-blocking response. Three consecutive transport
failures open a per-session circuit: the triggering pre-tool call still fails closed, then later
processes omit the managed `--settings` pair and continue with provider-native behavior. After a
30-second cooldown, the sidecar or next process performs one half-open re-probe; success closes the
circuit and failure reopens it. Open and recovery transitions produce content-free governance
audit entries. Once a durable ask is accepted, transient poll failures retry with bounded backoff
and do not open the circuit or release the suspended tool. Successful terminal round-trips reset
the consecutive-failure count. Circuit and settings files are removed with the session and swept
on runner restart. The runner-hash namespace prevents one same-account runner's startup sweep from
deleting another runner's live hook files, and self-describing managed settings let forks strip a
hook inherited from a different runner identity without classifying arbitrary user settings as
manager-owned.

Native hooks are a cooperative same-user governance mechanism, not an OS isolation boundary.
Claude and its shell tools run as the runner account and can read and write hook environment/state;
a deliberately adversarial process can write the circuit file to disable enforcement or enumerate
sibling files owned by that account.
Per-session binding limits accidental credential reuse and no hook credential authorizes any other
API route, but adversarial same-user integrity requires a future sandbox/broker boundary.

Every Claude process boundary checks the exact persisted settings path. A protected template heals
manual deletion before one-shot first/resume turns, persistent restarts, and fork bootstrap.

This rollout follows Anthropic's documented Agent SDK streaming-input contract while keeping the
CLI transport and subscription authentication unchanged. It does not migrate to the TypeScript SDK;
that decision remains Phase 2.5.

### 2.3.2 Managed worktree guard and permission-mode preservation

A session that owns a runner-created worktree must never let the provider remove, retire, or
corrupt it (`commandTargetsManagedWorktree`, apps/runner/src/managed-worktree-protection.ts). That
veto is a security property: it applies in every permission mode, including Full Access, and
Claude's automatic classifier must not be able to override it.

The veto is enforced by a runner-owned `PreToolUse` command hook — the **managed worktree guard**
(apps/runner/src/managed-worktree-guard.ts) — which re-enters the runner executable as
`--managed-worktree-guard`. Measured against claude 2.1.270: a `PreToolUse` hook supplied through
`--settings` runs before EVERY Bash call in `auto`, `acceptEdits`, and `bypassPermissions`; a
`{"hookSpecificOutput":{…,"permissionDecision":"deny","permissionDecisionReason":"…"}}` stdout
document blocks the call with the reason shown to the model; exit code 2 with stderr also blocks
it; and a `matcher` of `"Bash"` scopes it without losing a call. The guard therefore sees every
command the classifier would otherwise decide alone.

Because of that, the launch uses the permission mode the user actually selected
(`protectedClaudePermissionMode(mode, protectionsPresent, guardActive)`), and the driver performs
no mode emulation and emits no mediation notice. The control-channel refusal in the
`control_request` handler is retained as defense in depth for `default`/`auto`; a double refusal is
harmless because Claude never reaches the control channel for a command the hook already denied.

- **The channel refuses only what holds wherever the shell is.** Claude's Bash tool keeps its own
  directory between calls and the `can_use_tool` request carries no cwd (measured on 2.1.270: the
  request has `tool_use_id`, `input`, and permission metadata only; the hook payload's `cwd` DOES
  follow the tool; Claude records `pwd -P` after each successful command and starts the next shell
  there; and it does not confine `cd` to the session directory). Judging a relative operand from
  the session directory refused `cd ..` from any subdirectory (#1333), and inferring the
  directory from command text does not converge — renaming the shell's own directory defeats it
  with no `cd` at all. So with the guard active, a top-level Bash request is judged from
  `PLACELESS_CWD`, a directory that is nowhere: refusals that do not depend on the shell's
  position survive (an absolute path to the worktree, an absolute `cd` followed by a relative
  removal), and the rest is left to the hook, which has already judged the command from the real
  directory. Since #1361 a subagent's request is judged from `PLACELESS_CWD` on the same evidence
  (next bullet). Only a mediated launch, which has no hook at all, keeps the session directory, so
  the false `cd ..` refusal remains only in that fallback.
- **Hooks cover a subagent's Bash calls, with the subagent's real directory (#1361).** Measured on
  claude 2.1.270 and on 2.1.277 (the version installed on this machine), by running headless Claude
  in a throwaway project with a `PreToolUse` hook that logged its payload, and comparing that
  payload against what each command's own `pwd` printed. Both versions behaved identically, over
  repeated runs:
  - A `PreToolUse` hook supplied through `--settings` DOES run for the Bash calls a subagent makes.
    Every subagent Bash call was hooked; none was missed. Measured both with a bare
    `"matcher": "Bash"` and with the alternation the runner writes (`MANAGED_WORKTREE_GUARD_MATCHER`,
    `Bash|Edit|MultiEdit|Write|Read|NotebookEdit|Grep|Glob` when this was measured; #1437 has since
    added Codex's `apply_patch`, which Claude has no tool by the name of); the two behaved
    identically, so the recorded result is the production configuration's.
  - The payload has the same shape as a top-level one and adds `agent_id` and `agent_type`
    (`"general-purpose"` here), which is how a subagent's call can be told apart in the hook. The
    full key set observed was `agent_id`, `agent_type`, `cwd`, `effort`, `hook_event_name`,
    `permission_mode`, `prompt_id`, `session_id`, `tool_input`, `tool_name`, `tool_use_id`,
    `transcript_path`. The guard uses these two fields only to name the subagent in a refusal
    (#1739), never to judge the call. It keys on `agent_id`, because Claude also sends `agent_type`
    for the main agent of a session started with `--agent`.
  - The payload's `cwd` is the directory the subagent's command actually runs in — verified call by
    call against the command's own `pwd` output, with no disagreement.
  - That directory is **not** the session directory. A subagent's Bash shell starts in the
    TOP-LEVEL shell's current directory: after the top-level shell had done `cd sub`, every
    subagent call ran in `<proj>/sub`.
  - Unlike the top-level shell, a subagent's Bash shell does NOT keep its own `cd` between calls —
    it resets to that inherited directory each time. After the subagent ran `cd sub && pwd`
    (printing `<proj>/sub/sub`), its next call ran in `<proj>/sub` again, and a following `cd ..`
    landed in `<proj>`.

  So the session directory is the wrong place to resolve a subagent's relative operand — with the
  top-level shell one level down, a subagent's `cd ..` stays inside the worktree while the
  session-directory check reads it as leaving: the #1333 false refusal, reproduced for subagents.
  The hook has the right directory and has already judged the command, so the channel treats a
  subagent's request exactly like a top-level one.

  What the measurement does NOT establish: it ran in `bypassPermissions`, where the CLI never
  consults the control channel, so it proves the hook fires for a subagent — not what reaches the
  channel in `default`/`auto`. That half is the next bullet.
- **A subagent's Bash call DOES reach the control channel, marked by `agent_id` and never by
  `parent_tool_use_id` (#1397).** Measured on claude 2.1.277 (the version `claude` on `PATH`
  resolves to, i.e. the one the runner launches) and on 2.1.270 (the version the measurements
  above were taken on), in both `default` and `auto`, by running headless Claude in a throwaway
  project with the exact interactive arg set the driver builds
  (`-p --output-format stream-json --verbose --include-partial-messages --session-id <uuid>
  --input-format stream-json --permission-prompt-tool stdio`, plus `--permission-mode auto` for
  `auto`). The probe answered every frame the way `resolvePermission` does and joined each frame's
  `request.tool_use_id` against the `tool_use` block the model actually issued, whose own
  `parent_tool_use_id` names the spawning `Task` call — so "this frame came from a subagent" is
  ground truth from the provider's stream, not read off the frame. No hook was installed, so
  nothing could suppress or fabricate a frame. Both versions behaved identically:

  - **The frame is emitted.** Every subagent Bash call that needed approval produced a
    `can_use_tool` `control_request`; none was missed. The calls that did not need approval (an
    `echo`, a `pwd`) produced no frame — for a subagent and a top-level call alike.
  - **The message envelope is exactly `{type, request_id, request}`.** There is no
    `parent_tool_use_id`, on the message or inside `request`, on any frame of either kind. The
    driver's `parentId` is therefore always null for a `control_request`.
  - **A subagent is marked by `request.agent_id`** — the same opaque id the `PreToolUse` hook
    payload carries (previous bullet) — present on a subagent's frame and absent from a top-level
    one. It is NOT the spawning `Task` tool_use id.
  - **The request carries no `cwd`.** The observed request keys were `subtype`, `tool_name`,
    `display_name`, `description`, `input`, `tool_use_id`, plus, depending on why the CLI
    escalated, `blocked_path`, `permission_suggestions`, `decision_reason`,
    `decision_reason_type`, `classifier_approvable`, `matched_ask_rule` — and `agent_id` for a
    subagent.
  - **The only placement field is `blocked_path`,** and only when the escalation reason is a
    specific path. It is absolute and resolved from the issuer's REAL shell directory: with the
    top-level shell moved to `<proj>/sub`, a subagent's `rm -rf ./scratch-sub` reported
    `<proj>/sub/scratch-sub`. That agrees with the hook's `cwd` and confirms the previous bullet
    from the channel's own side. It is not a usable substitute for a cwd, because it is absent
    whenever the reason is a rule or a plain "this command requires approval".
  - **Reaching the channel in `auto` is the classifier's decision, not the issuer's.** Left to
    itself, `auto` approved every probe command at both levels — including a recursive delete
    outside the project and a `curl` — so no frame appeared at either level; in one run it denied
    the `Task` dispatch outright ("[Auto-Mode Bypass]"). Supplying a `permissions.ask` rule to
    force the escalation produced frames at both levels with the shape above. The rule decides
    WHETHER the CLI asks; it does not shape the frame.

  So the branch is live code, not dead code, and it is now pinned by real frames: the capture is
  committed at `apps/runner/src/drivers/fixtures/claude-can-use-tool-subagent.json` and replayed
  through the real driver in `claude-code-managed-worktree.test.ts`. What #1397 corrects is the
  discriminator. The placeless judgment stopped keying on `parent_tool_use_id` in #1373, which in
  the light of this measurement removed a condition that could never have been true. The one
  remaining `parent_tool_use_id` consumer on this path — attention ownership, which attributes a
  permission card to the Task block that spawned the asker — is unreachable for Claude today. It
  is kept as written: it costs nothing while the field is absent, `agent_id` cannot stand in for
  it (wrong id space), and it resumes working unchanged if a release starts parenting these
  frames.
- **Operands are judged physically as well as by spelling.** The shared matcher resolves each
  external operand one component at a time from the physical form of its directory, compares
  against the physical protections (a worktree reached through a symlinked prefix is not refused
  against itself), does not follow a final symlink for `rm`/`unlink`/`trash`/an `mv` source
  unless a trailing slash makes the kernel follow it, refuses an operand too deep to walk, and
  treats a `cd` whose physical target leaves the worktree as an escape.

- **The guard's own state is vetoed.** The provider runs as the runner's OS user, so it could
  rewrite the protection list. Every tool call that references the runner hook state directory is
  refused — Bash by raw text and by every `cwd`-resolved operand, and `Edit`/`MultiEdit`/`Write`/
  `NotebookEdit`/`Read`/`Grep`/`Glob` by their resolved path (all are in the hook matcher) —
  including reads. Resolution expands `~` and `$HOME` and follows symlinks through the nearest
  existing ancestor; MCP filesystem tools are not classifiable and stay outside the veto.
  The control-channel handler mirrors the same check for `default`/`auto`. The protections path is
  never exported through the settings `env` block; it travels only in the hook command. The runner
  also keeps a SHA-256 of the document it last wrote and compares before every rewrite. This is
  tamper-EVIDENT best effort of the same strength class as the command-text worktree matcher — both
  are defeated by indirection — not an isolation boundary; that is #1302.
- **Invalidation.** A refresh that cannot be completed removes the protection list (so every later
  guard invocation fails closed), marks the session for mediation on its next spawn — including
  the driver's own one-shot, resume, and persistent respawns, which re-check trust in
  `prepareClaudeHookArgs` and drop the runner-owned settings document when it fails — and emits a
  visible notice; if the list cannot even be removed, the provider is stopped through the ordinary
  stop path. Invalidation is signalled by REMOVING the list; an empty list is a valid, runner-written
  state (below), and the tamper tripwire covers it like any other document.
- **State.** `<dataDir>/hooks/<runnerHash>/<sessionId>.protections.json` (mode `0600`) holds the
  live protected worktree set. It is written at every Claude spawn, and refreshed synchronously
  whenever the session's attributed worktree inventory changes (creation, activation, attach,
  discard), so a worktree created mid-turn is protected from the guard's very next invocation.
- **Guarded from spawn (#1303).** Every guardable launch carries the guard, even while the session
  owns no worktree — over an empty list the guard holds no opinion beyond its own state. A running
  process cannot gain a hook, and outside `default`/`auto` the CLI never consults the control
  channel, so this is the only way a worktree the session creates part-way through a noninteractive
  turn is protected for the rest of that turn. Discarding the last worktree writes an empty list
  rather than retiring the guard. The one exception: a launch that owns no worktree and carries a
  user-supplied `--settings` is NOT guarded, because the guard would shadow the user's own
  settings — possibly dropping their deny rules — whenever it is the only runner-owned document
  in play (manager hooks off, or their circuit open). That launch keeps the pre-#1303 window
  until its next spawn. Unguardable launches (below) keep it too.
- **Mediation is bound at spawn.** Whether the running child is mediated, and which fixed-rule mode
  the driver emulates for it, is recorded when it is spawned — like the routine-operation
  supplement — because the worktree inventory and configuration can change while it runs. The
  driver's own control-channel veto still reads the live inventory.
- **Fail closed.** Malformed hook input, a missing/unreadable/malformed protections file, a Bash
  call with no command text or working directory, or any exception blocks the tool call (exit 2
  with the refusal on stderr). The guard performs no network, control-plane, or credential work.
- **Proven, not assumed.** Claude blocks only on exit code 2, so a sidecar that fails to *start*
  (exit 1) would silently wave every command through. Hook processes inherit CLAUDE's working
  directory, so `runnerReentryCommand` makes bare loader specifiers such as `--import tsx`
  absolute (`cwdIndependentExecArgv`), and provisioning runs the real sidecar once per distinct
  launch command — against a probe-owned protections file, so a session with no worktree can be
  proven too — and demands the real refusal document before the guard counts as active. A failed
  probe is retried only after a five-minute cooldown, so a broken sidecar does not put a failing
  process start in front of every spawn.
- **One settings file.** Claude applies only the LAST `--settings` argument — a later one replaces
  an earlier one rather than merging — so the guard and the §2.3.1 manager policy hooks are written
  into a single per-session settings document, with the guard first in `PreToolUse`. The guard is
  present whenever it is provisionable (see the exception above), including when manager hooks are
  disabled, unsupported for the mode, skipped for the Orchestrator preset, or their circuit is
  open. While the circuit is open the live settings file is swapped for a guard-only copy
  (`<sessionId>.guard.json`) and the `--settings` argument is KEPT; the heal template restores the
  combined document once the transport is eligible again. Consequently a user-supplied `--settings`
  in the agent catalog is shadowed for guarded launches, exactly as it already was whenever manager
  hooks were provisioned.
- **Fail-safe.** When the guard cannot be provisioned — a non-native (WSL/container) context, a
  non-host execution target, an unquotable path, or a write failure — the driver falls back to
  EXACTLY the pre-#1313 behaviour: every non-`plan` mode is mediated to interactive `default` and
  the runner answers `bypassPermissions` (allow), `acceptEdits` (allow the four edit tools), and
  `dontAsk` (deny) itself. There is never an unprotected native launch. "Guard active" is
  established at provisioning time and observable in the launch argv
  (`prepareClaudeHookArgs(...).guardActive`), never assumed from the presence of protections.
- **TUI.** A native TUI launch replays the session's persisted args and never re-runs launch
  provisioning, so it carries the guard only when a structured launch persisted the `--settings`
  argument and the file still exists. `claude` refuses to start when `--settings` names a missing
  file, so `agentTuiLaunch` drops such pairs.

### 2.4 Turn I/O (stdin/stdout JSONL)

- In default mode, one process runs per turn (`--session-id` on turn 1, `--resume` after). In
  persistent mode the same input/output process spans result boundaries until eviction, config
  change, cancellation, or failure. In either stream-input form,
  `prompt()` writes one JSONL line to stdin and awaits the terminal `result` event:
  ```json
  {"type":"user","message":{"role":"user","content":"<text or /slash-command expanded>"},"parent_tool_use_id":null}
  ```
  Images become a content-block array with `{"type":"image","source":{"type":"base64","media_type":…,"data":…}}`.
- **Slash commands**: include `/name [args]` directly in `content` — `-p` expands it before running.
- Parse stdout line-by-line as JSONL (reuse the line-buffering approach from `jsonrpc.ts`'s `onData`).

### 2.5 stream-json output → SessionEventPayload mapping

| claude stream-json event | fields read | → `SessionEventPayload` |
|---|---|---|
| `system`/`init` | `session_id`, `model`, `tools`, `permissionMode` | record session id/model (no event, or `status`); seed capabilities |
| `stream_event` `content_block_delta` `text_delta` | `event.delta.text`, open `message_start.message.id`, block `index` | `{kind:"agent_message", text, messageId?}` (live token stream) |
| `stream_event` `content_block_start` `thinking`/thinking deltas | delta text, open message id, block `index` | `{kind:"agent_thought", text, messageId?}` |
| top-level `stream_event` `message_start` → `message_delta` → `message_stop` | `message.model`, `message.usage`, cumulative `usage` on the delta | v216+ control plane: `{kind:"token_usage", liveUsage:"provisional", model, inputTokens, outputTokens, cachedInputTokens, cacheCreationInputTokens, pricingContext}` once per request |
| `stream_event` `content_block_start` `tool_use` | `content_block.name`, `id`, `parent_tool_use_id` | `{kind:"tool_call", toolCallId:id, title:name, toolKind, status:"pending", parentToolUseId?}` |
| `stream_event` `content_block_delta` `input_json_delta` | `partial_json` | `{kind:"tool_call_update", toolCallId, status:"in_progress", text:partial}` |
| `assistant` (complete) | `message.content[]` text blocks | authoritative `{kind:"agent_message", text}` (dedupe vs deltas) |
| `assistant` (complete) | `message.content[]` `tool_use`, `parent_tool_use_id`, parented `message.usage` | `{kind:"tool_call", toolCallId:id, title:name, status:"in_progress", text:JSON(input), parentToolUseId?}` plus attributed subagent `token_usage` when supplied |
| `user` | `message.content[]` `tool_result`, `parent_tool_use_id` | `{kind:"tool_call_update", toolCallId:tool_use_id, status: is_error?"failed":"completed", text:content, parentToolUseId?}` |
| replayed top-level `user` | `isReplay:true`, `uuid`, `session_id` | settle the exact pending active-turn steering receipt; suppress from provider tool-result projection |
| `system`/`api_retry` | `error`, `attempt` | non-auth failures → `{kind:"stderr", text:"retry …"}`; provider-auth failures → secret-free driver signal that cancels the retry loop and parks the session on **Authentication Required** |
| `system`/`compact_boundary` | — | `{kind:"status", status:"running"}` (informational; or ignore) |
| `result` | `subtype`, `result`, `modelUsage`, `total_cost_usd` | end turn → `StopReason` (`success`→`end_turn`, `error_max_turns`→`max_turn_requests`, else `refusal`); emit `{kind:"token_usage", …}` |
| `control_request` (`subtype:"can_use_tool"`) | `request_id`, `request.tool_name`, `request.description`, `request.input` | `{kind:"permission_request", requestId, title:"<tool_name>: <description ≤80>", options:[allow_once,reject_once]}` (input stashed for the reply) |
| `control_request` (unrecognized subtype) | `request_id` | no event — stderr canary + auto-decline `subtype:"error"` control_response |

### 2.5.1 Provider Authentication Recovery

Native Claude and Codex sessions run provider-native status checks in the runner's exact launch
context. The runner strips daemon-only environment variables with the same policy as the provider
driver, parses status locally, and sends the control plane only a bounded Authentication Required
card. Provider output, auth URLs, account labels, credential paths, environment values, and
repository paths never enter session events, telemetry, or snapshots.

The durable runner block records an HMAC-scoped installation/credential context and whether the
failed prompt was definitely not delivered or has uncertain delivery. Revalidation unblocks only
sessions whose freshly resolved scope and expected account digest match. A retained ordinary prompt
may retry once only when failure occurred before provider creation; the retry tombstone is flushed
before enqueue. Uncertain turns and terminalized durable commands are never retried automatically.

Use **Recheck Authentication** after completing `claude auth login` or `codex login` in the exact
Machine and provider context described on the card. **Start Sign-In** remains fail-closed even though the
cross-process provider-home lease is available: the login path does not yet acquire that lease for
its freshly resolved isolation, supervise and cancel a correlated provider child, or protect
credential roots overridden outside HOME. Configured
environment credentials and WSL remain revalidation/manual-login only. Container/cloud adapters do
not yet expose an exact-context status probe, so they keep the process-local fail-closed behavior and
do not claim durable recovery.

**Plan / TodoWrite**: claude surfaces plans via the `TodoWrite` tool call, not a dedicated event — map
a `TodoWrite` tool_use input to `{kind:"plan", entries}` when its name is `TodoWrite`.

**File edits**: `Edit`/`Write`/`MultiEdit` tool calls carry the path/diff in their input/result — emit
`{kind:"file_edit", path, diff}` in addition to the generic `tool_call`. (The worktree diff capture in
`session-manager.ts` still provides the authoritative post-turn diff.)

**Recursive agents**: normalize Claude `Task`/`Agent` tools to `toolKind:"agent"`. Every parented
message, thought, tool/update, plan, file edit, and historical transcript record carries the direct
spawning `parentToolUseId`; the web resolves the full chain with orphan/cycle protection. Parented
usage and provider duration are optional v31 fields. Tool timestamps provide a duration fallback.

### 2.6 Approvals mapping

| our `optionId` | `control_response` written to stdin |
|---|---|
| `"allow"` | `{"behavior":"allow","updatedInput":<stashed request.input, echoed verbatim>}` |
| `"deny"` / `null` (cancel) | `{"behavior":"deny","message":"The user declined this tool call."}` |

`PermissionOption`s synthesized by the driver: `{optionId:"allow",name:"Allow",kind:"allow_once"}`,
`{optionId:"deny",name:"Reject",kind:"reject_once"}`. (Future allow-always: accumulate
`--allowedTools` in driver/session state across the per-turn respawns — not claude settings files and
not per-CLI-session state, since the driver is one-process-per-turn.)

Lifecycle rules:

- **Deny does not end the turn** — claude receives the decline message and adapts.
- **Cancel or process exit mid-ask** clears the driver's pending-ask map: a dead process can no
  longer answer, so stale asks must never be "found" by a later click.
- **Runner restart mid-ask** deny-by-discards: reconcile demotes the session to idle and nulls the
  pending approval — the owning process is gone and an in-flight ask cannot be resumed.
- **No timeout anywhere in the chain, by design** (matches the ACP driver's forever-pending
  promise): an unanswered ask parks the session in `input_required` until answered, cancelled, or
  the runner restarts.
- **Dead-target clicks** (the ask is gone by the time the user answers): `resolvePermission` returns
  false and no `permission_resolved` is emitted; the runner surfaces a stderr note ("approval …
  could not be delivered") plus a corrective `session_status` so the UI settles instead of showing a
  phantom "running".

**MCP fallback (shelved).** If a claude CLI update breaks the stdio channel, the contingency is ONE
runner-hosted streamable-HTTP MCP server on `127.0.0.1` with per-session unguessable path tokens —
hand-rolled `initialize`/`tools/list`/`tools/call` parking on the same pendingApprovals machinery.
Localhost works native and WSL-mirrored; on WSL-NAT the approver is disabled and modes fall back to
fixed-rule `--permission-mode` (surfaced as a capabilities downgrade). Never a per-distro stdio MCP
child — that needs a Linux-side node plus an env side channel `spawn.ts` cannot deliver.

### 2.7 Model / effort / continuation

- **Model**: `--model` per spawn. Resolved model reported back in `result.modelUsage`.
- **Effort**: `--effort` per spawn; availability is model-dependent (UI gates). Unsupported level
  falls back to the highest supported ≤ requested.
- **Change model/effort mid-session**: not live. Re-spawn with the new flag + `--resume <session-id>
  --fork-session` (or `--resume` to mutate) from the same cwd; applies to the next turn.
- **Continuation across runner restarts**: persist the pinned `session_id`; resume with
  `--resume <id>` from the same cwd.

### 2.8 Conversation fork and file rewind

Discovery exposes conversation fork only when the resolved Claude installation advertises
`--fork-session`. The provider-neutral fork operation creates the target worktree from the exact
anchored post-turn tree, then runs a separate zero-cost bootstrap in that target cwd:

```
claude -p --resume <source-id> --fork-session --session-id <new-uuid> \
  --input-format stream-json --output-format stream-json --permission-mode plan --tools ""
```

The bootstrap message is the local `/context` command. It performs no model inference or tools but
forces Claude to persist the fork immediately, returning the caller-supplied UUID in both `init` and
`result`. The source driver's id is never mutated. A mismatched id, error result, process failure,
or 30-second timeout fails the fork and removes the target worktree.

Claude's CLI forks only the current transcript; it has no provider turn-id argument. Therefore the
dashboard offers Claude conversation fork only at the latest completed turn. Older checkpoints
remain available for **files-only rewind**, with a disabled explanation instead of a misleading
history-fork button. Codex app-server retains arbitrary completed-turn fork through `thread/fork`.
Both paths create the same target provenance: source app session, selected manager turn, provider
conversation coordinate, anchored checkpoint tree, independent provider id, and isolated worktree.

---

## 3. CodexDriver — native `codex app-server`

`codex app-server` is the JSON-RPC manager protocol (NDJSON over stdio, `"jsonrpc"` omitted on the
wire). It is the only surface with **interactive approvals**, and the only Codex driver. The `codex
exec --json` batch fallback (driver `codex`) is retired (#3259); §3.5 records it for sessions that
used it.

### 3.0 Compatibility discovery

Discovery runs `app-server --help` through the already-resolved native or WSL launch target and
records an additive `AgentDefinition.codexAppServer` result. Supported means the CLI version is at
least the repository's verified floor (`0.147.0`) and the bounded probe exposes app-server, stdio,
and JSON-schema generation. Older, timed-out, missing, or contract-incompatible installations keep
the exec driver and surface a structured fallback reason. Pre-v27 runners omit the result.

The floor is deliberately a **verified floor**, not a claim that older Codex versions cannot run
app-server: official docs publish the current protocol and per-version schema generator but no
minimum CLI release. `pnpm check:codex-schema` generates the installed CLI's schema into a temporary
directory and compares the pinned fixture against it. Additive fields are tolerated; removal or
shape loss produces a focused drift report.

The fixture pins the **consumed surface**, not the whole generated schema: every required property,
request variant, and enum value the driver reads or sends. That includes both supported
`mcpServer/elicitation/request` modes (identified by their `mode` discriminator rather than a
variant title), structured `collabAgentToolCall` items and their tool/lifecycle enums, the nested
`McpElicitation*` form-control schemas the normalizer reads, and the
native decision/action/scope enums Wollipog sends back. It also pins **reachability**, not only each
definition's own shape: the unions and property references that make a form control valid under
`requestedSchema`, down to each control's own type and format definitions, plus the definition every
response property must still resolve to. Dropping `McpElicitationBooleanSchema` from the primitive
union, or repointing the form variant's `requestedSchema` at a single control type, leaves every
definition intact while making those forms unsendable, so the reference edges are checked directly —
whether Codex expresses one as a direct `$ref`, a map value, array items, or a single-branch union. A compatible-looking upgrade that renames a mode, drops a decision
value, or disconnects a control therefore fails the check instead of silently losing structured
interactions at runtime. Fields Wollipog never consumes are deliberately left unpinned so the
contract stays a compatibility boundary rather than a change detector.

### 3.1 Auth

`codex` reuses ChatGPT-plan login from `~/.codex/auth.json` by default (every plan includes Codex), or
`OPENAI_API_KEY`. Discovery verifies with `codex login status` (exit 0). For determinism pin
`forced_login_method` in `~/.codex/config.toml`.

### 3.2 Spawn + lifecycle (app-server)

```
codex --enable default_mode_request_user_input app-server
```

Wollipog enables Codex's `default_mode_request_user_input` feature on every managed app-server
launch so Default collaboration mode can use the same structured `item/tool/requestUserInput` path
as Plan mode. Codex `0.149.1` is the first release verified by this repository to advertise the
flag; operators can confirm another installed build with `codex features list` (the output must
contain `default_mode_request_user_input`). The flag is passed as a global option before
`app-server`, which preserves configured launch arguments and Codex config precedence.

Compatibility is fail-safe. A CLI that rejects the named feature, or predates the global `--enable`
option, exits before initialization; the driver suppresses that expected probe error and retries
exactly once as `codex app-server`. The session then retains the prior prose-question behavior and
all existing app-server capabilities. Other startup failures are not retried or hidden.

1. `initialize` (request) `{clientInfo, capabilities:{experimentalApi:true}}` → result; then send
   `initialized` (notification). Any call before this errors "Not initialized".
2. For a new session, `thread/start {cwd}` → the durable `thread.id`. For a stored session,
   `thread/read {threadId,includeTurns:false}` first validates the id and idle state, then
   `thread/resume {threadId}` must return that exact id. A busy/conflicting thread is a retryable
   error; resume never falls back to `thread/start`. Provider turns returned by validation/resume
   are deliberately ignored because the runner event log already owns displayed history. Note
   app-server enums are **camelCase**: `readOnly` / `workspaceWrite` / `dangerFullAccess`.

   Each of these handshake requests (`initialize`, `thread/read`, `thread/resume`, `thread/start`)
   must settle within `CODEX_INITIALIZATION_REQUEST_TIMEOUT_MS` (120 seconds per request). If the
   transport discards an oversized stdout record while one is pending, that request fails at once
   instead of waiting for the bound, because the discarded record may have been its response.
   Either case fails the launch with an error that names only the stalled method (for example
   `Codex app-server did not answer thread/resume within 120 seconds`), never provider payload. A
   stalled resume is not retryable. Prompts admitted while the launch was starting were never sent,
   and their durable receipts fail without a correlated user event, so they can be sent again.
3. `turn/start` `{threadId, input:[{type:"text",text:"…"},{type:"localImage",path:"…"}]}`
   (+ a `{type:"skill",name,path}` item when a skill command is invoked) → streams notifications
   until `turn/completed`. Session commands come from two sources. Custom prompts are the top-level
   `.md` files in `$CODEX_HOME/prompts` (default `~/.codex/prompts`). They are read with the bounded
   Claude command scanner on host targets only, never on container or cloud targets. The app-server
   neither lists nor expands prompts, so the runner substitutes `$1`..`$9`, `$ARGUMENTS`, `NAME=value`
   placeholders, and `$$` itself and sends the result as text; arguments given to a prompt without
   placeholders follow it after a blank line. Skills come from `skills/list` on thread start and
   resume, and again on `skills/changed`; invoking one sends `$name args` text with the skill item.
   Prompts are advertised with source `user` ("User") and skills with source `skill` ("Skill"); the
   transcript shows `/name args` for a prompt and `$name args` for a skill. PNG/JPEG/WebP attachments are validated at the browser, control plane,
   and runner; capped at 6 images and 8 MiB each. The browser uploads exact bytes to session-scoped,
   SHA-256-addressed artifacts, while prompt JSON, SQLite events, runner command journals, and
   WebSocket frames carry only bounded artifact references. The runner reads its active credential
   file for each fetch, denies redirects, and verifies MIME, length, and digest before staging files
   in a private per-turn native temp directory. WSL files are created inside the selected distro
   with mode 0600 and Linux paths—never through a Windows/UNC translation. Files survive until the
   turn request settles and are removed on completion, failure, cancellation, process exit, and
   dispose. The pinned v2 contract reports every terminal status through identified
   `turn/completed`. As a mixed-version fallback, an identified legacy root `turn/failed` is also
   accepted, but a terminal notification received before the `turn/start` response remains inert
   until that response confirms the exact same provider turn id. Unidentified or mismatched legacy
   failures are ignored.
   For a runner-managed linked-worktree cwd, every workspace-write mode also sends explicit
   `writableRoots` for the exact linked-worktree admin directory and the common Git `objects`,
   `refs`, and `logs` descendants. This is deliberately narrower than the primary repository or
   its whole `.git` directory. It overrides Codex's automatic read-only carveout for the resolved
   admin directory, so staging, commits, status, and branch operations work while the worktree's
   `.git` pointer remains read-only; primary-checkout files and unrelated host paths remain outside
   the workspace. When runner-owned filesystem isolation is present it also keeps the admin
   directory's static `gitdir`, `commondir`, and existing `config.worktree` registration files
   read-only beneath the writable root. On the normal no-outer-sandbox path, the proven managed
   `PreToolUse` guard refuses direct command-text attempts to truncate, remove, rename, or replace
   the worktree registry; as elsewhere, same-user runtime indirection is stronger only with the
   outer filesystem boundary. Integration Isolation changes integration launch arguments, not this
   turn policy or either managed-worktree protection.
4. `turn/interrupt` for `cancel`. Shutdown interrupts an active turn, safely cancels parked requests,
   then closes transport without archiving/deleting the thread. Runner/app-server restarts resume
   through the stored id. An ambiguously delivered in-flight prompt is never replayed; only prompts
   that were still queued before `turn/start` are safe to continue automatically.

Reasoning effort: `-c model_reasoning_effort="<level>"` at spawn, or per-turn config override. Models +
their `supportedReasoningEfforts` come from the `model/list` request (also used by discovery).

#### OpenAI Inference Transport

The credential-free upgrade suite, `pnpm probe:codex-assumptions`, measures optional diagnostic
shapes using scripted loopback providers; see [Codex Assumption Probes](codex-assumption-probes.md).
Optional drift remains advisory and never changes launch eligibility or proves WebSocket traffic.
The authenticated real-traffic probe below is deliberately excluded from that suite.

The supported Codex App Server builds use WebSockets by default for the built-in OpenAI Responses
provider. This is Codex-to-model traffic; Wollipog's manager connection remains stdio. Native defaults
are verified in official source at [0.147.0](https://github.com/openai/codex/blob/rust-v0.147.0/codex-rs/model-provider-info/src/lib.rs)
and [0.160.0](https://github.com/openai/codex/blob/rust-v0.160.0/codex-rs/model-provider-info/src/lib.rs).
Wollipog preserves that provider identity across standard and Orchestrator launches, resume, and
relaunch. It does not redefine the reserved `openai` provider or set the removed
`responses_websockets` / `responses_websockets_v2` feature flags.

Custom providers retain their own [documented `supports_websockets` setting](https://learn.chatgpt.com/docs/config-file/config-reference).
The driver reads the provider returned by thread start/resume and, for custom providers, the
effective config with a bounded `config/read`. Accounts, endpoint selection, models, and permission
policy are unchanged. Missing config or an unverified running version produces `unknown`.

Structured `codex_inference_transport` diagnostics distinguish `configuredTransport` from
`observedTransport`. Configuration alone reports traffic as `unverified`. A provider
HTTP-fallback warning reports `http`, with a fixed reason and no raw error suffix. Diagnostics contain
only bounded classifications and a per-driver launch counter; provider names, URLs, credentials,
prompts, and response content are excluded. Split stderr warnings are framed before classification.
Structured child-thread warnings have a separate `subagent` scope. Stderr traces have no thread
identity and use `unattributed` scope; they never mark the root thread as HTTP.
Some Codex upgrade failures (for example HTTP 426) switch directly to HTTP without a warning;
configuration remains `unverified` in that case, and the live observer's HTTP request counts reveal
the fallback. Absence of a warning is never reported as successful WebSocket use.

Run `pnpm probe:codex-inference-transport` to verify real traffic using existing file-backed ChatGPT
authentication. It launches temporary driver processes and forwards inference through a loopback
observer to the fixed official TLS endpoint. It records protocol counts and booleans, matches newly
observed tool-call ids to tool-result continuations on the same socket, and exercises standard,
additive Orchestrator, and preset sessions both fresh and after resume/relaunch. The preset receives
an inert local MCP entry with no tools. Only currently valid access credentials are staged; the shared refresh token is excluded,
so verification cannot rotate it. Expired access requires human authentication recovery. No login,
persistent config/grant, or hosting-service changes are performed. `--force-http-fallback` rejects only these processes' WebSocket upgrades while
forwarding HTTP inference, verifying that degraded transport is distinguishable from WebSocket use.

### 3.3 app-server notification → SessionEventPayload mapping

| codex app-server notification (camelCase) | → `SessionEventPayload` |
|---|---|
| `thread/started` `{thread.id}` | record id (no event) |
| `turn/started` | `{kind:"status", status:"running"}` |
| `item/started` `agentMessage` / `item/agentMessage/delta {delta,itemId}` | `{kind:"agent_message", text:delta, messageId:itemId}` |
| `item/started`/`delta` `reasoning` / `item/reasoning/summaryTextDelta` | `{kind:"agent_thought", text:delta}` (or new `reasoning`) |
| `item/started` `commandExecution {command,cwd,status}` | `{kind:"tool_call", toolCallId:id, title:command, toolKind:"execute", status}` |
| `item/commandExecution/outputDelta` | `{kind:"tool_call_update", toolCallId:itemId, status:"in_progress", text:delta}` → also `{kind:"command_output", text}` |
| `item/completed` `commandExecution {exitCode,status}` | `{kind:"tool_call_update", toolCallId, status, exitCode?}` (`exitCode` only when the provider reports an integer, v207) |
| `item/started`/`completed` `fileChange {changes:[{path,kind,diff}],status}` | per change: `{kind:"file_edit", path, diff}` + `{kind:"tool_call_update", toolCallId, status}` |
| `item/*` `mcpToolCall {server,tool,arguments,result?,error?,status}` | `{kind:"tool_call"/"tool_call_update", toolCallId:id, title:`${server}/${tool}`, status, text}` |
| `item/*` `webSearch {query}` | `{kind:"tool_call", toolCallId:id, title:`web_search: ${query}`, status:"completed"}` |
| `item/*` `collabAgentToolCall {tool:"spawnAgent",senderThreadId,receiverThreadIds,agentsStates}` | `{kind:"tool_call"/"tool_call_update", toolCallId:id, toolKind:"agent", parentToolUseId?, subagentLifecycle}`; receiver thread ids bind subsequent structured child output to this exact call |
| child-thread item/delta notifications | the ordinary mapped payload plus `parentToolUseId` for the spawning collaboration call; nested `spawnAgent` calls recursively preserve that ownership |
| `turn/plan/updated {plan:[{step,status}]}` | `{kind:"plan", entries: plan.map(p=>({content:p.step,status:p.status}))}` |
| `turn/diff/updated {diff}` | `{kind:"file_edit", path:"worktree", diff}` |
| `thread/tokenUsage/updated {…}` | derive complete per-turn usage from replay-safe cumulative `total` deltas, retain `last` only for context occupancy, then emit one `{kind:"token_usage",…}` at turn settlement; old servers without `total` use a best-effort compatibility fallback |
| `turn/completed {turn.status}` | end turn → `StopReason` (`completed`→`end_turn`, `interrupted`→`cancelled`, `failed`→`refusal`); `{kind:"status", status:"idle"}` |
| legacy `turn/failed {turnId,error}` | end the exact response-confirmed root turn → `refusal`; pre-response failures are deferred by provider turn id, while unidentified or mismatched failures remain inert |
| `error {error:{message,codexErrorInfo?}}` | `{kind:"error", message}` |

App-server is a multiplexed transport: the root thread and every structured child thread share one
stdio stream. The driver accepts the root thread plus only child ids introduced by a root-or-known-
child `spawnAgent` item, and ignores unrelated thread notifications. Child turn boundaries cannot
replace or settle the foreground turn. `agentsStates` is authoritative for the states its stable
schema distinguishes: starting, running, completed, failed, interrupted, and unreachable. The shared
model also supports waiting when a harness reports that state, but the current stable Codex enum does
not distinguish it. A detached child can stay visibly active after the foreground turn becomes idle.
These normalized events are stored in the ordinary runner event log, preserving the recorded
subagent tree across browser reconnect, replay, and manager resume.
After an App Server process restart, a structured `resumeAgent` or `sendInput` item can re-admit an
otherwise unknown durable receiver thread as a new selectable agent boundary; already-known receivers
keep their original spawn identity.

### 3.4 Approval and elicitation server requests to pending actions

Codex 0.147.0's stable schema defines five interactive server-to-client JSON-RPC request methods.
Wollipog correlates every pending action with the request envelope's exact string-or-integer `id`;
item or turn ids are fallback display identifiers only for older malformed test clients. Replies settle
that original request directly. The driver never converts arbitrary assistant text into authority and
never injects an ordinary user message for a structured response.

| server request | actionable Wollipog control | native reply |
|---|---|---|
| `item/commandExecution/requestApproval` | command, cwd, reason, and network context; **Allow Once** (`accept`), **Allow for Session** (`acceptForSession`), **Reject** (`decline`), **Cancel** (`cancel`) | `{decision}` |
| `item/fileChange/requestApproval` | file/reason context with the same four exact stable decisions | `{decision}` |
| `item/permissions/requestApproval` | requested filesystem/network profile with **Allow** or **Reject** | allow: `{permissions:<requested>,scope:"session"}`; reject: `{permissions:{},scope:"turn"}` |
| `item/tool/requestUserInput` | up to three choice questions, automatic **Other Response**, bounded free text, and secret entry when declared | `{answers:{<questionId>:{answers:[...]}}}` |
| `mcpServer/elicitation/request` mode `form` | bounded string/number/integer/boolean/single-enum/multi-enum controls with required, length, range, and selection constraints | submit: `{action:"accept",content:{...},_meta:null}`; dismiss: `{action:"cancel",content:null,_meta:null}` |
| `mcpServer/elicitation/request` mode `url` | server/message/URL context with **Accept**, **Decline**, and **Cancel** | `{action:"accept"\|"decline"\|"cancel",content:null,_meta:null}` |

Wollipog supports the stable MCP `form` and `url` modes. It does not advertise the extended
`openai/form` capability; extended or malformed schemas are canceled instead of being guessed.
Enum display labels map back to their provider-native values, booleans remain booleans, and numeric
text is converted back to a finite number only after shared validation succeeds. Secret answers live
only in the request-keyed dashboard draft and the direct response path, and are excluded from the
durable audit digest. The answer summary the control plane sends with an answer, which the runner
records as `answers` on that request's `question_resolved` (#2188), records only that a secret or
`email` answer was given; other free text is redacted like transcript text and kept to 500
characters. Free text is bounded at 4000 characters
(`DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH`) whenever a provider declares no smaller `maxLength`, and
provider-controlled values are truncated before they reach a diagnostic.

Only one provider request can own the session's pending-action surface. A newer request cancels and
settles the previous parked request before it is displayed. `serverRequest/resolved`, turn
replacement/completion/failure, cancellation, provider shutdown, and driver disposal clear the exact
pending id and settle it with the method's safe cancel/empty response. Resolved or stale ids return
false from `resolvePermission`/`answerQuestion`, so the runner emits a delivery error instead of
inventing a resolution. Runner-offline cards remain visible for context but their response controls
are disabled until the authenticated runner is available.

### 3.5 `codex exec --json` fallback (retired)

Retired in #3259: discovery no longer emits an exec row, a configured `driver: "codex"` agent is
unavailable with a configuration fix, and the control plane and runner refuse to create, start, or
restart an exec session. Persisted exec sessions stay readable. The protocol it used was:

```
codex exec --json -m <model> -c model_reasoning_effort="<effort>" \
  --sandbox <read-only|workspace-write> [--skip-git-repo-check] -C <cwd> "<prompt>"
```

NDJSON `ThreadEvent`s (**snake_case**): `thread.started{thread_id}`, `turn.started`,
`item.started|updated|completed{item}`, `turn.completed{usage}`, `error`. `ThreadItem` variants
(`agent_message`, `reasoning`, `command_execution`, `file_change`, `mcp_tool_call`, `web_search`,
`todo_list`) map to the same `SessionEventPayload`s as §3.3 (just snake_case field names). No approval
channel — only when the manager can pre-grant via sandbox. Final answer = last `agent_message.text`.
The exec transcript surface does not provide durable structured child-thread ownership. Imported raw
Codex transcripts therefore keep provider completion summaries in the parent activity and do not
invent independently selectable subagents.

### 3.6 Model / effort enumeration (feeds discovery)

`codex app-server` `model/list {includeHidden:true}` → entries with `supportedReasoningEfforts`
(ordered), `serviceTiers`. Authoritative; cache per binary version. `codex exec` has no list command —
fall back to the curated catalog (`gpt-5.2-codex`, `gpt-5.1-codex-max`, …) + effort
`["minimal","low","medium","high","xhigh"]`.

### 3.7 Thread-operation ownership decision

The manager exposes only provider operations whose ownership and filesystem provenance are clear:

- `thread/read` validates an exact persisted thread before resume. It never imports provider turns
  into the manager timeline; the runner event log remains the display source of truth.
- `thread/fork` is available only from a manager-recorded completed-turn checkpoint. The new thread
  receives a separate isolated worktree materialized from the checkpoint's anchored tree.
- External Codex discovery/adoption continues to use the CLI transcript index. `thread/list` would
  enumerate threads owned by CLI and other clients without a manager ownership
  marker, so it is not used as a bulk import or mutation surface.
- Dashboard Archive remains a reversible control-plane view operation. It does not call provider
  `thread/archive`, which could hide or disrupt a thread still used by another Codex client.
- Deprecated `thread/rollback` is not exposed: it rewrites conversation history but not files and
  cannot satisfy the conversation-plus-worktree provenance contract. Fork is the safe history
  operation; file-only rewind remains explicitly labeled as file-only.

Provider `thread/archive` is used only as best-effort cleanup for a newly minted manager fork that
fails before the target session becomes durable. That thread is manager-owned and has no external
consumer yet.

Both requests are bounded. `thread/fork` must settle within `CODEX_THREAD_FORK_REQUEST_TIMEOUT_MS`
(120 seconds) and `thread/archive` within `CODEX_THREAD_ARCHIVE_REQUEST_TIMEOUT_MS` (30 seconds).
An unanswered request fails with an error that names only its method (for example
`Codex app-server did not answer thread/fork within 120 seconds`), never request or provider
payload. A stalled fork fails the fork operation with that error. A stalled archive is logged and
abandoned, and the original fork failure is still reported after the target worktree is removed.
Unlike the launch handshake, these requests do not fail early on a discarded oversized record,
because a live session may stream unrelated large records while they are pending. If `thread/fork`
times out but the provider creates the thread later, the runner never learns that thread's id. It
cannot archive that thread.

### 3.8 Privacy-safe operational telemetry

Protocol v29 reports content-free observations for `launch`, `resume`, `approval`, `crash`, and
legacy-exec `fallback` usage. Dimensions are limited to driver, discovered version, native/WSL
context, SSH-managed versus local, outcome, a closed reason enum, and a bounded duration. The
control plane stores hourly aggregates for 180 days; it never stores raw observations or session
identifiers. `GET /api/telemetry/drivers?days=30` returns a 1-90 day aggregate window for rollout
and retirement decisions.

`crash` means an unexpected exit of a session-persistent process (currently app-server and ACP).
Claude Code and Codex exec use a process per turn; their nonzero child exits are turn failures, not
session-process crashes, and therefore do not increment this metric. Any exit of a persistent
process while its session is active counts as a crash even when the OS exit code is zero: the
unexpected loss of the session process is the measured failure.

Fallback counts are launch usages, not distinct session counts; an explicit restart of an exec
session increments the corresponding explicit/compatibility bucket again.

Never add prompts, tool inputs, paths, environment values, auth/billing data, request ids, session
ids, hostnames, or free-form error strings to this message. Exec remains an Advanced
batch/compatibility fallback for at least one release cycle. Its interactive removal requires an
explicit later decision based on these aggregates plus the platform/resume/image/remote gates.

---

## 4. AcpDriver — capability-negotiated ACP v1

`AcpDriver` wraps `apps/runner/src/acp.ts` `AcpClient`. The runner pins
`@agentclientprotocol/sdk` 1.2.1 as its generated schema/type authority while keeping its proven
NDJSON process and compatibility layer. ACP wire version remains 1: additive stable features are
capability-negotiated, not inferred from the SDK package version. An unsupported response version
fails initialization; bounded `agentInfo` and normalized stable/preview capability diagnostics are
retained without `_meta` or other arbitrary agent data. Stable agent-managed authentication methods
are retained as bounded render-only choices; draft environment-variable and terminal methods are
ignored.

**Managed worktrees (#4901, #4902).**

- **Why some agents are refused.** On Linux, a native host launch in a runner-created worktree always
  runs under bubblewrap. On a runner configured for `provider` isolation, that sandbox keeps only the
  provider's own state directory writable (`preserveProviderHome`). The generic ACP driver has no
  state directory, so it cannot keep one. Every ACP agent except Google Antigravity, whose profile
  names `~/.gemini/antigravity-cli` (§4.3), would lose its settings and conversations there. Its
  launch is therefore refused. This covers Claude Code (ACP), Codex (ACP), Hermes,
  OpenClaw and operator-configured agents. That includes an operator's own agent under
  Antigravity's id (`source: "config"`), which launches without Antigravity's profile.
- **Where it is refused.** One rule, `managedWorktreeUnsupportedReason` in `@wollipog/protocol`,
  refuses these agents before anything is created or lost:
  - session creation, with a 409 that names the agent and the In Place alternative;
  - `create_worktree` and `select_worktree`, so no worktree is made or moved to;
  - `start`, which keeps an older control plane from making a worktree the launch would leave
    behind. It is judged by the checkout that launch will use, so a restart into a selected attached
    worktree proceeds. It runs at the launch-refusal step: after the session record exists, so the
    refusal is published as the session's status, and before any worktree is made;
  - the relaunch after a worktree switch, before the running provider is retired. The check that
    used to guard that relaunch read the capabilities of the launch being retired.
- **Unaffected.** In-place sessions, attached worktrees, and runners configured for bwrap or Seatbelt,
  where every agent already runs with HOME read-only.
- **A relaunch that fails anyway.** After a switch, a relaunch can still fail for a reason no check
  could foresee, such as a provider rejecting the resume or its process exiting during the
  handshake. The session then goes idle with the error instead of Failed. Its prompts queued for that relaunch are rejected, not retried, and the next
  message or Restart retries. Setup and provider-account failures keep their own recovery states.

The current client advertises its canonical-root filesystem service and the complete stable
terminal lifecycle. Filesystem calls are active-session/root-bound with canonical and symlink
escape checks plus 8 MiB text limits. ACP terminals are separate from dashboard shells, retain a
bounded UTF-8 output tail with atomic slot reservation and incremental accounting, constrain
environment input, scrub inherited secrets, and are reaped on release/session/process shutdown.
Polling alone is not mirrored into the transcript; byte-cursored terminal tool references emit only
new retained output, release prunes their cursors, and co-located agent content suppresses duplicates.
Process exit uses a bounded stdio-drain window so inherited descendant pipes cannot hang ACP wait.
Experimental
elicitation, providers, NES, plan operations, session fork, MCP-over-ACP, and direct HTTP/WebSocket
transports are not advertised or called. Stable session config, commands, auth, and lifecycle
features are enabled only after their UI and lifecycle semantics exist.

Mapping remains in `acp.ts`
(`session/update` → `SessionEventPayload`): `agent_message_chunk`→`agent_message`,
`agent_thought_chunk`→`agent_thought`, `tool_call`/`tool_call_update` pass through, `plan`→`plan`,
`diff` content → `file_edit`; `session/request_permission` → `permission_request`. `resolvePermission`
selects the ACP option. Credential-free conformance fixtures replay the real Claude Agent 0.58.1 and
Google Antigravity 1.5.14 initialization shapes, and a spawned mock agent covers initialize/new/prompt,
permission resolution, streaming updates, diffs, and the complete terminal lifecycle end to end.

Protocol v39 adds opt-in ACP Registry v1 discovery. The runner accepts only operator-allowlisted
ids, validates and bounds the official index, selects the local OS/architecture distribution, and
probes existing OpenCode and Cursor binaries without treating a manifest as executable
authorization. Uninstalled entries stay disabled and expose an install preview only. Registry
version/transport/license metadata is safe to persist; auth and capability badges remain unknown
until a live ACP initialize handshake establishes them.

Protocol v40 makes an exact-version `npx`/`uvx` Registry row runnable only after an explicit
dashboard confirmation. Authorization is a runner-local fingerprint over schema version, adapter
version, distribution kind, command, and complete argv; refresh invalidates it when any component
changes, and revocation prevents new sessions. The `npx`/`uvx` runner must resolve locally before
approval and on refresh. Approval and discovery never spawn the package.
Binary archives and unpinned packages are manual-only because Registry v1 carries no integrity
digest. Registry downloads use an exact-origin, byte-limited stream and the approval store uses
serialized atomic replacement.

Protocol v41 exposes `acpTransport: "stdio"` for configured and Registry ACP agents. Remote-shaped
agent config is a startup error, and the reserved remote feature cannot be enabled. Local, WSL, and
SSH runners all keep the ACP process runner-local. Direct Streamable HTTP/WebSocket waits on the
stabilized upstream contract and every gate in [ADR 0002](./adr/0002-keep-acp-runner-local-until-remote-transport-stabilizes.md).

When `session/new` returns ACP `auth_required`, the runner renders the advertised methods through
the existing durable input-required card. UI option ids are synthetic: provider method ids remain
inside the runner process. Selecting a method calls `authenticate`; failures replace the card with
a bounded retry state, never the raw provider error. Browser and device-code interaction stays in
the agent process on the runner host, and Wollipog never transports or stores access tokens.

For a quiescent live ACP session, the dashboard offers **Sign out** through protocol-v34+ runners.
`AcpClient.logout()` calls the stable method only when `agentCapabilities.auth.logout` was
advertised. Success refreshes the runner agent row to `unauthenticated`; a later successful
`session/new` restores `authenticated`. Provider error bodies, identities, and credentials never
enter the normalized event or runner-metadata surfaces.

ACP session ids and the stable lifecycle capability set are persisted at setup time. Process-loss
recovery prefers `session/resume`, falls back to `session/load` without duplicating replay into the
manager transcript, and refuses to manufacture a replacement conversation when neither was
advertised. Explicit stop/delete uses negotiated `session/close` before the one-process-per-session
adapter is disposed.

The external-sessions panel also probes stable ACP `session/list` on demand. Results are bound to the
exact configured adapter that returned them, and adoption re-lists that same `(agentId, sessionId)`
before trusting cwd/title or persisting launch state. The control plane waits for that authoritative
runner result before creating its cache row. Resumability comes from that live adapter's negotiated
resume/load bits; provider `_meta` and raw list errors stay runner-local.

Pi sessions are discovered from `~/.pi/agent/sessions` on the native host or selected WSL distro.
Discovery reconstructs only the active parent-linked branch and rejects malformed ancestry. A
resumable adoption first copies the complete JSONL transcript into a runner-owned directory, then
passes that directory explicitly to Pi; migration and later appends therefore affect the managed
copy, never the external session. Reprocessing follows the copy, and deleting the Wollipog session
removes only that validated runner-owned directory. Protocol v156 gates this safety contract during
rolling upgrades.

ACP session modes and stable select config options are also session-scoped. New/resume/load responses
plus `current_mode_update` and `config_option_update` map model, thought level, and mode into the
existing controls. Writes use `session/set_config_option` / `session/set_mode` and are awaited before
the queued turn can start; a failed write drops that turn rather than running under the wrong config.
Establishment reconciles persisted values only when the new/resumed session advertises them; omitted
or narrowed controls defer to the agent's live state instead of making the session unlaunchable.
Live capabilities/config persist in the box snapshot and a protocol-v36 runtime update, so two
sessions using one configured adapter cannot overwrite each other's controls. Boolean config options
remain unadvertised until Wollipog has a provider-neutral boolean UI.

Protocol v37 also maps stable `usage_update` as the semantics ACP actually defines: `used` and
`size` are the current context-window gauge, while optional USD `cost.amount` is cumulative for the
session. The runner persists the latest gauge and a monotonic cumulative cost; it does not mislabel
these values as additive input/output tokens. Stable `session_info_update` keeps only a bounded title
and canonical activity timestamp. A provider title can replace only a generated title; explicit
user titles and conservatively migrated legacy titles win over later provider updates. Resume/load
seed persisted commands, and runtime state received during load replay is applied only after
transcript events have been suppressed.

### 4.1 Agent-facing control surface

Protocol v100 provisions native host sessions with the session-scoped Wollipog CLI and, for Claude
Code, the equivalent general stdio MCP server. See [Agent Control CLI and MCP](./agent-control.md)
for the credential lifecycle, route/audit boundary, commands, and compatibility contract.

### 4.2 Google Antigravity setup (protocol v403, managed install v404)

Protocol v403 (Refs #4780) lets a person who can manage a Machine set up Google's `agy` CLI from
**Connections**. The setup itself launches no turn; Antigravity sessions build on it (§4.3).

- **Runtime.** The runner resolves `agy` for its own user (PATH, `~/.local/bin` and the other
  discovery locations) and runs `agy --version`. A missing runtime shows Google's documented install
  command for a person to run in the machine's terminal, and, from protocol v404, an Install action.
  While the setup reports a missing runtime, each agent discovery pass (every five minutes and on
  rediscovery) looks for `agy` on PATH and for a managed copy, without publishing anything. Once
  it finds one, it runs the ordinary check
  (`AntigravitySetupSupervisor.recheckIfRuntimeAppeared()`). An `agy` that was installed or restored
  outside Wollipog therefore comes back without Check Again or a runner restart. Discovery leaves
  every other setup state alone; those keep their own triggers (Check Again, a runner start, a
  changed executable, or a session reporting the sign-in gone). A check still running when the
  runner shuts down starts no further `agy`, and shutdown hands any `agy` it started to the
  runner's kill drain.
- **Resolution (v404).** A working managed copy (below) is preferred. The operator-installed copy on
  PATH is used when there is no managed copy, or when the managed copy fails its version check, and
  Wollipog never changes it. The setup names the executable in use (`executable.source`: `managed`
  or `path`), the PATH copy kept as the fallback (`managedInstall.pathExecutable`: the first `agy`
  on PATH that isn't a link into the managed folder), and
  `managedInstall.activeCheckFailed` when the fallback is in use because the managed copy failed.
  The managed launch path is `<dataDir>/antigravity-managed/current/agy`, so an update changes what
  the next launch runs without disturbing one already running.
- **Managed install and update (v404).** Only on a person's explicit Install or Update
  (`POST /api/runners/:id/antigravity-setup/install`, Machine manage permission, human principals
  only; the Assistant capability audit marks it `human_authority`), on Linux and macOS. Google
  publishes the CLI through `https://antigravity.google/cli/install.sh`, which reads a per-platform
  manifest and downloads a gzipped tar. Wollipog follows that chain itself and never runs the script
  (nor `agy install`, which edits shell profiles):
  1. Fetch the script from `antigravity.google` as text, with no redirect off that origin, and
     record its SHA-256. It must assign `DOWNLOAD_BASE_URL` exactly once, to a bare `https://` origin
     whose host ends in `.run.app`, read `$DOWNLOAD_BASE_URL/manifests/$platform.json`, and extract
     the `antigravity` member. Anything else fails as `installer_not_recognized`.
  2. Fetch `<base>/manifests/<platform>.json`. The platform is the script's own name for it:
     `linux_amd64`, `linux_arm64`, `linux_amd64_musl`, `linux_arm64_musl`, `darwin_amd64` or
     `darwin_arm64`. musl is detected as the script does, from its two loader paths, else from the C
     library the runner's own Node process reports instead of running `ldd`. Other platforms keep the
     guidance only (`managedInstall.available: false`). The manifest is
     `{"version": "1.5.14", "url": "https://storage.googleapis.com/antigravity-public/antigravity-cli/<version>-<build>/<platform-dir>/cli_<os>_<arch>.tar.gz", "sha512": "<128 hex>"}`.
     Its `url` must be HTTPS on `storage.googleapis.com`, end in `.tar.gz` and have no query or
     fragment, so a signed download token can never reach the setup report or the runner log.
  3. Download the archive into `<dataDir>/antigravity-managed/staging/<id>/` (512 MiB cap, 20-minute
     limit, same-origin redirects only), hashing it as it streams, and refuse it unless its SHA-512
     equals the manifest's.
  4. Extract only the single regular `antigravity` member as `agy`, mode 0755 (1 GiB cap). Links,
     devices, absolute or `..` paths, a duplicate or missing member, a truncated archive, a missing
     second end-of-archive block or data after it refuse the whole archive (`archive_invalid`).
  5. Validate the staged binary with HOME, the XDG folders (the runtime folder included) and TMPDIR
     inside a private scratch folder, and without the session bus, agent sockets or display, so a
     release not yet trusted doesn't use the runner user's files, keyring or sign-in in the ordinary
     course: `agy --version` must print a version, `agy acp --help` must succeed, and `agy acp` must
     complete an ACP `initialize` handshake. It still runs as the runner's user without an
     operating-system sandbox. The manifest's SHA-512 is what establishes it is Google's build.
  6. Activate: rename the staging folder to `generations/<id>/` with a `release.json` provenance
     record, write `pending-activation.json` naming what both pointers named, point `previous` at the
     old generation, and swap the `current` symlink by renaming a new link over it. A runner that
     begins stopping before a pointer changes activates nothing.
  7. Verify: run the ordinary check, with the runner user's sign-in, against the activated managed
     copy alone (never falling back to the PATH copy). It must get past its version check
     (`sign_in_required` at least), and do no worse than Antigravity on the machine did at the
     start of the install, by a fresh ordinary check (`ready` over `sign_in_required` over
     anything else), so a working PATH fallback is never displaced by a worse managed copy. A
     check that timed out proves nothing, including a managed copy's version check that timed out
     while the PATH copy stood in, so the update stops there with `timed_out`, before anything is
     downloaded. Otherwise, or if the runner began
     stopping, both pointers are restored, so the previous managed version (or, for a first install,
     the PATH copy) is used again, and the install reports `access_check_failed` (`activation_failed`
     when stopping). Only a verified activation removes the pending record, and then the generations
     other than `current` and `previous`, keeping exactly one previous.
  8. Recover: a pending record means an activation was never verified (the runner exited mid-check,
     a restore failed, or the record couldn't be removed to commit it). The runner restores the
     pointers it names at startup, before anything reads `current`, before each check and before
     each install. An install refuses to start while a record it can't restore remains, and an
     activation never replaces one. A restore that fails reports `rollback_failed` and claims no
     kept version; once a later restore succeeds (removing the rejected folder is best effort),
     the outcome reads the failure the install began with, `access_check_failed` or
     `activation_failed`, with the previous version kept. A verified activation whose record can't be removed is rolled back and
     reported as failed, never as a success.

  Any failure removes the staging folder, leaves `current` untouched and reports a distinct
  `managedInstall.operation.failure` (`platform_not_supported`, `installer_not_recognized`,
  `redirect_refused`, `download_failed`, `timed_out`, `checksum_mismatch`, `archive_invalid`,
  `validation_failed`, `activation_failed`, `access_check_failed` or `rollback_failed`). The card then shows the version still active. The
  provenance (installer SHA-256, manifest URL, version, archive URL and SHA-512) is recorded in the
  setup (`managedInstall.active`), in the generation's `release.json` and in the runner log.
  Operations are kept in memory, so a finished install's outcome lasts until the runner restarts.
  `managedInstall.latest` is Google's newest version. It is read on a person's Check Again, and at
  runner start only when a managed copy exists, never on a timer. The card offers an update only when
  that version is newer than the active managed one. A runner sends the v404 fields only to a v404
  control plane; an older one receives the v403 shape. The register frame always carries the v403
  shape, because the peer's version isn't known yet, and the registration republish adds the v404
  fields for a v404 peer.
- **Credential context.** `antigravityCredentialContext()` (`apps/runner/src/antigravity-setup.ts`)
  is the single launch environment for the version check, sign-in and access check, and it is
  exported for #4779's session launch. It keeps the runner user's HOME and drops ambient
  credentials that could change the account or billing: `GEMINI_API_KEY`, `GOOGLE_API_KEY`,
  `GOOGLE_GEMINI_BASE_URL`, `AGY_ADC_AUTH`, `GOOGLE_APPLICATION_CREDENTIALS`,
  `GOOGLE_GENAI_USE_VERTEXAI` and every `GOOGLE_CLOUD_*` variable. The managed copy always runs with
  `AGY_CLI_DISABLE_AUTO_UPDATE=true`, Google's switch for the CLI's background self-updater, because
  Wollipog owns its updates and its kept previous generation. A copy on PATH keeps its own behavior.
  `AntigravitySetupSupervisor.launchTarget()` returns the resolved executable with its context.
  Antigravity stores its sign-in in
  the OS keyring, which every process of that user shares. The setup therefore reports
  `credentialStore: "shared_os_keyring"`, and the card calls it a shared sign-in. No per-account
  isolation is claimed.
- **Access check.** The runner sends ACP `initialize`, then `session/new` in a fresh, empty,
  runner-private directory under `<dataDir>/antigravity-setup`, without a prompt, and terminates the
  process right after. An authentication error (-32000) reports `sign_in_required`. A session with
  at least one advertised model (the stable `model` config option, or session model state) reports
  `ready` with those models. Anything else reports `verification_failed` with the failing step. It
  runs at runner start and on a person's Check Again or sign-in, never on periodic discovery or
  Rediscover, which the Assistant can also send.
- **Remote sign-in.** The runner runs Google's `agy acp --login` in the same context and publishes
  the first complete, credential-free HTTPS link it prints. A link counts only once a terminator
  follows it, since output arrives in chunks. No output is read after that link, so nothing the command
  prints later (such as a diagnostic echoing the code) can be published. The pasted code is written to the command's stdin
  once and never stored, logged or published. The command's output stays in memory, bounded, and is
  read only for that link. A successful exit is not success: the sign-in ends `succeeded` only if the
  access check then reports `ready`, and otherwise `failed` with `not_verified`. A missing link,
  rejected code, timeout or Cancel ends it without changing the setup.
- **Exposure.** The control plane keeps the setup only for principals who can manage the Machine,
  because its sign-in link is bearer-like. The routes accept only human principals, and the
  Assistant has no route to them. A runner reconnect clears the stored setup until the runner
  republishes it.

These outputs are undocumented: the link format, the exit codes and the session errors. The tests use
the credential-free fixtures in `apps/runner/src/fixtures/antigravity/` (`fake-agy.mjs`, and
`fake-release.ts` for the installer, manifest and archive). Every unrecognized outcome fails closed to
`sign_in_required` or `verification_failed`. Setup from Connections supports Linux and macOS runners;
others report `unsupported` and show the terminal commands.

Real-runner verification (2026-11-21, `linux_amd64`, `agy` 1.5.14):

- The access check against an operator-installed, signed-in `agy` on PATH reported `ready`.
  `--version` parsed as `1.5.14`, and the session advertised nine models, which parsed as expected.
- The managed install chain ran into a throwaway data folder. It read the live script (7,643 bytes),
  the manifest above and the 101 MB archive, whose SHA-512 matched. It extracted the single
  273 MB `antigravity` member, and validation passed (`1.5.14`; `acp --help` and `initialize`
  succeeded with the scratch HOME, where the CLI created only `.gemini/antigravity-cli`).
- Google's documentation lists `--skip-path` and `--skip-aliases` installer flags, but the live
  script accepts only `--dir` and `--help`, which is one reason Wollipog never runs it.
- The remote `agy acp --login` sign-in remains verified only against the fixture.

### 4.3 Google Antigravity sessions (Refs #4779)

Antigravity sessions reuse `AcpDriver` with Google's `agy acp`. No protocol change: the agent is an
ordinary ACP row in the runner's agent list, `google-antigravity` (`ANTIGRAVITY_AGENT_ID`), and an
older runner simply advertises none. `apps/runner/src/antigravity-session.ts` derives it from the
setup (§4.2), and `apps/runner/src/acp-compatibility.ts` holds the only agent-specific handling.

- **Availability.** The row follows the last settled setup; a check in progress keeps the previous
  row. A runtime that was never found (or an `unsupported` platform) advertises nothing, so machines
  without Antigravity gain no Needs Setup entry. `ready` makes it choosable in New Session with the
  setup's models. `sign_in_required` lists it under Needs Setup as signed out, and
  `verification_failed` as a failed check. Execution isolation that denies network access keeps it
  unavailable, because agy must reach Google. An operator-configured agent with the same id is never
  replaced. Antigravity is not Orchestrator-eligible: only the audited Claude Agent ACP release is
  (`orchestrator-preset.ts`), and nothing here changes that.
- **One credential context.** Every launch (new session, restart, fork) re-reads the setup: it
  runs the executable the setup resolves (the managed copy, with
  `AGY_CLI_DISABLE_AUTO_UPDATE=true`, or else the PATH copy) as `agy acp`, with
  exactly that copy's `antigravityCredentialContext()` environment, pinned over every later layer
  (a worktree setup environment cannot turn the managed copy's updater back on). A launch runs
  only what a ready check verified and its install committed (`antigravity-launch-ledger.ts`): a
  managed copy by its resolved generation path, never `current/agy`. An update moves `current` to
  its candidate before verifying it, so a ready result for that candidate is held, not
  launchable, until the install commits the activation; a failed commit, a rollback (including
  one that fails) or a recovered activation discards it, and the committed generation keeps
  launching. Preparation waits for a running install or check (`verifiedLaunchTarget()`), and the
  client resolves the executable once more at the spawn itself (`AcpCompatibility.resolveLaunch`,
  with no await in between), so updates that commit while the launch prepares can never leave it
  naming a pruned generation: the store keeps `current` and `previous` through every commit, and
  no prune removes a generation a launch resolved until its agent answers the handshake (a
  launcher such as bwrap or the cgroup helper opens the executable after the runner spawned it).
  The managed copy's updater switch is applied at that spawn, never stored in the session's
  environment, so a PATH copy resolved instead keeps its own setting. With nothing verified (a
  failed check, or a rejected release a rollback could not undo) the launch is refused with the
  start failure below, at preparation or at the spawn, and nothing is spawned; a refusal at the
  spawn releases the launch's provider-HOME reference. New Session offers Antigravity only while
  something committed is launchable: a ready check of an uncommitted first install leaves the row
  under Needs Setup as a failed check.
  `antigravity-launch-ledger.test.ts` checks every ordering of an update's activation, an access
  probe, its check settling, a launch and a session's sign-out report. It passes
  the context's scrub list to `spawnAgent`, which
  removes those variables from the inherited environment. The profile also withholds every ambient
  credential name and `GOOGLE_CLOUD_*` prefix from the explicit launch environment, whatever layer
  added it (an approved worktree setup environment included). The version check, access check,
  sign-in and session therefore share one executable, one HOME and one OS-keyring sign-in.
  Worktree, execution-isolation and admission checks are the shared ACP launch's. The one
  provider-home difference: a managed Linux worktree forces bwrap even under `provider` isolation,
  and asks bwrap to keep the provider's own state writable. Antigravity's compatibility profile
  names `~/.gemini/antigravity-cli`, which stays writable alongside the shared build caches while
  the rest of HOME stays read-only. A private temporary mount at `~/.gemini/antigravity-cli/bin`
  holds its generated `agentapi` shell helper (#4896). Every other ACP agent keeps the refusal. Find Sessions
  and adoption never probe the setup-derived row, since they spawn adapters without its context or profile.
- **Compatibility profile.** The ACP client withholds, for Antigravity only: every advertised auth
  method (they include an API key and Agent Platform ADC, which would change the account or billing;
  sign-in happens in Connections), `logout` (it would sign every session on the runner out of the
  shared sign-in), `session/load`, `session/list`, and, unless the runner uses `provider` execution
  isolation, `session/resume`. agy's stderr is never mirrored into the transcript or runner log,
  because its fallback log names the signed-in account. An auth-required error from `session/new`,
  `session/resume` or `session/prompt` marks the agent signed out until a setup check whose
  access probe ran after the report confirms the sign-in, judged by when it observed access (its
  `session/new` succeeding, stamped before the probe's process and folder are cleaned up)
  rather than when it published (which re-runs the setup check, and once more if the check it
  joined had probed before the report, so
  New Session and Connections follow) and fails with "needs sign-in on this machine. Sign in from
  Connections". A failed handshake (including a missing executable) fails with "could not be started
  on this machine. Check its setup in Connections". A rejected turn fails with "could not complete
  this turn: …" and the provider's message with email-shaped text replaced by `[account]` (bounded,
  with an ellipsis when cut). The handshake has a 20-second deadline and opening or resuming the
  session, and each settings update, a 60-second one, so a process that never answers fails the
  launch with the same errors (an unanswered initial settings update keeps the agent's own values,
  as the shared restore already does for a refused one). The transcript shows the start, sign-in
  and resume failures as their own notices ("Google Antigravity Couldn't Start", "Sign-In
  Required" with Open Connections, "Conversation Can't Resume"), never as a failed turn.
- **MCP servers.** When opening or resuming an Antigravity session, Wollipog skips configured HTTP
  and SSE servers whose transport the agent did not advertise and lists them by name and transport
  in the session's Agent Log. agy 1.5.14 advertises neither. Stdio servers and any advertised remote
  transports are still passed to the agent. Other ACP agents still refuse unsupported transports.
  Ordinary native Antigravity sessions receive the runner's Wollipog stdio MCP server when Agent
  Control is available. Use its `create_worktree` tool from the primary checkout. The server
  uses the existing session-scoped credential and relay, so worktree creation does not need the
  CLI shim to be visible to agy's terminal sandbox.
- **Client file writes.** The profile does not offer the client's `fs/write_text_file` service and
  refuses the request if agy sends it anyway: the runner would perform that write outside agy's
  sandbox, where a managed worktree's runner-owned registration files are not read-only. agy
  1.5.14 writes files with its own tools inside its sandbox, with the service offered or not.
- **Modes.** For every ACP agent, the session capabilities now carry the agent's own bounded mode
  names and descriptions (`agentPermissionModes`). For an ACP session that has them, the composer
  lists every advertised mode (agy's `plan` included) under the agent's names, without a separate
  generic Default, and quotes each description as the agent's own, adding that the person is
  asked only about actions the agent sends for approval. Wollipog's read-only Plan Mode is not
  offered for such a session, because an agent's `plan` mode makes no such promise.
- **Stop.** For every ACP agent, `cancel()` now answers each pending `session/request_permission`
  with `cancelled`, as ACP requires, so a stopped turn's approval never stays open in the agent. The
  card itself settles with the turn, as for the native drivers.
- **Post-`end_turn` wakeups and background tasks (#4905).** ACP v1 (`@agentclientprotocol/sdk`
  1.2.1) defines no dedicated notifications for background-task lifecycle or provider-initiated turn
  boundaries after `session/prompt` resolves with `end_turn`. Adapters such as `agy acp` 1.5.14
  deliver background-task completions and reactive wakeup turns as unsolicited `session/update`
  notifications (`tool_call_update`, `agent_thought_chunk`, `tool_call`, `plan`,
  `agent_message_chunk`) and agent-to-client requests (`session/request_permission`, `fs/*`,
  `terminal/*`) while no `session/prompt` RPC is in flight, then simply go quiet without an
  explicit turn-end frame. `AcpClient` translates those unsolicited execution events into the same
  `onProviderInitiatedTurn("started" | "settled", turnId)` contract used by native persistent
  drivers, while ignoring runtime-state updates (`available_commands_update`, `current_mode_update`,
  `config_option_update`, `session_info_update`, `usage_update`) and trailing `cancelled` tool
  updates as turn openers. The wakeup turn stays active while any provider-turn tool call,
  permission request, or client service request remains open, and settles (emitting
  `agent_response_completed` if assistant text streamed) after a bounded quiet window (8 s after
  non-message updates to bridge model TTFB, 2 s after streamed `agent_message_chunk`), immediately
  when a new `prompt()` begins, or on `cancel()` / transport close. While active, `SessionManager`
  marks the session `running`, keeps its agent-control credential valid, and defers idle-gated
  rebinds and switches until the wakeup settles.
- **Resume.** agy keeps its conversations in its state directory, `~/.gemini/antigravity-cli`, which
  also holds its OAuth token and settings. It resumes only where that directory is writable. Where
  it is, the session advertises `session/resume`, and a relaunch in the conversation's own folder
  (parking, a runner restart) resumes by id without replaying history. A relaunch in another
  folder, such as after a worktree switch, starts a fresh conversation instead (see "A
  conversation stays in the folder it was created in" below). An explicit Restart is always a new
  conversation.
  - On a `provider` isolation runner, both in place and in a managed Linux worktree. A managed
    worktree forces bwrap there, and the launch preserves the provider home as it does for Claude,
    Codex and Pi. Antigravity's compatibility profile names the directory, since the generic ACP
    driver has none, and only that directory is bound writable (plus the shared build caches every
    preserved home gets). The rest of HOME stays read-only.
  - The generated shell helper stays on its session-private tmpfs at `bin`. The launcher renders
    it after the writable binds, so it shadows the shared directory's `bin`. A sandboxed session
    therefore cannot plant a helper that another session's agy would run.
  - A directory the launch creates is mode 0700.
  - Before this (#4779 to #4898), the directory was read-only in managed worktrees. A session that
    started in place and then created its own worktree failed on the relaunch with "ACP agent does
    not advertise session resume or load support".
  - **A conversation stays in the folder it was created in.** agy 1.5.14 runs every command of a
    conversation in that folder, whatever `cwd` a `session/resume` names, whatever folder the
    process starts in, and with the new folder in `additionalDirectories` or `--add-dir` (measured
    with real agy outside Wollipog). The runner therefore records the folder a fresh ACP
    conversation was created in (`providerConversationCwd`). An Antigravity launch that would
    resume it in any other folder starts a fresh conversation there instead. That covers a worktree
    switch, and any relaunch after one: parking, a runner restart, a retry.
  - **The handoff.** The fresh conversation's first ordinary prompt is preceded, once, by a
    handoff: the old and new folders and the conversation so far, meaning the person's messages and
    the agent's top-level replies, the newest kept within 24,000 characters. Tool calls are not
    replayed. This follows T3 Code's `create_with_handoff` and Omnigent's Antigravity harness, which
    seeds a fresh agy conversation the same way. If an ordinary protected-worktree handoff ends
    with no reply, tool activity, or request for input, the runner sends one prompt to continue
    in that conversation, without sending the original input or history again.
  - **Durability.** The new conversation's id, its folder and a pending-handoff marker
    (`pendingConversationHandoffFrom`) are written in one patch, whichever path captures the id
    first, and nothing is written before the conversation exists. Until the agent has accepted the
    prompt carrying the handoff, every relaunch rebuilds it from the event log, so parking or a
    runner restart cannot lose it. A replacement that fails before it exists leaves the old
    conversation as it was, so returning to its folder resumes it without its own history.
    Clearing the marker is delivery's bookkeeping only: a failure there never fails the accepted
    turn, and a relaunch in the same runner process retries the clear instead of re-sending the
    history. Across a runner crash in that window the handoff is sent again: it is delivered at
    least once.
  - **Exemptions.** An explicit Restart never resumes an ACP conversation (`restartResumeId`): it is
    a new conversation by design ("Restarting starts a new conversation"), unseeded, recording its
    own folder. A session that never recorded its folder (created before this) keeps resuming.
    Codex and Claude Code need none of this: Codex takes `cwd` on every resume and turn, and Claude
    Code starts a process per turn in the session's folder.

  Under a runner configured for bwrap or Seatbelt, the directory stays read-only, so no resume is
  advertised there. A restart shows the existing "read-only history" refusal instead of starting a
  fresh conversation, and a worktree switch is refused before the provider is retired.
  `session/load` is never used: agy answers a load of an id it cannot read with an empty session,
  which would pass for a resumed conversation.
- **Approvals.** Commands ask through `session/request_permission` (string request ids, `allow` and
  `deny` options) and the card's title is the command line. Deny prevents the command. New sessions
  default to Auto Mode. Wollipog selects ACP's `auto` before the first prompt or after resume if agy
  supports it. agy 1.5.14 offers `auto` only where its OS terminal sandbox works; on Linux hosts
  with `kernel.apparmor_restrict_unprivileged_userns = 1` (Ubuntu's default) its log says
  "Terminal sandbox unavailable", `auto` is missing from the session's modes and `session/set_mode`
  refuses it. The session then shows a warning that names the reason and Full Permissions Mode,
  and runs in Default mode. When the runner reads that sysctl as `1` and launched agy outside
  bwrap, the warning also carries `fixCommand`, which the dashboard shows as a copyable block. It is
  the exact host command (`antigravity-apparmor.ts`) that installs the AppArmor profile
  `wollipog-antigravity`, granting `userns` only to a file no unprivileged program can replace.
  - If root owns the launched agy's realpath and every parent directory, and none of them is
    group- or world-writable, that path is granted.
  - Otherwise, for example `~/.local/bin/agy`, the command first installs a root-owned copy at
    `/usr/local/lib/wollipog-antigravity/agy`, turns the old path into a symlink to it, and grants
    only the copy. A profile on a user-writable path would let any program running as the user
    gain user namespaces by writing itself there.
  - The command is one `&&` chain, so no step runs after one fails, and every stop can be retried
    by pasting the same command. An unchained failed copy once left `~/.local/bin/agy` pointing at
    nothing.
    - It refuses an agy that is already a symlink. It also avoids `install`: uutils `install`
      (Ubuntu 26.04's default) deletes a destination its source symlinks to.
    - It sets the directory to `root:root` `0755` whatever the caller's umask. A new directory
      gets that mode at creation (`mkdir -m`), so it is never writable by others, even briefly.
    - The rename refuses a directory at the copy's path (`mv -T`) instead of moving into it.
    - The user's shell reads the source (`sudo tee stage < source`), so root never opens a path
      the user controls and cannot be redirected to a root-only file after the `test`.
    - It copies into a private `mktemp` staging file, `cmp`s that against the source, and only
      then renames it over the shared copy, which another user's agy may already run.
    - It loads the profile, and only then replaces the old path with the symlink.
  - A Wollipog-managed copy gets no command, because updates replace it in a user-owned directory.
  - An agy self-update that replaces the symlink drops Auto again, and the warning returns with
    the command.

  Unlike setting the sysctl to `0`, the restriction stays on for every other program.
  When an Auto Mode session creates or selects a different worktree, the worktree tool tells the
  session to end its turn so the runner can relaunch it there before it edits. Under the runner's
  protected Linux worktree boundary, Wollipog selects Worktree Auto before the first command when
  AppArmor restricts unprivileged user namespaces. agy can advertise and accept native Auto in
  this launch even when the stock bwrap AppArmor profile prevents agy from starting its terminal
  sandbox. Other protected launches continue to prefer native Auto, and fall back if agy
  withholds Auto or reports the exact nested exec refusal. Wollipog keeps Auto Mode selected and
  handles a limited set of ACP permission requests once agy confirms that it is in Default mode.
  If agy withholds Auto in the primary checkout, Wollipog runs in Default there and remembers
  the Auto choice for a later protected worktree relaunch. The transcript explains the fallback.
  It allows routine
  file operations confined to the selected worktree and direct local commands such as `git status`,
  `git add`, and `git commit -m "message"`. Ordinary Git hooks and filters run under the same
  runner isolation. Branch switching in an unpinned worktree and stash writes still ask because
  branches and the stash are shared across linked worktrees. The fallback also allows contained
  read-only commands piped to stdin-only filters, such as `find apps -name '*.test.ts' | sort` and
  `rg -n -A 2 --glob '!*.test.ts' 'name\(' apps | head -n 20`.
  Standalone `git grep` and `git show` can take paths after `--`. Worktree Auto also allows calls
  to the runner-provisioned Agent Control MCP server, whose tools still require their own
  control-plane authorization. Remote Git operations, command chains, redirections, config overrides, unknown
  tool inputs, and requests that only offer a lasting grant still require approval. The runner
  never retries a failed command and keeps the same filesystem and network boundary.

  With protocol 437 or later on both peers, Worktree Auto can also answer a one-time native
  `read_file` or `view_file` request for `~/.agents/skills/<name>/SKILL.md`. The current skill
  sync must confirm that the assignment allows Antigravity to invoke the skill. The runner
  checks the canonical link, the read-only sandbox mounts and the installed version's digest
  on each request. Manual-only skills, changed copies, neighboring files, shell reads outside
  the worktree and project test scripts still ask. A permission mode selection applies to the
  next turn. It leaves a pending approval for the owner to answer or cancel.

  **Full Permissions Mode** is Wollipog's own live mode, listed after agy's modes for every
  non-Orchestrator session, as T3 Code runs Antigravity full access: agy stays in its `default`
  mode and the runner answers permitted `session/request_permission` calls with their allow option.
  It needs no sandbox and no launch flag, so it can be chosen at creation or switched in or out between
  turns, and every launch stays under the same runner isolation. agy's own file edits are agent-owned
  tools: in `default` mode real agy wrote a file without asking, so edits are not approval-gated by
  Wollipog, which does not claim otherwise. Ordinary Antigravity sessions keep their original ACP
  approval envelope and governance matching. Before any Antigravity permission decision, the
  runner applies the managed-worktree command guard to `run_command`. It refuses commands that
  would switch, detach or rename the session's pinned branch with the existing worktree guidance,
  including in Full Permissions Mode. A separate worktree created for another branch stays
  unpinned. A guard refusal appears immediately as a nonfatal **Problem During Turn** with
  recovery guidance. The runner selects `reject_once` when offered, otherwise it returns
  `cancelled`. The same ACP reply can represent a human decision, so only the guard itself
  emits this notice. The fake ACP fixture can follow rejection with a failed tool update and
  an empty `end_turn`, which normally settles to idle without an assistant message. This
  reproduces the missing explanation without establishing why a live provider stopped.
  The runner neither resends the command nor prompts again. The provider can continue.

  The runner can opt a profiled launch into campaign
  operation attestation using the permission's correlated tool call name and raw input. This
  evidence uses the existing worktree containment contract. An attested launch answers calls to
  its own per-launch Agent Control MCP registration with allow once instead of delegating them,
  because the control plane authorizes each of those tools itself. Calls to any other MCP server,
  including a configured one named `wollipog`, stay delegated. Full Control still refuses ACP
  launches until its admission check can require the complete Antigravity contract.

  **Native tool inputs in agy 1.5.x.** Live checks #4943 and #4973 ran agy 1.5.29, and the
  installed binary is now 1.5.30. Its CLI harness sends `write_file {Path, Content, Overwrite?,
  Append?}`, `edit_file {Path, Target, Replacement}` or `{Path, Edits}`, `read_file {Path,
  StartLine?, EndLine?, ByteOffset?}` and `run_command {CommandLine, WaitMsBeforeAsync,
  NotificationTimeoutSeconds?, IsDaemon?, BypassSandbox?, toolSummary}`. Edits items carry only
  `Target` and `Replacement`, so `Path` is the sole target. `run_command` has no `Cwd`. The binary
  builds that tool with one fixed working directory (`NewRunCommandToolWithWorkingDir`,
  `effectiveWorkingDir`) and holds no shell or tracked directory between calls. A recorded probe
  (2026-11-23) ran a Cwd-less `pwd` in four turns. Each printed the folder the conversation was
  created in, even after the model was told to work elsewhere. The model's prompt names that
  folder as its "Command Working Directory". Both Worktree Auto and attestation therefore treat
  that exact argument set as running in the conversation's folder, but only when the runner
  knows it. That holds after `session/new`, or after a resume whose recorded
  `providerConversationCwd` equals the launch cwd. That evidence covers commands only. agy's file
  tools sent absolute targets in every recorded call (about 164,000), and nothing shows how they
  would resolve a relative one, so Worktree Auto, like attestation, asks for a relative file target
  or location. The new payload fields are type-checked, and an
  `Edits` entry may hold only `Target`, `Replacement` and `AllowMultiple`, so nothing dropped from
  the normalized operation can name another effect. A resume with no recorded folder, any other
  Cwd-less shape, and `IsDaemon` or `BypassSandbox` keep asking. Command chains, redirections,
  scripts, network and forge commands, and outside paths still fail the existing containment
  checks. An explicit `Cwd`, as older shapes send, still takes precedence.

Tested with agy 1.5.14 on Linux (2026-11-21), signed in with the runner user's own Google sign-in,
from a bwrap session whose HOME was read-only, through the runner's own code
(`AntigravitySetupSupervisor.check()`, then `AcpDriver` with the launch above): the setup reported
`ready` with nine models; the session advertised those models in the `model` config option, four
thinking levels (`thought_level`) and the four modes; a turn streamed its reply; a command raised a
permission request that Deny prevented; Stop ended the turn as `cancelled`, the pending approval was
answered `cancelled` and the command never ran; no stderr reached the transcript; and a restart's
`session/resume` failed with -32603, shown as the resume error. Raw probes of the same CLI also showed
the initialize capabilities captured in `apps/runner/src/fixtures/acp/antigravity-1.5.14.initialize.json`,
"Authentication required" (-32000) from `session/new` when agy cannot find its sign-in, the silent
empty `session/load`, and an unrequested file edit in `default` mode, made with agy's own
`write_file` tool both when the client offered `fs/write_text_file` and when it did not.

Assumed, not verified against real agy: resume with a writable state directory under `provider`
isolation (the profile offers it, and only the credential-free fixture exercises it); macOS; the
full New Session-to-transcript flow through a running control plane and web app on a real runner;
mode and model changes during a session (`session/set_config_option`, `session/set_mode`); turn
errors other than sign-in (the fixture's quota message is invented); and image prompts. The
credential-free fixture `apps/runner/src/fixtures/antigravity/fake-agy.mjs` models the observed
behavior for regression tests; it contains no model output, account or token.

---

## 5. Quick reference — config flag mapping across drivers

| concept | ACP | ClaudeCode | Codex (app-server) |
|---|---|---|---|
| model | select `model` config option | `--model <alias\|id>` | `thread/start.model` / `-m` |
| effort | select `thought_level` config option | `--effort low..max` | `-c model_reasoning_effort=` / `model/list` |
| approval preset | session mode or select `mode` option | `--permission-mode` | `approvalPolicy` + `sandbox` |
| slash command | advertised command rendered as `/name` prompt text | `/name` inline in prompt | custom prompt expanded runner-side; skill as `$name` text plus a `{type:"skill"}` input item |
| approve/deny | select ACP optionId | stdio `control_response` allow/deny | reply `{decision}` to server-request |
| session resume | ACP session id | `--session-id` / `--resume` | `thread/resume {threadId}` |
| auth | per adapter | `CLAUDE_CODE_OAUTH_TOKEN` (subscription) | `~/.codex/auth.json` (ChatGPT plan) |


### Project Memory Sharing

Protocol v195 adds a human-managed per-Project **Memory Sharing** setting. The default is
**Keep Account Memories Separate**. **Share Project Memory** explicitly selects one shared memory
directory for that Project's Claude accounts on each machine. Locations on different machines
have independent stores; this setting does not synchronize files between machines.

Claude Code 2.1.284+ receives an `autoMemoryDirectory` override merged with its effective launch
settings, including managed hooks and permissions. Private partitions are keyed by Project and
credential home, while shared partitions are keyed by Project. The chosen directory receives its
own writable bind/allow under Bubblewrap and Seatbelt, including strict Orchestrator sessions.
WSL uses an attested runner-owner namespace in the distro. Provider mode and Windows Job apply
provider configuration; this choice is not an OS access-control boundary against arbitrary tools.
Container/cloud targets and unverified Claude versions retain native memory under the default
policy, with a visible unavailable notice. They refuse explicit sharing with an update/host-target
instruction. Live discovery refreshes the version at each launch; updating and refreshing agents
allows an old session to apply the policy. Windows native launches use a private settings file
to preserve arbitrary settings through cmd shims.

Codex exec and App Server retain their native account memories. Current Codex memory combines
projects in an account-wide database, so project-only sharing is unavailable and the UI says so.
No Codex memories, SQLite indexes, credentials, or unrelated account data are copied by this policy.
Other harnesses also expose an unavailable state. This PR does not replace Codex native memory
with a new notes system; Codex project sharing remains an acceptance criterion on #2264.

The control plane sends the current authoritative policy at registration, assignment changes,
launch, and prompt delivery, outside durable command hashes. Runners persist it for account
switches, recovery, and restart. Claude's persistent process is replaced at a safe provider boundary,
using the same conversation id and preserving the FIFO. Current turns and their background-work
settlement keep the old policy; the next ordinary turn waits for the replacement.

Upgrade does not import legacy memory whose account provenance may be unknown. Original account
memory and prior session-owned shared memory remain in place; new managed directories start empty.
Changing the choice retains both private and shared partitions. Turning sharing off selects the
account's private partition again; turning it on reuses the retained shared partition. This is
configuration of additional auto-memory access, not forgetting: conversation history can already
contain injected memory and the provider can learn from continued history under its own settings.

Runner logs include content-free `project_memory_policy_updated` and `project_memory_policy_applied`
events keyed by session id and provider, with saved/effective policy. Launch failures name the
unavailable capability. Policy audit events contain no saved memory contents, credential values, or memory paths.
Operational filesystem failures may identify the failing path.

### Custom Structured Question Answers

Every normalized choice question offers **Other Response**, regardless of absent or false
`allowOther`. The flag remains necessary to declare standalone free-text fields. Each question
in a form retains its own answer and draft, keyed by its opaque question id and request occurrence.

Single-select answers are strings. Multi-select answers are either an array of offered labels,
or one exclusive custom string. A custom string replaces the selection; it never gets split into
labels, even if it contains commas or equals an offered label. Selection-count constraints apply
only to label arrays. Custom text keeps the shared text bounds and provider field validation.

Claude receives these values in `updatedInput.answers`, keyed by question text. Codex's native
request-user-input response wraps a custom string in its one-element `answers` array. Pi select
responses carry it as `value`. Recovered and asynchronous requests keep the same representation
in their correlated durable response. Answer summaries retain custom multi-select strings as text,
with the existing transcript redaction, bounds, and secret/email withholding.

Universal custom choice delivery requires protocol 202. Older runners receive ordinary selections
and previously supported single-select `allowOther` responses; new custom responses fail explicitly
without clearing the pending request. An older control plane may reject the new response explicitly.

Native MCP enum/boolean forms and Pi boolean confirmations cannot represent arbitrary text in their
provider schema. Their questions expose `customAnswerError`: entering custom text shows that limitation
and retains the question, instead of converting it into an enum, a boolean, or a cancellation.
These form responses grant no tool or governance authorization.

### Pi Project Trust

Pi resolves project trust while it builds its runtime, before RPC mode reads stdin, and offers
command-line extensions no UI there (`hasUI: false`). No RPC client can answer it in-band, so a
verified ordinary Pi session (both Agent Control nonces present, not the coupled Orchestrator preset)
obtains the decision in two steps:

1. The first launch passes neither `--approve` nor `--no-approve` and a fresh per-launch nonce. When
   the project has protected resources, Pi dispatches `project_trust`; the runner extension always
   declines it without remembering, so project resources are skipped and Pi's `trust.json` is never
   written. At `session_start` the extension reports `<launch nonce>.declined.<canonical cwd>` (or
   `not_requested`) before Agent Control readiness.
2. Only for a `declined` report that carries this launch's nonce and this session's working
   directory does the driver hold `initialize()` and show **Trust Pi Project Resources?** The
   declined process does no turn or session-writing work meanwhile; even the model and thinking-level
   selection waits. **Trust This Project** stops that process, requires proof that its tree exited,
   and relaunches the same session with `--approve` (`--session-id <id>` for a new session, whose
   file does not exist yet; `--session <id>` for a resumed one). **Skip Project Resources**, a
   dismissal, or disposal keeps the declined process.

Every other path stays skipped: a missing, mismatched, stale, or repeated report never asks, a
relaunch failure fails startup visibly, and a Pi exit while the question is open fails startup.
Strict Orchestrators and unverified bridges keep `--no-approve`. The decision applies to one launch;
the next launch asks again. A nonce-bound `select` envelope claiming project trust is cancelled
rather than shown. `pnpm probe:pi-assumptions` re-measures each Pi behavior this relies on.

Pi also requires the verified Agent Control bridge to start or resume a session with a pinned
managed worktree, including in Full Permissions Mode. Launches without the bridge, such as an
unverified Pi installation or an execution context where the runner cannot provision it, retain
the existing permission-mode requirements when the session has no pinned worktree to protect.


## Provider Failure Categories and Background Retry Exhaustion

`Driver.lastTurnFailureCategory()` is optional and belongs to the exact runner turn. Supported
drivers reset it before submission and bind terminal evidence to that turn. Codex App Server uses
its `CodexErrorInfo` and standard request-rejection codes; Claude Code uses terminal API status
evidence, including [529 overload](https://platform.claude.com/docs/en/api/errors). A known category
overrides display wording for capacity retries. Unknown codes and drivers without structured
evidence keep conservative text classification. A precise invalid/revoked credential diagnostic
still uses existing sign-in recovery with generic permission or transport statuses, including
OAuth 403; capacity and definite invalid-request evidence take priority over conflicting prose.
Authentication-looking diagnostics remain redacted in every lane.

The existing capacity retry policy remains three attempts after 1, 2, and 4 seconds. The
`provider_capacity_retry` log's `classification` is a category or `text_fallback`; it contains no
prompt, credential, or raw provider error. Background exhaustion additionally records
`background_capacity_retry_exhausted`, with session correlation, entry point, and attempt count.

Before acceptance, exhausted background delivery has its own `continuationRetryExhaustedAt` runner
fact and `capacity_retry_exhausted` public watchdog. It never manufactures accepted missing-result
evidence. **Acknowledge** clears attention while retaining audit history and never resubmits work;
later acceptance or a valid result supersedes the exhaustion condition. Exhaustion acknowledgment
cannot acknowledge an accepted missing result that appears later.

The new runner fact requires protocol v221. Current HTTP clients advertise their UI version with
`x-wollipog-ui-protocol`; WebSockets use the existing `protocolVersion` negotiation. Older UI clients
receive the legacy view without the new enum or fields, retaining history/log diagnostics. This
display downgrade does not mutate canonical evidence or create retry authority.
# Review Session Skill Isolation

Codex discovers `.agents/skills` along cwd's ancestor chain and `.codex/skills` through
project configuration layers. Disabling project instructions does not disable that discovery;
`skip_host_skill_discovery` also still loads both locations on 0.165.0. Per-skill enablement
settings leave disabled entries visible in the catalog, so they cannot meet the review contract.

Codex review sessions therefore launch, list skills, start threads and send turns from an empty
runner-owned sibling directory with a local `.git` root marker. Developer instructions identify
the absolute reviewed checkout. Its files, including changed skill files, remain intact and
readable with absolute paths or an explicit command workdir. Snapshot verification still checks
the original checkout. Session release and startup reconciliation remove the discovery directory.
Claude Code's preset and discovery protections are unchanged. This is runner-local; no wire
format or protocol version changes.

Run `node --import tsx apps/runner/scripts/codex-review-skills-probe.mjs` with `CODEX_BIN` selecting
the CLI. This credential-free probe reuses the original #3368 canaries and loopback Responses
provider through the real app-server driver, checking its catalog and two model turns against a
positive control. It fails on missing requests, timeouts, launch errors or a broken control.
The control requires the `AGENTS.md` canary in model traffic, both fixture skill names in
model traffic, and both skill-description canaries in `skills/list`. Description text need not
appear in model traffic: Codex 0.177.0 sends a compact catalog of names and paths. Exclusion
still rejects every canary and fixture skill name from the reviewer catalog and model traffic.
The assumption report retains per-canary catalog/model booleans, fixture skill names and
completion checks, excluding raw requests, paths and provider diagnostics.
`--verify-sandbox-read` additionally scripts a real read of both skill files under the review
sandbox and requires their contents in tool output. It requires working user namespaces on Linux;
a sandbox failure is a failed probe. CI runs this mode in the Codex Sandbox version matrix.
The normal probe also runs in the Codex assumptions suite used for supported-range measurements.
