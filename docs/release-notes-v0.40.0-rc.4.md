# Wollipog v0.40.0-rc.4

Since [RC3](https://github.com/picoduck/wollipog/releases/tag/v0.40.0-rc.3), Wollipog has added separate approvals for host operations, checks on which GitHub account will publish an issue, and a way to see when campaign cleanup will try again. Subscription usage checks can now run in parallel.

## Campaigns and Owner Approvals

- **Host operations.** Approving an SSH connection check does not authorize a service installation or policy change. Each operation needs its own one-time approval from the campaign owner. [Managed owner operations](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.4/docs/owner-operations.md) are off by default and require a trusted Linux control plane with operator-configured hosts and pinned keys.
- **GitHub issues.** In Full Control, Wollipog verifies the publishing account and repository before requesting approval and checks them again before posting. If verification fails, the requester gets recovery instructions and, when content screening allows, a draft to hand off. Only the owner can approve [one-time publication outside the campaign](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.4/docs/campaign-issue-scope.md). That approval does not expand campaign access.
- **Worktree cleanup.** When automatic cleanup stalls after a child session is archived, **Campaign Status** shows failed attempts, the last check, the next scheduled check and recovery guidance. Transient failures retry automatically. Reconnect an offline runner to let checks resume. A safety refusal stops deletion retries and requires separate review.

## Session Start and Recovery

Starting a Full Control campaign can reuse a recent preflight check. If the settings conflict, Wollipog checks again. When a runner reconnects, it reuses the session list it collected during registration, and the control plane can receive campaign results while processing that list. Opening a conversation also takes priority over queued background updates to the transcript search index.

## Subscription Usage

**Refresh All** can check independent provider profiles at the same time. A slow background refresh no longer holds up unrelated profiles. Checks that share the same provider data directory still run one at a time, even when different paths point to that directory.

## Agent Updates

In **Connections**, select a Machine to check for new Google Antigravity, Claude Code and Codex releases. With Machine management access, you can confirm a verified update for supported installations on native Linux and macOS. These include Wollipog-managed Antigravity, native Claude Code and global npm Codex in a standard nvm or fnm installation.

Finish sessions first, including processes outside Wollipog. Check the Machine, installation path, source and version before confirming. Other installations still use their original update tools. See [Ordinary Harness Releases](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.4/docs/runner-updates.md#ordinary-harness-releases) for supported layouts, verification and recovery after an interrupted update.

## Install and Update

Download the installer for your platform or enable **Pre-Release Updates** in **Settings → About**. The default desktop channel and one-line installers stay on the latest stable release. Debian and RPM installations link to the release page. Turning off prerelease updates does not downgrade an installed candidate.

On Windows, the MSI uses the numeric product version `0.40.0`. You can replace an earlier RC with this one. Wollipog compares the full signed version, including `-rc.4`, when offering updates.

Headless installations can select this candidate with `wollipog service upgrade --release v0.40.0-rc.4`.

## Upgrade and Rollback

Stop writers and back up the control-plane database, separately stored artifacts, and runner configuration and data. Keep the previous binaries and dashboard bundle. Upgrade the control plane and dashboard first, then the standalone and remote runners.

RC4 includes [protocol v443](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.4/packages/protocol/src/protocol-version.ts) for verified agent updates. Upgrade older peers before confirming these updates. Cleanup retry reporting uses v442. Managed owner operations require v440 or later on both the control plane and root runner.

**Full Control GitHub issue publication requires protocol v441 or later on the runner that publishes the issue.** For another campaign repository, this is the runner at that repository’s Location. For the requester’s own repository or a one-time issue outside the campaign, it’s the requesting session’s runner. Requests stop before approval on older runners. Upgrade the publishing runner and submit the request again.

If archived-history retention is enabled, capable runners trim full logs after control-plane pruning, including for previously pruned sessions. Back up runner data or disable the policy before upgrading if you need the full logs. **Reprocess** cannot restore trimmed logs. Older runners refuse manifest format 2. See [Archived-History Retention](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.4/docs/archived-history-retention.md#runner-logs-and-upgrades).

The control plane identifies itself as `wollipog-control-plane`. Desktop v0.15.0 and later recognize both the current and legacy names. If an older client reports `The address is not a Wollipog control plane.`, update the client before connecting.

To roll back, stop the upgraded processes, restore the pre-upgrade database, artifacts, runner data and configuration, and start the previous binaries with their matching dashboard. See [Headless Deployment](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.4/docs/headless-deployment.md#database-rollback-and-recovery).

## Release Assets

Across six native targets, the base draft holds exactly 34 assets. These include 14 desktop bundles, 12 runner names, 6 headless `wollipog-control-plane-<triple>` executables, the `wollipog-web.tar.gz` dashboard bundle, and `SHA256SUMS`. This signed prerelease adds 12 updater signatures and `latest.json` for a total of 47 assets. Publishing the verified draft remains a manual operator step.
