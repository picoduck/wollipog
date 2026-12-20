# Wollipog v0.40.0-rc.3

This release candidate adds Mermaid diagrams to conversations, makes background work easier to spot, and lets owners control access to historical UI evidence. These notes cover changes since [v0.40.0-rc.1](https://github.com/picoduck/wollipog/releases/tag/v0.40.0-rc.1), the previous published candidate.

RC2 was never published because the runner failed its startup check on Intel Macs. RC3 fixes the packaging problem that affected both the runner and the control plane. You can upgrade directly from RC1.

## Conversations and Sessions

- Completed Mermaid code blocks render as diagrams in session transcripts and Assistant threads, including older conversations. Switch between the diagram and its source, expand it to pan and zoom, or download an SVG or PNG. If a diagram cannot render, the original Markdown remains available.
- Session status shows managed reviews, pending delivery, and verified background activity from Codex App Server and Google Antigravity. Switching accounts after a sign-in failure preserves queued messages and leaves uncertain input for manual review.
- Opening a session from Inbox makes fewer duplicate requests. Long conversations use bounded browser caches, and streaming updates redraw less of the transcript. On phones, going back quickly restores the scroll position and long messages keep their actions within reach.

## Campaigns and Evidence

- Owners can authorize checks of [historical UI evidence](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.3/docs/historical-evidence.md) for sessions, campaigns, and scheduled audits. **Ask Every Time** is the default. Standing access covers verification within the chosen scope. Viewing a particular screenshot requires separate permission.
- Campaigns can publish approved follow-up issues to GitLab through the target project's Location and report the verified issue URL. Parents can inspect the review policy captured when a child started.
- A temporary failure to refresh requests leaves an open evidence review in place. Sessions remain browsable if owner notices fail to load.

## Runners and Recovery

- **Connections** shows available Claude Code and Codex updates for online Machines. On a native POSIX runner configured for [operator-approved harness releases](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.3/docs/runner-updates.md#operator-approved-harness-releases), an owner or admin with Machine management access can activate a staged version after sessions finish. Other installations continue to use their existing update tools.
- Runners recheck the selected worktree before starting a provider and keep heartbeats responsive while campaigns relaunch. Google Antigravity can continue a task in a new conversation after a worktree switch.
- With protocol v437 or later on both the control plane and runner, [Antigravity Worktree Auto](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.3/docs/DRIVERS.md) can approve a one-time read of an assigned skill’s `SKILL.md`. The runner checks that Antigravity can invoke the skill and that the installed copy is read-only and matches the synced version. Manual-only skills, modified copies and neighboring files still require approval.
- The runner no longer uses the `gemini` command on your PATH to detect an installed Gemini CLI for the ACP Registry. The sample runner configuration also drops Gemini CLI. This change leaves Gemini models in Google Antigravity unaffected.
- Runners now save events before critical sequence updates. If an older log has a gap, the runner blocks further appends. Preserve the data and follow [Recovering Missing Runner Events](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.3/docs/session-history-recovery.md) to restore verified records offline.
- Unpriced daily usage can put a user-owned session on hold. Choosing **Continue** acknowledges the hold for that session only.

## Install and Update

Download the installer for your platform or enable **Pre-Release Updates** in **Settings → About**. The default desktop channel and one-line installers stay on the latest stable release. Debian and RPM installations link to the release page for updates. Turning off prerelease updates does not downgrade an installed RC.

Headless installations can select this candidate with `wollipog service upgrade --release v0.40.0-rc.3`.

## Upgrade and Rollback

Before upgrading, stop writers and back up the control-plane database, separately stored artifacts, and runner configuration and data. Keep the previous binaries and dashboard bundle. Upgrade the control plane and dashboard first, then the standalone and remote runners.

RC3 includes protocol v438 for operator-approved harness updates. The highest numbered entry in the [tagged protocol ledger](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.3/packages/protocol/src/protocol-version.ts) gives the exact version shipped. Standing historical evidence verification requires protocol v434 or later on the control plane, owner's web client, and receiving runner. GitLab follow-up publication requires a v436 or newer target runner.

If archived-history retention is enabled, capable runners trim full logs after control-plane pruning, including for previously pruned sessions. Back up runner data or disable the policy before upgrading if you need the full logs. **Reprocess** cannot restore trimmed logs. Older runners refuse manifest format 2. See [Archived-History Retention](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.3/docs/archived-history-retention.md#runner-logs-and-upgrades).

The control plane advertises the `wollipog-control-plane` service identity. Desktop v0.15.0 and later recognize both the current and legacy identities. If an older client reports `The address is not a Wollipog control plane.`, update the client before connecting.

To roll back, stop the upgraded processes, restore the pre-upgrade database, artifacts, runner data and configuration, and start the previous binaries with their matching dashboard. See [Headless Deployment](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.3/docs/headless-deployment.md#database-rollback-and-recovery).

## Release Assets

Across six native targets, the base draft holds exactly 34 assets. These include 14 desktop bundles, 12 runner names, 6 headless `wollipog-control-plane-<triple>` executables, the `wollipog-web.tar.gz` dashboard bundle, and `SHA256SUMS`. This signed prerelease adds 12 updater signatures and `latest.json` for a total of 47 assets. Publishing the verified draft remains a manual operator step.
