import { performance } from "node:perf_hooks";
import { ControlPlaneDb } from "../src/db.js";
import type { HumanPrincipal } from "../src/identity.js";
import { readArchiveSessionPage } from "../src/archive-session-page.js";

// Times the reads a person waits on against an existing control-plane database COPY: opening a
// session, the per-event session view rebuild, the session lists, transcript search, and archive
// search. Never point this at a live database: opening it runs migrations.
//
// Usage: node --import tsx apps/control-plane/scripts/read-path-benchmark.ts <db-copy> [--only <name,...>]
const dbPath = process.argv[2];
if (!dbPath) throw new Error("usage: read-path-benchmark.ts <database copy> [--only a,b]");
const onlyFlag = process.argv.indexOf("--only");
const only = onlyFlag > 0 ? new Set(process.argv[onlyFlag + 1]!.split(",")) : null;

let started = performance.now();
const db = ControlPlaneDb.open(dbPath);
console.log(JSON.stringify({ step: "open", ms: Math.round(performance.now() - started) }));
const raw = (db as unknown as { db: import("node:sqlite").DatabaseSync }).db;
const membership = raw.prepare(
  "SELECT * FROM identity_memberships WHERE role='owner' ORDER BY rowid LIMIT 1",
).get() as Record<string, string>;
const principal: HumanPrincipal = {
  kind: "human", actorId: membership.user_id!, userId: membership.user_id!, userName: "owner",
  organizationId: membership.organization_id!, organizationName: "org", role: "owner",
  deviceId: null, localBootstrap: true,
};
const live = (raw.prepare("SELECT id FROM sessions WHERE archived=0 ORDER BY updated_at DESC LIMIT 5").all() as { id: string }[])
  .map((row) => row.id);
const largest = (raw.prepare(
  "SELECT session_id AS id FROM session_events GROUP BY session_id ORDER BY COUNT(*) DESC LIMIT 1",
).get() as { id: string }).id;

function time(name: string, runs: number, fn: () => unknown): void {
  if (only && !only.has(name)) return;
  fn(); // warm statement cache and page cache
  const samples: number[] = [];
  let size = 0;
  for (let i = 0; i < runs; i++) {
    started = performance.now();
    const result = fn();
    samples.push(performance.now() - started);
    size = typeof result === "string" ? result.length : Array.isArray(result) ? result.length : size;
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({
    step: name, runs, p50Ms: +samples[Math.floor(runs / 2)]!.toFixed(2), maxMs: +samples[runs - 1]!.toFixed(2), size,
  }));
}

// A streamed event rebuilds the session view; an event write also changes total_changes(), which
// is what the session-list cache keys on. Model it by bumping the derived revision between reads.
const bump = () => { (db as unknown as { derivedSessionRevision: number }).derivedSessionRevision++; };

time("getSession.live", 20, () => live.map((id) => db.getSession(id)));
time("getSession.largest", 20, () => db.getSession(largest));
time("listSummaries.active", 10, () => db.listSessionSummaries(principal, false));
time("listSummaries.archivedIncluded", 5, () => db.listSessionSummaries(principal, true));
time("listJson.active.afterWrite", 10, () => { bump(); return db.sessionListJsonForPrincipal(principal, false); });
time("listJson.palette.afterWrite", 5, () => { bump(); return db.sessionListJsonForPrincipal(principal, true); });
for (const q of ["error", "worktree", "performance audit", "zzqvx"]) {
  time(`search.${q.replace(/\s+/g, "_")}`, 5, () => db.searchEventsForPrincipal(q, 20, principal));
}
for (const q of ["fix", "review"]) {
  time(`archivePage.${q}`, 3, () => readArchiveSessionPage(db, principal, { q, scope: "all" } as never));
}
time("archivePage.noQuery", 5, () => readArchiveSessionPage(db, principal, {} as never));
time("opening.largest", 10, () => db.listCachedCurrentTurnOpening(largest, 200));

// Orchestrator roots rebuild their campaign projection on every streamed event of the root.
const roots = raw.prepare(`SELECT root.id, COUNT(child.id) AS children FROM sessions root
  JOIN sessions child ON child.parent_session_id=root.id
  WHERE root.orchestrator_policy IS NOT NULL AND root.parent_session_id IS NULL
  GROUP BY root.id ORDER BY children DESC LIMIT 3`).all() as { id: string; children: number }[];
for (const [index, root] of roots.entries()) {
  time(`getSession.campaignRoot${index}.children${root.children}`, 10, () => db.getSession(root.id));
}
