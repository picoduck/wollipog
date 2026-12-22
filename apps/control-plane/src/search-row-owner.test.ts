import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RunnerMetadata } from "@wollipog/protocol";
import { readArchiveSessionPage } from "./archive-session-page.js";
import { ControlPlaneDb, type NewSessionInput } from "./db.js";
import type { HumanPrincipal } from "./identity.js";
import { startSearchRowOwnerBackfill } from "./search-row-owner-backfill.js";

const owner: HumanPrincipal = {
  kind: "human", actorId: "usr_local_owner", userId: "usr_local_owner", userName: "Local owner",
  organizationId: "org_personal", organizationName: "Personal", role: "owner", deviceId: null, localBootstrap: true,
};

function newSession(id: string, title: string): NewSessionInput {
  return { id, runnerId: "runner-1", workspaceId: "ws-1", agentId: "acp-agent", title, useWorktree: false,
    driver: "acp", config: {}, now: 1_000 };
}

function open(path: string): ControlPlaneDb {
  const db = ControlPlaneDb.open(path);
  const metadata: RunnerMetadata = {
    runnerId: "runner-1", hostname: "host-1", os: "linux", version: "1.2.3",
    agents: [{
      id: "acp-agent", name: "ACP Agent", command: "acp-bin", args: [], env: {}, driver: "acp",
      acpTransport: "stdio", context: { kind: "native" }, available: true,
    }],
    workspaces: [{ id: "ws-1", name: "Repo One", path: "/code/one" }],
  };
  db.registerRunner(metadata, 500);
  return db;
}

function transcriptMatches(db: ControlPlaneDb, q: string): string[] {
  const page = readArchiveSessionPage(db, owner, { q, scope: "transcripts" });
  assert.ok(!("error" in page), JSON.stringify(page));
  return page.sessions.map((session) => session.id).sort();
}

test("archive transcript search resolves sessions through search row owners, including fallback row ids", () => {
  const db = open(":memory:");
  for (const [id, text] of [["alpha", "the quokka sleeps"], ["beta", "a quokka wakes"], ["gamma", "no match here"]] as const) {
    db.createSession(newSession(id, `Session ${id}`));
    db.appendEvent(id, { kind: "agent_message", text }, 2_000);
    db.setSessionArchived(id, true, 3_000);
  }
  // A search row already holding the next event's id makes the insert fall back to a fresh row id.
  const next = (db.raw().prepare("SELECT seq FROM sqlite_sequence WHERE name='session_events'").get() as { seq: number }).seq + 1;
  db.raw().prepare("INSERT INTO session_events_fts(rowid, text, session_id, seq) VALUES (?, 'unrelated', 'elsewhere', 0)").run(next);
  db.createSession(newSession("delta", "Session delta"));
  db.appendEvent("delta", { kind: "agent_message", text: "a quokka in a fallback row" }, 2_000);
  db.setSessionArchived("delta", true, 3_000);

  assert.deepEqual(transcriptMatches(db, "quokka"), ["alpha", "beta", "delta"]);
  assert.deepEqual(db.transcriptMatchSessionIds('"quokka"').sort(), ["alpha", "beta", "delta"]);
  const page = readArchiveSessionPage(db, owner, { q: "quokka", scope: "all" });
  assert.ok(!("error" in page));
  assert.deepEqual(Object.keys(page.snippets).sort(), ["alpha", "beta", "delta"]);
  // Each snippet is its own session's text, never another matching session's.
  assert.equal(page.snippets.alpha, "the ⟪quokka⟫ sleeps");
  assert.equal(page.snippets.beta, "a ⟪quokka⟫ wakes");
  assert.equal(page.snippets.delta, "a ⟪quokka⟫ in a fallback row");
});

test("rows another build indexed without owners stay searchable while a backfill records them", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "wollipog-search-owner-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "control-plane.db");
  let db = open(path);
  db.createSession(newSession("kept", "Session kept"));
  db.appendEvent("kept", { kind: "agent_message", text: "a wombat appears" }, 2_000);
  db.setSessionArchived("kept", true, 3_000);
  db.createSession(newSession("older", "Session older"));
  db.setSessionArchived("older", true, 3_000);
  // An older build indexes an event the way it always did: a search row and the cursor, no owner.
  const raw = db.raw();
  const event = raw.prepare(
    "INSERT INTO session_events (session_id, seq, ts, kind, payload) VALUES ('older', 1, 2000, 'agent_message', ?)",
  ).run(JSON.stringify({ kind: "agent_message", text: "another wombat" }));
  const eventId = Number(event.lastInsertRowid);
  raw.prepare("INSERT INTO session_events_fts(rowid, text, session_id, seq) VALUES (?, 'another wombat', 'older', 1)").run(eventId);
  raw.prepare("UPDATE fts_state SET last_rowid=?, keyed_through=? WHERE id=1").run(eventId, eventId);
  db.close();

  db = open(path);
  try {
    assert.equal(db.searchRowOwnersPending(), true, "opening records the work without doing it");
    const search = () => {
      const page = readArchiveSessionPage(db, owner, { q: "wombat", scope: "transcripts" });
      assert.ok(!("error" in page));
      return page.snippets;
    };
    const expected = { kept: "a ⟪wombat⟫ appears", older: "another ⟪wombat⟫" };
    assert.deepEqual(search(), expected, "searches read the rows until every owner is recorded");
    assert.equal(db.backfillSearchRowOwners(1).pending, true);
    assert.deepEqual(search(), expected);
    // Progress is durable, and a row indexed meanwhile records its own owner.
    db.close();
    db = open(path);
    db.createSession(newSession("later", "Session later"));
    db.appendEvent("later", { kind: "agent_message", text: "a later wombat" }, 4_000);
    db.setSessionArchived("later", true, 5_000);
    assert.equal(db.backfillSearchRowOwners(1_000).pending, false);
    assert.equal(db.searchRowOwnersPending(), false);
    assert.deepEqual(search(), { ...expected, later: "a later ⟪wombat⟫" });
    assert.deepEqual(db.transcriptMatchSessionIds('"wombat"').sort(), ["kept", "later", "older"]);
    db.close();
    db = open(path);
    assert.equal(db.searchRowOwnersPending(), false, "a finished backfill does not restart");
  } finally {
    db.close();
  }
});

test("deleting a session deletes its owners and its search identity, keyed or by scan", () => {
  for (const scan of [false, true]) {
    const db = open(":memory:");
    for (const id of ["gone", "kept"]) {
      db.createSession(newSession(id, `Session ${id}`));
      db.appendEvent(id, { kind: "agent_message", text: "an ibex" }, 2_000);
    }
    const owned = () => db.raw().prepare(`SELECT session_id FROM session_search_sessions
      JOIN session_events_fts_owner USING (ord) ORDER BY session_id`).all().map((row) => row.session_id);
    assert.deepEqual(owned(), ["gone", "kept"]);
    if (scan) {
      // An unfinished mapping of older rows deletes by scanning the index instead of by key.
      db.raw().prepare("INSERT OR REPLACE INTO control_plane_metadata (key, value) VALUES ('session_events_fts_legacy_scan', ?)")
        .run(JSON.stringify({ cursor: 0, end: 1_000 }));
    }
    assert.equal(db.legacySearchRowsPending(), scan);
    db.deleteSession("gone");
    assert.deepEqual(owned(), ["kept"]);
    const count = (table: string) => (db.raw().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    assert.equal(count("session_events_fts_owner"), 1);
    assert.equal(count("session_search_sessions"), 1);
    assert.deepEqual(db.transcriptMatchSessionIds('"ibex"'), ["kept"]);
    db.close();
  }
});

test("owner lookups return what reading each matching search row returned", () => {
  const db = open(":memory:");
  const words = ["okapi", "tapir", "heron", "vole", "newt"];
  let state = 7;
  const random = (n: number) => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state % n; };
  const ids = Array.from({ length: 30 }, (_, i) => `s${String(i).padStart(2, "0")}`);
  for (const id of ids) db.createSession(newSession(id, id));
  for (let i = 0; i < 600; i++) {
    const text = Array.from({ length: 1 + random(12) }, () => words[random(words.length)]).join(" ");
    db.appendEvent(ids[random(ids.length)]!, { kind: "agent_message", text }, 2_000 + i);
  }
  for (const id of ["s03", "s17"]) db.deleteSession(id);
  // The statements this index replaced, kept here as the reference.
  const members = db.raw().prepare("SELECT DISTINCT session_id FROM session_events_fts WHERE session_events_fts MATCH ?");
  const ranked = db.raw().prepare(`SELECT session_id, seq, snippet(session_events_fts, 0, '⟪', '⟫', '…', 10) AS snippet
    FROM session_events_fts WHERE session_events_fts MATCH ? AND session_id IN (SELECT value FROM json_each(?))
    ORDER BY rank, rowid LIMIT ?`);
  const asked = ids.filter((_, i) => i % 3 !== 0);
  for (const q of [...words, "okapi tapir", "heron vole newt", "absent"]) {
    const match = q.split(" ").map((word) => `"${word}"`).join(" ");
    assert.deepEqual(db.transcriptMatchSessionIds(match).sort(), members.all(match).map((row) => row.session_id).sort(), q);
    const seen = new Set<unknown>();
    const expected = ranked.all(match, JSON.stringify(asked), asked.length * 10)
      .filter((row) => !seen.has(row.session_id) && seen.add(row.session_id))
      .map((row) => ({ sessionId: row.session_id, seq: row.seq, snippet: row.snippet }));
    assert.deepEqual(db.searchEvents(q, asked.length, asked), expected, q);
  }
  db.close();
});

test("the background backfill runs to completion, retries a failure and stops on request", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logged: string[] = [];
  const log = { info: () => logged.push("info"), warn: () => logged.push("warn") };
  let steps = 0;
  const db = {
    searchRowOwnersPending: () => steps < 4,
    backfillSearchRowOwners: () => {
      steps += 1;
      if (steps === 2) throw new Error("busy");
      return { pending: steps < 4 };
    },
  };
  startSearchRowOwnerBackfill(db, log);
  assert.equal(steps, 0, "nothing runs during startup");
  for (let i = 0; i < 10; i++) t.mock.timers.tick(60_000);
  assert.equal(steps, 4);
  assert.deepEqual(logged, ["warn", "info"]);

  steps = 0;
  startSearchRowOwnerBackfill(db, log)();
  t.mock.timers.tick(600_000);
  assert.equal(steps, 0);
});

test("a backfill follows retained rows, not row ids, and drops sessions an older build deleted", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "wollipog-search-owner-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "control-plane.db");
  let db = open(path);
  for (const id of ["deleted", "kept"]) {
    db.createSession(newSession(id, id));
    db.appendEvent(id, { kind: "agent_message", text: "a lemur" }, 2_000);
  }
  const raw = db.raw();
  // An older build deletes one session, then indexes an event whose id is far above the others.
  raw.exec("DELETE FROM session_events_fts WHERE session_id='deleted'");
  raw.exec("DELETE FROM sessions WHERE id='deleted'");
  const far = 100_000_000;
  raw.prepare("INSERT INTO session_events (id, session_id, seq, ts, kind, payload) VALUES (?, 'kept', 2, 2000, 'agent_message', ?)")
    .run(far, JSON.stringify({ kind: "agent_message", text: "a far lemur" }));
  raw.prepare("INSERT INTO session_events_fts(rowid, text, session_id, seq) VALUES (?, 'a far lemur', 'kept', 2)").run(far);
  raw.prepare("UPDATE fts_state SET last_rowid=?, keyed_through=? WHERE id=1").run(far, far);
  db.close();
  db = open(path);
  try {
    assert.equal(db.searchRowOwnersPending(), true);
    assert.equal(db.backfillSearchRowOwners(10).pending, false, "two rows take one step");
    assert.deepEqual(db.raw().prepare("SELECT session_id FROM session_search_sessions").all().map((row) => row.session_id), ["kept"]);
    assert.deepEqual(db.transcriptMatchSessionIds('"lemur"'), ["kept"]);
    assert.deepEqual(db.transcriptMatchSessionIds('"far"'), ["kept"]);
  } finally {
    db.close();
  }
});

test("a backfill with no rows left still drops sessions an older build deleted", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "wollipog-search-owner-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "control-plane.db");
  let db = open(path);
  assert.equal(db.searchRowOwnersPending(), false, "a new database has nothing to backfill");
  db.createSession(newSession("last", "Last"));
  db.appendEvent("last", { kind: "agent_message", text: "a gecko" }, 2_000);
  db.raw().exec(`DELETE FROM session_events_fts; DELETE FROM sessions;
    UPDATE fts_state SET last_rowid=last_rowid+1, keyed_through=last_rowid+1 WHERE id=1`);
  db.close();
  db = open(path);
  try {
    assert.equal(db.searchRowOwnersPending(), true);
    assert.equal(db.backfillSearchRowOwners(10).pending, false);
    assert.deepEqual(db.raw().prepare("SELECT session_id FROM session_search_sessions").all(), []);
  } finally {
    db.close();
  }
});
