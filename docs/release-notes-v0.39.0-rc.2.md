# Wollipog v0.39.0-rc.2 — Release Candidate

This second release candidate for v0.39.0 gives Full Control Google Antigravity workers confined commands, offline package installs and branch-pinned GitHub operations, and makes the Antigravity AppArmor setup command safe to rerun. It also adds type filters, direct session lookup and new sort orders to Archived Sessions, and lets the owner approve one more recovery instruction for a campaign pull request that has exhausted its recovery attempts. These notes cover changes since [v0.39.0-rc.1](https://github.com/picoduck/wollipog/releases/tag/v0.39.0-rc.1). The [v0.39.0-rc.1 notes](https://github.com/picoduck/wollipog/releases/tag/v0.39.0-rc.1) cover the changes since v0.38.0.

## Install the Prerelease

Download the desktop installer for your platform from the release assets. To receive prerelease update offers, enable **Pre-Release Updates** in Settings → About. This setting defaults off. Where supported, **Install and Restart** applies the update. The desktop app links to the release page for `.deb` and `.rpm` installations.

Headless installations can select the candidate with `wollipog update --release v0.39.0-rc.2`. Plain `wollipog update` continues to select the latest stable release.

## Google Antigravity Campaign Workers

- Full Control Antigravity children can run local commands through the `run_campaign_command` tool. The runner executes each command in a namespace that mounts only the selected worktree, its Git administrative directories and a small system toolchain, with a private home directory, a clean environment and no network access. The provider's home directory, runner state, other worktrees and host Git credentials are not available. If the runner cannot create that namespace, it refuses the command instead of falling back to a host shell.
- The `install_campaign_packages` tool runs an offline, frozen pnpm install with lifecycle scripts disabled, from a worktree-local store seeded during the project's approved `pnpm install --frozen-lockfile` setup step. Projects need that setup step and a worktree-local pnpm executable. There is no registry proxy, so a lockfile change or cache miss still fails.
- The `run_campaign_forge` tool lets the worker fetch the default branch and its own branch, fast-forward push its own commits, and open, view or check the branch's pull request on GitHub. The repository comes from the campaign's Location and the branch from the runner's worktree record. Requests cannot name a remote, branch or pull request number, or force a push, and pull requests with issue-closing references are refused. The GitHub login stays with the runner. Merging and branch deletion still go through their existing typed decisions.
- Full Control Antigravity children have the Wollipog MCP server attached for workflow decisions, required review and pull request parking, in new and resumed conversations.
- Admission now requires a runner at protocol v424 with the command broker, running as a non-root user on native Linux with system bubblewrap and Git, as well as a github.com Location, a generated managed worktree and the existing cross-family reviewer. Packaged runners also need a system Node.js 22.13 or newer for the broker. Attached branches, in-place sessions, GitLab Locations and runners that deny network access receive an actionable refusal.
- Antigravity permission requests accept more of the provider's command and file argument shapes and recover the working directory from a matching live tool update. A request that still lacks a verifiable working directory is refused.
- On Linux hosts where AppArmor restricts unprivileged user namespaces, Antigravity sessions relaunched into a protected worktree use Wollipog's bounded Worktree Auto policy from the first command. The agent creates its worktree through the Wollipog Agent Control MCP server.
- Worktree Auto allows plain read-only search pipelines, such as `rg` or `grep` piped into stdin-only filters, without asking for approval.

These paths are covered by automated tests with a simulated Antigravity provider. End-to-end checks with a signed-in Antigravity installation continue on this candidate.

## Google Antigravity Setup

- The host command in the **Auto Mode Unavailable** notice, shown when AppArmor restricts unprivileged user namespaces, is now a single chain that stops at the first failed step. Previously, a failed copy could still replace `agy` with a link to a missing file, and on some systems running the command a second time deleted `agy`. When users other than root can replace `agy` or a directory above it, the command refuses an `agy` that is already a link, copies it into a private staging file and compares it byte for byte before installing a root-owned copy, and loads the AppArmor profile before it replaces `agy` with a link to that copy. For an `agy` on a path only root can modify, it only writes and loads the profile. If it stops, the same command can be run again. If an earlier version of the command left `agy` pointing at a missing file, reinstall Antigravity before running the new command.
- When a setup check found no `agy` and it later reappears on PATH or as a managed copy, the runner's agent discovery, every five minutes and on rediscovery, runs the setup check again without **Check Again** or a runner restart. If that check succeeds, Google Antigravity becomes available again.

## Archived Sessions

- The toolbar puts Search and Show above Project, Location, Agent, Status and Sort. Compact layouts move the facets and Sort into Filters. Sort offers **Recently Archived**, the new default, **Last Activity** and **Newest Created**.
- A Type filter selects Assistant, Orchestrator, Review or Normal sessions. Type counts and the page total follow the other active filters and search.
- A Scope selector searches **All**, **Titles & Metadata**, **Transcripts** or **Session ID**. With the All or Session ID scope, pasting a session ID, a session link, or an `agent/` branch or `.worktrees/` path that contains a session ID finds that session directly. Typing `id:` followed by an ID switches to the Session ID scope from any scope. A **Direct Session Match** card offers Open Session and Copy Session ID, and explains which filters hid it, with a reset.
- An active Scope other than All shows a removable chip, and Back and Forward restore the scope, type and sort.
- The Assistant's archive operation and the owner archive API support the same filters and search scopes. Archive API clients that continue from a page cursor issued before this release must request `sort=created_at`, because the default order changed. If the server reports that an older cursor no longer matches the filters, for example on a search for a session ID, restart from the first page.

## Campaigns

- When a campaign pull request has exhausted its check-repair or rereview recovery attempts, the owner can ask a Wollipog Assistant thread to recover it. The Assistant places an approval for one more recovery instruction at the pull request's current GitHub head in the owner's Inbox. On approval, Wollipog selects the preserved worktree, restores the original review requester where the approval specifies it, and delivers the instruction. Existing review, CI and merge gates still apply. The owner can delegate these decisions to a separate Assistant thread scoped to selected campaigns.
- A refused campaign launch explains which launch limit failed, its value and source, and which setting to change, and distinguishes an unset Live Child Limit from a paused one. When the Assistant requested the launch, the refusal is kept as a command receipt and appears in Connection Activity.
- A Full Control request that names exact issues no longer asks for a separate issue count when the proposal matches that list.
- Claude Code sessions that launch background Agent jobs wait until all of those jobs finish before Wollipog sends the follow-up prompt.

## Agent Control and Guardrails

- When worktree creation through Agent Control cannot be confirmed, the CLI reports an `unknown` outcome with the cause and how to check, instead of an error that looks like a refusal.
- The managed-worktree guard treats quoted `cat` and `tee` heredoc bodies as literal text, so Markdown containing backticks no longer triggers an inspection refusal. Redirect and `tee` targets are still checked.

## Security and Dependencies

- The control plane no longer serves files or directories whose names begin with a dot from its web bundle directories.
- Transitive `minimatch` is updated to 11.0.10 for GHSA-3924-r96c-gp9w, and the desktop `sha2` crate to 0.11.3, replacing a yanked version.
- Vite is updated to 8.4. Building from source now uses pnpm 11.29.0. Other dependency updates include `@fastify/static` 11, `lucide-react` and `@tanstack/react-virtual`.

## Upgrade and Rollback

Upgrade the control plane before standalone or remote runners. Full Control Antigravity workers require updated runners at protocol v424. Before upgrading, stop processes that share a mutable data directory and back up the control-plane database, runner data, and configuration. Retain the previous binaries. To roll back, stop the candidate processes, restore the backup, and start the previous binaries.

The upgrade runs the installed updater. Upgrading a headless installation from v0.39.0-rc.1 uses its updater, which backs up a local control-plane database before the new version first starts. If the upgrade then fails, rollback restores the previous executables and web bundle, and restores that database backup before it restarts the previous version. If the updater cannot confirm the services stopped or cannot restore the backup, it leaves the candidate executables in place without restarting the previous version and reports the recovery paths. An upgrade from v0.38.0 or earlier has no automatic database rollback, so take an independent SQLite backup first. Rollback restores only the control-plane database it backed up before the upgrade. It does not restore configuration, credentials, runner data, or separately stored artifact files. When rollback restores the backup, writes the candidate made after it started are kept in a private recovery directory beside the database, as `attempted.db` with any SQLite sidecars the updater could move. They are not part of the restored database. If automatic rollback stops before it finishes restoring the backup, the candidate's database and sidecars can be at the live path, in the recovery directory, or split between them. Stop the services and preserve both locations before restoring a backup by hand. See [Headless Deployment](https://github.com/picoduck/wollipog/blob/v0.39.0-rc.2/docs/headless-deployment.md#database-rollback-and-recovery).

If your organization has archived-history retention enabled, capable runners trim full logs after completed control-plane pruning, including for previously pruned sessions. Back up the runner data or disable the policy before upgrading if you need to preserve full logs. Reprocess cannot restore trimmed logs, and older runners refuse manifest format 2. See [Archived-History Retention](https://github.com/picoduck/wollipog/blob/v0.39.0-rc.2/docs/archived-history-retention.md#runner-logs-and-upgrades).

The control plane advertises the `wollipog-control-plane` service identity. Desktop v0.15.0 and later accept both the current and legacy service identities. Older clients may report `The address is not a Wollipog control plane.` Upgrade those clients before connecting.

## Release Assets

The base draft holds exactly 34 assets across the six supported native targets: 14 desktop bundles, 12 runner names, 6 headless `wollipog-control-plane-<triple>` executables, the `wollipog-web.tar.gz` dashboard bundle, and `SHA256SUMS`. The signed prerelease adds 12 updater signatures and `latest.json`, bringing the total to 47 assets. Publishing the verified draft remains a manual operator step.
