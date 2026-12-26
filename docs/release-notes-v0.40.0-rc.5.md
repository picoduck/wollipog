# Wollipog v0.40.0-rc.5

Since [RC4](https://github.com/picoduck/wollipog/releases/tag/v0.40.0-rc.4), you can answer free-text questions in the phone composer and see the proposed action above shorter approval buttons. Campaign owners can approve a single issue in an outside GitLab project or review an SSH plan for a protected Linux runner.

## Questions and Approvals

- **On touch phones**, tap **Type your answer** on a question with no options to open Answer Mode in the composer. Your draft stays with the question as the field grows. Tap **Show Question** to read the full prompt while typing. Requests that include a secret or a formatted answer, such as a date or email address, keep their fields on the card.
- **One-action approvals** show the proposed action and its details in the card body. Choose **Approve** or **Do Not Proceed** in the session, Inbox or Campaign Status. Questions with suggested answers keep their choices.

## Full Control Campaigns

- **GitLab issues outside the campaign.** Where policy allows, a campaign can ask its owner to approve one issue in a [GitLab project outside the campaign](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.5/docs/campaign-issue-scope.md). Check the project, publishing account, issue text and labels before approving. This grants no further access. The requesting native runner uses its existing `glab` login. Self-managed hosts require HTTPS in the global `glab` settings. If the response is lost, check the original request with the same account to avoid posting twice.
- **SSH from a protected runner.** Operators can opt in to [runner SSH administration](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.5/docs/owner-operations.md#runner-ssh-administration-protocol-445) on the campaign root’s Linux runner, directly or through a pinned jump host. Start with built-in inspections. The owner can approve up to ten inspections for ten minutes from the request, or approve one exact script for a single run. Revoke unused access in **Campaign Status**. Review every line before approving. A script can use all the remote account’s privileges. Keep the runner’s configuration and SSH agent socket inaccessible to agents.

## Interrupted Codex Updates

If a supported global npm Codex update stops between package moves, reconnect the same Machine, finish sessions and use **Check Again**. The runner can restore the previous package when the destination is missing and it can verify the backup, staged replacement and update record. It leaves an existing package in place. Older backups or incomplete records may need [manual recovery](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.5/docs/runner-updates.md#interrupted-npm-codex-updates).

## Install and Update

Download the installer for your platform or enable **Pre-Release Updates** in **Settings → About**. The default desktop channel and one-line installers stay on the latest stable release. Debian and RPM installations link to the release page. Turning off prerelease updates does not downgrade an installed candidate.

On Windows, the MSI uses the numeric product version `0.40.0`. You can replace an earlier RC with this one. Wollipog compares the full signed version, including `-rc.5`, when offering updates.

Headless installations can select this candidate with `wollipog service upgrade --release v0.40.0-rc.5`.

## Upgrade and Rollback

Stop writers and back up the control-plane database, separately stored artifacts, and runner configuration and data. Keep the previous binaries and dashboard bundle. Upgrade the control plane and dashboard first, then the standalone and remote runners.

RC5 includes [protocol v445](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.5/packages/protocol/src/protocol-version.ts). Runner SSH administration requires v445 on the control plane, root runner and any runner acting for a delegated child. One-time publication to an outside GitLab project requires v444 or later on the requesting runner. GitLab projects already in the campaign still use their configured Location.

If archived-history retention is enabled, capable runners trim full logs after control-plane pruning, including for previously pruned sessions. Back up runner data or disable the policy before upgrading if you need the full logs. **Reprocess** cannot restore trimmed logs. Older runners refuse manifest format 2. See [Archived-History Retention](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.5/docs/archived-history-retention.md#runner-logs-and-upgrades).

The control plane identifies itself as `wollipog-control-plane`. Desktop v0.15.0 and later recognize both the current and legacy names. If an older client reports `The address is not a Wollipog control plane.`, update the client before connecting.

To roll back, stop the upgraded processes, restore the pre-upgrade database, artifacts, runner data and configuration, and start the previous binaries with their matching dashboard. See [Headless Deployment](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.5/docs/headless-deployment.md#database-rollback-and-recovery).

## Release Assets

Across six native targets, the base draft holds exactly 34 assets. These include 14 desktop bundles, 12 runner names, 6 headless `wollipog-control-plane-<triple>` executables, the `wollipog-web.tar.gz` dashboard bundle, and `SHA256SUMS`. This signed prerelease adds 12 updater signatures and `latest.json` for a total of 47 assets. Publishing the verified draft remains a manual operator step.
