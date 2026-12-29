# Keeping box runners up to date

## Update several installations

Open **Updates** and choose **Choose Updates**. Start with all eligible installations or narrow
the selection by Machine, category or individual installation. **Review Selected** shows the
versions, sources, restart impact and reasons for skipping other installations. **Defer Restarts**
lets you continue with harnesses alone. **Update Selected** checks each offer again as it runs.
Finish active work first. SSH restarts also require idle sessions to finish. Bulk updates never
confirm an interruption. **Check for Updates** and **Choose Updates** look for SSH builds even on
compatible Machines. Confirmed builds appear in **Available** and the navigation count.

You can leave the page and return to **Updates** to see results. The same viewer on this device
can recover progress for this instance after a disconnect or restart. **Retry Outstanding** checks
the current inventory and excludes verified installations. Check unverified versions in Machines
before retrying. Closing the app or losing the connection leaves undispatched updates for review.

The desktop app, local server and bundled runner restart together. Managed SSH Machines reconnect
on their previously verified builds. If those builds cannot be verified, check Connections before
restarting. After restart, review SSH runner builds again on the updated server. An explicit
reconnect from Connections also allows a Machine to take the server's current build.

## Automatic Updates

Open **Updates → Automatic Updates**. Every installation starts on **Notify Only**.
Choose **Configure** for a single Machine and installation. An owner or administrator of
the personal organization with management access to that Machine can make this choice.
The server remembers each choice separately, even when the dashboard is closed.

| Installation | Optional policy | What happens |
| --- | --- | --- |
| Updatable desktop app with stable background checks enabled | **Download Automatically** | This device holds the signed package in memory until you review it or quit. Installation and restart still require approval. The bundled server and runner update with the app. |
| Managed SSH runner with a known platform and deployed build | **Download Automatically** | The server prepares its matching runner release in the release cache and requires a publisher digest. Review the build in **Choose Updates** before deployment. Nothing connects over SSH or restarts during preparation. |
| [Operator-approved Claude Code or Codex](#operator-approved-harness-releases) on protocol 449 or later | **Update When Idle** | The runner verifies the two staged files and switches the dedicated launcher. The previous executable stays available. |

Server deployments, externally managed installations and pinned releases stay under
manual control. Ordinary vendor and npm releases and Antigravity still need the
checks and approvals under **Choose Updates** or **Connections**. A published release
alone cannot establish compatibility. Stage only independently verified releases and
reserve each dedicated launcher for Wollipog. It cannot detect independent processes.

**Stabilization Period** defaults to 24 hours. Enter 0 through 720 whole hours. The
wait starts when the server first observes the exact offer after consent and starts
again when the offer or setting changes. The server checks about once a minute. Work,
pending decisions and live providers defer installation. Immediately before switching,
the server rechecks consent, access, work and the offer. The runner checks the connection,
its local work, the pin and both files again. No automatic policy forces a restart.

Choose **Notify Only** to withdraw one permission. **Exclude** clears every automatic
policy for that Machine. **Include** leaves them off. A switch already authorized can
finish. Loss of the approving administrator's access or removal of their paired device
requires a new opt-in when detected.

Use **Activity** to inspect the latest 50 entries per Machine and the current desktop
launch's latest download attempt. A verified switch records the previous and installed
versions and completion time quietly. A pending offer shows its latest reason for waiting.
The server retries failed checks, interrupted downloads and preparations interrupted before
authorization after one hour and then two hours. After three failures, inspect the source and permissions and review
manually. For **Unverified**, rediscover the installation in **Connections** and check
the version before proceeding. The server will not automatically repeat that offer.

## Check individual harness installations

Agent Harness updates are separate from runner updates. Protocol v175 reports each discovered
Claude Code, Codex, or Pi installation and its update-check evidence in Machine settings. An npm
installation whose exact Node and npm runtime can be verified checks registry dist-tags through the
Machine's npm proxy/registry configuration. A published version is not automatically known compatible
with that Machine. A failed check leaves the installed version visible without exposing proxy or
registry diagnostics; an offline Machine shows its last reported status. The selected Codex executable
is probed through `--help` for its built-in `codex update` command. When it advertises that command, guidance prefers the
selected executable's own updater through its exact launch command; otherwise it names the package
tree and directs the operator to the manager that installed that copy. A package-tree path alone does
not prove whether npm, Bun, Yarn, Homebrew, or another manager owns it. Generic npm upgrade commands
are not offered for existing installs.
Set `WOLLIPOG_HARNESS_UPDATE_CHECKS=off` in the runner environment when organization policy disallows
registry checks. Set `WOLLIPOG_HARNESS_UPDATE_PINNED=claude,codex` (or another comma-separated subset
of `claude`, `codex`, `agy`, and `pi`) to mark installed versions as pinned and suppress release checks and
notifications for those harnesses. Wollipog never changes a running Agent Harness executable; after an external upgrade,
restart idle sessions and rediscover.
Machine settings labels a pinned installation and a policy-suppressed release check separately. A
failed check establishes no current release status. After resolving the check failure, an owner or
admin of the personal organization can rediscover the installation from Connections with
**Rediscover Agents** in the Machine's ⋯ menu. It works on native and SSH Machines, reads installed
versions and models again, and does not restart the runner or interrupt sessions. An unavailable
integration shows its availability reason separately from release status, since an upgrade may be the
way to restore compatibility.
Agent Details quotes the launch command for the
stated Machine PowerShell 7.3 or later or POSIX shell, or for a POSIX shell inside the named WSL distribution.
Any displayed Codex self-update command uses the discovered launch target and the same shell context.
For a native Windows `.cmd`, `.bat`, extensionless, or ambiguously dotted launch such as `codex.v2`,
Agent Details lists the executable and argument array as reference data instead of a copyable command.
PowerShell routes these wrappers through `cmd.exe`,
which can expand percent signs or alter embedded quotes; arbitrary wrapper behavior cannot be
verified from the path alone, and a command without an explicit native executable suffix can resolve
to one through `PATHEXT`.
The same reference-only treatment applies to explicit `cmd.exe`, `cscript.exe`, `wscript.exe`,
`find.exe`, and `sqlcmd.exe` launches. PowerShell's Windows argument-passing mode uses legacy
behavior for those executables. Native Windows probes showed that a copied `cmd.exe` command expands
a quoted percent reference, while `cscript.exe` can merge an embedded-quote argument with the next
argument.
Built-in Codex update guidance likewise sends the operator to the
original manager for that exact installation instead of promising a safe copied command.
Other explicit `.exe` and `.com` launches and POSIX commands inside WSL retain their shell-specific command guidance.
During a rolling upgrade, a runner built before the Windows command guard may still report a
copyable Codex update command for a launch that uses legacy PowerShell argument passing. The
dashboard applies its own launch classification to runner-provided guidance in Agent Details,
Machine Settings, agent remediation, and onboarding. For such a native Windows launch it replaces
an old PowerShell update command with manager guidance. Safe advisory text from current runners, other
explicit native executables, and WSL guidance remain visible. Protocol version alone cannot
identify the guard because both runner builds use protocol v179.

Boxes run the runner **binary deployed to them** (a Node SEA executable copied over SSH), not
this repo's source. Restarting your dev stack updates the *local* runner you launch from source,
but every box keeps whatever binary was last `scp`'d to `~/.agent-manager/agent-manager-runner`
— so after a protocol bump the fleet shows **outdated** badges until each box is redeployed.

## Ordinary Harness Releases

Open **Updates** beside Settings (under **More** on phones) to see Wollipog and the
current instance’s Machines. The count includes actionable updates. A published release
alone does not make a harness eligible. For owners and admins of the personal organization,
**Check for Updates** requests discovery on manageable online Machines. Other Machine
managers can check Google Antigravity where supported. Results arrive as Machines report back.
From protocol 443, open **Connections** and select the Machine, then open **Agents**
or **Google Antigravity** for details and **Check Again**.
Discovery normally runs every five minutes. Antigravity reuses a recent Google check for
30 minutes on automatic refresh. A manual check requests fresh metadata. Only a person with
management access can start an update. Confirm the Machine, launcher path, source and version.
All checks and file changes run on the selected Machine, including when connected over SSH.

| Installation | Source and action |
| --- | --- |
| Google Antigravity managed by Wollipog on supported Linux and macOS hosts | Google's release manifest and SHA-512 archive. Checks the staged version and ACP handshake and verifies access after activation. Restores the previous generation if verification fails. |
| Antigravity found on PATH | Google release comparison only. Stop sessions, update with the original installer on that Machine and choose **Check Again**. A separate managed install leaves the external executable alone. |
| Native Claude Code at `~/.local/bin/claude` pointing directly to `~/.local/share/claude/versions/<version>` | Anthropic stable channel. The installed and downloaded files must match their platform manifests by SHA-256. Switches the launcher symlink and retains the old file. |
| Global npm Codex in a standard nvm or fnm prefix | Uses the public npm latest stable tag for `@openai/codex` and its exact platform package. Verifies both SHA-512 digests and stages with the prefix's Node and npm offline, with scripts disabled. Leaves other Node prefixes alone. Custom registry settings and nonstandard layouts use external guidance. |
| Windows, WSL guest launches, image-managed containers, system or shared prefixes, Pi, Homebrew, other package managers and ambiguous ownership | No ordinary in-app replacement. Select the exact installation in the original manager on that host or distro, or rebuild the container image. Follow the displayed self-update command only for the named copy. Rediscover after upgrading. |

Claude and npm activation requires a non-root runner user on native Linux or macOS x64 or
arm64, owner-controlled files and directories, matching stable versions and a supported
platform build. The runner checks fixed HTTPS origins without forwarding registry credentials.
Use the Machine pin for installations governed by external version policy. Finish sessions
first, including independent processes outside Wollipog that the runner cannot see. The first
managed Antigravity install also requires an idle Machine and enabled release checks because
it can take precedence over an existing PATH copy. The
runner checks its live sessions again before activation. Pinning and disabling release checks
also prevent activation. Older peers must upgrade before they can confirm an ordinary update.

A published version does not establish compatibility. Wait for rediscovery to verify the
exact installation and its integration. After a timeout, disconnection or verification
failure, check the installed version again before retrying. For Claude, use the native
installer to restore the desired release. Rediscover before use.

### Interrupted npm Codex Updates

During an authorized update the runner records the operation in its private data directory
under `codex-npm-recovery-v1/<installation-id>.json`. It creates an exclusive
`.wollipog-codex-pending` marker beside the package, moves the old directory to
`.codex-backup-<operation>` and activates the staged package. A failed second move attempts
immediate restoration. Normal verification removes the backup.

If the runner stops between moves, reconnect the same Machine and finish sessions. Discovery
checks the record even if the launcher is broken. Use **Check Again** to retry. A pin, disabled
release checks, an older control plane or another running update can defer recovery.

The runner restores only the previous package into an absent destination. It checks the
Machine, prefix, launcher, Node, npm, platform, ownership and identities and contents of both
packages. The still-staged replacement proves the second move did not complete. Recovery
never downloads a release or invokes npm. If the package is already in place, the runner
leaves it alone. A restoration needs rediscovery of the exact version and supported App
Server to clear its record. A completed switch releases its lock even when the new version
fails verification, so you can install a compatible release later. In that case the backup
is retained. Check the runner log for the installation ID, outcome and retained backup name.

**Check Again** refreshes the installed version. Once a completed switch releases its
record, further checks cannot remove its backup. Repeated failures can leave several full
copies. After verifying or repairing that exact installation, stop sessions and confirm
the logged backup's prefix, ownership, package name and previous version. Archive that
directory outside the npm prefix if you need the old release, or remove just that directory
when you no longer need it. Leave uncertain copies in place.

For a legacy backup, missing evidence, changed package or conflicting destination, stop all
users of that prefix, including independent processes. Preserve the files and compare the
record, marker, prefix and package versions. Never choose a backup by filename alone. If
ownership or contents are uncertain, repair the specific prefix with its original manager.
After verifying the repair, stop the runner and archive any stale record and matching marker
together before retrying updates. Verified recovery removes the matching obsolete package.
Unexpected files and interrupted cleanup can leave files for inspection. Restart and
rediscover before use.

## Operator-Approved Harness Releases

**Updates** groups harness releases by Machine. Choose **View Machine** and open the
installation under **Agents** for **Release Details** and **Check Again**. A check requests
discovery on that runner, including an SSH-connected runner. Wait for
**Last Checked** to change. An npm publication alone does not authorize installation.

From protocol 438, an owner or admin of the personal organization with Machine management
access can use **Update** for an explicitly managed Claude Code or Codex release. This is an offline,
staged-release manager. It needs no registry credentials, shell, sudo or package-manager command.
It does not take ownership of a vendor's installation. To opt in on a native POSIX runner,
including a remote runner, the operator must first do the following.

1. Choose a dedicated, canonical directory owned by the non-root runner user with mode 0700.
   Keep it outside repositories and other managers' trees. Use only trusted parent directories
   and a single runner and writer. The directory must already be discoverable on this Machine.
2. Stage two trusted, self-contained executables as `codex-<version>` or `claude-<version>`.
   Use regular, single-link, user-owned files with mode 0500. Verify origin and compatibility
   on this OS and architecture independently, including the harness protocol. The operator
   attests compatibility by supplying the exact digests. Use a relative symlink named `codex`
   or `claude` to the current file. Leave external installations and vendor links alone.
3. Set `WOLLIPOG_HARNESS_RELEASES` in the runner environment to a JSON array like the following,
   substituting the real path, platform, architecture, stable versions and SHA-256 digests.
   Each path can appear only once. Each release pair requires fresh operator approval.

```json
[{
  "path": "/opt/example/bin/codex",
  "platform": "linux",
  "arch": "x64",
  "from": "0.199.0",
  "to": "0.210.0",
  "currentSha256": "<64 lowercase hex digits>",
  "nextSha256": "<64 lowercase hex digits>"
}]
```

The runner checks the version floor and file digests before offering a release. Pinning and
disabled checks take precedence. Finish all sessions and wait for discovery to settle before
confirming the path and version. Activation rechecks the offer, changes only the symlink
atomically, and runs discovery again. The old file remains available for operator recovery.
After a disconnect or an unverified result, rediscover before retrying. If the new release
fails its integration probe, stop sessions and have the operator restore the previous link,
then rediscover. Windows, WSL, package and version managers, custom wrappers, container images
and cloud environments remain with their own managers. Use the exact reported context.

## How staleness is detected

- Every runner reports its `protocolVersion` when it registers. The dashboard compares it to its
  own `PROTOCOL_VERSION` (`packages/protocol`) and badges older runners **outdated**.
- Each box row persists `deployed_version` — the sha256[:16] **content hash** of the binary last
  deployed — and `triple`, the platform detected on bootstrap (e.g. `aarch64-unknown-linux-gnu`).
  Both show on the box card (Deployed Binary). Content hashing, not `--version`, decides whether
  a redeploy is needed: launch-contract changes don't always change the version string.
- Downloaded binaries live under `~/.agent-manager/runner-bin/<release-tag>/`. Each has a manifest
  containing its repository, release tag, asset name, byte length, and full SHA-256. A missing,
  malformed, wrong-release, wrong-size, or wrong-hash manifest is diagnosed and downloaded again.
  New downloads additionally record that the digest was verified against GitHub's release-asset
  metadata. Existing schema-1 manifests and legacy-named exact-release caches remain readable for
  offline rollback. The old unversioned cache is deliberately ignored with a warning.
- A verified full digest is reused across boxes and through deploy comparison, avoiding repeated
  reads of the same large artifact. Managed retention keeps the current release plus one prior
  known-good release for rollback; older release directories are pruned only after a successful
  current resolution.

## Capability gates during rolling upgrades

The outdated badge is not the safety boundary. Commands that an old runner would ignore are gated
by the minimum protocol that introduced them, in both the dashboard and control plane:

Protocol v30 additionally persists Claude Code readiness and verified optional flags. A pre-v30
runner remains readable but has no structured Claude billing/PATH diagnosis; redeploy it before
relying on effort, auto-permission, or stream-image gates from the dashboard.

Protocol v31 adds optional recursive subagent usage/duration attribution and the normalized
`agent` tool kind. Old runners remain wire-compatible and their timelines still render, but may be
flat, lack rollups, or show Task as a generic tool. Redeploy/restart each runner before relying on
recursive agent trees; the existing outdated badge identifies runners that still need refresh.

Protocol v42 adds provider-aware weighted admission metadata and leases. During a rolling upgrade,
v41 and older runners still honor the box slot ceiling but do not claim provider quota slots; update
every process sharing one runner data directory before relying on an agent-specific quota.

Protocol v43 adds runner-owned bubblewrap policy diagnostics. Old runners do not understand or
enforce `executionIsolation`; redeploy every target before relying on the Linux/WSL write or network
boundary. Strict sessions fail before provider construction when bubblewrap is absent.

Protocol v44 adds bounded per-session provider-state retention diagnostics and cleanup reconciliation.
Older runners keep their existing transcript stores but do not journal failed cleanup, enforce the orphan
age/byte ceilings, retire the migrated shared leaf, or require a stable non-empty fork artifact.

Protocol v45 adds native macOS Seatbelt and Windows Job Object modes. Redeploy a macOS/Windows runner
before selecting either mode. Seatbelt is a write/network boundary; Windows Job Objects provide only
kill-on-close process-tree containment and reject `network: "deny"` rather than overclaiming isolation.

Protocol v46 adds the shared approval-kind and governance-audit vocabulary. Audit persistence is
control-plane-owned, but the protocol bump still requires runner redeployment before it can register
against a v46 control plane.

Protocol v47 moves cost and distinct-tool thresholds into the runner's normalized event path. A
crossing cancels the turn and holds queued prompts until `rearm_governance` arrives. Continue advances
the threshold by the original fixed allowance window rather than clearing it. Older runners retain
between-turn policy behavior, but redeploy before relying on active interruption or held-queue resume.

Protocol v53 adds the distinct `durable_session_command` envelope and runner-owned automation receipt
journal. Durable schedules fail closed against v52 and older runners: an older process cannot safely
execute a legacy inner command while ignoring its receipt contract. Redeploy and restart every runner
that may receive automations before relying on reconnect/restart retries. Existing interactive session
commands remain compatible, and legacy automation executions keep their prior at-most-once semantics.
All runner processes sharing one data directory must be upgraded together: v53 coordinates command
ownership with box-wide locks and process leases and establishes fsynced acceptance/provider-handoff
boundaries. A runner that reconnects as pre-v53 after work was claimed causes that work to fail closed.

Protocol v57 makes dashboard terminals detachable across runner transports and control-plane
restarts. The runner retains a bounded, sequence-addressed output tail and replays shell snapshots
followed by an authoritative inventory fence after registration. The control plane persists that
tail separately from session events and marks live v57 shells `reconnecting` during an outage.
Pre-v57 runners remain compatible with terminal open/input/close, but their processes resolve as
exited on disconnect because they cannot prove a surviving inventory; update before relying on
detach/reconnect recovery.

Protocol v78 carries ordinary prompts admitted during queued/starting launches through the durable
command journal. The command ID is also the runner queue ID and the canonical user-event identity,
so the dashboard can show one pending transcript bubble across reload, retry, live admission, and
history reconciliation without matching user text. Cancellation remains deliberately narrow: the
control plane may cancel only a persisted command that has never entered its send lane; after that,
the dashboard requires the exact ID in a current runner `session_queue` projection. Sent, accepted,
started, or offline queued work is never reported as cancelled without runner evidence. Terminal
failed/uncertain bubbles may be dismissed locally; dismissal retains the outcome tombstone while
scrubbing the stored prompt payload.

Protocol v79 adds exact provider-authentication terminal receipt projection for mixed-version peers.

Protocol v80 lets runners publish normalized, secret-free subscription allowance windows and supports
correlated no-turn refresh requests while preserving last-known usage snapshots.

Protocol v81 distinguishes managed external-job waits from continuation delivery. The runner now
persists structured Claude job identity and parent-turn barriers before detachment, resumes a parent
when its barrier becomes terminal, and retains an accepted-but-undelivered continuation as visibly
pending instead of replaying it. Update runner and control plane together before relying on the
**Waiting on External Job** or **Follow-Up Pending** states. Provider-opaque detached processes
remain untracked and carry no automatic-resume promise.

Protocol v82 adds projection-safe managed-job inventories and a structured continuation-delivery
event. The control plane durably separates runner job state, transcript projection, notification
queueing, and authenticated dashboard observation, and rebuilds those stages from live or hydrated
history after reconnect/restart. Update runner, control plane, and dashboard together before relying
on **Background Delivery** watchdog badges. A dashboard observation is not an OS push/display/click
receipt; durable push dispatch and display acknowledgements remain a separate capability.

Protocol v83 makes provider capability explicit: Claude sessions report managed background-work
tracking, while providers without a durable lifecycle signal report **Detached Work: Untracked**.
Managed continuations carry bounded provider-neutral terminal summaries without provider paths or
output references. The control plane now persists one background-notification outbox row per push
subscription and distinguishes push-service acceptance, browser display, and user click. Retry is
notification-only; it never resubmits an accepted continuation or claims exactly-once behavior for
arbitrary detached side effects.

Protocol v106 retires **Background Work Resumed** as a current-state badge. A settled continuation
clears the live badge, while its bounded, timestamped job and delivery receipt remains inspectable
in the **Background Work** panel. The panel consumes the privacy-safe inventory introduced in v82;
commands, paths, credentials, provider context, and raw output remain runner-local. During rolling
updates, a legacy `resumed` sentinel is accepted but normalized to no current background state.
Inventories longer than the shared 128-job projection limit disclose that older history is omitted,
and barrier progress uses the durable delivery totals instead of treating the visible suffix as complete.
Bulk session snapshots carry only a compact history-available signal; opening the panel loads the
bounded privacy-safe inventory through the authorized single-session projection.

| Capability | Minimum protocol |
| --- | ---: |
| Find/adopt unmanaged agent sessions | 6 |
| Reprocess an adopted transcript | 8 |
| Browse the runner for a workspace directory | 10 |
| Load rich branch/worktree diffs | 12 |
| Stage or unstage individual hunks | 13 |
| Browse/read session files | 16 |
| Open a session terminal | 17 |
| Open a workspace in a host editor or file manager | 22 |
| Cancel a queued prompt | 23 |
| Rewind a worktree checkpoint | 25 |
| Fork a provider conversation | 28 |
| Accept retryable durable automation commands | 53 |
| Reconcile detachable terminal sessions and bounded history | 57 |
| Preserve queued prompt identity across admission and reconnects | 78 |
| Report subscription allowance windows and refresh results | 80 |
| Resume a parent after managed background-job completion | 81 |
| Track managed background delivery projection and observation | 82 |
| Inspect the bounded managed background-job inventory | 82 |
| Classify provider background-work tracking explicitly | 83 |
| Discover and safely adopt external Pi sessions | 156 |
| Remove a workspace set in the runner's configuration | 279 |

A missing protocol version is treated as **unknown**, not optimistically supported. Protocol
metadata itself arrived in v15, so the dashboard cannot prove which earlier commands such a runner
understands. Disabled controls and HTTP 409 responses say what needs a newer runner on that machine
and to update and restart it, instead of waiting for a runner timeout. The sentence carries no
protocol numbers; each such 409 also returns `requiredRunnerProtocolVersion` and
`runnerProtocolVersion` (`null` when the runner reported none) beside `error`.

## Native runners are externally managed

For Linux systemd installations managed with `wollipog service upgrade` or `wollipog update`,
see [Generic Upgrade Staging Prerequisites](./headless-deployment.md#generic-upgrade-staging-prerequisites)
for the private ownership/filesystem profile, interrupted-slot refusals, download bounds, and
operator inspection before separately authorized manual recovery.

A native runner started from a shell or service is not a child of the dashboard. The dashboard must
not kill or replace a process it does not own, especially while it may hold active sessions. When a
native runner is outdated or does not report a protocol version, its card now explains the safe
manual sequence:

1. Let active work settle.
2. Update the source checkout or rerun the matching standalone runner installer.
3. Stop the existing process.
4. Relaunch it with the same config and service/shell command.

For a source checkout the common command is `pnpm runner --config runner.config.json`. Standalone
installs should rerun `scripts/install-runner.sh` or `scripts/install-runner.ps1`, then relaunch with
their existing arguments. A future managed-native-runner design may add start/stop ownership; this
release deliberately provides health and restart guidance without pretending the dashboard owns the
process.

### Standalone Installer Identity and Rollback

Fresh standalone installs now use these canonical locations:

- macOS/Linux: `~/.local/bin/wollipog-runner` and
  `~/.config/wollipog/runner.config.json`.
- Windows: `%LOCALAPPDATA%\Wollipog\wollipog-runner.exe` and the adjacent
  `runner.config.json`.

The installer also refreshes a byte-identical executable at the former command path:
`~/.local/bin/agent-manager-runner` on macOS/Linux or
`%LOCALAPPDATA%\AgentManager\agent-manager-runner.exe` on Windows. Existing services and saved
commands can therefore keep using the old path during the compatibility window. POSIX replacement
is atomic. Windows uses an atomic file replacement when the old alias is unlocked; if a running
legacy process holds it open, the installer preserves the complete old alias, finishes canonical
setup, and warns the operator to stop that process and rerun the installer. The runner's
durable `~/.agent-manager` data root, the SSH-managed
`~/.agent-manager/agent-manager-runner` path, the desktop bundle identifier, and repository slug
are separate identities and are unchanged.

Configuration is not copied between identities because it can contain a runner credential. When a
canonical config already exists it wins. Otherwise, if the former installer config exists, the
installer leaves it byte-for-byte in place, continues to print a start command that uses it, and
emits a path-only warning once. A fresh config is created at the canonical location only when
neither config exists. Moving an existing config is an explicit operator action that should include
credential rotation; the installer never duplicates that secret-bearing file. Fresh POSIX configs
are created with mode 0600 inside a mode-0700 canonical config directory.

Rollback stays symmetric during the window. A service that still names the legacy alias receives
the newly verified binary on each current installer run after it releases any Windows executable
lock; a locked invocation leaves the prior complete alias usable and reports the required retry.
Running an older installer can replace the
legacy alias without deleting the canonical binary or either config, so the old service command can
be restored independently. Do not remove the executable alias until all supported service templates
and documented commands use `wollipog-runner`, at least two stable releases have installed both
paths, and an upgrade/downgrade audit shows no supported rollback depends on the old command. Do not
remove legacy-config selection merely because time elapsed; it requires an explicit credential
reissue migration plus upgrade and rollback evidence that no supported install still relies on the
former location.

SSH-managed boxes use a different, explicit ownership policy: the remote runner is the command of a
dashboard-owned SSH tunnel and stops when that SSH process stops. Auto-reconnect starts a fresh
bootstrap; it does not keep work executing during a disconnect. See
[SSH runner lifecycle and durable-service design](./ssh-runner-lifecycle.md) for the shipped
guarantees and the gated design for an optional unattended service mode.

## One-click update (the Update runner button)

Every SSH-managed machine card exposes **Update runner**
(`POST /api/boxes/:id/update-runner`). It:

1. Detects the machine's current platform instead of trusting stale saved metadata.
2. Resolves and hashes the dashboard's exact candidate for that platform.
   It checks `$WOLLIPOG_RUNNER_BIN_DIR` and `apps/runner/dist-bin` (explicit development overrides)
   before downloading from the **exact release embedded in this packaged control plane**.
   A build prepared by **Download Automatically** can skip the transfer only if fresh publisher
   metadata and a new hash of the cached file both match the prepared digest. The release workflow injects
   that tag (normally `v<app-version>`; manual test releases inject their unique test tag).
   Each location is checked for `wollipog-runner-<triple>` first and the compatible
   `agent-manager-runner-<triple>` name second. A release falls back only when its metadata proves
   the canonical asset is absent; checksum or download failure never downgrades to the legacy name.
   An actual legacy selection emits a value-free migration warning. The control plane persists a
   release-scoped marker in its managed cache so repeated box updates and process restarts do not
   spam the same warning. Canonical selection emits no migration warning.
3. Compares that candidate with the build identity recorded for the machine. If they match, the UI
   reports **Already current** with the build hash and source; the healthy runner is not restarted.
4. If they differ, checks for active sessions and starts the normal reconnect/bootstrap path.
   Bootstrap copies and relaunches the runner by content hash. Progress then streams over the live
   socket (`deploying → online`).

The request fails with HTTP 409 rather than interrupting any non-terminal session. Let runner work
settle first, or explicitly repeat the API request with `{ "force": true }` when interruption and
snapshot-based recovery are acceptable.

If candidate resolution fails, the request returns the exact error and the box keeps its current
runner — nothing is marked failed. A `started` response means deployment has begun; the card's
connection status, runner version, protocol, and fresh harness discovery are the completion signal.
An SSH runner stays deploying until discovery completes. A new ownership block, a previously ready
harness becoming unavailable, or a previously authenticated account losing readiness marks the
Machine failed with recovery guidance while leaving the connected runner available for inspection.
See [Linux Delegation and Update Readiness](./ssh-runner-lifecycle.md#linux-delegation-and-update-readiness)
for containment, shutdown acknowledgment, unsupported hosts, and historical-lease limitations.

For a private repository, launch the control plane with `GH_TOKEN` or `GITHUB_TOKEN` scoped to
`Contents: read`. The token is used only against `api.github.com`, is stripped before asset-CDN
redirects, and is never logged or written to the cache manifest. Without credentials, the error
names the exact tag and asset and directs the operator to authenticated or local staging options.

## When Update Runner can't help

If **Update runner** reports **Already current** while the runner protocol is still outdated, the
best binary the dashboard can resolve is itself older than the dashboard — no matching release or
staged development build with the new protocol exists yet for that platform. The card's hint names
the preferred artifact to produce: `wollipog-runner-<triple>`. Current builds emit that canonical
name plus a byte-identical `agent-manager-runner-<triple>` rollback alias; consumers retain the
legacy fallback throughout the compatibility window. Two ways to supply it:

The POSIX installer verifies GitHub's publisher digest for either name and, when `SHA256SUMS` is
present, cross-checks its one exact entry from the same release tag. It warns once after a successful
legacy fallback per release, using a release-scoped marker while keeping the emitted warning free of
the repository, tag, target, path, and credential values. Publishing the legacy alias remains
required until every item in the removal gate below has evidence.

- **Publish a release** whose assets include the per-platform runner binaries (see
  `.github/workflows/release.yml`; the tag must match the version fields).
- **Rebuild locally and stage it** where the resolver looks first:

  ```bash
  # On a machine (or WSL2 distro) matching the box's triple — SEA needs Node 24:
  export PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$PATH"
  pnpm install
  TARGET_TRIPLE=aarch64-unknown-linux-gnu pnpm --filter @wollipog/runner build:binary
  # Stage where Update runner will find it — a dev-staged dir, NOT the cache:
  #   copy dist-bin/wollipog-runner-<triple> into $WOLLIPOG_RUNNER_BIN_DIR
  #   (the byte-identical dist-bin/agent-manager-runner-<triple> alias supports rollback)
  #   (or leave it in apps/runner/dist-bin when the dashboard runs from this repo)
  ```

  **Don't stage into `~/.agent-manager/runner-bin` for this flow**: that directory is a managed,
  release-identified download cache. Entries without a matching manifest are deliberately ignored.
  Put operator-built binaries in `$WOLLIPOG_RUNNER_BIN_DIR` (or `apps/runner/dist-bin`) instead.

  Cross-compiling SEA binaries is not supported — build on (or in a VM/WSL2 of) the target
  platform. Then choose **Update runner** and the new hash deploys.

## Legacy Asset Removal Gate

The fallback is intentionally installable for the published v0.15.0 legacy-only release. Its local
warning is an operator migration signal, not telemetry, and contains no repository, tag, target,
path, or credential value. Do not infer fleet migration from silence in a single process.

Remove `agent-manager-runner-*` consumption only in a separately reviewed cleanup after all of the
following evidence exists:

1. Two consecutive published stable releases (the supported current release and its supported
   rollback predecessor) contain `wollipog-runner-<triple>[.exe]` plus the publisher checksum entry
   for every one of the six release targets.
2. The release inventory gate and all six native `--version` checks pass for both releases, and the
   POSIX installer, Windows installer, control-plane resolver, and desktop bridge smoke tests prove
   canonical selection without a migration warning.
3. The minimum supported packaged control-plane release no longer embeds v0.15.0 or any other
   legacy-only runner release tag, and the documented rollback window for those releases has ended.
4. A deliberate legacy-only fixture still installs with exactly one value-free warning immediately
   before removal, proving the fallback was observable rather than silently abandoned.

Until every item is recorded in release evidence, keep canonical-first selection, the fail-closed
no-downgrade rule, the warning, and the legacy fallback together.
