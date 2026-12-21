import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RunnerMetadata } from "@wollipog/protocol";
import { readArchiveSessionPage } from "./archive-session-page.js";
import { ControlPlaneDb, type NewSessionInput } from "./db.js";
import type { HumanPrincipal } from "./identity.js";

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
  assert.match(page.snippets.delta!, /⟪quokka⟫/);
});

test("owners are rebuilt when another build indexed events without them", (t) => {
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
  assert.deepEqual(transcriptMatches(db, "wombat"), ["kept"], "the unowned row is invisible until reconciled");
  db.close();

  db = open(path);
  try {
    assert.deepEqual(transcriptMatches(db, "wombat"), ["kept", "older"]);
    const state = db.raw().prepare("SELECT last_rowid, owned_through FROM fts_state").get() as { last_rowid: number; owned_through: number };
    assert.equal(state.owned_through, state.last_rowid);
  } finally {
    db.close();
  }
});

test("deleting a search row deletes its owner", () => {
  const db = open(":memory:");
  db.createSession(newSession("gone", "Session gone"));
  db.appendEvent("gone", { kind: "agent_message", text: "an ibex" }, 2_000);
  const owners = () => (db.raw().prepare("SELECT COUNT(*) AS n FROM session_events_fts_owner").get() as { n: number }).n;
  assert.equal(owners(), 1);
  db.deleteSession("gone");
  assert.equal(owners(), 0);
  assert.deepEqual(db.transcriptMatchSessionIds('"ibex"'), []);
});
