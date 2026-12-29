# Codex Assumption Probes

## Review-Skills Positive Control

Scheduled run 48699326989 (Refs #5146) reported `complete=true`, `excluded=true`,
`detected=false` for 0.177.0, while 0.155.1 passed. Credential-free local replays of those exact
npm releases reproduced the difference: both catalog entries retained their description canaries
in `skills/list`, and both names appeared in model traffic, but 0.177.0's compact available-skills
list contained names and paths without descriptions. Only 0.155.1 sent the two description
canaries to the model. Both sent the `AGENTS.md` canary in the ordinary-session control; neither
sent any fixture canary or name under the review preset.

This is an upstream presentation change exposing an overly specific probe predicate, not evidence
of broken discovery or reviewer isolation. The positive control now requires both catalog canaries,
both skill names in model traffic and the instruction canary. Missing any of these still fails;
`detected=false` is never accepted. Per-canary catalog/model observations now survive into the
suite's JSON and Markdown reports, along with completion checks. No provider text or scratch paths
are included. The production launch preset and guard trust range are unchanged.

## Guard Phase Diagnostics

The guard probe records fixture setup, version lookup, CLI exec/TUI turns, inventory reads and
app-server turns. JSON and Markdown retain the last 128 phase records, including elapsed milliseconds
and operation limits. A final `started` record without a terminal record locates an interrupted
operation; `completed` means it returned, not that its measurement passed. CLI turns allow 90 seconds
plus five seconds for shutdown; inventory and version lookup allow 30 seconds. Phase records exclude
provider output, exception text, prompts and transcripts. Zero-model-request CLI results remain
unavailable rather than evidence of changed hook enforcement.

Scheduled run 45880098515 (Refs #4969) established a 40-minute guard-suite timeout and two TUI cases
with no model requests, but its artifact cannot identify the original stalled operation. This is
diagnostics and bounded shutdown work, not a reproduction or a claim that guard behavior changed.

Run `pnpm probe:codex-assumptions` on a Linux machine with an installed standalone `codex`, Node 24,
the repository dependencies, Git, `/bin/sh`, Bash, curl and Python 3. Set `CODEX_BIN` to test another
installed executable. This is an operator maintenance command, independent of provider discovery
and launch eligibility. It never changes permission profiles, withheld hardening, or trust ranges.
The scheduled Harness Assumption Probes workflow runs this suite on a hosted Ubuntu 24.04 runner
against each new npm release; see [Hosted Measurement](#hosted-measurement). Pull request CI runs
fixture tests only.

The command measures the installed CLI version, executes every safe probe sequentially, and writes
`latest.json` and `latest.md` atomically under `$XDG_STATE_HOME/wollipog-codex-probes` (default
`$HOME/.local/state/wollipog-codex-probes`). `--report-dir PATH` selects an explicit destination.
An incomplete report replaces any previous green report before long-running work begins.
Every assumption records its name, observed behavior and documentation holding the old measurement.

Exit 0 means every required measurement matched or a specific unavailable measurement was explicitly
acknowledged by the operator as described below. An acknowledgement is **never a passing measurement**.
Exit 1 means an assumption changed (including mixed runs with other failures). Exit 2 means a
probe **could not run**, including missing/incompatible binaries, missing dependencies, sandbox
restrictions, timeouts or incomplete results. A mixed run retains each individual result and fails
overall unless that exact unavailable cause was acknowledged; it never converts an environment failure to a behavior measurement. Optional diagnostic
drift is advisory, explicitly identified, and cannot become a provider-launch requirement or
evidence of successful WebSocket traffic. The CLI version is checked again at the end; an upgrade
during measurement invalidates the run.

## Probe Inventory and Support Matrix

| Command / Assumption | Required Environment | Last Measurement / Source |
| --- | --- | --- |
| `check:codex-schema`: required app-server RPC contract | Schema generation; no model or shell sandbox | 0.163.0 passed, 2026-10-25. Curated contract in `apps/runner/src/discovery/fixtures/codex-app-server-required-contract.json`, floor 0.147.0; `docs/DRIVERS.md`. |
| `probe:codex-escalation`: permission-profile deny, approved network and denied-directory controls | Native Linux with working Codex sandbox; curl; local HTTP servers | Old network-loss measurement: 0.155.1, ADR 0012, “A deny entry disables approved network escalation.” 0.166.0 and 0.155.1 matched all 13 cases in hosted run 41068427136, 2026-10-30. Each Guardian row had one recognised Guardian request; each client row had none (#3834; ADR 0012, “Re-Measurement: codex-cli 0.166.0 Guardian Requests”). Hosts without unprivileged namespaces **could not run** the sandbox control. |
| `probe:codex-guard-hook`: exec, interactive TUI, structured app-server, hook inventory, hash trust, foreign trust gate, inline `hooks.state` disables and trust readback | POSIX shell, Bash, Git, Python PTY; local scripted provider | 0.165.0 and 0.166.0 passed on 2026-10-30 (#3834; 0.166.0 also in hosted run 41047827949): all 26 assumptions unchanged; all CLI cases and 8 app-server checks matched, with no Guardian request in any app-server case. TUI hash-trust range `>=0.155.1 <0.166.1`. Earlier matrix: 0.155.1, 0.157.0, 0.158.0, 0.159.0, 0.159.2, 0.160.0, 0.162.1, 0.163.0 and 0.164.0. ADR 0012 / PR #3665; later re-measurements in ADR 0012. |
| Guard `apply_patch` freeform and function-call wire forms | Fixture catalog (`gpt-5.4` before 0.158, `gpt-6-sol` for 0.158–0.159, `gpt-6.1-sol` thereafter); local scripted provider, no authenticated model | 0.165.0 and 0.166.0 passed on 2026-10-30, as did 0.164.0 and all eight earlier installed trusted releases above: freeform edits normalize to `tool_input.command`, allow creates a file and deny prevents it; function-call `{input: patch}` is rejected before hook dispatch (`aborted` or `unsupported call: apply_patch`) with no write. Function-call is an executable negative control, not claimed supported editing. A fixture catalog that cannot expose apply_patch reports **could not run**. The old ADR measured freeform only. |
| `probe:codex-mcp-wait`: injected session entry, long wait without intervening model/Guardian requests; Orchestrator entry and approval/default-timeout controls | Local stdio MCP stub and scripted Responses server | 0.166.0 and 0.155.1 matched every case in hosted run 41068427136, 2026-10-30. Without the per-tool approval, Guardian (now recognised by its `x-openai-subagent: guardian` header, since 0.166.0 no longer uses `codex-auto-review` as the model) reviewed once, and the call then blocked 310 seconds and completed (#3834). 0.163.0 passed the 1,860-second session wait with two model requests total, zero during the wait, zero Guardian/client approvals, 2026-10-25; short approved/unapproved/default-limit cases passed for both entry kinds. Old default-timeout measurement: 0.162.1, `docs/DRIVERS.md` and `skills/using-wollipog/SKILL.md`. Suite also performs 310-second Orchestrator approved/unapproved waits and a default-limit control expected to stop at 300 seconds. |
| `probe:codex-mcp-wait -- --code-mode`: the same wait for a `code_mode_only` model (#4023), with and without `features.code_mode.direct_only_tool_namespaces=["mcp__wollipog"]` | Local stdio MCP stub, scripted Responses server and a fixture catalog entry with `tool_mode = "code_mode_only"` | 0.165.0 matched both cases on 2026-11-02, with 150- and 310-second waits. With the setting, the tool was offered directly, and the call blocked for the whole wait with zero model requests during it. Without the setting, the tool was reachable only from an `exec` cell. That cell yielded and was polled by model requests: two in 150 seconds and five in 310 seconds. The suite runs the 310-second case. |
| `probe:codex-diagnostics`: optional `modelProvider`, `config/read` transport fields, `warning.message` fallback payload | Local RPC and scripted HTTP/WebSocket-rejection server; no sandbox needed | 0.147.0, 0.160.0 and 0.163.0 passed all three live isolated shape checks, 2026-10-25. Historical source/configuration fixtures: `docs/DRIVERS.md`, “OpenAI Inference Transport”. Missing/renamed optional fields report optional drift with sanitized unknown/unverified classifications. |
| `probe:codex-thread-sample`: `thread/sample` response shape, cached input, unchanged history and token counters, stale-turn and unknown-method errors, a tool attempt, and cancellation while a new turn runs (#5539) | Local RPC and scripted Responses server; no sandbox needed | 0.179.0 matched all six assumptions on 2026-12-28. A sample began with exactly the turn's own request (input, instructions, tools, model and cache key), which is what lets a provider read it from its cache. 0.178.0 already answers the method, but suggestions are offered from 0.179.0 only, so an older release reports just that its version is recognized. `docs/DRIVERS.md`, “Suggested Follow-Ups”. |
| `probe:codex-inference-transport` | Real file-backed account authentication and external model traffic | **Excluded**, including its `--force-http-fallback` variant. It cannot satisfy this suite's account-isolation contract. This suite never reads its authentication source or invokes it. Optional diagnostics do not replace its real-traffic evidence. |

The full suite normally takes about 58 minutes, chiefly waiting on the MCP stub; it makes no paid
model requests. Each probe has a finite deadline and bounded output. The service has a 160-minute
outer limit for slow/failing cases. A CLI lacking a working Linux sandbox can still measure schema,
guard and diagnostic contracts. Its escalation result remains **could not run**, or **acknowledged
unavailable** after the explicit operator opt-in below.

The guard probe runs even when the CLI lies outside `CODEX_GUARD_TRUST_VERSION_RANGE`. A passing
matrix outside the production range reports **measured OK, range can be widened**; a failing one
reports **changed** or **could not run**. The suite imports the production range and predicate and
never silently skips new versions or widens the range. Review the measured evidence before changing
the range in `apps/runner/src/codex-managed-worktree-guard.ts`.

If all approved profile escalation variants retain network access while the directory-denial,
ordinary-network and approval-refusal controls still hold, the escalation report explicitly names
the **provider-mode permission-profile deny withheld by #1336** as re-enablable through a reviewed
code change. It still exits nonzero because the old recorded behavior changed. No hardening is
automatically restored. This re-enablement detection requires a host that permits unprivileged user
namespaces. The hosted workflow grants them to bubblewrap with `scripts/configure-ci-bubblewrap.sh`,
so it measures escalation on every full run; if that preparation fails, the report names the failed
step and escalation reports could not run. The dogfood host has
`apparmor_restrict_unprivileged_userns=1` and `unshare -Ur true` fails with EPERM (operator
measurement, 2026-10-26); acknowledging that host limitation supplies no evidence that upstream has
retained network access.

## Hosted Measurement

`.github/workflows/harness-assumptions.yml` is the primary visibility for this suite. It follows the
harness-neutral contract in [Harness Assumption Probes](harness-assumption-probes.md): daily
detection of the newest `@openai/codex` release, and a full run only for target versions not yet
measured matched with the current probe sources, or on manual dispatch. Each full run measures:

- the newest stable release from the npm `latest` dist-tag;
- the lower bound of `CODEX_GUARD_TRUST_VERSION_RANGE`, read from
  `apps/runner/src/codex-managed-worktree-guard.ts`, so a range change moves the measurement with it.

Each target is installed with `npm install --ignore-scripts` into a disposable prefix and measured
as the unprivileged `harness-probe` user (see
[Isolating Unreviewed Releases](harness-assumption-probes.md#isolating-unreviewed-releases)) with
`CODEX_BIN` pointing at it, a throwaway `HOME` and no acknowledgement, so the namespace
acknowledgement below never applies in CI. `probe:codex-inference-transport` is never run.
Before the suite, `scripts/harness-assumptions-prepare-codex.sh` installs bubblewrap and runs
`scripts/configure-ci-bubblewrap.sh`. Codex (measured on 0.155.1 and 0.166.0) refuses to create its
sandbox helper aliases when `CODEX_HOME` is under the temporary directory, and its benign sandbox
control then exits 101. The escalation fixture therefore places its Codex home in the suite's
throwaway `HOME` whenever that lies outside the temporary directory, as the workflow's private
`TMPDIR` arranges; its workspace and hook state stay under `/tmp`. A local run whose `TMPDIR` is
`/tmp` keeps the old placement, and a sandbox control failure reports its exit status and first
error line. The control runs `codex sandbox -- /bin/sh -c ...`: these releases have no `linux`
subcommand, and the earlier `codex sandbox linux -- ...` form executed a program named `linux`. Two targets take about twice the 47-minute suite. The report is
the job summary and the `harness-assumptions-codex` artifact; it embeds each target's `latest.md`,
including the guard trust classification, so **measured OK, range can be widened** appears there
for review without failing the run. Changed or could-not-run results fail it.

Dispatch a measurement by hand with:

```sh
gh workflow run harness-assumptions.yml --ref main -f harness=codex
```

## Account Isolation and Cleanup Limits

All safe probes use newly created HOME, CODEX_HOME and XDG directories, an allowlisted environment,
disabled host Git configuration and scripted loopback Responses providers. Shell fixture commands
use a non-login `/bin/sh`. No provider account home, credential, real model, or external endpoint
is used. The schema probe also runs in a throwaway working directory. Do not substitute an
authenticated wrapper for the standalone binary.

Probe-owned child groups are killed on completion and cancellation; the PTY helper tears down its
own child group. The systemd service additionally owns the whole cgroup and removes descendants
on service termination. **Residual measurement limit from #1488:** the standalone guard probe does
not prove ownership/absence of detached Codex daemons or deliberately seed daemon reuse to verify
fresh configuration. Its existing default-daemon TUI matrix remains useful but does not establish
those stronger lifetime properties. A race-free daemon attribution/reuse test is not a cheap
addition to this maintenance slice; never scan or kill unrelated Codex/provider processes.

## Optional Local Timer

The hosted workflow above replaces the local timer as the primary visibility. The timer remains an
optional way to measure the exact `codex` installed on one host, for example a dogfood machine
pinned to an older release. It is a dedicated systemd user timer, not a background job inside the
runner; runner state/provider-home doctors do not execute CLI maintenance probes. Nothing here is
required for the hosted workflow.

The timer runs at 15:00 UTC with up to 15 minutes jitter and catches a missed run after downtime.
**Changed and unacknowledged could-not-run results fail the service** and appear in
`systemctl --user --failed` and the journal without opening a report. An acknowledged namespace
limitation stays visible in each run's journal and both reports while other probes can raise new
failures. The fixed timer-report paths are:

- `$HOME/.local/state/wollipog-codex-probes/latest.json`
- `$HOME/.local/state/wollipog-codex-probes/latest.md`

From the dedicated checkout, this one-line check fails for a missing, incomplete or stale report
(older than 48 hours, about two timer periods), and also returns the last complete run's failure:

```sh
pnpm probe:codex-assumptions --check-fresh --report-dir "$HOME/.local/state/wollipog-codex-probes"
```

Inspect failed status and concise classifications without reading files:

```sh
systemctl --user --failed
journalctl --user -u wollipog-codex-probes.service -n 80 --no-pager
systemctl --user list-timers wollipog-codex-probes.timer
```

### Operator Activation Handoff

These commands are for a human terminal or an operator proven outside the hosting stack. This
implementation session does not install/activate units, update the installation, or restart any
hosting component. The dedicated checkout must never be the hosting stack checkout. Update it
deliberately when adopting later probe code; the timer itself never fetches or modifies Git refs.

```sh
git clone https://github.com/picoduck/wollipog.git "$HOME/wollipog-codex-probes"
cd "$HOME/wollipog-codex-probes"
pnpm install --frozen-lockfile
install -Dm644 scripts/systemd/wollipog-codex-probes.service "$HOME/.config/systemd/user/wollipog-codex-probes.service"
install -Dm644 scripts/systemd/wollipog-codex-probes.timer "$HOME/.config/systemd/user/wollipog-codex-probes.timer"
mkdir -p "$HOME/.config/systemd/user/wollipog-codex-probes.service.d"
```

Before activation, create `~/.config/systemd/user/wollipog-codex-probes.service.d/override.conf`
with the actual standalone executable/toolchain paths (the template contains no secrets):

```ini
[Service]
Environment="PATH=/absolute/node/bin:/absolute/codex/bin:/usr/local/bin:/usr/bin:/bin"
Environment="CODEX_BIN=/absolute/codex/bin/codex"
ExecStart=
ExecStart=/absolute/node/bin/node --import tsx scripts/codex-assumptions.mjs --report-dir %h/.local/state/wollipog-codex-probes
```

Then activate and verify the dedicated units only:

```sh
systemctl --user daemon-reload
systemctl --user enable --now wollipog-codex-probes.timer
systemctl --user start --no-block wollipog-codex-probes.service
systemctl --user list-timers wollipog-codex-probes.timer
journalctl --user -u wollipog-codex-probes.service -f
```

The first measurement may take about 58 minutes. A failed sandbox capability check still permits
the independent probes to finish and initially produces an overall failing report. **Read that
first report before configuring any acknowledgement.** If escalation reports the recorded
`sandbox_namespace_unavailable` cause, the operator may create
`$HOME/.config/wollipog-codex-probes.env` containing:

```ini
CODEX_ASSUMPTION_ACKNOWLEDGED_UNAVAILABLE=escalation
```

The unit reads this optional environment file; neither the template nor the suite enables the
acknowledgement by default. The comma-separated setting names probes, but only `escalation` with
the exact recorded `bwrap: No permissions to create new namespace` preflight denial is eligible.
The failed preflight must have exited normally: a timeout, signal, missing/incompatible binary,
unrecognized sandbox failure or incomplete result still exits 2. Any changed measurement exits 1
regardless of the acknowledgement. No host settings are modified.

Subsequent reports label the entry **acknowledged unavailable: Host denies unprivileged user
namespaces...**, retain its underlying `could not run` assumption and `measuredStatus`, and record
the reason code in JSON. Exit 0 then means operational success with that visible measurement gap,
not that escalation passed. Remove the setting when moving to a capable host. The freshness check
still requires a complete report no older than 48 hours and returns its recorded exit code; adding
the setting does not reinterpret an earlier failing report. Unit activation and acknowledgement
configuration are operator handoffs, not installation changes performed by this agent.
