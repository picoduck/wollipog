# Wollipog v0.39.0-rc.3 — Release Candidate

This third release candidate for v0.39.0 makes Full Control Google Antigravity workers usable end to end: they can call their own Wollipog tools, run confined commands and install packages offline. It also teaches Worktree Auto the native edit and command shapes of current Antigravity releases, retries a timed-out Antigravity setup check automatically, and lets a scheduled automation carry unfinished work over from its previous occurrence. These notes cover changes since [v0.39.0-rc.2](https://github.com/picoduck/wollipog/releases/tag/v0.39.0-rc.2). The [v0.39.0-rc.2](https://github.com/picoduck/wollipog/releases/tag/v0.39.0-rc.2) and [v0.39.0-rc.1](https://github.com/picoduck/wollipog/releases/tag/v0.39.0-rc.1) notes cover the earlier changes since v0.38.0.

## Install the Prerelease

Download the desktop installer for your platform from the release assets. To receive prerelease update offers, enable **Pre-Release Updates** in Settings → About. This setting defaults off. Where supported, **Install and Restart** applies the update. The desktop app links to the release page for `.deb` and `.rpm` installations.

Headless installations can select the candidate with `wollipog update --release v0.39.0-rc.3`. Plain `wollipog update` continues to select the latest stable release.

## Google Antigravity Campaign Workers

- Full Control Antigravity children can call the Wollipog Agent Control server the runner registers for their launch, including `run_campaign_command`, `install_campaign_packages` and `run_campaign_forge`. The runner allows each such call once without sending it to campaign policy, and Agent Control still authorizes every call for that session. Calls to any other MCP server, including a configured server that is also named `wollipog`, still go through campaign policy. Calls this exemption allows no longer appear as provider permission requests; their tool history and Agent Control's authorization records remain.
- Confined commands and offline installs now work on runners in the default execution-isolation mode. Previously each call was refused because the command's sandbox did not match the provider's. When the runner still cannot prepare confined execution, the refusal names the failed stage (`sandbox_boundary`, `activity_record` or `broker_execution`), and the runner log records the underlying error without the command text or output.
- `install_campaign_packages` now works with pnpm's release-age check. The project's approved `pnpm install --frozen-lockfile` setup step records its lockfile verification in a worktree-local cache, and the offline install reuses it read-only. A worktree that was set up by an earlier runner has no such cache: the install refuses it with `worktree_package_cache`, and the worker needs a freshly set-up worktree. A changed lockfile still needs a full check, which fails offline.

## Google Antigravity Worktree Auto and Setup

- Worktree Auto and Full Control attestation understand the native tools of Antigravity 1.5.x. File writes and edits with `Path`, `Content`, `Target`, `Replacement` and `Edits` arguments are checked against the worktree instead of raising a prompt, and file targets must be absolute paths. A `run_command` call without a working directory runs where its conversation was created, so the runner uses that folder only when it is proven: after a new conversation, or after a resume in the same folder. A resumed conversation with no recorded folder now asks for approval.
- When agy withholds native Auto in the primary checkout, Wollipog keeps the requested Auto selection. The launch runs in Default mode until the agent creates a managed worktree, then relaunches into the protected worktree and resumes the task with Worktree Auto.
- Worktree Auto allows more read-only commands without asking: standalone `git grep`, path-scoped `git show`, ripgrep with literal globs and context options, and `find` with only name and type tests, optionally piped into `sort`. Shell expansion, redirections, chains and the other existing cases still ask.
- When an Antigravity setup check times out, the runner checks again after 5, 15 and 45 seconds, so Antigravity recovers after an upgrade or runner restart without **Check Again**. The timeout stays visible until a check succeeds. After three consecutive timeouts the runner stops retrying and logs that it stopped, and the log names the step that timed out. Sign-in and other failures are not retried automatically.
- The example runner configuration's placeholder `company-docs` MCP server is now disabled. Antigravity 1.5.25 and later advertise HTTP MCP servers, so a runner started from the example configuration failed every Antigravity launch looking for `COMPANY_MCP_AUTH`. Disabled servers are skipped before any secret is read. When a session relaunches, the MCP servers it recorded are reconciled with the current configuration: a server that is now disabled or removed is dropped, a server that is still enabled takes its current definition, and no new server is added.

## Campaigns and Automations

- A scheduled automation's new occurrence can carry over an open issue that its previous occurrence still holds but is no longer working on. The Orchestrator names the earlier campaign, and the control plane checks that both were started by the same automation under Full Control boundaries from the same person, for the same objective and repository, and that the earlier campaign has no active worker or pending request on the issue. The issue then moves between the campaigns in one recorded transfer. The earlier campaign cannot take it back; only the owner can add it again, from Campaign Status.
- Every campaign now refuses to start a worker on an issue while another campaign has a live worker on the same issue. A worker whose stop the runner has not confirmed still counts as live.
- An owner can approve an Assistant-proposed Full Control campaign when no campaign budget applies. It uses the same metered accounting as New Session, without a cost or tool-call ceiling. New Session shows when a fixed child harness cannot be admitted under the applied cost ceiling, and disables **Create Session** until that is resolved.
- Assistant campaign launches keep a multiline first message exactly as written, and derive a single-line objective from it. A refused launch names the invalid field, such as the repository scope, objective or delegated operations.
- Custom campaigns started from a message that names issue numbers record their launch repository. Issue scope, closure requests, follow-up publication and delivery records use that repository, and fail closed when the recorded sources disagree.
- GitLab issue closure counts the campaign's own open merge requests as related, as GitHub closure already did, and refuses to close when those merge requests change after the request.

## Assistant and Sessions

- An Assistant thread whose account reaches its usage limit before its prompt starts no longer stays stuck in **Working**. The thread settles, **Change Account** works, and the held prompts run on the new account. A notification says the thread reached its usage limit instead of saying it finished a turn. Threads already stuck this way recover within about 30 seconds of the runner starting on this version, if the held prompt is still queued.
- On phones and touch-only tablets, resolving a request or answering a question moves focus to the session's activity instead of opening the keyboard, and the idle composer stays collapsed. Desktop keyboard focus is unchanged.
- Selecting an answer in a long expanded question card no longer jumps the card back to the top when the option's description or a **Something Else…** field changes its height.

## Provider Accounts and Recovery

- Codex sign-in recovery keeps the complete validated launcher prefix, such as a package, `env` or Node launcher, for status, inspection and supervised login. A session that uses configured Codex credentials with such a launcher asks once to accept the newly distinguished installation at its next launch.
- When a session's Codex launcher has changed, its recovery card offers an explicit recovery-baseline review. Only the session's owner can confirm it, and the runner re-prepares and checks the installation before it replaces the baseline. This needs a control plane at protocol v425 or later.
- Managed account creation now checks each directory through the runner's native helper, and reports a structured uncertainty if a directory changed during creation. On Linux, Add Account still tightens a group-writable account root to `0755` when the machine trusts its group. On macOS, such a root is no longer tightened automatically: creation refuses it and explains how to fix the permissions.
- Runners staged over SSH create their data directory with private permissions, so a remote account with a `0002` umask no longer leaves a group-writable directory that later blocks Add Account. Existing directories keep their permissions.
- A development runner started through pnpm no longer passes its own pnpm lifecycle environment and tool paths into project setup, teardown or provider sessions, so a project that pins a different pnpm version sets up correctly.

## Operations

- The control plane accepts `CONTROL_PLANE_PORT=0`, binds a port the operating system assigns, and reports that port in its readiness log line and API responses. An explicit port that is in use still fails startup.
- WSL skill recovery reports why an inspection was incomplete, using fixed diagnostic categories.

## Security and Dependencies

- Transitive `glob` is updated to 14.0.9 and `minimatch` to 11.0.12, addressing GHSA-hp5p-9wvv-f553, GHSA-c2rc-mfgr-7g6v, GHSA-2mvf-44v5-7m6v and GHSA-49wm-jrhm-7jr8. The desktop `serde_json` crate is updated to 1.0.157 for RUSTSEC-2026-0649 and RUSTSEC-2026-0650.
- Fastify is updated to the patched 5.12.9 release, and `ws` to 8.23.2 on every dependency path.
- The desktop app moves to Tauri 2.13. Its Linux bindings move to glib 0.22, which no longer carries RUSTSEC-2024-0429. The release ships the same 14 desktop bundles as before; Pacman packages are not built.
- Building from source now uses pnpm 12.27.0, with the existing 24-hour minimum release age and strict build-script approval. Other updates include Vite, `@fastify/websocket`, `lucide-react`, `@tanstack/react-virtual` and Playwright.

## Upgrade and Rollback

Upgrade the control plane before standalone or remote runners. The runner protocol on this candidate is v427. Full Control Antigravity workers need runners from this candidate for the command, install and Agent Control fixes above, and a worker's worktree must be set up again by such a runner before `install_campaign_packages` works. Before upgrading, stop processes that share a mutable data directory and back up the control-plane database, runner data, and configuration. Retain the previous binaries. To roll back, stop the candidate processes, restore the backup, and start the previous binaries.

The upgrade runs the installed updater. Upgrading a headless installation from v0.39.0-rc.1 or v0.39.0-rc.2 uses its updater, which backs up a local control-plane database before the new version first starts. If the upgrade then fails, rollback restores the previous executables and web bundle, and restores that database backup before it restarts the previous version. If the updater cannot confirm the services stopped or cannot restore the backup, it leaves the candidate executables in place without restarting the previous version and reports the recovery paths. An upgrade from v0.38.0 or earlier has no automatic database rollback, so take an independent SQLite backup first. Rollback restores only the control-plane database it backed up before the upgrade. It does not restore configuration, credentials, runner data, or separately stored artifact files. When rollback restores the backup, writes the candidate made after it started are kept in a private recovery directory beside the database, as `attempted.db` with any SQLite sidecars the updater could move. They are not part of the restored database. If automatic rollback stops before it finishes restoring the backup, the candidate's database and sidecars can be at the live path, in the recovery directory, or split between them. Stop the services and preserve both locations before restoring a backup by hand. See [Headless Deployment](https://github.com/picoduck/wollipog/blob/v0.39.0-rc.3/docs/headless-deployment.md#database-rollback-and-recovery).

If your organization has archived-history retention enabled, capable runners trim full logs after completed control-plane pruning, including for previously pruned sessions. Back up the runner data or disable the policy before upgrading if you need to preserve full logs. Reprocess cannot restore trimmed logs, and older runners refuse manifest format 2. See [Archived-History Retention](https://github.com/picoduck/wollipog/blob/v0.39.0-rc.3/docs/archived-history-retention.md#runner-logs-and-upgrades).

The control plane advertises the `wollipog-control-plane` service identity. Desktop v0.15.0 and later accept both the current and legacy service identities. Older clients may report `The address is not a Wollipog control plane.` Upgrade those clients before connecting.

## Release Assets

The base draft holds exactly 34 assets across the six supported native targets: 14 desktop bundles, 12 runner names, 6 headless `wollipog-control-plane-<triple>` executables, the `wollipog-web.tar.gz` dashboard bundle, and `SHA256SUMS`. The signed prerelease adds 12 updater signatures and `latest.json`, bringing the total to 47 assets. Publishing the verified draft remains a manual operator step.
