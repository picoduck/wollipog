# Wollipog v0.40.0-rc.6

Since [RC5](https://github.com/picoduck/wollipog/releases/tag/v0.40.0-rc.5), you can dictate a message in a browser, recover an unfinished edit to a queued message, and find sessions that need your attention from the command palette.

## Messages and Sessions

- **Voice Dictation** in **Settings → Behavior** uses OpenRouter for transcription and optional text cleanup. To record, open Wollipog in a supported browser over HTTPS or on `localhost`. The desktop app cannot record yet. Audio goes to the transcription model and, if cleanup is on, the transcript goes to the cleanup model. Your own key takes precedence over a shared organization key. Tap the mic or hold it while speaking. Pressing **Send** during recording stops the mic so you can review the draft before sending. [Set up dictation](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.6/docs/voice-dictation.md).
- **Recovered Queued Message** lets you pick up an unsaved edit when you return to a session. If two tabs changed the same recovered message, Wollipog keeps both versions and offers the newest first.
- Open the **Command Palette** with an empty search to see **Needs Your Input** and **Ready for Review** before recent sessions. You can also paste a session ID into the palette or Sessions search.

## Machines and Devices

- Use **Rediscover Agents** on an online SSH Machine without reconnecting. If a Codex check times out, Wollipog keeps the last verified result for that installation while retrying.
- Owners and admins can set a **Server Name** in **Settings → Network → Installed App** to tell installations apart on a phone. If the dashboard is missing or unreadable, **Pair Device** now points to the release web bundle and `WOLLIPOG_WEB_DIST`.
- The Linux desktop app now uses [zbus 5.19.1](https://github.com/z-galaxy/zbus/releases/tag/zbus-5.19.1), which keeps reading D-Bus messages when it encounters an unknown header field or flag.

## Campaigns and Reviews

- A Full Control campaign owner can [raise cost or tool-call limits](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.6/docs/campaign-limits.md) and adjust the Orchestrator’s allocation. Saving the change leaves a stopped Orchestrator stopped. Use **Restart Session** when ready.
- After two counted review failures in a round, only the owner can authorize a single recovery attempt for that head and round. The extra attempt still needs a valid review.

## Install and Update

Download the installer for your platform or enable **Pre-Release Updates** in **Settings → About**. The default desktop channel and one-line installers stay on the latest stable release. Debian and RPM installations link to the release page. Turning off prerelease updates does not downgrade an installed candidate.

On Windows, the MSI uses the numeric product version `0.40.0`. You can replace an earlier RC with this one. Wollipog compares the full signed version, including `-rc.6`, when offering updates.

Headless installations can select this candidate with `wollipog service upgrade --release v0.40.0-rc.6`.

## Upgrade and Rollback

Stop writers and back up the control-plane database, separately stored artifacts, and runner configuration and data. Keep the previous binaries and dashboard bundle. Upgrade the control plane and dashboard first, then the standalone and remote runners.

RC6 includes [protocol v446](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.6/packages/protocol/src/protocol-version.ts) for review attempt recovery. If you configure dictation, back up the control plane’s `<database file>.dictation-keys/` directory separately as a secret or re-enter the keys after restoring.

If archived-history retention is enabled, capable runners trim full logs after control-plane pruning, including for previously pruned sessions. Back up runner data or disable the policy before upgrading if you need the full logs. **Reprocess** cannot restore trimmed logs. Older runners refuse manifest format 2. See [Archived-History Retention](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.6/docs/archived-history-retention.md#runner-logs-and-upgrades).

The control plane identifies itself as `wollipog-control-plane`. Desktop v0.15.0 and later recognize both the current and legacy names. If an older client reports `The address is not a Wollipog control plane.`, update the client before connecting.

To roll back, stop the upgraded processes, restore the pre-upgrade database, artifacts, runner data and configuration, and start the previous binaries with their matching dashboard. See [Headless Deployment](https://github.com/picoduck/wollipog/blob/v0.40.0-rc.6/docs/headless-deployment.md#database-rollback-and-recovery).

## Release Assets

Across six native targets, the base draft holds exactly 34 assets. These include 14 desktop bundles, 12 runner names, 6 headless `wollipog-control-plane-<triple>` executables, the `wollipog-web.tar.gz` dashboard bundle, and `SHA256SUMS`. This signed prerelease adds 12 updater signatures and `latest.json` for a total of 47 assets. Publishing the verified draft remains a manual operator step.
