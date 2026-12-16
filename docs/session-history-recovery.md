# Recovering Missing Runner Events

Use this procedure when a runner reports a gap in a session's event sequence.
Earlier versions could sync the sequence in `meta.json` before syncing the corresponding
event. A later restart could then append beyond the gap. The runner now blocks further
appends in either case. Never lower the sequence, renumber surviving events, invent a
placeholder, discard the usage checkpoint, or start a replacement conversation.

## Verify the Copy

1. Have an authorized operator stop the affected runner and keep it offline. Preserve a
   private backup of the complete runner data directory and any control-plane evidence.
   Work on an isolated copy first. Keep recovery files outside the session directory.
2. Check the runner ID, control-plane instance, session ID, and local `logEpoch` (default
   zero) in the original deployment and backup. Read `sessions/<id>/meta.json` and the
   active log, normally `events.ndjson`, or `activeFile` in `events.manifest.json`.
   Compare consecutive runner sequences and the last complete sequence with `meta.seq`.
   Respect any retained prefix and immutable segments. Compute SHA-256 of the damaged
   active file, including its final newline.
3. Recover **only** the missing original records from a trusted backup. For a control-plane
   copy, use a consistent database snapshot. Match `sessions.runner_id` and check that
   `sessions.runner_history_epoch` equals the exact, unprojected wire epoch for the
   original versions (see `SessionStore.projectedHistoryEpoch`, projection variant zero).
   Look up `session_events` by `session_id` and **runner_seq**. Dashboard `seq` can differ.
   Verify the surrounding records against the runner, including original timestamps and
   payloads. Reject transformed, redacted, ambiguous or projected data. Never derive
   accounting records from displayed totals. If the exact original is unavailable, leave
   the session stopped and preserve all copies for operator recovery.
4. Prepare a private UTF-8 JSON file. For example, if the last settled event was 43389
   and the next surviving event is 43391, supply just the original 43390. All values
   below are illustrative, including the timestamp.

```json
{
  "runnerId": "runner-example",
  "controlPlaneUrl": "wss://example.invalid/runner",
  "controlPlaneInstanceId": "11111111-1111-4111-8111-111111111111",
  "sessionId": "s_example",
  "logEpoch": 0,
  "activeSha256": "<SHA-256 of the damaged active file>",
  "events": [
    { "seq": 43390, "ts": 1700000000000, "payload": { "kind": "agent_response_completed" } }
  ]
}
```

Have the trusted verifier record the SHA-256 of the verified file and deliver the digest
independently. The digest pins the reviewed bytes. Computing it from an untrusted file at
restore time cannot establish provenance.

## Restore and Check

From a matching source checkout with dependencies installed, run the following as the
runner's OS user. Use the owned data directory containing `sessions` and the v2 owner marker.

```sh
node --import tsx apps/runner/scripts/restore-session-history.ts "$DATA_DIR" s_example "$VERIFIED_COPY" "$VERIFIED_SHA256"
```

The command takes the exclusive data-directory lease. It streams the surviving history,
checks the ordered inserts against the gaps, syncs a new active file, invalidates the
derived sparse index and atomically replaces the active file. It leaves metadata, the
provider conversation and usage totals untouched. It refuses conflicting records, gaps
inside immutable segments, incomplete copies and pending history resets. If interrupted,
inspect the active file before retrying. A missing index rebuilds on demand.

Compare the restored sequence, timestamps and payloads against the backup and verified
inserts. Confirm that the conversation ID, checkpoint and totals still match metadata.
After the operator returns the runner to service, resume the same session and check
that history hydrates through the original high-water mark without duplicate usage.
