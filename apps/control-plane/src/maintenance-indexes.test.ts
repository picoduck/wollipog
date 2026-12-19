import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ORCHESTRATOR_DEFAULTS } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { LOCAL_OWNER_USER_ID, PERSONAL_ORGANIZATION_ID } from "./identity.js";
import { installMaintenanceIndexes } from "./maintenance-indexes.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { SessionsService } from "./sessions.js";
import { BENCHMARK_NOW, captureMaintenanceQueries, seedMaintenanceFixture } from "../scripts/maintenance-benchmark-fixture.js";

const NEW_INDEXES = [
  "idx_session_stop_intents_pending",
  "idx_session_command_invocations_expiry", "idx_session_prompt_commands_expiry",
  "idx_session_prompt_commands_retention", "idx_outbound_event_deliveries_lease",
  "idx_outbound_event_deliveries_retention", "idx_outbound_event_deliveries_retry",
  "idx_managed_background_jobs_held_receipts",
  "idx_sessions_first_message_delivering",
  "idx_sessions_live_orchestrator_campaigns",
  "idx_workflow_decisions_uncertain_issue_closure",
  "idx_automation_trigger_invocations_compact",
];
const TRIGGERS = [
  "outbound_events_orphan_insert", "outbound_deliveries_orphan_insert",
  "outbound_deliveries_orphan_delete", "outbound_deliveries_orphan_update",
];

function fixture(location = ":memory:"): ControlPlaneDb {
  const db = ControlPlaneDb.open(location);
  db.registerRunner({ runnerId: "bench", hostname: "synthetic", os: "linux", version: "test", workspaces: [], agents: [] }, 1);
  db.createSession({ id: "session", runnerId: "bench", workspaceId: null, agentId: "bench",
    title: "Synthetic", useWorktree: false, driver: "acp", config: {}, now: 1 });
  const project = db.createProject({ name: "Synthetic", now: 1 });
  for (const subscriptionId of ["sub-1", "sub-2"]) {
    db.createOutboundEventSubscription({ subscriptionId, callbackUrl: "https://example.invalid/synthetic",
      secret: "synthetic", scope: { kind: "project", projectId: project.id }, eventKinds: ["session.idle"],
      includeSessionName: false, includeQuestionTitle: false, actor: { kind: "human", id: "synthetic" }, now: 1 });
  }
  return db;
}

function addEvent(db: ControlPlaneDb, id: string): void {
  db.raw().prepare(`INSERT INTO outbound_events(event_id,source_key,kind,session_id,occurred_at,created_at)
    VALUES(?,?,'session.idle','session',1,1)`).run(id, id);
}

function addDelivery(db: ControlPlaneDb, id: string, event: string, subscription = "sub-1",
  status = "pending", updatedAt = 1, nextAttemptAt = 1, createdAt = 1): void {
  db.raw().prepare(`INSERT INTO outbound_event_deliveries
    (delivery_id,subscription_id,event_id,kind,status,payload_json,next_attempt_at,created_at,updated_at)
    VALUES(?,?,?,'session.idle',?,'{}',?,?,?)`).run(id, subscription, event, status, nextAttemptAt, createdAt, updatedAt);
}

function assertOrphans(db: ControlPlaneDb, expected: string[]): void {
  const projected = db.raw().prepare("SELECT event_id FROM outbound_event_orphans ORDER BY event_id").all();
  const reference = db.raw().prepare(`SELECT event_id FROM outbound_events WHERE NOT EXISTS (
    SELECT 1 FROM outbound_event_deliveries d WHERE d.event_id=outbound_events.event_id
  ) ORDER BY event_id`).all();
  assert.deepEqual(projected, reference, "projection agrees with the independent anti-join definition");
  assert.deepEqual(projected.map(row => row.event_id), expected);
  assert.deepEqual(db.raw().prepare("PRAGMA foreign_key_check").all(), []);
}

test("orphan projection tracks multiple deliveries, event reassignment, rollback, replacement and cascades", () => {
  const db = fixture();
  try {
    addEvent(db, "a"); addEvent(db, "b");
    assertOrphans(db, ["a", "b"]);
    addDelivery(db, "d1", "a"); addDelivery(db, "d2", "a", "sub-2");
    assertOrphans(db, ["b"]);
    db.raw().prepare("DELETE FROM outbound_event_deliveries WHERE delivery_id='d1'").run();
    assertOrphans(db, ["b"]);
    db.raw().prepare("UPDATE outbound_event_deliveries SET event_id='b' WHERE delivery_id='d2'").run();
    assertOrphans(db, ["a"]);
    db.raw().exec("BEGIN");
    db.raw().prepare("UPDATE outbound_event_deliveries SET event_id='a' WHERE delivery_id='d2'").run();
    assertOrphans(db, ["b"]);
    db.raw().exec("ROLLBACK");
    assertOrphans(db, ["a"]);
    db.raw().exec("BEGIN");
    db.raw().prepare("DELETE FROM outbound_event_deliveries WHERE delivery_id='d2'").run();
    assertOrphans(db, ["a", "b"]);
    db.raw().exec("ROLLBACK");
    assertOrphans(db, ["a"]);
    db.raw().exec("BEGIN"); addEvent(db, "rolled-back"); addDelivery(db, "rolled-back", "a");
    db.raw().exec("ROLLBACK");
    assertOrphans(db, ["a"]);
    db.raw().exec(`INSERT OR REPLACE INTO outbound_event_deliveries
      (delivery_id,subscription_id,event_id,kind,status,payload_json,next_attempt_at,created_at,updated_at)
      VALUES('d2','sub-2','a','session.idle','pending','{}',1,1,1)`);
    assertOrphans(db, ["b"]);
    db.raw().prepare("DELETE FROM outbound_event_subscriptions WHERE subscription_id='sub-2'").run();
    assertOrphans(db, ["a", "b"]);
    addDelivery(db, "cascade", "a");
    db.raw().prepare("DELETE FROM outbound_events WHERE event_id='a'").run();
    assertOrphans(db, ["b"]);
    addEvent(db, "session-cascade"); addDelivery(db, "session-cascade", "session-cascade");
    db.raw().prepare("DELETE FROM sessions WHERE id='session'").run();
    assertOrphans(db, []);
  } finally { db.close(); }
});

test("compaction preserves pending, recent and multiply referenced events and deletes real orphan sets", () => {
  const db = fixture();
  try {
    const now = 50 * 86_400_000;
    for (const id of ["old", "pending", "recent", "shared", "orphan"]) addEvent(db, id);
    addDelivery(db, "old", "old", "sub-1", "delivered");
    addDelivery(db, "pending", "pending");
    addDelivery(db, "recent", "recent", "sub-1", "failed", now);
    addDelivery(db, "shared-old", "shared", "sub-1", "dropped");
    addDelivery(db, "shared-live", "shared", "sub-2");
    assertOrphans(db, ["orphan"]);
    assert.equal(db.compactOutboundEventDeliveries(now), 2);
    assertOrphans(db, []);
    assert.deepEqual(db.raw().prepare("SELECT event_id FROM outbound_events ORDER BY event_id").all()
      .map(row => row.event_id), ["pending", "recent", "shared"]);
    assert.equal(db.compactOutboundEventDeliveries(now), 0);
  } finally { db.close(); }
});

test("indexed outbound retry preserves due ordering, limits, subscription filters and lease recovery", () => {
  const db = fixture();
  try {
    for (const id of ["a", "b", "c", "future", "paused", "recover", "leased"]) addEvent(db, id);
    addDelivery(db, "c", "c", "sub-1", "pending", 1, 10, 2);
    addDelivery(db, "b", "b", "sub-1", "retrying", 1, 10, 1);
    addDelivery(db, "a", "a", "sub-1", "pending", 1, 9, 1);
    addDelivery(db, "future", "future", "sub-1", "pending", 1, 200, 1);
    addDelivery(db, "paused", "paused", "sub-2");
    db.raw().exec("UPDATE outbound_event_subscriptions SET state='paused' WHERE subscription_id='sub-2'");
    assert.deepEqual(db.claimOutboundEventDeliveries(100, 2, 30_000).map(d => d.deliveryId), ["a", "b"]);
    assert.deepEqual(db.claimOutboundEventDeliveries(100, 2, 30_000).map(d => d.deliveryId), ["c"]);
    addDelivery(db, "recover", "recover", "sub-1", "delivering");
    addDelivery(db, "leased", "leased", "sub-1", "delivering");
    db.raw().exec(`UPDATE outbound_event_deliveries SET next_attempt_at=NULL,
      lease_expires_at=CASE delivery_id WHEN 'recover' THEN 99 ELSE 101 END
      WHERE delivery_id IN ('recover','leased')`);
    assert.deepEqual(db.claimOutboundEventDeliveries(100, 16, 30_000).map(d => d.deliveryId), ["recover"]);
    assertOrphans(db, []);
  } finally { db.close(); }
});

test("existing DB migration preserves content and event indexes, backfills once, and reopens idempotently", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-maintenance-upgrade-"));
  const location = join(root, "synthetic.db");
  let db = fixture(location);
  try {
    const eventIndexes = db.raw().prepare("SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name='session_events' ORDER BY name").all();
    db.appendEvent("session", { kind: "agent_message", text: "preserved transcript" }, 2, { runnerSeq: 1 });
    const sessionEvents = db.raw().prepare("SELECT * FROM session_events ORDER BY id").all();
    for (const name of TRIGGERS) db.raw().exec(`DROP TRIGGER ${name}`);
    db.raw().exec("DROP TABLE outbound_event_orphans");
    for (const name of NEW_INDEXES) db.raw().exec(`DROP INDEX ${name}`);
    addEvent(db, "legacy-orphan"); addEvent(db, "legacy-delivered"); addDelivery(db, "legacy", "legacy-delivered");
    const events = db.raw().prepare("SELECT * FROM outbound_events ORDER BY event_id").all();
    const deliveries = db.raw().prepare("SELECT * FROM outbound_event_deliveries ORDER BY delivery_id").all();
    db.close(); db = ControlPlaneDb.open(location);
    assertOrphans(db, ["legacy-orphan"]);
    assert.deepEqual(db.raw().prepare("SELECT * FROM outbound_events ORDER BY event_id").all(), events);
    assert.deepEqual(db.raw().prepare("SELECT * FROM outbound_event_deliveries ORDER BY delivery_id").all(), deliveries);
    assert.deepEqual(db.raw().prepare("SELECT * FROM session_events ORDER BY id").all(), sessionEvents);
    assert.throws(() => db.raw().prepare(`INSERT INTO session_events(session_id,seq,runner_seq,ts,kind,payload)
      VALUES('session',2,1,2,'agent_message','{}')`).run(), /UNIQUE constraint failed/);
    assert.deepEqual(db.raw().prepare("SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name='session_events' ORDER BY name").all(), eventIndexes);
    // The legacy orphan remains eligible. A repeated backfill would try another orphan insert
    // and fire this aborting trigger, proving reopen does not rescan old events.
    db.raw().exec(`CREATE TRIGGER forbid_orphan_rebackfill BEFORE INSERT ON outbound_event_orphans
      BEGIN SELECT RAISE(ABORT,'orphan backfill repeated'); END;`);
    db.close(); db = ControlPlaneDb.open(location);
    assertOrphans(db, ["legacy-orphan"]);
    assert.equal(db.raw().prepare("PRAGMA secure_delete").get()?.secure_delete, 1);
    for (const name of NEW_INDEXES) assert.ok(db.raw().prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name));
    db.raw().exec("DROP TRIGGER forbid_orphan_rebackfill");
    addEvent(db, "new-orphan"); addDelivery(db, "new", "new-orphan");
    assertOrphans(db, ["legacy-orphan"]);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("failed migration rolls back indexes, table and triggers before a successful retry", () => {
  const db = fixture();
  try {
    for (const name of TRIGGERS) db.raw().exec(`DROP TRIGGER ${name}`);
    db.raw().exec("DROP TABLE outbound_event_orphans");
    for (const name of NEW_INDEXES) db.raw().exec(`DROP INDEX ${name}`);
    addEvent(db, "legacy-orphan");
    const raw = db.raw(); const original = raw.exec.bind(raw);
    raw.exec = sql => {
      if (sql.startsWith("INSERT INTO outbound_event_orphans")) throw new Error("synthetic upgrade interruption");
      return original(sql);
    };
    try { assert.throws(() => installMaintenanceIndexes(raw), /synthetic upgrade interruption/); }
    finally { raw.exec = original; }
    assert.equal(raw.isTransaction, false);
    assert.equal(raw.prepare("SELECT 1 FROM sqlite_master WHERE name='outbound_event_orphans'").get(), undefined);
    for (const name of [...NEW_INDEXES, ...TRIGGERS]) assert.equal(raw.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name), undefined);
    installMaintenanceIndexes(raw);
    assertOrphans(db, ["legacy-orphan"]);
  } finally { db.close(); }
});

test("six periodic sweeps and retry maintenance use indexes at 200,000 events and 2,000 sessions", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    const counts = seedMaintenanceFixture(db);
    assert.equal(counts.session_events, 200_000); assert.equal(counts.sessions, 2_000);
    assert.equal(db.raw().prepare("SELECT COUNT(*) AS n FROM outbound_event_orphans").get()?.n, 20);
    assert.equal(db.raw().prepare(`SELECT COUNT(*) AS n FROM outbound_event_deliveries
      WHERE status='delivering' AND lease_expires_at<=?`).get(BENCHMARK_NOW)?.n, 20);
    assert.equal(db.raw().prepare(`SELECT COUNT(*) AS n FROM outbound_event_deliveries
      WHERE status IN ('delivered','failed','dropped') AND updated_at<?`)
      .get(BENCHMARK_NOW - 30 * 86_400_000)?.n, 20);
    const triggerPlan = (db.raw().prepare(`EXPLAIN QUERY PLAN SELECT event_id FROM outbound_events
      WHERE event_id=? AND NOT EXISTS (SELECT 1 FROM outbound_event_deliveries WHERE event_id=?)`)
      .all("outbound_events-0-event_id", "outbound_events-0-event_id") as Array<{ detail: string }>).map(row => row.detail).join("; ");
    assert.match(triggerPlan, /SEARCH outbound_event_deliveries USING COVERING INDEX idx_outbound_event_deliveries_event/);
    assert.doesNotMatch(triggerPlan, /SCAN outbound_event_deliveries/);
    const queries = captureMaintenanceQueries(db);
    assert.ok(queries.length >= 22);
    for (const query of queries) {
      const details = (db.raw().prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.args) as Array<{ detail: string }>)
        .map(row => row.detail);
      assert.ok(
        details.some(detail => /USING (?:COVERING )?INDEX|USING PRIMARY KEY|^SCAN outbound_event_orphans\b/.test(detail)),
        `${query.method}: ${details.join("; ")}`,
      );
      for (const detail of details) {
        // Iterating the compact active partial indexes is intentional (all held resumes/stops).
        // The orphan projection is itself the eligible set, stored by primary key without rowid.
        if (/^SCAN /.test(detail) && !detail.startsWith("SCAN outbound_event_orphans")) {
          assert.match(detail, /USING (?:COVERING )?INDEX/, `${query.method} scanned retained history: ${detail}`);
        }
      }
    }
    // The new global expiry index must not turn each runner retry into a global active-queue
    // range search. Give 20 registered runners 1,000 active commands each, only 20 due each.
    const runner = db.raw().prepare(`INSERT INTO runners
      (runner_id,hostname,os,version,status,protocol_version,created_at,updated_at)
      VALUES(?,'synthetic','linux','test','online',213,1,1)`);
    for (let i = 0; i < 20; i++) runner.run(`runner-${i}`);
    db.raw().exec(`UPDATE sessions SET runner_id='runner-'||((CAST(substr(id,2) AS INTEGER)+1)%20)`);
    db.raw().prepare(`UPDATE session_command_invocations
      SET runner_id='runner-'||(rowid%20),state='pending',expires_at=?,
        next_attempt_at=CASE WHEN rowid%1000<20 THEN ? ELSE ? END`)
      .run(BENCHMARK_NOW + 1_000, BENCHMARK_NOW - 1, BENCHMARK_NOW + 1_000);
    const batch = queries.find(query => query.method === "dueSessionCommandInvocationMessages")!;
    const batchArgs = ["runner-0", BENCHMARK_NOW, BENCHMARK_NOW, 100];
    const batchPlan = (db.raw().prepare(`EXPLAIN QUERY PLAN ${batch.sql}`).all(...batchArgs) as Array<{ detail: string }>)
      .map(row => row.detail).join("; ");
    assert.match(batchPlan, /idx_session_command_invocations_outbox \(runner_id=\? AND state=\?\)/);
    assert.doesNotMatch(batchPlan, /idx_session_command_invocations_expiry/);
    assert.deepEqual(db.raw().prepare(batch.sql).all(...batchArgs).map(row => row.invocation_id),
      Array.from({ length: 20 }, (_, i) => `session_command_invocations-${999 + 1_000 * i}-invocation_id`));
    const dueRunners = queries.find(query => query.method === "dueSessionCommandInvocationRunnerIds")!;
    const duePlan = (db.raw().prepare(`EXPLAIN QUERY PLAN ${dueRunners.sql}`).all(BENCHMARK_NOW, BENCHMARK_NOW) as Array<{ detail: string }>)
      .map(row => row.detail).join("; ");
    assert.match(duePlan, /idx_session_command_invocations_due \(next_attempt_at<\?\)/);
    assert.deepEqual(db.dueSessionCommandInvocationRunnerIds(BENCHMARK_NOW),
      Array.from({ length: 20 }, (_, i) => `runner-${i}`).sort());
  } finally { db.close(); }
});

test("idle periodic sweeps execute zero BEGIN IMMEDIATE write transactions and still fire when work is due", () => {
  const db = fixture();
  try {
    const now = 50 * 86_400_000;
    // Populate non-due history in every table so idle checks exercise real rows.
    db.setSessionReminder({
      sessionId: "session",
      userId: LOCAL_OWNER_USER_ID,
      scheduleKind: "timed",
      scheduledFor: now + 60_000,
      timeZone: "UTC",
      originalExpression: "in 1 minute",
      wakePolicy: "regardless",
      now: now - 1_000,
    });
    addEvent(db, "recent-event");
    addDelivery(db, "recent-delivery", "recent-event", "sub-1", "delivered", now, now, now);
    addEvent(db, "future-event");
    addDelivery(db, "future-delivery", "future-event", "sub-1", "pending", now, now + 60_000, now);
    addEvent(db, "leased-event");
    addDelivery(db, "leased-delivery", "leased-event", "sub-1", "delivering", now, now, now);
    db.raw().prepare("UPDATE outbound_event_deliveries SET next_attempt_at=NULL, lease_expires_at=? WHERE delivery_id='leased-delivery'")
      .run(now + 60_000);
    db.raw().exec("PRAGMA foreign_keys=OFF");
    db.raw().prepare(`INSERT INTO background_push_deliveries
      (delivery_id,session_id,continuation_id,endpoint,endpoint_key,payload_json,state,attempt_count,next_attempt_at,lease_expires_at,expires_at,created_at,updated_at)
      VALUES('push-1','session','cont-1','https://push.invalid/1','k1','{}','pending',0,?,NULL,?,?,?)`)
      .run(now + 60_000, now + 120_000, now, now);
    db.raw().prepare(`INSERT INTO automation_trigger_invocations
      (invocation_id,trigger_id,automation_id,event_id,body_sha256,automation_revision,state,spec_json,received_at,updated_at)
      VALUES('inv-1','trig-1','auto-1','evt-1','sha256',1,'dispatched','{"a":1}',?,?)`)
      .run(now, now);
    db.raw().exec("PRAGMA foreign_keys=ON");

    const raw = db.raw();
    const writes: string[] = [];
    const origExec = raw.exec.bind(raw);
    const origPrepare = raw.prepare.bind(raw);
    raw.exec = (sql: string) => {
      if (/^\s*(BEGIN\s+IMMEDIATE|INSERT|UPDATE|DELETE)/i.test(sql)) writes.push(`exec:${sql.trim()}`);
      return origExec(sql);
    };
    raw.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      const origRun = stmt.run.bind(stmt);
      stmt.run = ((...args: Parameters<typeof origRun>) => {
        if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) writes.push(`run:${sql.replace(/\s+/g, " ").trim().slice(0, 80)}`);
        return origRun(...args);
      }) as typeof stmt.run;
      return stmt;
    }) as typeof raw.prepare;

    try {
      assert.deepEqual(db.fireDueSessionReminders(now), []);
      assert.deepEqual(db.claimOutboundEventDeliveries(now, 16, 30_000), []);
      assert.equal(db.compactOutboundEventDeliveries(now), 0);
      assert.deepEqual(db.claimDueBackgroundPushDeliveries(now), []);
      assert.equal(db.compactAutomationTriggerInvocations(now), 0);
      assert.deepEqual(writes, [], "idle timer sweeps must not start write transactions or run write statements");

      // Once work is actually due, every sweep transitions rows and preserves exact semantics.
      const dueTime = now + 60_001;
      assert.equal(db.fireDueSessionReminders(dueTime).length, 1);
      const claimed = db.claimOutboundEventDeliveries(dueTime, 16, 30_000);
      assert.deepEqual(claimed.map(d => d.deliveryId).sort(), ["future-delivery", "leased-delivery"]);
      assert.equal(db.compactOutboundEventDeliveries(now + 31 * 86_400_000), 1);
      assert.equal(db.claimDueBackgroundPushDeliveries(dueTime).length, 1);
      assert.equal(db.compactAutomationTriggerInvocations(now + 31 * 86_400_000), 1);
      assert.ok(writes.some(w => w === "exec:BEGIN IMMEDIATE"), "due work still commits atomically");
    } finally {
      raw.exec = origExec;
      raw.prepare = origPrepare;
    }
  } finally { db.close(); }
});

test("partial indexes eliminate table scans on sessions and workflow_decisions before and after ANALYZE", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedMaintenanceFixture(db, 2_000);
    const raw = db.raw();
    // Include malformed JSON in orchestrator_policy alongside a delivering row to verify partial-index safety.
    raw.prepare("UPDATE sessions SET orchestrator_policy=? WHERE id='s0'").run("{broken json");
    const messageDigest = "a".repeat(64);
    const deliveryId = "first_message_00000000-0000-0000-0000-000000000001";
    const orchestratorPolicy = {
      ...resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default"),
      firstMessageScope: { state: "delivering" as const, messageDigest, deliveryId },
    };
    raw.prepare("UPDATE sessions SET orchestrator_policy=?, session_role='orchestrator' WHERE id='s1'")
      .run(JSON.stringify(orchestratorPolicy));
    raw.prepare("UPDATE sessions SET archived=1, archived_at=10 WHERE id<>'s0' AND id<>'s1' AND id<>'s2'").run();

    raw.exec("PRAGMA foreign_keys=OFF; BEGIN;");
    const wdCols = raw.prepare("PRAGMA table_info(workflow_decisions)").all() as Array<{
      name: string; type: string; notnull: number; dflt_value: string | null; pk: number;
    }>;
    const wdGens: Record<string, (i: number) => string | number> = {
      occurrence_id: i => `wd-${i}`,
      category: i => i % 2 === 0 ? "issue_closure" : "pr_merge",
      status: () => "consumed",
      authority: () => "human",
      session_id: i => `s${i}`,
      controlling_session_id: i => `s${i}`,
      issue_closure_result: i => i === 2 ? JSON.stringify({ outcome: "uncertain" }) : JSON.stringify({ outcome: "closed" }),
    };
    const wdInc = wdCols.filter(c => (c.notnull && c.dflt_value === null) || c.pk || c.name in wdGens);
    const insWd = raw.prepare(`INSERT INTO workflow_decisions(${wdInc.map(c => c.name).join(",")})
      VALUES(${wdInc.map(() => "?").join(",")})`);
    for (let i = 0; i < 2_000; i++) {
      insWd.run(...wdInc.map(c => wdGens[c.name] ? wdGens[c.name]!(i) : c.type === "INTEGER" ? 1 : `v-${i}`));
    }
    const insInv = raw.prepare(`INSERT INTO automation_trigger_invocations
      (invocation_id,trigger_id,automation_id,event_id,body_sha256,automation_revision,state,spec_json,received_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`);
    for (let i = 0; i < 500; i++) {
      insInv.run(
        `inv-${i}`, "trig-1", "auto-1", `evt-${i}`, "sha", 1, "dispatched",
        i === 0 ? '{"a":1}' : "{}", BENCHMARK_NOW - 40 * 86_400_000,
        i === 0 ? BENCHMARK_NOW - 35 * 86_400_000 : BENCHMARK_NOW,
      );
    }
    raw.exec("COMMIT; PRAGMA foreign_keys=ON;");

    const principal = {
      kind: "human" as const,
      actorId: LOCAL_OWNER_USER_ID,
      userId: LOCAL_OWNER_USER_ID,
      userName: "Owner",
      organizationId: PERSONAL_ORGANIZATION_ID,
      organizationName: "Personal",
      role: "owner" as const,
      deviceId: null,
      localBootstrap: true,
    };

    // Capture the real SQL/args emitted by listSessionSummaries and compactAutomationTriggerInvocations.
    const capturedSummary: Array<{ sql: string; args: unknown[] }> = [];
    const capturedCompact: Array<{ sql: string; args: unknown[] }> = [];
    const dbTarget = db as unknown as {
      stmt(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown; run(...args: unknown[]): { changes: number } };
      arrayStmt(sql: string): { all(...args: unknown[]): unknown[] };
    };
    const origStmt = dbTarget.stmt.bind(db);
    const origArrayStmt = dbTarget.arrayStmt.bind(db);
    dbTarget.stmt = (sql: string) => {
      const s = origStmt(sql);
      return {
        all: (...args: unknown[]) => {
          if (sql.includes("FROM sessions session JOIN session_ownership")) capturedSummary.push({ sql, args });
          return s.all(...args);
        },
        get: (...args: unknown[]) => {
          if (sql.includes("FROM automation_trigger_invocations")) capturedCompact.push({ sql, args });
          return s.get(...args);
        },
        run: (...args: unknown[]) => {
          if (sql.includes("UPDATE automation_trigger_invocations")) capturedCompact.push({ sql, args });
          return s.run(...args);
        },
      };
    };
    dbTarget.arrayStmt = (sql: string) => {
      const s = origArrayStmt(sql);
      return {
        all: (...args: unknown[]) => {
          if (sql.includes("FROM sessions session JOIN session_ownership")) capturedSummary.push({ sql, args });
          return s.all(...args);
        },
      };
    };
    try {
      assert.deepEqual(db.listSessionSummaries(principal, false).map(s => s.id).sort(), ["s0", "s1", "s2"]);
      // Capture both idle pre-check and active UPDATE SQL without permanently compacting inv-0.
      raw.exec("BEGIN");
      try {
        assert.equal(db.compactAutomationTriggerInvocations(BENCHMARK_NOW), 1);
      } finally {
        raw.exec("ROLLBACK");
      }
    } finally {
      dbTarget.stmt = origStmt;
      dbTarget.arrayStmt = origArrayStmt;
    }
    assert.ok(capturedSummary.length >= 1, "captured real listSessionSummaries SQL");
    assert.equal(capturedCompact.length, 2, "captured both pre-check and UPDATE SQL for compactAutomationTriggerInvocations");

    const assertPlans = (phase: string) => {
      const checks: Array<{ label: string; sql: string; args: unknown[]; expectedIndex: RegExp; allowTempBTree?: boolean }> = [
        {
          label: "firstMessageDeliveries",
          sql: `SELECT id FROM sessions WHERE CASE WHEN json_valid(orchestrator_policy)
            THEN json_extract(orchestrator_policy, '$.firstMessageScope.state') ELSE NULL END='delivering'`,
          args: [],
          expectedIndex: /idx_sessions_first_message_delivering/,
        },
        {
          label: "listOrchestratorCampaignSessionIds(all)",
          sql: `SELECT id FROM sessions
            WHERE (session_role='orchestrator' OR permission_mode='orchestrator') AND orchestrator_policy IS NOT NULL
              AND parent_session_id IS NULL AND archived=0
              AND status NOT IN ('completed','failed','stopped')
            ORDER BY created_at,id`,
          args: [],
          expectedIndex: /idx_sessions_live_orchestrator_campaigns/,
        },
        {
          label: "listOrchestratorCampaignSessionIds(runner)",
          sql: `SELECT id FROM sessions
            WHERE (session_role='orchestrator' OR permission_mode='orchestrator') AND orchestrator_policy IS NOT NULL
              AND parent_session_id IS NULL AND archived=0
              AND status NOT IN ('completed','failed','stopped') AND runner_id=?
            ORDER BY created_at,id`,
          args: ["bench"],
          expectedIndex: /idx_sessions_live_orchestrator_campaigns/,
        },
        {
          label: "listUncertainIssueClosureSessionIds(all)",
          sql: `SELECT DISTINCT wd.controlling_session_id AS id
            FROM workflow_decisions wd
            JOIN sessions s ON s.id = wd.controlling_session_id
            WHERE wd.category = 'issue_closure'
              AND wd.status = 'consumed'
              AND json_extract(wd.issue_closure_result, '$.outcome') = 'uncertain'
              AND json_extract(wd.issue_closure_result, '$.reconciliation.acknowledgedAt') IS NULL
              AND s.archived = 0
              AND s.status NOT IN ('completed','failed','stopped')
            ORDER BY wd.controlling_session_id`,
          args: [],
          expectedIndex: /idx_workflow_decisions_uncertain_issue_closure/,
        },
        {
          label: "listUncertainIssueClosureSessionIds(runner)",
          sql: `SELECT DISTINCT wd.controlling_session_id AS id
            FROM workflow_decisions wd
            JOIN sessions s ON s.id = wd.controlling_session_id
            WHERE wd.category = 'issue_closure'
              AND wd.status = 'consumed'
              AND json_extract(wd.issue_closure_result, '$.outcome') = 'uncertain'
              AND json_extract(wd.issue_closure_result, '$.reconciliation.acknowledgedAt') IS NULL
              AND s.archived = 0
              AND s.status NOT IN ('completed','failed','stopped')
              AND s.runner_id=?
            ORDER BY wd.controlling_session_id`,
          args: ["bench"],
          expectedIndex: /idx_workflow_decisions_uncertain_issue_closure/,
        },
        {
          label: "unarchived listSessions",
          sql: "SELECT * FROM sessions WHERE archived=0 ORDER BY created_at DESC",
          args: [],
          expectedIndex: /idx_sessions_archived_created/,
        },
        {
          label: "unarchived listSessionSummaries (real query)",
          sql: capturedSummary[0]!.sql,
          args: capturedSummary[0]!.args,
          expectedIndex: /SEARCH session USING INDEX idx_sessions_archived_created/,
          allowTempBTree: true,
        },
        {
          label: "compactAutomationTriggerInvocations pre-check",
          sql: capturedCompact[0]!.sql,
          args: capturedCompact[0]!.args,
          expectedIndex: /idx_automation_trigger_invocations_compact/,
        },
        {
          label: "compactAutomationTriggerInvocations UPDATE",
          sql: capturedCompact[1]!.sql,
          args: capturedCompact[1]!.args,
          expectedIndex: /idx_automation_trigger_invocations_compact/,
        },
      ];
      for (const check of checks) {
        const details = (raw.prepare(`EXPLAIN QUERY PLAN ${check.sql}`).all(...(check.args as Array<string | number | null>)) as Array<{ detail: string }>)
          .map(row => row.detail);
        const joined = details.join("; ");
        assert.match(joined, check.expectedIndex, `${phase} ${check.label}: ${joined}`);
        assert.doesNotMatch(
          joined,
          /\bSCAN (?:sessions|session|workflow_decisions|automation_trigger_invocations|s|wd)\b(?! USING (?:COVERING )?INDEX)/,
          `${phase} ${check.label} full scan: ${joined}`,
        );
        if (!check.allowTempBTree) {
          assert.doesNotMatch(joined, /USE TEMP B-TREE/, `${phase} ${check.label} temp sort: ${joined}`);
        }
      }
    };

    assertPlans("before ANALYZE");
    raw.exec("ANALYZE");
    assertPlans("after ANALYZE");

    assert.deepEqual(db.firstMessageDeliveries(), [{ sessionId: "s1", messageDigest, deliveryId }]);
    assert.deepEqual(db.listOrchestratorCampaignSessionIds(), ["s1"]);
    assert.deepEqual(db.listOrchestratorCampaignSessionIds("bench"), ["s1"]);
    assert.deepEqual(db.listUncertainIssueClosureSessionIds(), ["s2"]);
    assert.deepEqual(db.listUncertainIssueClosureSessionIds("bench"), ["s2"]);
    assert.deepEqual(db.listSessions({ includeArchived: false }).map(s => s.id).sort(), ["s0", "s1", "s2"]);
    assert.deepEqual(db.listSessionSummaries(principal, false).map(s => s.id).sort(), ["s0", "s1", "s2"]);
  } finally { db.close(); }
});

test("retryDuePrompts queries listOrchestratorCampaignSessionIds at most once per tick", () => {
  const db = fixture();
  try {
    const hub = {
      isRunnerOnline: () => false,
      sendToRunner: () => false,
      sessionChangedById: () => {},
      sessionEvent: () => {},
      sessionEventsReset: () => {},
      sessionChanged: () => {},
      campaignAttentionChanged: () => {},
    } as unknown as ConstructorParameters<typeof SessionsService>[1];
    const log = { info: () => {}, warn: () => {}, error: () => {} };
    const svc = new SessionsService(db, hub, log);
    let calls = 0;
    const original = db.listOrchestratorCampaignSessionIds.bind(db);
    db.listOrchestratorCampaignSessionIds = (runnerId?: string) => {
      calls++;
      return original(runnerId);
    };
    svc.retryDuePrompts(BENCHMARK_NOW);
    assert.equal(calls, 1, "global tick queries orchestrator campaign roots once");
    calls = 0;
    svc.retryDuePrompts(BENCHMARK_NOW + 5_000, "bench");
    assert.equal(calls, 1, "runner-scoped tick queries orchestrator campaign roots once");
  } finally { db.close(); }
});
