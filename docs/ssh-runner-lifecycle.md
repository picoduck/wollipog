# SSH runner lifecycle and durable-service design

## Provider Setup and Connection Health

Protocol v357 reports timestamped installation compatibility, authentication observations and
bounded reasons for provider setup. Busy or inaccessible accounts remain uninspected, never
implicitly signed out. Older peers omit these observations and remain unknown. Opening setup
does not change account defaults, profile grants or session bindings.

SSH registration establishes an online transport. `BoxView.harnessReadiness` separately records
checking, ready or failed replacement verification, retaining installation/account regressions
and discovery timeouts. Rediscovery can clear a readiness failure without replacing the tunnel.
The service upgrader still enforces its independent fresh-discovery baseline and rollback checks;
an online transport alone does not certify an upgrade. Conservative legacy updater facts remain
available for older peers.

## When Disconnected

Open **Machines** and select the SSH machine. New connections try a Linux user service
automatically. No administrator access or public runner address is required. The machine
page shows what happens if the SSH tunnel closes or you quit Wollipog.

- **Keeps Running** means the runner continues working without a connection. It starts
  again after a reboot. Rebooting interrupts a running turn.
- **Keeps Running Until Reboot** means work continues while disconnected but the runner
  needs a new connection after reboot. This label is reserved for machines reporting that capability.
- **Stops With Control Plane** means the SSH connection owns the runner. Check the reason
  on the machine page. Update an older runner or adopt shared data first if prompted.
  If the user service or private forwarding is unavailable, you can keep using this mode.

Existing machines keep their setup. To switch, select **Keep Running When Disconnected**
or **Stop With Control Plane**, then **Change Now** or **When Idle**. A scheduled change
survives restarting Wollipog. Close open terminals and agent TUIs, finish signing in
and wait for work to finish. Sessions that cannot resume need to be stopped first.
Choose **Cancel Change** before the runner restarts to cancel the scheduled change.
The runner restarts once, using the same sessions, history and worktrees. A missing
agent or sign-in restores the previous setup and appears on the machine page.

Use **Reconnect** to restore the tunnel to a background runner without interrupting it.
**Restart Runner** interrupts active work. To test, start a long turn and quit Wollipog.
Reopen it after the turn finishes and check the transcript. To check startup after a
planned reboot, reconnect to the machine and check its status and earlier history.

## Supervised tunnel mode

A machine marked **Stops With Control Plane** runs in supervised tunnel mode. The control plane owns one local
`ssh` child per box. That process creates the reverse tunnel and executes the runner as its remote
command. The runner therefore lives exactly as long as that SSH connection:

- a transient network failure or SSH exit stops the remote runner;
- the control plane marks the box offline and, when auto-reconnect is enabled, retries with bounded
  exponential backoff;
- a manual reconnect or update supersedes the previous deployment epoch, kills its SSH child, and
  starts a fresh bootstrap;
- control-plane shutdown intentionally stops every owned SSH child and its remote runner;
- durable session metadata remains on the runner host, so a later bootstrap can hydrate and resume
  supported provider sessions, but work in a process that was interrupted is not promised to keep
  running while the tunnel is absent.

This is deliberate ownership, not a service-manager guarantee. The dashboard must not describe an
SSH box as unattended or laptop-off capable while it uses this mode.

### Linux Delegation and Update Readiness

On Linux with a reachable systemd user manager, SSH launches execute in a fresh transient user
scope with `Delegate=yes`. The scope inherits the SSH login's environment and working directory;
it is not an installed service and does not enable unattended operation. The runner verifies
usable cgroup v2 containment before acquiring any provider HOME. If scope creation or containment
verification fails, launch fails rather than retrying outside containment.

The control plane holds the SSH command's stdin open. EOF requests the runner's normal bounded
shutdown and provider cleanup. Reconnect/update closes stdin and waits up to 35 seconds for a
successful SSH exit before launching a replacement; failure or timeout refuses replacement.
On timeout the owned local SSH process is killed, including for older fallback runners that
ignore EOF. This is transport cleanup, not acknowledgment of remote provider cleanup. Remove
and control-plane shutdown use a shorter 20-second transport deadline. Shutdown awaits these
drains, then retains the normal five-second hung-close failsafe, with a 25-second overall limit
inside the generated service's 30-second stop budget. With no pending SSH drains a hung close
still exits after five seconds.
EOF cancellation is armed before control-plane attestation so an unavailable control plane cannot
strand a starting runner in its attestation retry loop.
SSH multiplexing and TTY allocation are disabled on this owned connection so another SSH master
cannot outlive the owning process or retain the shutdown channel. Use matching current control-plane
and runner builds: older runners do not implement the stdin shutdown contract.
The local client is probed without connecting or reading user configuration before passing the
newer stdin override. User-configured `IgnoreUnknown` settings remain intact.

If a Linux host lacks a usable user manager, the runner retains process-scan containment and emits
`ssh_launch mode=process-scan reason=user-manager-unavailable`. macOS keeps its existing native
process boundary and uses the same EOF shutdown request. Neither path claims Linux cgroup proof.
Remote launch stderr and runner containment diagnostics explain which mode was selected.

Registration alone is not update readiness. The managed Machine stays deploying until a completed
discovery inventory arrives. Newly ownership-blocked harnesses, previously available harnesses
that become unavailable, and previously authenticated accounts that lose readiness produce a
failed Machine status with a recovery explanation. The connected runner is retained for inspection;
later successful rediscovery clears the failure. Missing readiness times out after 90 seconds.

New delegation cannot add cgroup evidence to old ownership records. Preserve historical journals
and use the existing account recovery details or local provider-HOME doctor; a refusal may still
require operator recovery or a host reboot. Never delete ownership records to bypass proof.

For connection-tied machines, reconnect and update requests fail with HTTP 409 while the box has any non-terminal session,
including idle or input-required process state. An operator must first let those sessions settle or
explicitly repeat the request with `{ "force": true }`; forced replacement interrupts the existing
runner process and relies on the ordinary snapshot/reconnect recovery boundaries above.

Updating an Agent Harness on the machine needs neither. **Rediscover Agents** in the Machine's ⋯
menu asks the connected runner to read installed versions and models again, without redeploying it or
interrupting sessions.

The same boundary applies to [durable automations](./automations.md): an always-on control plane can
keep its dashboard-supervised tunnel alive, but does not make that runner independently durable.
When the owning control plane or tunnel exits, schedules wait, expire, or select an explicitly
configured compatible alternate according to their runner policy.

### Remote tunnel ports

The tunnel's remote listener binds a loopback port in `47100`–`47999` on the SSH host, never the
SSH port. Several control planes can target the same SSH account, and none can see which ports the
others hold, so each box starts from a random port in that range (distinct from this control plane's
other boxes). `ExitOnForwardFailure=yes` makes `ssh` exit before the runner starts when the port is
occupied; the control plane then retries on another port, up to 8 ports in quick succession, without
disturbing whichever tunnel holds the occupied one. The same recovery runs on reconnect and after a
control-plane restart, so no replacement Machine entry is needed. If every quick attempt finds its
port occupied, the box is marked failed with a message that says the runner was installed but the
tunnel could not be established, and automatic reconnect keeps trying fresh ports at the normal
backoff. Bootstrap failures are labelled by stage (`SSH connection failed`, `Runner installation
failed`, `Runner credential deployment failed`) so they are not mistaken for a tunnel failure.

### Private tunnel transport for background runners

The Linux background service passes
`--control-plane-url ssh-tunnel` with the managed `box-xxxxxxxx` runner id. Before attestation the
runner binds a process-lifetime loopback port and uses it for the runner WebSocket, authenticated
HTTP side channels, and both direct and relayed Agent Control. The control plane still validates
every credential. The proxy has no device or dashboard route and supplies no credentials.

For a background connection, serialize these steps per Machine.

1. Run `preparePrivateTunnelCommand(boxId)` over SSH and keep its numeric stdout. This verifies the
   private directory and removes only this account's verified listener at
   `/tmp/wollipog-<uid>-<boxId>/control`. A killed SSH client can leave that socket behind.
2. Pass that stdout as `preparedUid` to `privateTunnelArgs` and spawn the dedicated OpenSSH child
   without a shell. Linux and macOS control planes use the same OpenSSH syntax. Preparation
   reports Windows as unsupported. Use `privateTunnelFailure` for a bounded explanation when
   preparation or forwarding fails. Keep the connection-tied option available.
3. Close only that child on disconnect. Never unlink the socket from an exit handler. The runner
   checks listener identity and closes channels to the previous listener on replacement, even if
   its SSH process is still alive. Startup and WebSocket retry intervals cap at one second.

Agent calls fail during an outage. A failed mutation can already have reached the control plane,
so check its result before retrying. The forwarder never retries a request. Before dispatch, a
health probe with a 2.75-second deadline detects a silent SSH connection. A busy control plane
that cannot answer in time can also refuse a new call. Once dispatched, requests keep their own
deadlines and are interrupted by channel closure or listener replacement. A network stall that
starts mid-request can therefore take longer to report than one already present at dispatch.

Run `node --import tsx --test apps/runner/src/private-ssh-tunnel.integration.test.ts apps/control-plane/src/ssh-runner-launch.test.ts`
as an unprivileged Linux account with OpenSSH client and server installed. These tests use only
disposable loopback servers and keys. They do not select a configured SSH host.

## Deployment and rollback contract

Bootstrap detects one of four shipped Unix triples: Linux or macOS on x86-64 or ARM64. It resolves
the exact packaged release artifact (or an explicitly staged operator build), carries the verified
full SHA-256 through deployment without hashing the large binary again, and compares the short
content identity with the box's persisted `deployed_version`.

Resolved runner artifacts are published under an immutable full-digest path,
`.agent-manager/runners/<sha256>/wollipog-runner`. Bootstrap remotely verifies that exact path with
`sha256sum` or `shasum`; persisted deployment metadata and the mutable legacy executable are never
treated as proof. Missing or mismatched bytes upload to a random attempt-private sibling, are
hash-checked before atomic promotion within that digest directory, and are verified again before
credentials are minted. Superseded different-digest promotions cannot overwrite each other, and
same-digest writers are byte-identical. Hour-old abandoned staging files are swept with a quoted
`find -name` pattern that is safe in bash, sh, and zsh login shells. Each bootstrap
mints a pending credential for the exact box runner id. Its plaintext is streamed over SSH stdin
into an immutable `.agent-manager/credentials/<credential-id>` path created under `umask 077`, set
to mode 600, and atomically installed without following symlinks. The runner starts with that path
via `--token-file`; the old active credential remains usable until the new connection registers and
activates the pending credential. A delayed superseded bootstrap cannot overwrite the newer path,
and credential files older than seven days are swept. The secret is never placed in argv.

New boxes are launched with a persisted, server-derived
`.agent-manager/runner-data/<box-id>` data directory so unrelated managed boxes on one SSH account
cannot claim each other's mutable runner state. Existing box rows keep the historical root. Their
owner/admin-only **Adopt Legacy Data** action requires an exact acknowledgement that all legacy
runners on the SSH account are stopped. Admission, force confirmation, lifecycle serialization,
timer supersession, and awaited child stops cover every known legacy box with the exact persisted
SSH target and port. Any partial stop failure leaves no authorization and retains the failed child;
successfully stopped siblings stay parked for a safe retry. Pending authorization survives a
control-plane restart and fences sibling relaunches until the matching current launch registers.
Completion releases siblings through the current owner-aware binary, which selects isolated owner
namespaces. Account-level pending/adopted state is projected without secrets; a sibling never offers
or persists a second, unfinishable adoption. Its canonical audit is stored independently by trimmed
SSH target and port, so completed ownership survives deleting the adopter and control-plane restart.
The active adopter cannot be deleted while authorization is pending. Legacy bytes remain in place
throughout migration.
All isolated, pending-adoption, completed-adoption, and same-account sibling launches reject the
best-effort pre-existing-binary fallback because an older runner can ignore ownership flags.
Adoption completion is fenced by remote content proof, the durable epoch, and the exact launch
credential. A foreign owner marker makes explicit adoption fail closed at every pre/post-lease
observation; ordinary owner-aware startup continues in its isolated namespace.

If artifact resolution fails, bootstrap may use an already-deployed executable only when its
`--version` probe succeeds. It never overwrites or deletes that rollback binary on a failed download.
The local artifact cache keeps the current release and one previous known-good release; older
release directories are pruned only after a successful current resolution. Explicit staged builds
are outside this managed retention policy.

## Linux background service

Each service belongs to one machine and one control
plane. The service uses the private tunnel above and needs no public address or project config.

The control plane verifies the binary and probes `--version --background-ssh --automatic` before sending
service commands. Builds reporting `ssh-auto-v1` support the user service. Builds reporting
`ssh-auto-v2` can also run detached on Linux. Earlier runners keep their supervised launch.
An existing machine keeps its mode until you explicitly request a change.
Check When Disconnected for the reason. An uncertain installation stays reserved for inspection.
One nullable machine field binds the full deployment digest, credential ID and port. While bound,
the old SSH port field holds zero, which OpenSSH refuses even on an older dashboard's forced
reconnect. Use a current dashboard for these machines.

Reconnect checks the bound binary and service status. It starts a stopped unit or completes a
missing installation from the staged credential. For a running unit it opens only the SSH
connection. A remote stdin reader ties that connection to the control plane. The service has
independent stdin. Neither a new release nor a connection loss replaces the runner. A revoked
credential needs a separate service restart with a fresh credential. Reconnect cannot renew it.

#### Running Until Reboot

If the user manager, cgroup delegation or lingering is unavailable during setup, a current
runner can detach under the same account. Setup closes the SSH login, waits two seconds and
opens a separate login to check the same process and launch ID before showing **Keeps Running
Until Reboot**. If the runner exited, setup removes the installation and returns to **Stops
With Control Plane** with the reason. Another active login or a delayed logout policy can
mask host cleanup during this check. No cron entry or boot service is installed.

After a reboot the next connection starts the runner. When a user service becomes available,
choose **Switch to User Service** under **When Disconnected**. Wollipog checks service support
and work before switching. If the service is still blocked, the detached runner keeps working.
**Stop With Control Plane** returns to the original connection lifetime.

The detached runner owns a Linux socket lock before attestation. Status and stop use a
control socket inside the private service directory. Never signal a PID from status. The
runner uses process scanning when delegation is unavailable. After an abrupt exit, a provider
sign-in directory can stay blocked if the runner cannot prove cleanup. Preserve its recovery
records. The private runner log rotates at 1 MiB and keeps one previous file.

#### Restarting, Updating and Removing a Service

**Restart Runner** applies the machine's launch workspaces and replaces a revoked credential.
**Update Runner** verifies the candidate by full digest on the SSH host before disturbing the
installed service. Both actions check for nonterminal sessions and ask the live runner (protocol
454) about work. A missing or invalid answer needs the same explicit confirmation as active work.
Updates reviewed on the Updates page cannot override this check. Automatic updates only download
runner builds. Restarting the desktop leaves background services running on their current builds.

The service manager stops the per-machine unit and confirms a stopped state before replacement.
During an update the control plane keeps the previous executable, binding and agent readiness
baseline, plus the candidate digest. Registration and fresh discovery must succeed within 90
seconds. A failed start, missing connection, regressed inventory or control plane restart before
commit restores the previous build under the same unit. Check Connection Details for the result.
An unknown service owner or unexpected build blocks replacement.

**Delete Machine** stops and disables the unit, removes the service, staging and consumer token files, and leaves
the machine's session files intact. When cleanup cannot be confirmed, cancel or copy the command
shown and choose **Remove Anyway**. Run the command from the SSH account's home directory when
the machine becomes reachable. The command contains a build path, machine ID, credential ID and
control plane instance ID. It contains no token. It checks the unit's credential ID under the
per-machine lock and scopes consumer cleanup to the machine and control plane pair.
Removal records a receipt for the retired token hash when deleting the credentials. The removed
runner has no access. If its tunnel returns it receives a removal rejection and drains its
agents before exiting. Without a tunnel it may continue until you run the cleanup command.

For the earlier opt-in `ssh-tunnel-v1` service, restart and rollback use its original launch
settings. Update to apply custom workspaces and support the work probe and removal signal.
Until then, confirm interruptions explicitly. The compatibility command checks the reported
credential immediately before calling the older CLI, which cannot check ownership under its
lock. Run the copied cleanup command before adding a replacement. It contains the scoped
credential directory hash and no token. A v1 runner cannot drain on a removal rejection,
so run the command even if the old tunnel returns.

Offline sessions retain their last reported state until the runner's inventory returns. The
runner drains admitted messages with the negotiated protocol. Newly submitted messages wait
in the control plane's durable queue. Agent tools still require connectivity to perform remote
operations. Every 30 seconds while disconnected the runner parks idle, resumable providers
with no pending requests, queued turns or background work. Allow another 30 seconds for
ordinary provider shutdown. A provider whose retirement cannot be confirmed retains its lease.
The next turn resumes the conversation. A machine reboot loses the provider process and reports
an interrupted turn when the runner returns.

### Catching up after an outage

With protocol 455 on both sides, the control plane processes saved policy decisions and
waiting hooks before restoring pending approvals or retrying answers. It then reads missing
transcript pages, starting with recent active sessions. Opening a session
gives its history priority. The runner discards the old connection's message queue once the
control plane confirms this mode. Earlier control planes and supervised machines keep their
existing reconnect behavior.

When a policy depends on tool counts, an approval waits for the missing history so the
control plane can check the full count. A live request can also need missing cost updates.
If a page fails twice and a policy needs that information, the request explains why you
can only dismiss it. Retry the action once the history is available.
Requests that arrive during catch-up appear once
the control plane catches up, unless they have already been resolved or withdrawn.

An approval can be answered as soon as it appears. The control plane retains an unconfirmed
answer for that exact request until the runner acknowledges it or reports it gone. Secret
answers are never saved for retry. If the connection drops before one reaches the runner,
the original question returns. Scheduled prompts still respect their delivery deadlines.
Stopping or deleting a session takes precedence over its reported state.

The runner uses its existing session history, command receipts and review outcomes. It keeps
the latest unresolved limit crossing and one outstanding archive refusal per worktree in
private session metadata. It does not write a second transcript or a disconnected message log.

Run `node --import tsx --test apps/runner/src/background-ssh.integration.test.ts` on Linux as
an ordinary user with OpenSSH server and the native test toolchain. It runs isolated control
planes, a real runner, mock ACP agents and temporary OpenSSH with a read-only status fixture.
No system service or account setting is changed by this test. The companion
`apps/runner/src/ssh-lifecycle.integration.test.ts` exercises replacement, rollback, a killed
control plane and removal through temporary OpenSSH with a test-owned service manager.

### Linux SSH service commands

Never send these arguments to an unverified
older build, which may treat unknown options as a normal daemon invocation.

```text
<deployed-runner> --ssh-service status box-12345678
<deployed-runner> --ssh-service install box-12345678 rcred_<32 lowercase hex digits> ssh-tunnel
<deployed-runner> --ssh-service start box-12345678
<deployed-runner> --ssh-service stop box-12345678
<deployed-runner> --ssh-service uninstall box-12345678
```

Use the verified, content-addressed deployment path. Keep that build available for restarts.
Install enables the unit for future boots. Start it separately. Install copies only this
deployment's credential from `~/.agent-manager/credentials` into a private machine directory
under `~/.agent-manager/ssh-services`. The unit records the transport name and credential ID.
The numeric loopback-port form is retained for compatibility. Stop before refreshing a running build, port or
credential. Uninstall leaves lingering and the separate runner data directory intact.

Each command writes one JSON object. Check `ok` and the exit code. On success, `installed`
and `running` describe systemd state, independent of control-plane connectivity. Installed
units also report PID, version, deployment SHA-256 when available, transition state and the
last systemd stop reason when known. Retry `service-busy` after the concurrent operation.
With `ssh-auto-v2`, replace `install` with `auto-install` and append the expected owner
credential ID after `ssh-tunnel` to allow detached fallback. The other commands use the
installed mode. Detached replies include `detached: true` and the reason the service was
unavailable. If neither mode works, keep the supervised path and surface the reason.
Never infer absence
from a failed status call. On `unsafe-path`, keep the supervised path and report the
home-relative directory in `path`. Check ownership, symlinks and permissions there,
including the files inside. A group-writable `~/.agent-manager` or `~/.config` from an
older installation with umask 002 is refused even when the group appears private.
The service commands never change permissions on those existing directories.

An explicit start clears systemd's start limit for this stopped unit. Fix the cause
of a crash loop first. Avoid repeatedly issuing start when a service fails at boot.

### Required descendant containment for standalone services

A standalone service must give the runner time to complete its own `SIGTERM`/`SIGINT` shutdown and
must retain the runner's descendants inside the service-manager boundary until that drain finishes.
The runner snapshots provider descendants by PID plus process start identity, terminates even children
that create a new POSIX process group or session, and reports a non-empty boundary instead of releasing
provider-HOME ownership. A service manager remains the crash boundary if the runner itself is killed
before that code can run. Native POSIX runners require a full `ps` implementation that supports
`ps -axo pid=,ppid=,state=,lstart=`; minimal BusyBox-only hosts must install a compatible procps package.

For Linux `systemd` services, use `KillMode=control-group` (the default), keep `SendSIGKILL=yes`, and
set `TimeoutStopSec=20s` or longer. Do not use `KillMode=process`, `KillMode=mixed`, or `SendSIGKILL=no`:
those settings can leave a `setsid` descendant outside the runner's graceful path after a crash.

For macOS `launchd` jobs, leave `AbandonProcessGroup` unset or `false` and set `ExitTimeOut` to at least
20 seconds. The timeout lets the runner verify its identity-tracked descendant boundary before launchd
forces the main process down; the non-abandoning default also cleans ordinary same-group children if the
runner crashes. Because launchd's fallback is process-group based, operators must investigate any runner
diagnostic that says the descendant boundary was not empty before starting a replacement against the same
provider home.

On Windows, native (non-WSL) provider processes are always placed in a non-breakaway, kill-on-close Job
Object. The Job launcher watches the runner owner as well as the provider, so runner termination closes
the Job and the kernel terminates every associated descendant, including nested Jobs. WSL launches use
their in-distro process-group/PID-namespace boundary instead of a Windows Job.

## Verification matrix

Repository tests deterministically cover:

- Linux and macOS x86-64/ARM64 triple selection;
- option-safe SSH argv and quoted workspace arguments;
- epoch-isolated staging, complete-file atomic promotion, and rollback identity;
- zsh-safe stale-stage cleanup;
- immutable credential-path `umask 077` construction, activation cutover, stale-file cleanup, and
  absence of token argv;
- isolated per-box data-dir launch arguments plus restart-safe, epoch-fenced legacy adoption;
- rejection before authorization when the supervised child cannot be stopped;
- concurrent refresh sharing and reconnect/update supersession guards;
- full-digest reuse plus current-and-one-rollback cache retention;
- SSH shell quoting, delegation selection/failure, EOF shutdown acknowledgment, fresh harness
  readiness and recovery after a failed inventory;
- authenticated `gh` fallback and atomic partial-file promotion in all release installers.

The opt-in `ssh-runner-launch.integration.test.ts` uses an isolated Python process on a Linux SSH
host to verify the exact tunnel/launch argv, delegated scope creation and stdin-EOF exit without
accessing a runner credential or provider HOME. Select the host with `WOLLIPOG_TEST_SSH_TARGET`
and optionally a known-hosts file with `WOLLIPOG_TEST_SSH_KNOWN_HOSTS`. Native
`provider-home-lease-cgroup.test.ts` separately verifies recovery with an unreadable unrelated
process alive and refusal while a genuine boundary survivor remains. These checks do not establish
live macOS coverage or reproduce the original pre-reboot incident.
