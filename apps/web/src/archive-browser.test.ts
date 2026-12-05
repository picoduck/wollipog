import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionStatus, SessionView } from "@wollipog/protocol";
import { statusMeta } from "./status-meta.js";
import {
  canonicalLifecycleLabel,
  lifecycleSearchLabels,
  filterArchiveSessions,
  mergeArchiveSessionCatalog,
  SESSION_LIFECYCLE_STATES,
  sessionArchiveSearchDetail,
  stableArchiveOrder,
  type ArchiveBrowserFilters,
} from "./archive-browser.js";

function session(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: "session-1",
    runnerId: "runner-1",
    workspaceId: "workspace-1",
    workspaceName: "Chicago",
    projectId: "project-1",
    projectName: "Wollipog",
    projectLocationId: "location-1",
    agentId: "codex",
    agentName: "Codex",
    title: "Archive browser",
    status: "idle",
    column: "review",
    useWorktree: false,
    worktreePath: null,
    archived: true,
    createdAt: 1,
    updatedAt: 10,
    lastEventAt: null,
    messageCount: 0,
    preview: null,
    pendingApproval: null,
    driver: "codex-app-server",
    model: null,
    effort: null,
    permissionMode: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: false,
    costBudgetUsd: null,
    maxToolCalls: null,
    ...overrides,
  } as SessionView;
}

const defaults: ArchiveBrowserFilters = {
  query: "",
  scope: "all",
  project: null,
  location: null,
  agent: null,
  archive: "archived",
  lifecycle: "all",
  type: "all",
};

test("archive live filtering shares type labels, legacy role fallback and explicit role precedence", () => {
  const sessions = [
    session({ id: "0", permissionMode: "orchestrator" }),
    session({ id: "1", role: "normal", permissionMode: "orchestrator" }),
    session({ id: "2", kind: "review", title: "Generated report" }),
    session({ id: "3", role: "assistant", permissionMode: "orchestrator" }),
  ];
  for (const [type, query, id] of [
    ["orchestrator", "Orchestrator", "0"],
    ["normal", "Normal", "1"],
    ["review", "Review", "2"],
    ["assistant", "Assistant", "3"],
  ] as const) {
    assert.deepEqual(filterArchiveSessions({ sessions, filters: { ...defaults, type } }).map((item) => item.id), [id]);
    assert.deepEqual(filterArchiveSessions({ sessions, filters: { ...defaults, query } }).map((item) => item.id), [id]);
  }
});

test("archive search surfaces archive and every canonical lifecycle label independently", () => {
  const expected: Record<SessionStatus, string> = {
    queued: "Queued",
    starting: "Starting",
    running: "Running",
    input_required: "Awaiting Input",
    idle: "Awaiting Prompt",
    completed: "Completed",
    failed: "Failed",
    stopped: "Stopped",
  };
  assert.deepEqual(
    Object.fromEntries(SESSION_LIFECYCLE_STATES.map((status) => [status, canonicalLifecycleLabel(status)])),
    expected,
  );
  assert.equal(canonicalLifecycleLabel("toString" as SessionStatus), "Status Unavailable");
  assert.deepEqual(
    Object.fromEntries(Object.keys(expected).map((status) => [status, statusMeta("session", status as SessionStatus).label])),
    expected,
    "archive and primary lifecycle labels come from the one vocabulary",
  );
  for (const [status, label] of Object.entries(expected) as [SessionStatus, string][]) {
    assert.equal(sessionArchiveSearchDetail(session({ status })), `Archived · ${label} · Wollipog · Codex App Server`);
  }
  assert.equal(
    sessionArchiveSearchDetail(session({ archived: false, status: "queued" })),
    "Queued · Wollipog · Codex App Server",
  );
  assert.equal(
    sessionArchiveSearchDetail(session({
      archived: false,
      status: "queued",
      capacityWait: {
        kind: "agent_quota",
        description: "codex is using 4 of 4 provider slots",
        usedUnits: 4,
        limitUnits: 4,
        requiredUnits: 1,
      },
    })),
    "Queued · codex is using 4 of 4 provider slots · Wollipog · Codex App Server",
  );
  // A transcript hit on a pruned session matched only its kept prompts or final response (#2777).
  assert.equal(
    sessionArchiveSearchDetail(session({ status: "completed", historyPruned: { prunedAt: 1, eventCount: 9, retentionDays: 90 } })),
    "Archived · History Pruned · Completed · Wollipog · Codex App Server",
  );
});

test("archive search accepts the server lifecycle labels used for live reconciliation", () => {
  assert.deepEqual(lifecycleSearchLabels("idle"), ["Awaiting Prompt", "Idle"]);
  assert.deepEqual(lifecycleSearchLabels("input_required"), ["Awaiting Input", "Input Required"]);
  assert.deepEqual(filterArchiveSessions({
    sessions: [session({ status: "idle" })],
    filters: { ...defaults, query: "idle" },
  }).map((item) => item.id), ["session-1"]);
  assert.deepEqual(filterArchiveSessions({
    sessions: [session({ status: "input_required" })],
    filters: { ...defaults, query: "input required" },
  }).map((item) => item.id), ["session-1"]);
  assert.deepEqual(filterArchiveSessions({
    sessions: [session({ status: "constructor" as SessionStatus })],
    filters: { ...defaults, query: "native code" },
  }).map((item) => item.id), [], "prototype properties never enter the local search corpus");
});

test("literal all facets remain distinct from the nullable no-filter state", () => {
  const namedAll = session({
    id: "named-all",
    projectName: "all",
    workspaceName: "all",
    projectLocationId: null,
    agentName: "all",
    driver: "acp",
  });
  const other = session({ id: "other", projectName: "Wollipog", workspaceName: "Chicago" });
  assert.deepEqual(filterArchiveSessions({
    sessions: [namedAll, other],
    filters: { ...defaults, project: "all", location: "all", agent: "all" },
  }).map((item) => item.id), ["named-all"]);
});

test("archive filters combine Project, Location, agent, archive, lifecycle, and metadata search", () => {
  const locations = new Map([["location-1", "Local Checkout"], ["location-2", "Remote Checkout"]]);
  const sessions = [
    session({ id: "match", title: "Release notes", status: "input_required" }),
    session({ id: "wrong-location", projectLocationId: "location-2", status: "input_required" }),
    session({ id: "not-archived", archived: false, status: "input_required" }),
    session({ id: "wrong-state", status: "running" }),
  ];
  const result = filterArchiveSessions({
    sessions,
    locationNames: locations,
    filters: {
      ...defaults,
      query: "release",
      project: "Wollipog",
      location: "Local Checkout",
      agent: "Codex App Server",
      lifecycle: "input_required",
    },
  });
  assert.deepEqual(result.map((item) => item.id), ["match"]);
});

test("the default Archived filter includes Stop Pending recovery but excludes ordinary active rows", () => {
  const archived = session({ id: "archived", updatedAt: 3 });
  const pending = session({
    id: "pending",
    archived: false,
    status: "stopped",
    archiveStatus: "stop_pending",
    updatedAt: 2,
  });
  const failed = session({
    id: "failed-stop",
    archived: false,
    status: "stopped",
    archiveStatus: "stop_failed",
    updatedAt: 2.5,
  });
  const active = session({ id: "active", archived: false, status: "running", updatedAt: 1 });
  assert.deepEqual(filterArchiveSessions({
    sessions: [archived, pending, failed, active],
    filters: defaults,
  }).map((item) => item.id), ["archived", "failed-stop", "pending"]);
  assert.deepEqual(filterArchiveSessions({
    sessions: [archived, pending, failed, active],
    filters: { ...defaults, archive: "unarchived" },
  }).map((item) => item.id), ["active"]);
});

test("transcript matches extend metadata search without bypassing the other filters", () => {
  const archived = session({ id: "archived", title: "Unrelated" });
  const visible = session({ id: "visible", archived: false, title: "Unrelated" });
  assert.deepEqual(filterArchiveSessions({
    sessions: [archived, visible],
    filters: { ...defaults, query: "needle" },
    transcriptSessionIds: new Set(["archived", "visible"]),
  }).map((item) => item.id), ["archived"]);
});

test("large archives have deterministic ordering", () => {
  const sessions = Array.from({ length: 125 }, (_, index) => session({
    id: `session-${String(index).padStart(3, "0")}`,
    updatedAt: index < 2 ? 999 : index,
  }));
  const filtered = filterArchiveSessions({ sessions, filters: defaults });
  assert.deepEqual(filtered.slice(0, 2).map((item) => item.id), ["session-000", "session-001"],
    "stable id ordering breaks equal-time ties");
});

test("archive order uses the active timestamp and breaks ties like SQLite BINARY", () => {
  const sessions = [
    session({ id: "A", archivedAt: 20, updatedAt: 40, createdAt: 15 }),
    session({ id: "B", archivedAt: 30, updatedAt: 30, createdAt: 10 }),
    session({ id: "a", updatedAt: 20, createdAt: 18 }),
    session({ id: "𐀀", archivedAt: 20, updatedAt: 20, createdAt: 8 }),
    session({ id: "\uE000", archivedAt: 20, updatedAt: 20, createdAt: 8 }),
  ];
  const ids = (sort?: "archived_at" | "updated_at" | "created_at") => [...sessions]
    .sort((left, right) => stableArchiveOrder(left, right, sort)).map((item) => item.id);
  assert.deepEqual(ids(), ["B", "A", "a", "\uE000", "𐀀"]);
  assert.deepEqual(ids("updated_at"), ["A", "B", "a", "\uE000", "𐀀"]);
  assert.deepEqual(ids("created_at"), ["a", "A", "B", "\uE000", "𐀀"]);
});

test("multi-client upserts replace catalog rows without duplicating them", () => {
  const initial = session({ id: "shared", status: "running", updatedAt: 1 });
  const remoteUpdate = session({ id: "shared", status: "stopped", updatedAt: 2 });
  const added = session({ id: "new", status: "queued", updatedAt: 3 });
  const merged = mergeArchiveSessionCatalog(new Map([[initial.id, initial]]), [remoteUpdate, added]);
  assert.equal(merged.size, 2);
  assert.equal(merged.get("shared")?.status, "stopped");
  assert.equal(merged.get("new")?.status, "queued");
});

test("a mutation's bare response keeps the row's last command permissions; a fresh verdict replaces them", () => {
  const readOnly = { allowed: false as const, reason: "Your Viewer role is read-only." };
  const fromPage = session({ id: "row", commandPermissions: {
    stop: readOnly, restart: readOnly, stopBackgroundJob: readOnly, unarchive: readOnly, delete: readOnly,
  } });
  const bare = session({ id: "row", status: "stopped", updatedAt: 11 });
  const kept = mergeArchiveSessionCatalog(new Map([[fromPage.id, fromPage]]), [bare]).get("row");
  assert.equal(kept?.status, "stopped");
  assert.deepEqual(kept?.commandPermissions, fromPage.commandPermissions,
    "a response without permissions must not re-offer commands the server refuses");

  const allowed = { allowed: true as const };
  const fresh = session({ id: "row", updatedAt: 12, commandPermissions: {
    stop: allowed, restart: allowed, stopBackgroundJob: allowed, unarchive: allowed, delete: allowed,
  } });
  assert.deepEqual(mergeArchiveSessionCatalog(new Map([["row", kept!]]), [fresh]).get("row")?.commandPermissions,
    fresh.commandPermissions);
  assert.equal(mergeArchiveSessionCatalog(new Map(), [bare]).get("row")?.commandPermissions, undefined,
    "a row that never had a verdict stays without one");
});
