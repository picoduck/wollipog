# Wollipog v0.39.0-rc.1 — Release Candidate

This first release candidate for v0.39.0 lets Full Control campaigns run Google Antigravity workers, makes headless upgrade rollback restore the database, and lets Assistant threads propose automations. These notes cover changes since [v0.38.0](https://github.com/picoduck/wollipog/releases/tag/v0.38.0).

## Install the Prerelease

Download the desktop installer for your platform from the release assets. To receive prerelease update offers, enable **Pre-Release Updates** in Settings → About. This setting defaults off. Where supported, **Install and Restart** applies the update. The desktop app links to the release page for `.deb` and `.rpm` installations.

Headless installations can select the candidate with `wollipog update --release v0.39.0-rc.1`. Plain `wollipog update` continues to select the latest stable release.

## Google Antigravity in Campaigns

- Full Control campaigns can use Google Antigravity as their child harness on compatible runners. Wollipog records the evidence behind each Antigravity tool permission request, routes the request through the campaign's decision owner, and refuses Full Permissions Mode for these workers.
- Antigravity's own questions reach the Orchestrator as structured requests. Questions that ask for credentials are declined automatically.
- An Antigravity worker requires a cross-family reviewer for its Machine in Settings → Reviews. Campaign status and session creation explain when one is missing.
- Antigravity children can arm and complete approved pull request merges through the merge queue.
- Campaign limits count Antigravity tool calls. Antigravity does not report a priced cost, so campaigns with a cost ceiling cannot admit Antigravity workers.

## Assistants and Automations

- Assistant threads can propose a complete recurring automation, either a standalone session or a scheduled Orchestrator campaign. Wollipog saves the exact configuration only after the owner approves it.

## Campaigns and Reviews

- A cost-protected campaign can now run reviews configured with a model alias such as `opus`. Wollipog launches the priced model that the reviewer installation maps the alias to and charges it to the campaign. A reviewer model without a known price is still refused, and the refusal names the model.
- When a managed review cannot prepare its private snapshot, the result now reports the failed stage, its cause, and whether a retry is likely to help. The result also includes a correlation ID that matches the runner log. Local paths, credentials and remote URLs are omitted.
- Automatic continuations, such as review completions and decision answers, keep a Codex session's configured model.
- Campaign handoff instructions now describe the single Campaign Handoffs status update that the Inbox shows.

## Worktrees and Upgrades

- Every worktree retirement and branch-reclamation check now reads the original commit history. Git replacement refs and graft files can no longer make undelivered work look delivered.
- `wollipog service upgrade` and headless `wollipog update` back up the control-plane database before the new version first starts. If the upgrade fails afterward, rollback restores that backup before it restarts the previous version. If the stop or the restore cannot complete, rollback stops without starting the old version on the upgraded database and names the backup to restore. See [Headless Deployment](https://github.com/picoduck/wollipog/blob/v0.39.0-rc.1/docs/headless-deployment.md).

## Usage and Settings

- **Usage and Cost › Subscriptions** refreshes stale subscription usage automatically while you view it, without polling idle machines.
- Provider and harness names show their provider icons across Settings, Machine and Provider Account configuration, and Subscriptions.

## Upgrade and Rollback

Upgrade the control plane before standalone or remote runners. Antigravity campaign workers, automatic subscription refresh and review snapshot diagnostics need runners from this release. Before upgrading, stop processes that share a mutable data directory and back up the control-plane database, runner data, and configuration. Retain the previous binaries. To roll back, stop the candidate processes, restore the backup, and start the previous binaries.

Automatic headless rollback restores only the control-plane database it backed up before the upgrade. It does not restore configuration, credentials, runner data, or artifact files. Work written by the candidate after it started is kept beside the restored database for manual recovery and is not part of the restored database.

If your organization has archived-history retention enabled, capable runners trim full logs after completed control-plane pruning, including for previously pruned sessions. Back up the runner data or disable the policy before upgrading if you need to preserve full logs. Reprocess cannot restore trimmed logs, and older runners refuse manifest format 2. See [Archived-History Retention](https://github.com/picoduck/wollipog/blob/v0.39.0-rc.1/docs/archived-history-retention.md#runner-logs-and-upgrades).

The control plane advertises the `wollipog-control-plane` service identity. Desktop v0.15.0 and later accept both the current and legacy service identities. Older clients may report `The address is not a Wollipog control plane.` Upgrade those clients before connecting.

## Release Assets

The base draft holds exactly 34 assets across the six supported native targets: 14 desktop bundles, 12 runner names, 6 headless `wollipog-control-plane-<triple>` executables, the `wollipog-web.tar.gz` dashboard bundle, and `SHA256SUMS`. The signed prerelease adds 12 updater signatures and `latest.json`, bringing the total to 47 assets. Publishing the verified draft remains a manual operator step.
