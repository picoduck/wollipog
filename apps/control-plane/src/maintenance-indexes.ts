import type { DatabaseSync } from "node:sqlite";

// Install after the older column migrations. None of these indexes touches session_events:
// write savings on a periodic retained-history scan must not add work to streaming ingest.
const INDEXES = /* sql */ `
CREATE INDEX IF NOT EXISTS idx_session_stop_intents_pending
  ON session_stop_intents(last_attempt_at, session_id)
  WHERE archive_after_stop=1 AND failed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_session_command_invocations_expiry
  ON session_command_invocations(state, expires_at, session_id);
CREATE INDEX IF NOT EXISTS idx_session_prompt_commands_expiry
  ON session_prompt_commands(expires_at, created_at)
  WHERE state IN ('pending','sent','accepted','queued','started');
CREATE INDEX IF NOT EXISTS idx_session_prompt_commands_retention
  ON session_prompt_commands(expires_at, created_at)
  WHERE state IN ('completed','failed','uncertain');
CREATE INDEX IF NOT EXISTS idx_outbound_event_deliveries_lease
  ON outbound_event_deliveries(lease_expires_at) WHERE status='delivering';
CREATE INDEX IF NOT EXISTS idx_outbound_event_deliveries_retention
  ON outbound_event_deliveries(updated_at) WHERE status IN ('delivered','failed','dropped');
CREATE INDEX IF NOT EXISTS idx_outbound_event_deliveries_retry
  ON outbound_event_deliveries(next_attempt_at, created_at, delivery_id)
  WHERE status IN ('pending','retrying') AND payload_json IS NOT NULL;
DROP INDEX IF EXISTS idx_managed_background_jobs_held_results;
CREATE INDEX IF NOT EXISTS idx_managed_background_jobs_held_receipts
  ON managed_background_jobs(COALESCE(terminal_received_at, terminal_observed_at), session_id)
  WHERE source_present=1 AND continuation_required=1 AND continuation_id IS NULL AND terminal_observed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_first_message_delivering
  ON sessions(id)
  WHERE CASE WHEN json_valid(orchestrator_policy)
    THEN json_extract(orchestrator_policy, '$.firstMessageScope.state')
    ELSE NULL END = 'delivering';
CREATE INDEX IF NOT EXISTS idx_sessions_live_orchestrator_campaigns
  ON sessions(archived, created_at, id, runner_id)
  WHERE (session_role='orchestrator' OR permission_mode='orchestrator')
    AND orchestrator_policy IS NOT NULL
    AND parent_session_id IS NULL
    AND archived=0
    AND status NOT IN ('completed','failed','stopped');
CREATE INDEX IF NOT EXISTS idx_workflow_decisions_uncertain_issue_closure
  ON workflow_decisions(category, status, controlling_session_id)
  WHERE category='issue_closure'
    AND status='consumed'
    AND json_extract(issue_closure_result, '$.outcome')='uncertain'
    AND json_extract(issue_closure_result, '$.reconciliation.acknowledgedAt') IS NULL;
CREATE INDEX IF NOT EXISTS idx_automation_trigger_invocations_compact
  ON automation_trigger_invocations(updated_at)
  WHERE state<>'pending'
    AND (spec_json<>'{}' OR sender_hash IS NOT NULL OR delivery_metadata_json IS NOT NULL OR
         accepted_parameters_json IS NOT NULL);
`;

const ORPHANS = /* sql */ `
CREATE TABLE IF NOT EXISTS outbound_event_orphans (
  event_id TEXT PRIMARY KEY REFERENCES outbound_events(event_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS outbound_events_orphan_insert
AFTER INSERT ON outbound_events BEGIN
  INSERT OR IGNORE INTO outbound_event_orphans(event_id) VALUES(NEW.event_id);
END;
CREATE TRIGGER IF NOT EXISTS outbound_deliveries_orphan_insert
AFTER INSERT ON outbound_event_deliveries BEGIN
  DELETE FROM outbound_event_orphans WHERE event_id=NEW.event_id;
END;
CREATE TRIGGER IF NOT EXISTS outbound_deliveries_orphan_delete
AFTER DELETE ON outbound_event_deliveries BEGIN
  INSERT OR IGNORE INTO outbound_event_orphans(event_id)
    SELECT event_id FROM outbound_events WHERE event_id=OLD.event_id
      AND NOT EXISTS (SELECT 1 FROM outbound_event_deliveries WHERE event_id=OLD.event_id);
END;
CREATE TRIGGER IF NOT EXISTS outbound_deliveries_orphan_update
AFTER UPDATE OF event_id ON outbound_event_deliveries WHEN OLD.event_id!=NEW.event_id BEGIN
  DELETE FROM outbound_event_orphans WHERE event_id=NEW.event_id;
  INSERT OR IGNORE INTO outbound_event_orphans(event_id)
    SELECT event_id FROM outbound_events WHERE event_id=OLD.event_id
      AND NOT EXISTS (SELECT 1 FROM outbound_event_deliveries WHERE event_id=OLD.event_id);
END;
`;

/** One atomic upgrade: old events are inspected once, and all later changes maintain the set.
 * The event-existence check in delete/update triggers also covers parent/session cascades: a
 * delivery deleted because its event disappeared must not resurrect a foreign-key reference.
 */
export function installMaintenanceIndexes(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const installed = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_event_orphans'",
    ).get();
    db.exec(INDEXES);
    db.exec(ORPHANS);
    if (!installed) {
      db.exec(`INSERT INTO outbound_event_orphans(event_id)
        SELECT event_id FROM outbound_events WHERE NOT EXISTS (
          SELECT 1 FROM outbound_event_deliveries delivery WHERE delivery.event_id=outbound_events.event_id
        )`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
