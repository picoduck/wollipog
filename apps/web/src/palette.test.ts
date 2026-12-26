import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionReminderView, SessionView } from "@wollipog/protocol";
import {
  capturePaletteHome,
  extendPaletteHome,
  matchSessions,
  paletteSections,
  paletteSessionStatus,
  snippetFromWordBoundary,
  transcriptQueryTooShort,
  type PaletteEntry,
} from "./palette.js";
import { sessionRowStatus } from "./session-row-status.js";
import { sessionsNeedingYou, sortSessionsForReminders } from "./session-reminders.js";
import {
  answered,
  archivedWaitingSession,
  ATTENTION_IDS,
  ATTENTION_OFFLINE_RUNNER,
  attentionFixture,
  attentionReminders,
  urgentArrival,
} from "./e2e/palette-attention-fixture.js";

function s(over: Partial<SessionView>): SessionView {
  return {
    id: "s1",
    runnerId: "r1",
    workspaceId: "w",
    workspaceName: "repo",
    agentId: "a",
    agentName: "Claude Code",
    title: "Fix the login bug",
    status: "idle",
    column: "review",
    useWorktree: false,
    worktreePath: null,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastEventAt: null,
    messageCount: 0,
    preview: null,
    pendingApproval: null,
    driver: "claude-code",
    model: null,
    effort: null,
    permissionMode: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: false,
    costBudgetUsd: null,
    maxToolCalls: null,
    ...over,
  } as SessionView;
}

test("matchSessions: all terms must match; title hits outrank workspace hits; recency breaks ties", () => {
  const sessions = [
    s({ id: "a", title: "Fix the login bug", updatedAt: 1 }),
    s({ id: "b", title: "Refactor auth", workspaceName: "login-service", updatedAt: 2 }),
    s({ id: "c", title: "Unrelated", workspaceName: "other", updatedAt: 3 }),
  ];
  const hits = matchSessions(sessions, "login", 10);
  assert.deepEqual(
    hits.map((h) => (h.view as { id: string }).id),
    ["a", "b"],
    "title match first, workspace match second, non-match dropped",
  );
  assert.equal(matchSessions(sessions, "login bug", 10).length, 1, "every term must match");
});

const ids = (hits: ReturnType<typeof matchSessions>) => hits.map((hit) => (hit.view as { id: string }).id);

test("matchSessions: a session ID, whole or in part and as pasted, ranks its session first (#4240)", () => {
  const target = s({ id: "s_7be20a94c3d1", title: "Fix the retry timeout for region west", updatedAt: 1 });
  const mention = s({ id: "s_4c1d90be72a5", title: "Stop s_7be20a94c3d1 and 7be20a", updatedAt: 9 });
  const sibling = s({ id: "s_7be14d02fa98", title: "Fix the retry timeout for region east", updatedAt: 8 });
  const sessions = [mention, sibling, target];
  for (const query of ["s_7be20a94c3d1", "S_7BE20A94C3D1", "7be20a94c3d1", "s_7be20a", "7BE20A"]) {
    assert.deepEqual(ids(matchSessions(sessions, query, 10)), [target.id, mention.id], query);
  }
  assert.deepEqual(ids(matchSessions(sessions, " `s_7be20a94c3d1` ", 10)), [target.id]);
  assert.deepEqual(ids(matchSessions(sessions, "s_7be20a94c3d1", 1)), [target.id], "ranked before the limit applies");
});

test("matchSessions: a hex-like title word matches as before, and only a complete ID offers Open Session (#4240)", () => {
  const facade = s({ id: "s_19d3c7a2f640", title: "Repaint the facade" });
  assert.deepEqual(ids(matchSessions([s({ id: "s_7be20a94c3d1" }), facade], "facade", 10)), [facade.id]);
  assert.equal(matchSessions([facade], "facade", 10)[0]!.cue, undefined);
  assert.equal(matchSessions([facade], "s_19d3c7", 10)[0]!.cue, undefined);
  assert.equal(matchSessions([facade], "`19D3C7A2F640`", 10)[0]!.cue, "Open Session");
});

test("matchSessions: empty query lists recent live and archived sessions", () => {
  const sessions = [
    s({ id: "a", updatedAt: 1 }),
    s({ id: "b", updatedAt: 5 }),
    s({ id: "z", archived: true, updatedAt: 99 }),
  ];
  const hits = matchSessions(sessions, "", 10);
  assert.deepEqual(
    hits.map((h) => (h.view as { id: string }).id),
    ["z", "b", "a"],
  );
  assert.match(hits[0]?.detail ?? "", /Archived/);
  assert.match(hits[0]?.detail ?? "", /Awaiting Prompt/, "archive and lifecycle remain independent metadata");
});


const destinations: PaletteEntry[] = [
  { kind: "destination", key: "go-to:inbox", label: "Sessions", icon: "inbox", view: { name: "inbox" }, keys: "1" },
  { kind: "destination", key: "go-to:projects", label: "Projects", icon: "projects", view: { name: "projects" }, keys: "3" },
  { kind: "destination", key: "go-to:settings:Appearance", label: "Appearance", detail: "Settings", icon: "settings",
    view: { name: "settings", section: "appearance" } },
];
const actions: PaletteEntry[] = [
  { kind: "action", key: "action:toggle-sessions-view", action: "toggle-sessions-view", label: "Switch to Board View", icon: "board" },
  { kind: "action", key: "action:toggle-rail-labels", action: "toggle-rail-labels", label: "Show Navigation Labels", icon: "labels-on" },
];
const byId = (...sessions: SessionView[]) => new Map(sessions.map((session) => [session.id, session]));
const home = (sessions: ReadonlyMap<string, SessionView>, recent: readonly string[] = [], { reminders = new Map(), pins = new Set(), trailing = false }:
  { reminders?: ReadonlyMap<string, SessionReminderView>; pins?: ReadonlySet<string>; trailing?: boolean } = {}) =>
  capturePaletteHome({ sessions, recent, attention: { reminders, pins }, trailing });
const shape = (sections: ReturnType<typeof paletteSections>) =>
  sections.map((section) => [section.label, section.entries.map((entry) => entry.label)]);

test("paletteSections: an empty query is Recent, Go To and Actions, in that order", () => {
  const sessions = byId(s({ id: "a", title: "Alpha", updatedAt: 9 }), s({ id: "b", title: "Beta", updatedAt: 1 }));
  const sections = paletteSections({ query: "  ", sessions, home: home(sessions, ["b", "gone", "a"]), hits: [], destinations, actions });
  assert.deepEqual(shape(sections), [
    ["Recent", ["Beta", "Alpha"]],
    ["Go To", ["Sessions", "Projects", "Appearance"]],
    ["Actions", ["Switch to Board View", "Show Navigation Labels"]],
  ], "Recent keeps the opened order, not recency of update, and skips a session it cannot name");
  assert.equal(sections[1]!.entries[2]!.detail, "Settings", "a Settings section reads as the section over Settings");
  assert.equal(sections[1]!.entries[0]!.keys, "1", "a destination keeps its digit");
});

test("paletteSections: nothing opened yet leaves Recent out rather than showing it empty", () => {
  const sections = paletteSections({ query: "", sessions: byId(s({ id: "a" })), home: home(byId(s({ id: "a" }))), hits: [], destinations, actions });
  assert.deepEqual(sections.map((section) => section.id), ["go-to", "actions"]);
});

test("paletteSections: a query lists Sessions, In Transcripts, Go To and Actions that match", () => {
  const sessions = byId(
    s({ id: "a", title: "Board migration", updatedAt: 2 }),
    s({ id: "b", title: "Other work", updatedAt: 1 }),
  );
  const sections = paletteSections({
    query: "board",
    sessions,
    home: null,
    hits: [{ sessionId: "b", title: "Other work", snippet: "moved the ⟪board⟫ columns" }],
    destinations,
    actions,
  });
  assert.deepEqual(shape(sections), [
    ["Sessions", ["Board migration"]],
    ["In Transcripts", ["Other work"]],
    ["Actions", ["Switch to Board View"]],
  ]);
  assert.equal(sections[1]!.entries[0]!.kind, "transcript");
  assert.equal(paletteSections({ query: "settings", sessions, home: home(sessions, []), hits: [], destinations, actions })[0]!.entries[0]!.label,
    "Appearance", "Go To matches a row's second line too, so \"settings\" finds every section");
});

test("paletteSections: a session matched by title and by transcript appears once, snippet third", () => {
  const sessions = byId(s({ id: "a", title: "Fix the login bug" }));
  const sections = paletteSections({
    query: "login",
    sessions,
    home: null,
    hits: [
      { sessionId: "a", title: "Fix the login bug", snippet: "the ⟪login⟫ form" },
      { sessionId: "a", title: "Fix the login bug", snippet: "a weaker ⟪login⟫ hit" },
    ],
    destinations,
    actions,
  });
  assert.deepEqual(shape(sections), [["Sessions", ["Fix the login bug"]]]);
  const row = sections[0]!.entries[0]!;
  assert.equal(row.snippet, "the ⟪login⟫ form", "the server's best hit for the session is its third line");
  assert.match(row.detail ?? "", /Awaiting Prompt/, "the second line is still the session's facts");
});

test("paletteSections: a session row's dot says what the session needs before its lifecycle", () => {
  const running = paletteSections({ query: "a", sessions: byId(s({ id: "a", title: "a", status: "running" })), home: null, hits: [], destinations: [], actions: [] });
  const entry = running[0]!.entries[0]!;
  assert.equal(entry.kind === "session" && entry.status.tone, "info");
  assert.equal(entry.kind === "session" && entry.status.pulse, true);
  const waiting = s({ id: "w", title: "w", status: "running",
    pendingApproval: { requestId: "r", kind: "permission", toolName: "Bash", input: {}, createdAt: 1 } as never });
  const approval = paletteSections({ query: "w", sessions: byId(waiting), home: null, hits: [], destinations: [], actions: [] })[0]!.entries[0]!;
  assert.equal(approval.kind === "session" && approval.status.tone, "warning");
});

test("paletteSections: a pending approval reads Approval Required on every row naming the session, as its dot does", () => {
  const waiting = s({ id: "w", title: "Deploy the fix", status: "input_required",
    pendingApproval: { requestId: "r", kind: "permission", toolName: "Bash", input: {}, createdAt: 1 } as never });
  const sessions = byId(waiting);
  const recent = paletteSections({ query: "", sessions, home: home(sessions, ["w"]), hits: [], destinations: [], actions: [] })[0]!.entries[0]!;
  const matched = paletteSections({ query: "deploy", sessions, home: home(sessions, []), hits: [], destinations: [], actions: [] })[0]!.entries[0]!;
  const hit = paletteSections({
    query: "rollout",
    sessions,
    home: null,
    hits: [{ sessionId: "w", title: "Deploy the fix", snippet: "the ⟪rollout⟫ step" }],
    destinations: [],
    actions: [],
  })[0]!.entries[0]!;
  for (const entry of [recent, matched, hit]) {
    assert.equal(entry.detail, "Approval Required · repo · Claude Code", `${entry.key} names the attention, not the lifecycle`);
  }
  assert.equal(recent.kind === "session" && recent.status.label, "Approval Required", "the dot names the same status");
  const answered = paletteSections({ query: "deploy", sessions: byId({ ...waiting, pendingApproval: null }), home: null, hits: [],
    destinations: [], actions: [] })[0]!.entries[0]!;
  assert.equal(answered.detail, "Awaiting Input · repo · Claude Code", "with nothing pending the lifecycle is the status");
});

test("paletteSessionStatus: several pending approvals read as the Sessions list's badge does, not Needs Your Input", () => {
  const approval = (requestId: string) => ({ requestId, kind: "permission", toolName: "Bash", input: {}, createdAt: 1 });
  const waiting = s({ id: "w", title: "Migrate billing", status: "input_required",
    pendingApproval: { ...approval("r1"), additionalRequests: [approval("r2"), approval("r3")] } as never });
  const status = paletteSessionStatus(waiting);
  assert.equal(status.label, "Approval Required");
  assert.equal(status.label, sessionRowStatus(waiting).badge?.meta.label, "the same words as the Sessions list's row");
  assert.equal(status.tone, "warning");
  const entry = paletteSections({ query: "", sessions: byId(waiting), home: home(byId(waiting), ["w"]), hits: [], destinations: [], actions: [] })[0]!.entries[0]!;
  assert.equal(entry.detail, "Approval Required · repo · Claude Code");
});

test("paletteSections: Recent rows carry the session's last-activity time; other rows do not", () => {
  const sessions = byId(
    s({ id: "a", title: "Alpha", updatedAt: 5, lastEventAt: 40 }),
    s({ id: "b", title: "Beta", updatedAt: 7, lastEventAt: null }),
    s({ id: "c", title: "Gamma", updatedAt: 5, lastEventAt: 40, attention: { meaningfulAt: 30 } as never }),
  );
  const recent = paletteSections({ query: "", sessions, home: home(sessions, ["a", "b", "c"]), hits: [], destinations, actions });
  assert.deepEqual(recent[0]!.entries.map((entry) => entry.at), [40, 7, 30],
    "the latest event, else the last update, and the attention's meaningful time first, as the Sessions list reads it");
  assert.ok(recent.slice(1).every((section) => section.entries.every((entry) => entry.at === undefined)));
  const matched = paletteSections({ query: "alpha", sessions, home: home(sessions, ["a"]), hits: [], destinations, actions });
  assert.equal(matched[0]!.entries[0]!.at, undefined, "a title match has no time");
});

test("transcriptQueryTooShort: one or two characters get the hint; none and three do not", () => {
  assert.equal(transcriptQueryTooShort(""), false);
  assert.equal(transcriptQueryTooShort("   "), false);
  assert.equal(transcriptQueryTooShort("a"), true);
  assert.equal(transcriptQueryTooShort(" ab "), true);
  assert.equal(transcriptQueryTooShort("abc"), false);
});

test("snippetFromWordBoundary: a snippet cut mid-text starts at a whole word", () => {
  assert.equal(snippetFromWordBoundary("…t work because the ⟪login⟫ failed"), "…work because the ⟪login⟫ failed",
    "the fragment after the ellipsis is dropped");
  assert.equal(snippetFromWordBoundary("…name, and then ⟪login⟫"), "…and then ⟪login⟫",
    "punctuation left in front of the next word goes too");
  assert.equal(snippetFromWordBoundary("…⟪login⟫ failed"), "…⟪login⟫ failed", "a first word holding the match stays");
  assert.equal(snippetFromWordBoundary("…mid⟪login⟫ failed"), "…mid⟪login⟫ failed");
  assert.equal(snippetFromWordBoundary("The ⟪login⟫ failed"), "The ⟪login⟫ failed", "the start of a text is kept whole");
  assert.equal(snippetFromWordBoundary("…lonely"), "…lonely", "a snippet of one word keeps it");
});

/** The fixture as the palette reads it: every session by ID, with one machine offline. */
const busy = () => byId(...attentionFixture(), archivedWaitingSession());
const reminders = new Map(attentionReminders().map((reminder) => [reminder.sessionId, reminder]));
const context = { reminders, runnerOnline: (runnerId: string) => runnerId !== ATTENTION_OFFLINE_RUNNER };
const busyHome = (sessions: ReadonlyMap<string, SessionView>, recent: readonly string[] = [], trailing = false) =>
  home(sessions, recent, { reminders, trailing });
const show = (sessions: ReadonlyMap<string, SessionView>, captured: ReturnType<typeof capturePaletteHome>) =>
  paletteSections({ query: "", sessions, home: captured, hits: [], destinations, actions, context });
const rowIds = (sections: ReturnType<typeof paletteSections>) => sections.map((section) =>
  [section.label, section.entries.map((entry) => entry.kind === "session" ? (entry.view as { id: string }).id : entry.label)]);
const RECENT = [ATTENTION_IDS.quiet, ATTENTION_IDS.east, ATTENTION_IDS.archived, ATTENTION_IDS.coldStart, ATTENTION_IDS.north];

test("paletteSections: an empty query leads with Needs Your Input, Ready for Review and Recent, each session once (#5362)", () => {
  const sessions = busy();
  const sections = show(sessions, busyHome(sessions, RECENT));
  assert.deepEqual(rowIds(sections), [
    ["Needs Your Input", [ATTENTION_IDS.east, ATTENTION_IDS.west, ATTENTION_IDS.manifests, ATTENTION_IDS.offline, "6 More in Sessions"]],
    ["Ready for Review", [ATTENTION_IDS.carrierGuide, ATTENTION_IDS.coldStart, ATTENTION_IDS.header, "2 More in Sessions"]],
    // Waiting past the rows shown above, so Recent still lists it; an archived one keeps its place.
    ["Recent", [ATTENTION_IDS.quiet, ATTENTION_IDS.archived, ATTENTION_IDS.north]],
    ["Go To", ["Sessions", "Projects", "Appearance"]],
    ["Actions", ["Switch to Board View", "Show Navigation Labels"]],
  ]);
  const listed = rowIds(sections).flatMap(([, entries]) => entries as string[]).filter((entry) => entry.startsWith("s_"));
  assert.equal(new Set(listed).size, listed.length);
});

test("paletteSections: a waiting session's row names its project and what it waits for (#5362)", () => {
  const sessions = busy();
  const row = (id: string) => show(sessions, busyHome(sessions, [ATTENTION_IDS.archived])).flatMap((section) => section.entries)
    .find((entry) => entry.kind === "session" && (entry.view as { id: string }).id === id)!;
  const project = "Harborline Freight Dispatch and Regional Route Planning Platform";
  assert.equal(row(ATTENTION_IDS.manifests).detail, `Answer Required · ${project} · Claude Code`);
  assert.equal(row(ATTENTION_IDS.carrierGuide).detail, "Ready for Review · Lantern Docs · Claude Code");
  assert.match(row(ATTENTION_IDS.archived).detail!, /^Archived · /);
  // A campaign root says how many of its children ask, although it is itself Running.
  const campaign = byId(...attentionFixture().filter((session) => session.id === ATTENTION_IDS.campaign));
  const root = show(campaign, busyHome(campaign))[0]!;
  assert.equal(root.label, "Needs Your Input");
  assert.match(root.entries[0]!.detail!, /^2 Child Requests · /);
  // A result on a machine that is offline says so.
  const offline = byId(...attentionFixture().filter((session) => session.id === ATTENTION_IDS.coldStart)
    .map((session) => ({ ...session, runnerId: ATTENTION_OFFLINE_RUNNER })));
  assert.match(show(offline, busyHome(offline))[0]!.entries[0]!.detail!, /^Disconnected · Harborline/, "once");
  // So does a question, which cannot be answered there: beside what it waits for, not instead of it.
  assert.equal(row(ATTENTION_IDS.offline).detail, `Answer Required · Disconnected · ${project} · Claude Code`);
  const online = paletteSections({ query: "", sessions, home: busyHome(sessions), hits: [], destinations, actions, context: { reminders, runnerOnline: () => true } });
  assert.equal(online[0]!.entries[3]!.detail, `Answer Required · ${project} · Claude Code`, "until the machine is back");
});

test("capturePaletteHome: eligibility and order are the Sessions list's own (#5362)", () => {
  const live = attentionFixture();
  const sessions = byId(...live);
  const all = sessionsNeedingYou(live, reminders);
  const shown = [...all.needsInput, ...all.readyForReview].map((session) => session.id);
  // Nothing here nests except the Orchestrator's own child, so the list's order is the flat one.
  const list = sortSessionsForReminders(live.filter((session) => session.id !== ATTENTION_IDS.snoozed), reminders, "ordinary").map((session) => session.id);
  assert.deepEqual(shown, list.filter((id) => shown.includes(id)));
  assert.equal(shown.length, 15);
  for (const id of ["orchestratorOwned", "snoozed", "archived", "running", "quiet"] as const) {
    assert.equal(shown.includes(ATTENTION_IDS[id]), false, id);
  }
  assert.ok(shown.includes(ATTENTION_IDS.olderPeer), "a request from a control plane without attention facts still counts");

  const captured = home(sessions, [], { reminders });
  assert.deepEqual(captured.sections.map((section) => [section.sessionIds, section.more]), [[shown.slice(0, 4), 6], [shown.slice(10, 13), 2]]);
  const pinned = home(sessions, [], { reminders, pins: new Set([ATTENTION_IDS.north]) });
  assert.equal(pinned.sections[0]!.sessionIds[0], ATTENTION_IDS.north, "a pinned session leads its group, as in the list");
});

test("capturePaletteHome: urgency orders sessions of different families, not whole families (#5362)", () => {
  const waiting = (id: string, rank: number, parentSessionId?: string) => s({ id, title: id, status: "input_required", parentSessionId,
    attention: { version: 1, humanActions: [{ requestId: id, rank, requestedAt: 10 }], meaningfulAt: 10, result: null, acknowledgedRevision: null } });
  const sessions = byId(waiting("parent", 4), waiting("child", 0, "parent"), waiting("other", 2));
  assert.deepEqual(home(sessions).sections[0]!.sessionIds, ["child", "other", "parent"]);
});

test("capturePaletteHome: a campaign's Orchestrator-owned requests and results are never the person's (#5362)", () => {
  const owned = attentionFixture().filter((session) => session.id === ATTENTION_IDS.orchestratorOwned);
  const result = s({ id: "result", parentSessionId: "root", attention: { version: 1, humanActions: [], meaningfulAt: 1,
    result: { revision: "r", at: 1, owner: "orchestrator" }, acknowledgedRevision: null } });
  const acknowledged = s({ id: "seen", attention: { version: 1, humanActions: [], meaningfulAt: 1,
    result: { revision: "r", at: 1, owner: "human" }, acknowledgedRevision: "r" } });
  const root = s({ id: "root", status: "running", campaignRequests: { human: 0, orchestrator: 3 } });
  assert.deepEqual(home(byId(...owned, result, acknowledged, root)).sections, []);
});

test("capturePaletteHome: a returned reminder joins Ready for Review and says so (#5362)", () => {
  const sessions = byId(s({ id: "back", title: "Returned" }));
  const fired = new Map([["back", { ...attentionReminders()[0]!, sessionId: "back", state: "fired" as const, firedAt: 5, wakeReason: "scheduled" as const }]]);
  const sections = paletteSections({ query: "", sessions, home: home(sessions, [], { reminders: fired }), hits: [], destinations: [], actions: [],
    context: { reminders: fired } });
  assert.deepEqual(shape(sections), [["Ready for Review", ["Returned"]]]);
  assert.match(sections[0]!.entries[0]!.detail!, /^Returned from Snooze · /);
});

test("capturePaletteHome: without attention facts or requests, the palette is what it was (#5362)", () => {
  const sessions = byId(s({ id: "a", title: "Alpha" }), s({ id: "b", title: "Beta", status: "running" }));
  assert.deepEqual(shape(show(sessions, busyHome(sessions, ["b", "a"]))).map(([label]) => label), ["Recent", "Go To", "Actions"]);
});

test("paletteSections: the first six session rows are numbered, past the rows that are not sessions (#5362)", () => {
  const numbered = (recent: string[], over: SessionView[] = [...attentionFixture()]) => show(byId(...over), busyHome(byId(...over), recent))
    .flatMap((section) => section.entries).filter((entry) => entry.number !== undefined)
    .map((entry) => [entry.number, (entry as { view: { id: string } }).view.id]);
  assert.deepEqual(numbered(RECENT), [
    [1, ATTENTION_IDS.east], [2, ATTENTION_IDS.west], [3, ATTENTION_IDS.manifests], [4, ATTENTION_IDS.offline],
    [5, ATTENTION_IDS.carrierGuide], [6, ATTENTION_IDS.coldStart],
  ]);
  const quiet = attentionFixture().filter((session) => [ATTENTION_IDS.quiet, ATTENTION_IDS.running].includes(session.id as never));
  assert.deepEqual(numbered([ATTENTION_IDS.running, ATTENTION_IDS.quiet], quiet), [[1, ATTENTION_IDS.running], [2, ATTENTION_IDS.quiet]]);
  const searched = paletteSections({ query: "region", sessions: busy(), home: null, hits: [], destinations, actions, context });
  assert.ok(searched.flatMap((section) => section.entries).every((entry) => entry.number === undefined), "a query's rows move, so none is numbered");
});

test("paletteSections: live updates refresh a row's status and never its place, its number or its session (#5362)", () => {
  const before = busy();
  const captured = busyHome(before, RECENT);
  const place = (sections: ReturnType<typeof paletteSections>) => sections.flatMap((section) => section.entries).map((entry) => [entry.key, entry.number]);
  const first = show(before, captured);
  const after = new Map(before);
  after.set(ATTENTION_IDS.east, answered(before.get(ATTENTION_IDS.east)!));
  after.set(ATTENTION_IDS.west, { ...before.get(ATTENTION_IDS.west)!, archived: true });
  after.delete(ATTENTION_IDS.manifests);
  after.set(urgentArrival().id, urgentArrival());
  const second = show(after, captured);
  assert.deepEqual(place(second), place(first));
  const [east, west, manifests] = second[0]!.entries;
  assert.match(east!.detail!, /^Running · /, "answered elsewhere");
  assert.match(west!.detail!, /^Archived · /);
  assert.deepEqual([manifests!.label, manifests!.detail, manifests!.disabled],
    ["Session Unavailable", "It may have been deleted, or you may not have access.", true], "its title leaves with it");
  assert.equal(east!.disabled ?? west!.disabled, undefined);
});

test("extendPaletteHome: an archived recent session the catalog names late is listed after everything on screen (#5362)", () => {
  const live = byId(...attentionFixture().slice(0, 3));
  const captured = busyHome(live, [ATTENTION_IDS.archived, ATTENTION_IDS.quiet]);
  assert.equal(extendPaletteHome(captured, live, null), captured, "nothing new keeps the same rows");
  const known = new Map(live).set(ATTENTION_IDS.archived, archivedWaitingSession());
  const extended = extendPaletteHome(captured, known, null);
  assert.deepEqual(rowIds(show(known, extended)).map(([label, entries]) => [label, (entries as string[])[0]]), [
    ["Recent", ATTENTION_IDS.quiet], ["Go To", "Sessions"], ["Actions", "Switch to Board View"], ["Archived", ATTENTION_IDS.archived],
  ]);
  assert.equal(show(known, extended).at(-1)!.entries[0]!.number, 2, "it takes the next free number");
  assert.equal(extendPaletteHome(extended, known, null), extended);
});

test("extendPaletteHome: an archived recent session may come before the groups, and no later one moves them (#5362)", () => {
  const live = byId(...attentionFixture());
  const captured = capturePaletteHome({ sessions: live, recent: [ATTENTION_IDS.archived, "s_other_archive", ATTENTION_IDS.quiet], attention: null, trailing: false });
  const ids = (home: ReturnType<typeof capturePaletteHome>) => home.sections.map((section) => section.id);
  const one = new Map(live).set(ATTENTION_IDS.archived, archivedWaitingSession());
  const first = extendPaletteHome(captured, one, null);
  assert.deepEqual(ids(first), ["recent", "recent-archived"]);
  const second = extendPaletteHome(first, one, { reminders, pins: new Set() });
  assert.deepEqual(ids(second), ["recent", "recent-archived", "needs-input", "ready-for-review"]);
  const both = new Map(one).set("s_other_archive", { ...archivedWaitingSession(), id: "s_other_archive" });
  assert.equal(extendPaletteHome(second, both, null), second);
});

test("extendPaletteHome: no session is called waiting before the reminders are known, and then after what is on screen (#5362)", () => {
  const sessions = busy();
  const pins = new Set([ATTENTION_IDS.snoozed]);
  const captured = capturePaletteHome({ sessions, recent: [ATTENTION_IDS.quiet, ATTENTION_IDS.east], attention: null, trailing: false });
  assert.deepEqual(rowIds(show(sessions, captured)).map(([label]) => label), ["Recent", "Go To", "Actions"]);
  assert.equal(extendPaletteHome(captured, sessions, null), captured);
  const extended = extendPaletteHome(captured, sessions, { reminders, pins });
  const sections = rowIds(show(sessions, extended));
  assert.deepEqual(sections.map(([label]) => label), ["Recent", "Go To", "Actions", "Needs Your Input", "Ready for Review"]);
  const waiting = sessionsNeedingYou(sessions.values(), reminders, pins).needsInput.map((session) => session.id);
  assert.equal(waiting[0], ATTENTION_IDS.east);
  assert.equal(waiting.includes(ATTENTION_IDS.snoozed), false);
  assert.deepEqual(sections[3]![1], [...waiting.slice(1, 5), "5 More in Sessions"], "the one already in Recent is not repeated");
  const numbers = show(sessions, extended).flatMap((section) => section.entries).filter((entry) => entry.number).map((entry) => entry.key);
  assert.deepEqual(numbers.slice(0, 3), [`recent:${ATTENTION_IDS.quiet}`, `recent:${ATTENTION_IDS.east}`, `needs-input:${ATTENTION_IDS.west}`]);
  assert.equal(extendPaletteHome(extended, sessions, { reminders, pins }), extended);
});

test("extendPaletteHome: a recent session first named as waiting keeps that one row when it is archived (#5362)", () => {
  const { id } = urgentArrival();
  const empty = capturePaletteHome({ sessions: byId(), recent: [id], attention: null, trailing: true });
  const sessions = byId(urgentArrival());
  const waiting = extendPaletteHome(empty, sessions, { reminders, pins: new Set() });
  const archived = byId({ ...urgentArrival(), archived: true });
  assert.equal(extendPaletteHome(waiting, archived, null), waiting);
  const rows = show(archived, waiting).flatMap((section) => section.entries).filter((entry) => entry.kind === "session");
  assert.deepEqual(rows.map((entry) => [entry.key, entry.number]), [[`needs-input:${id}`, 1]]);
});

test("paletteSections: a row no list names opens by its id while a list is still to be read, and is unavailable after (#5362)", () => {
  const captured = busyHome(busy(), RECENT);
  const row = (listsPending: boolean) => paletteSections({ query: "", sessions: byId(), home: captured, hits: [], destinations, actions,
    context: { ...context, listsPending } })[0]!.entries[0]!;
  const { label, detail, disabled, number, key } = row(true);
  assert.deepEqual([label, detail, disabled, number], ["Session Details Not Loaded", "You can still open it.", undefined, 1]);
  const gone = paletteSections({ query: "", sessions: byId(), home: captured, hits: [], destinations, actions,
    context: { ...context, listsPending: true, isGone: (id) => id === captured.sections[0]!.sessionIds[0] } })[0]!.entries;
  assert.deepEqual(gone.slice(0, 2).map((entry) => entry.label), ["Session Unavailable", "Session Details Not Loaded"]);
  assert.deepEqual([row(false).label, row(false).disabled, row(false).number, row(false).key], ["Session Unavailable", true, 1, key]);
});

test("capturePaletteHome: sessions that arrive after the palette showed rows are listed after them (#5362)", () => {
  const sessions = busy();
  assert.deepEqual(show(sessions, busyHome(sessions, RECENT, true)).map((section) => section.label),
    ["Go To", "Actions", "Needs Your Input", "Ready for Review", "Recent"]);
  assert.deepEqual(paletteSections({ query: "", sessions, home: null, hits: [], destinations, actions, context }).map((section) => section.label),
    ["Go To", "Actions"], "until then, no session is named");
});
