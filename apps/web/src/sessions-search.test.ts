import assert from "node:assert/strict";
import test from "node:test";
import type { SessionView } from "@wollipog/protocol";
import type { InboxSplit } from "./inbox.js";
import {
  normalizeSessionsQuery,
  SESSIONS_SEARCH_SCOPE,
  searchInboxSplits,
  sessionMatchesQuery,
  sessionsNoMatchesMessage,
} from "./sessions-search.js";

function session(id: string, overrides: Partial<SessionView> = {}): SessionView {
  return {
    id,
    title: "Managed Session",
    preview: null,
    agentId: "codex",
    agentName: "Codex",
    driver: "codex-app-server",
    status: "idle",
    pendingApproval: null,
    ...overrides,
  } as SessionView;
}

function split(key: string | null, sessions: SessionView[], count = sessions.length): InboxSplit {
  return {
    key,
    kind: key === null ? "all" : "project",
    name: key ?? "All",
    project: null,
    sessions,
    count,
    blockedCount: 99,
  };
}

test("a query is matched trimmed and lowercased", () => {
  assert.equal(normalizeSessionsQuery("  Terraform "), "terraform");
  assert.equal(normalizeSessionsQuery("   "), "");
});

test("search matches the title, latest message, agent and project", () => {
  assert.equal(sessionMatchesQuery(session("a", { title: "Plan Terraform" }), "terraform", "Docs"), true);
  assert.equal(sessionMatchesQuery(session("a", { preview: "ran terraform apply" }), "terraform", "Docs"), true);
  assert.equal(sessionMatchesQuery(session("a"), "app server", "Docs"), true, "the canonical transport label");
  assert.equal(sessionMatchesQuery(session("a"), "codex", "Docs"), true);
  assert.equal(sessionMatchesQuery(session("a"), "infra", "Infra Repo"), true);
  assert.equal(sessionMatchesQuery(session("a"), "terraform", "Docs"), false);
  assert.equal(sessionMatchesQuery(session("a"), "", "Docs"), true, "no query matches everything");
});

test("search matches a session ID as pasted, whole or from six characters (#4240)", () => {
  const target = session("s_7be20a94c3d1");
  for (const query of ["s_7be20a94c3d1", " `S_7BE20A94C3D1` ", '"7be20a94c3d1"', "s_7be20a", "7BE20A"]) {
    assert.equal(sessionMatchesQuery(target, normalizeSessionsQuery(query), "Docs"), true, query);
    assert.equal(sessionMatchesQuery(session("s_7be14d02fa98"), normalizeSessionsQuery(query), "Docs"), false, query);
  }
  assert.equal(sessionMatchesQuery(target, "7be20", "Docs"), false, "five characters are too few");
});

test("a hex-like word still matches titles, and an ID still matches the text that mentions it (#4240)", () => {
  assert.equal(sessionMatchesQuery(session("s_19d3c7a2f640", { title: "Repaint the facade" }), "facade", "Docs"), true);
  assert.equal(sessionMatchesQuery(session("a", { preview: "Started s_7be20a94c3d1." }), "s_7be20a94c3d1", "Docs"), true);
});

test("group counts follow an ID to the groups that hold its session (#4240)", () => {
  const target = session("s_7be20a94c3d1");
  const other = session("s_7be14d02fa98");
  const splits = [split(null, [other, target]), split("a", [target]), split("b", [other])];
  const searched = searchInboxSplits(splits, "`s_7be20a94c3d1`", () => "Project");
  assert.deepEqual(searched.map((group) => group.count), [1, 1, 0]);
});

test("the tooltip names session IDs (#4240)", () => {
  assert.equal(SESSIONS_SEARCH_SCOPE, "Searches titles, agents, projects, session IDs and the latest message.");
});

test("group counts follow the matches, badges included, and a group without any reads 0", () => {
  const blocked = session("blocked", { title: "terraform plan", status: "input_required" });
  const stalled = session("stalled", { title: "terraform apply" });
  const other = session("other", { title: "docs" });
  const splits = [split(null, [blocked, stalled, other], 40), split("infra", [blocked, stalled]), split("docs", [other])];
  const searched = searchInboxSplits(splits, "terraform", () => "Project");
  assert.deepEqual(searched.map((group) => [group.key, group.count, group.blockedCount]), [
    [null, 2, 1],
    ["infra", 2, 1],
    ["docs", 0, 0],
  ]);
  assert.deepEqual(searched[0]!.sessions.map((match) => match.id), ["blocked", "stalled"]);
});

test("clearing the query restores the groups and their totals unchanged", () => {
  const splits = [split(null, [session("a")], 40)];
  assert.equal(searchInboxSplits(splits, "", () => "Project"), splits);
});

test("the No Matches sentence names the query and the group, and All as every group", () => {
  assert.equal(
    sessionsNoMatchesMessage(" terraform ", { kind: "project", name: "Docs Site" }),
    "No sessions match “terraform” in Docs Site.",
  );
  assert.equal(sessionsNoMatchesMessage("terraform", { kind: "all", name: "All" }), "No sessions match “terraform” in any group.");
});
