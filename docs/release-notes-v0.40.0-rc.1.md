# Wollipog v0.40.0-rc.1

This prerelease adds owner-reviewed automation editing from Assistant threads, makes scheduled campaign authority easier to inspect, and lets users choose how agents ask questions. It also improves runner reconnects, protects session worktrees, and reduces background work in the browser, control plane, and runner. It covers changes since [v0.39.0](https://github.com/picoduck/wollipog/releases/tag/v0.39.0).

## Automations and Scheduled Campaigns

- Assistant threads can find existing automations and propose in-place edits, including batches. The owner reviews the exact changes before they are applied. If a schedule changes in the meantime, the stale edit is refused. Existing automation IDs and run history are preserved.
- Open **Campaign Authority** on a saved schedule to see who would own each decision for the machine the scheduler would choose now, even while the schedule is paused. Approval previews show the primary target. Full Control schedules can edit individual operations and review the resulting policy before saving.
- Switching a schedule to Custom checks that its scheduled machines can run the fixed child settings together. A refused save keeps the draft and brings the error into view.

## Sessions and Worktrees

- **Settings → Behavior → Questions** offers **Structured Questions**, **Text Questions**, and **No Guidance**. The saved preference applies to eligible sessions when they start or resume. Structured questions are the default.
- If a session's managed worktree switches branches, recovery offers choices that preserve both branches and explains where the session will continue.
- Pinned worktree branch protection covers Pi shell calls, generic ACP terminals, and Google Antigravity shell commands. Managed review errors distinguish a missing or mismatched worktree from a repository mismatch.
- Running Orchestrators can regain Agent Control access after reconnecting. Verified credential refusals appear in Session Status and Inbox. Claude Code tool calls refused by fixed rules are visible in the session timeline.
- The runner keeps heartbeats responsive during reconnects by batching preference replay and skipping unchanged settings. Linux process tracking avoids repeatedly reading every process's environment. Bubblewrap sessions give Bun writable temporary and cache paths.

## Dashboard and Control-Plane Performance

- The dashboard pauses nonessential polling while the tab is hidden and defers noncritical requests on initial load. Session updates do less browser storage work and avoid re-rendering a hidden Inbox.
- The control plane compresses eligible JSON API responses and supports private conditional requests for session, runner, project, and skill lists. Session summaries use fewer database queries, and background timers avoid unnecessary SQLite writes and scans.

## Install and Update

Download the desktop installer for your platform. On an existing installation, turn on **Pre-Release Updates** in **Settings → About** to receive release candidates. The default desktop channel and one-line installers continue to select the latest stable release, v0.39.0 at the time of publication. Debian and RPM installations link to the release page for package updates.

Headless installations can select this candidate with `wollipog update --release v0.40.0-rc.1`. The release includes desktop installers, standalone runners, headless control-plane binaries, and the dashboard bundle.

## Upgrade and Rollback

Upgrade the control plane and dashboard first, then update standalone and remote runners. This release uses protocol v430. Agent Questions guidance needs v428, managed worktree branch recovery needs v429, and reconnecting live Orchestrators to Agent Control and reporting verified refusals needs v430. Update both the control plane and the affected runner to use these features.

Before upgrading, stop writers and back up the control-plane database, separately stored artifacts, and runner data and configuration. Keep the previous executables and dashboard bundle. To roll back, stop the upgraded processes, restore the backup, and start the previous binaries and dashboard. [Headless Deployment](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.1/docs/headless-deployment.md#database-rollback-and-recovery)

Where archived-history retention is enabled, capable runners trim full logs after completed control-plane pruning, including for previously pruned sessions. Back up runner data or disable the policy before upgrading if you need full logs. **Reprocess** cannot restore a trimmed log. Older runners refuse manifest format 2 and need the pre-upgrade runner data for rollback. [Archived-History Retention](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.1/docs/archived-history-retention.md#runner-logs-and-upgrades)

The control plane advertises the `wollipog-control-plane` service identity. Desktop v0.15.0 and later accept both the current and legacy identities. If an older client reports `The address is not a Wollipog control plane.`, update the client before connecting.

## Release Assets

The workflow builds all six supported native targets. The base draft holds exactly 34 assets:
14 desktop bundles, 12 runner names, 6 headless `wollipog-control-plane-<triple>` executables, the
`wollipog-web.tar.gz` dashboard bundle, and `SHA256SUMS`. The signed prerelease adds 12 updater
signatures and `latest.json` for 47 assets. Publishing the verified draft remains a manual operator step.
