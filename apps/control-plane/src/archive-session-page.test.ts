import assert from "node:assert/strict";
import test from "node:test";
import { archiveSessionSearch } from "@wollipog/protocol";
import {
  ARCHIVE_SESSION_PAGE_SIZE,
  archiveSessionPage,
  decodeArchiveCursor,
  parseArchiveSessionPageQuery,
  type ArchiveSessionCandidate,
} from "./archive-session-page.js";

function session(index: number, overrides: Partial<ArchiveSessionCandidate> = {}): ArchiveSessionCandidate {
  return {
    id: `session-${String(index).padStart(3, "0")}`,
    workspaceId: "workspace-1",
    locationName: "Chicago",
    projectId: "project-1",
    projectName: "Wollipog",
    agentId: "codex",
    agentName: "Codex",
    title: `Archived Session ${index}`,
    status: "idle",
    archived: true,
    createdAt: 1_000 - index,
    driver: "codex-app-server",
    type: "normal",
    ...overrides,
  };
}

test("large authorized catalogs return bounded, complete cursor pages", () => {
  const sessions = Array.from({ length: 125 }, (_, index) => session(index));
  const first = archiveSessionPage({ sessions, query: {} });
  assert.ok(!("error" in first));
  assert.equal(first.sessionIds.length, ARCHIVE_SESSION_PAGE_SIZE);
  assert.equal(first.hasMore, true);
  assert.equal(first.totalCount, 125);
  assert.ok(first.nextCursor);

  const second = archiveSessionPage({ sessions, query: { cursor: first.nextCursor! } });
  assert.ok(!("error" in second));
  const third = archiveSessionPage({ sessions, query: { cursor: second.nextCursor! } });
  assert.ok(!("error" in third));
  assert.equal(third.sessionIds.length, 25);
  assert.equal(third.nextCursor, null);
  assert.equal(third.totalCount, 125);
  assert.equal(new Set([...first.sessionIds, ...second.sessionIds, ...third.sessionIds]).size, 125);
});

test("cursor ordering is stable across live updates and excludes later inserts", () => {
  const sessions = Array.from({ length: 70 }, (_, index) => session(index));
  const first = archiveSessionPage({ sessions, query: {} });
  assert.ok(!("error" in first) && first.nextCursor);
  const changed = sessions.map((item) => item.id === "session-060"
    ? { ...item, status: "stopped" as const }
    : item);
  changed.push(session(999, { id: "newer", createdAt: 2_000 }));
  const second = archiveSessionPage({ sessions: changed, query: { cursor: first.nextCursor! } });
  assert.ok(!("error" in second));
  assert.deepEqual(second.sessionIds, sessions.slice(50).map((item) => item.id));
});

test("opaque cursor ids use the same UTF-8 BINARY tie-break as SQLite", () => {
  const ids = ["sa1", "sB1", "𐀀", ""];
  const sessions = ids.map((id, index) => session(index, { id, createdAt: 1_000 }));
  const page = archiveSessionPage({ sessions, query: {} });
  assert.ok(!("error" in page));
  assert.deepEqual(page.sessionIds, [...ids].sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"))));
});

test("filters include recoverable Stop states and transcript matches without returning unscoped facets", () => {
  const pending = session(1, { archived: false, archiveStatus: "stop_pending", status: "stopped" });
  const failed = session(4, { archived: false, archiveStatus: "stop_failed", status: "stopped" });
  const metadataMatch = session(2, { title: "Release Needle" });
  const transcriptMatch = session(3, { title: "Unrelated", projectName: "Other" });
  const page = archiveSessionPage({
    sessions: [pending, metadataMatch, transcriptMatch],
    query: { q: "needle", archive: "archived" },
    transcriptHits: new Map([[transcriptMatch.id, "a ⟪needle⟫ appeared"]]),
  });
  assert.ok(!("error" in page));
  assert.deepEqual(page.sessionIds, [metadataMatch.id, transcriptMatch.id]);
  assert.equal(page.snippets[transcriptMatch.id], "a ⟪needle⟫ appeared");
  assert.ok(page.facets.projects.includes("Other"));
  const pendingPage = archiveSessionPage({ sessions: [pending], query: {} });
  assert.ok(!("error" in pendingPage));
  assert.deepEqual(pendingPage.sessionIds, [pending.id]);
  const failedPage = archiveSessionPage({ sessions: [failed], query: {} });
  assert.ok(!("error" in failedPage));
  assert.deepEqual(failedPage.sessionIds, [failed.id]);
});

test("server metadata uses the canonical Codex App Server archive label", () => {
  const appServer = session(1, { agentName: "Codex", driver: "codex-app-server" });
  const page = archiveSessionPage({ sessions: [appServer], query: {} });
  assert.ok(!("error" in page));
  assert.equal(page.metadata[appServer.id]?.agent, "Codex App Server");
  assert.deepEqual(page.facets.agents, ["Codex App Server"]);
});

test("malformed and mismatched cursors fail closed", () => {
  assert.deepEqual(archiveSessionPage({ sessions: [], query: { cursor: "not-json" } }), {
    error: "cursor is invalid",
  });
  const malformed = Buffer.from(JSON.stringify({ version: 1, anchorCreatedAt: -1 })).toString("base64url");
  assert.deepEqual(archiveSessionPage({ sessions: [], query: { cursor: malformed } }), {
    error: "cursor is invalid",
  });
  const sessions = Array.from({ length: 51 }, (_, index) => session(index));
  const first = archiveSessionPage({ sessions, query: { project: "Wollipog" } });
  assert.ok(!("error" in first) && first.nextCursor);
  assert.deepEqual(
    archiveSessionPage({ sessions, query: { cursor: first.nextCursor!, project: "Other" } }),
    { error: "cursor does not match filters" },
  );
});

test("repeated query parameters fail closed before filter evaluation", () => {
  assert.deepEqual(parseArchiveSessionPageQuery({ q: ["one", "two"] }), {
    error: "q must be specified at most once",
  });
  assert.deepEqual(parseArchiveSessionPageQuery({ q: "one", archive: "archived" }), {
    q: "one",
    archive: "archived",
  });
  assert.deepEqual(parseArchiveSessionPageQuery({ sort: ["created_at", "archived_at"] }), {
    error: "sort must be specified at most once",
  });
});

test("version 2 binds sort and values, and a version 1 cursor is usable in created-date order", () => {
  const sessions = Array.from({ length: 60 }, (_, index) => session(index, {
    archivedAt: 1_500 + index, updatedAt: 2_000 + index,
  }));
  const first = archiveSessionPage({ sessions, query: { sort: "created_at" } });
  assert.ok(!("error" in first) && first.nextCursor);
  const cursor = decodeArchiveCursor(first.nextCursor);
  assert.ok(cursor);
  assert.equal(cursor.version, 2);
  assert.equal(cursor.sort, "created_at");
  assert.equal(cursor.anchorValue, sessions[0]!.createdAt);
  assert.equal(cursor.afterValue, sessions[49]!.createdAt);
  const { type: _type, scope: _scope, ...legacyFilters } = JSON.parse(cursor.filterKey);
  const legacy = Buffer.from(JSON.stringify({
    version: 1, filterKey: JSON.stringify(legacyFilters),
    anchorCreatedAt: cursor.anchorValue, anchorId: cursor.anchorId,
    afterCreatedAt: cursor.afterValue, afterId: cursor.afterId,
  })).toString("base64url");
  const second = archiveSessionPage({ sessions, query: { sort: "created_at", cursor: legacy } });
  assert.ok(!("error" in second));
  assert.deepEqual(second.sessionIds, sessions.slice(50).map((item) => item.id));
  assert.deepEqual(archiveSessionPage({ sessions, query: { cursor: legacy } }), { error: "cursor does not match sort" });
  assert.deepEqual(archiveSessionPage({ sessions, query: { sort: "created_at", type: "normal", cursor: legacy } }),
    { error: "cursor does not match filters" });
});

test("archive search extracts generated IDs from supported paste forms and leaves ordinary searches alone", () => {
  const id = "s_0123456789ab";
  for (const raw of [id, `  "${id}"  `, ` '${id}'\n`, "`" + id + "`",
    `agent/${id}`, `/home/me/.worktrees/${id}/src`, `.worktrees/${id}`, `/sessions/${id}`,
    `'https://example.test/sessions/${id}?view=history'`]) {
    assert.deepEqual(archiveSessionSearch(raw), { scope: "all", text: id, generatedId: id }, raw);
  }
  assert.deepEqual(archiveSessionSearch(`ID:  "${id}"`, "transcripts"), { scope: "id", text: id, generatedId: id });
  assert.deepEqual(archiveSessionSearch("id:s_0123"), { scope: "id", text: "s_0123", generatedId: undefined });
  assert.equal(archiveSessionSearch(`/sessions/${id}c`).generatedId, undefined);
  assert.equal(archiveSessionSearch(`mentioned ${id}`).generatedId, undefined);
  assert.equal(archiveSessionSearch(`agent/${id}`, "transcripts").text, `agent/${id}`);
});

test("scope binds cursors and the old Type-aware filter key belongs only to All scope", () => {
  const sessions = Array.from({ length: 60 }, (_, index) => session(index));
  const query = { q: "session", type: "normal" } as const;
  const first = archiveSessionPage({ sessions, query });
  assert.ok(!("error" in first) && first.nextCursor);
  const cursor = decodeArchiveCursor(first.nextCursor)!;
  const { scope: _scope, ...legacyFilters } = JSON.parse(cursor.filterKey);
  const legacy = Buffer.from(JSON.stringify({ ...cursor, filterKey: JSON.stringify(legacyFilters) })).toString("base64url");
  assert.ok(!("error" in archiveSessionPage({ sessions, query: { ...query, cursor: legacy, scope: "all" } })));
  for (const token of [first.nextCursor, legacy]) {
    for (const scope of ["metadata", "transcripts", "id"] as const) {
      assert.deepEqual(archiveSessionPage({ sessions, query: { ...query, cursor: token, scope } }),
        { error: "cursor does not match filters" });
    }
  }
  const fullId = "s_0123456789af";
  const oldIdCursor = Buffer.from(JSON.stringify({
    ...cursor, filterKey: JSON.stringify({ ...legacyFilters, q: fullId }),
  })).toString("base64url");
  assert.deepEqual(archiveSessionPage({ sessions, query: { ...query, q: fullId, cursor: oldIdCursor } }),
    { error: "cursor does not match filters" });
  assert.deepEqual(archiveSessionPage({ sessions, query: { scope: "invalid" as "all" } }), { error: "scope is invalid" });
  assert.deepEqual(parseArchiveSessionPageQuery({ scope: ["id", "all"] }), { error: "scope must be specified at most once" });
});

test("archive page filters on type and binds it to the cursor", () => {
  const sessions = [session(0, { type: "review" }), ...Array.from({ length: 52 }, (_, i) =>
    session(i + 1, { type: "orchestrator" }))];
  const query = { type: "orchestrator", q: "Orchestrator" } as const;
  const first = archiveSessionPage({ sessions, query });
  assert.ok(!("error" in first) && first.nextCursor);
  assert.equal(first.totalCount, 52);
  assert.deepEqual(first.facets.types, { orchestrator: 52, review: 1 });
  assert.equal(first.sessionIds.length, 50);
  const second = archiveSessionPage({ sessions, query: { ...query, cursor: first.nextCursor } });
  assert.ok(!("error" in second));
  assert.deepEqual(second.sessionIds, ["session-051", "session-052"]);
  assert.deepEqual(archiveSessionPage({ sessions, query: { ...query, type: "review", cursor: first.nextCursor } }),
    { error: "cursor does not match filters" });
  assert.deepEqual(parseArchiveSessionPageQuery({ type: ["review", "normal"] }), { error: "type must be specified at most once" });
});
