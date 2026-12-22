// Archived-session search over a large synthetic transcript index. The seeding writes search rows the
// way a build without search row owners did, so it also times their backfill. It runs unmodified on a
// commit from before owners existed, where it reports the search times to compare with.
//
// Usage: node --import tsx apps/control-plane/scripts/archive-search-benchmark.ts [--rows 400000]
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { readArchiveSessionPage } from "../src/archive-session-page.js";
import { ControlPlaneDb } from "../src/db.js";
import { LOCAL_OWNER_USER_ID, PERSONAL_ORGANIZATION_ID, type HumanPrincipal } from "../src/identity.js";

const SESSIONS = 3_000;
const TRIALS = 7;
const rowsFlag = process.argv.indexOf("--rows");
const ROWS = rowsFlag > 0 ? Number(process.argv[rowsFlag + 1]) : 400_000;
if (!Number.isSafeInteger(ROWS) || ROWS < SESSIONS) throw new Error(`--rows must be an integer of at least ${SESSIONS}`);

const principal: HumanPrincipal = {
  kind: "human", actorId: LOCAL_OWNER_USER_ID, userId: LOCAL_OWNER_USER_ID, userName: "Synthetic Owner",
  organizationId: PERSONAL_ORGANIZATION_ID, organizationName: "Synthetic", role: "owner",
  deviceId: null, localBootstrap: true,
};
const filler = Array.from({ length: 160 }, (_, i) => `word${(i * 37) % 997}`).join(" ");
// One hit in 10 rows, one in 100, and one in 10,000.
const text = (row: number) =>
  `${row % 10 === 0 ? "common " : ""}${row % 100 === 1 ? "uncommon " : ""}${row % 10_000 === 2 ? "rare " : ""}${filler}`;

const directory = mkdtempSync(join(tmpdir(), "wollipog-archive-search-"));
const path = join(directory, "control-plane.db");
const median = (values: number[]) => Number(values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!.toFixed(1));
try {
  let db = ControlPlaneDb.open(path);
  for (let i = 0; i < SESSIONS; i++) {
    const id = `s${i}`;
    db.createSession({ id, runnerId: "synthetic", workspaceId: null, agentId: "agent", title: `Session ${i}`,
      useWorktree: false, driver: "claude-code", config: {}, now: 1 + i,
      scope: { organizationId: PERSONAL_ORGANIZATION_ID, owner: { kind: "user", userId: LOCAL_OWNER_USER_ID } } });
    db.setSessionArchived(id, true, 10_000 + i);
  }
  const sql = db.raw();
  const event = sql.prepare(`INSERT INTO session_events(id,session_id,seq,ts,kind,payload)
    VALUES (?,?,?,1,'agent_message','{"kind":"agent_message","text":"synthetic"}')`);
  const search = sql.prepare("INSERT INTO session_events_fts(rowid,text,session_id,seq) VALUES (?,?,?,?)");
  sql.exec("BEGIN");
  for (let row = 1; row <= ROWS; row++) {
    // Stride by a prime so each term reaches sessions across the whole archive.
    const sessionId = `s${(row * 7_919) % SESSIONS}`;
    event.run(row, sessionId, row);
    search.run(row, text(row), sessionId, row);
  }
  sql.prepare("UPDATE fts_state SET last_rowid=?, keyed_through=? WHERE id=1").run(ROWS, ROWS);
  sql.exec("COMMIT");
  db.close();

  const open = () => {
    const started = performance.now();
    db = ControlPlaneDb.open(path);
    return Math.round(performance.now() - started);
  };
  const sizeBefore = statSync(path).size;
  const openMs = open();
  const { backfillSearchRowOwners } = db as { backfillSearchRowOwners?: (limit: number) => { pending: boolean } };
  const steps: number[] = [];
  for (let pending = backfillSearchRowOwners !== undefined; pending;) {
    const started = performance.now();
    pending = backfillSearchRowOwners!.call(db, 1_000).pending;
    steps.push(performance.now() - started);
  }
  const backfillMs = Math.round(steps.reduce((sum, ms) => sum + ms, 0));
  const maxStepMs = Number(Math.max(0, ...steps).toFixed(1));
  db.close();
  const addedMb = Number(((statSync(path).size - sizeBefore) / 1_048_576).toFixed(1));
  open();
  console.log(JSON.stringify({ sessions: SESSIONS, searchRows: ROWS, openMs, backfillMs, maxStepMs, addedMb }));

  for (const q of ["common", "uncommon", "rare", "absent", ""]) {
    const samples: number[] = [];
    let found = 0;
    for (let trial = -1; trial < TRIALS; trial++) {
      const started = performance.now();
      const page = readArchiveSessionPage(db, principal, q ? { q, scope: "transcripts" } : {});
      const elapsed = performance.now() - started;
      if ("error" in page) throw new Error(JSON.stringify(page));
      found = page.totalCount;
      if (trial >= 0) samples.push(elapsed);
    }
    console.log(JSON.stringify({ query: q || "(no search)", sessionsFound: found, medianMs: median(samples) }));
  }
  db.close();
} finally {
  rmSync(directory, { recursive: true, force: true });
}
