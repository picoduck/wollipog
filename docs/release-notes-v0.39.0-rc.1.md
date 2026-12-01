# Wollipog v0.39.0-rc.1 — Release Candidate

This first release candidate for v0.39.0 lets Full Control campaigns run Google Antigravity workers, makes headless upgrade rollback restore the database, and lets Assistant threads propose automations. These notes cover changes since [v0.38.0](https://github.com/picoduck/wollipog/releases/tag/v0.38.0).

## Install the Prerelease

Download the desktop installer for your platform from the release assets. To receive prerelease update offers, enable **Pre-Release Updates** in Settings → About. This setting defaults off. Where supported, **Install and Restart** applies the update. The desktop app links to the release page for `.deb` and `.rpm` installations.

Headless installations can select the candidate with `wollipog update --release v0.39.0-rc.1`. Plain `wollipog update` continues to select the latest stable release.

## Google Antigravity in Campaigns

- Full Control campaigns can use Google Antigravity as their child harness on compatible runners. Wollipog routes the active session's tool permission requests through campaign policy and attaches containment evidence where it can verify the operation. Full Permissions Mode is unavailable for these workers.
- Antigravity forms that match a live `ask_question` call reach the Orchestrator as structured questions, and requests for credentials are declined automatically. Forms that do not match a live call keep their external origin.
- A Full Control Antigravity worker requires a cross-family reviewer for its Machine in Settings → Reviews. Campaign status and session creation explain when one is missing.
- Antigravity children can arm an approved merge of the exact GitHub head through the merge queue, and Wollipog settles the decision after GitHub reports the pull request merged.
- Campaign limits count Antigravity tool calls. Wollipog has no verified monetary accounting for Antigravity workers, so a campaign with a cost ceiling cannot admit them.

These paths are covered by automated tests with a simulated Antigravity provider. End-to-end checks with a signed-in Antigravity installation are still in progress for this candidate.

## Assistants and Automations

- Assistant threads can propose a complete recurring automation, either a standalone session or a scheduled Orchestrator campaign. Wollipog saves the exact configuration only after the owner approves it.

## Campaigns and Reviews

- A cost-protected campaign can now run reviews configured with a Claude model alias such as `opus`, when the selected reviewer installation advertises a supported concrete model for that alias. Wollipog launches that priced model and charges it to the campaign. A reviewer model without a known price is still refused, and the refusal names the model.
- When a managed review cannot prepare its private snapshot, the result now reports the failed stage, its cause, and whether a retry is likely to help. The result also includes a correlation ID that matches the runner log. The requester sees these details in its review result, and its Orchestrator can read them in the requester's timeline. Local paths, credentials and remote URLs are omitted.
- Automatic continuations, such as review completions and decision answers, keep a Codex session's configured model. If that model or effort is unavailable, Wollipog refuses the turn with an actionable error instead of switching models, and holds workflow-decision answers until the model is available again.
- Campaign handoff instructions now describe the single Campaign Handoffs status update that the Inbox shows.

## Worktrees and Upgrades

- Every worktree retirement and branch-reclamation check now reads the original commit history. Git replacement refs and graft files can no longer make undelivered work look delivered.
- The headless updater in this release (`wollipog service upgrade` and `wollipog update`) backs up the control-plane database before the new version first starts. If an upgrade then fails, rollback restores the previous executables and web bundle, and restores that database backup before it restarts the previous version. If the updater cannot confirm the services stopped or cannot restore the backup, it leaves the candidate executables in place without restarting the previous version and reports the recovery paths. This applies to upgrades run by this release's updater or later. See [Headless Deployment](https://github.com/picoduck/wollipog/blob/v0.39.0-rc.1/docs/headless-deployment.md#database-rollback-and-recovery).

## Usage and Settings

- **Usage and Cost › Subscriptions** checks for stale subscription usage and refreshes it automatically while the page is visible.
- Provider and harness names show their provider icons across Settings, Machine and Provider Account configuration, and Subscriptions.

## Upgrade and Rollback

Upgrade the control plane before standalone or remote runners. Antigravity campaign workers and detailed review snapshot diagnostics require compatible updated runners. Subscription auto-refresh can also use targeted refreshes for supported sources on older runners. Before upgrading, stop processes that share a mutable data directory and back up the control-plane database, runner data, and configuration. Retain the previous binaries. To roll back, stop the candidate processes, restore the backup, and start the previous binaries.

Take an independent SQLite backup before upgrading a headless installation from v0.38.0. The upgrade runs the installed updater, so automatic database rollback is available only for upgrades run by the v0.39.0-rc.1 updater or later. That rollback restores only the control-plane database it backed up before the upgrade. It does not restore configuration, credentials, runner data, or separately stored artifact files. Writes the candidate made after it started are kept in a private recovery directory beside the database, as `attempted.db` with any SQLite sidecars the updater could move. They are not part of the restored database.

If your organization has archived-history retention enabled, capable runners trim full logs after completed control-plane pruning, including for previously pruned sessions. Back up the runner data or disable the policy before upgrading if you need to preserve full logs. Reprocess cannot restore trimmed logs, and older runners refuse manifest format 2. See [Archived-History Retention](https://github.com/picoduck/wollipog/blob/v0.39.0-rc.1/docs/archived-history-retention.md#runner-logs-and-upgrades).

The control plane advertises the `wollipog-control-plane` service identity. Desktop v0.15.0 and later accept both the current and legacy service identities. Older clients may report `The address is not a Wollipog control plane.` Upgrade those clients before connecting.

## Release Assets

The base draft holds exactly 34 assets across the six supported native targets: 14 desktop bundles, 12 runner names, 6 headless `wollipog-control-plane-<triple>` executables, the `wollipog-web.tar.gz` dashboard bundle, and `SHA256SUMS`. The signed prerelease adds 12 updater signatures and `latest.json`, bringing the total to 47 assets. Publishing the verified draft remains a manual operator step.
