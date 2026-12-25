import assert from "node:assert/strict";
import test from "node:test";
import type { ProjectView, SessionStatus, SessionView } from "@wollipog/protocol";
import { workspaceLocationKey } from "./projects.js";
import { outstandingSessionResult, sessionFollowUp } from "./session-follow-up.js";
import { sortSessionsForReminders } from "./session-reminders.js";
import { sessionRowStatus } from "./session-row-status.js";
import {
  INBOX_ALL_SPLIT_KEY,
  INBOX_NO_PROJECT_SPLIT_KEY,
  INBOX_SPLIT_RATIO_DEFAULT,
  INBOX_SPLIT_RATIO_MAX,
  INBOX_SPLIT_RATIO_MIN,
  approvalOptionForIntent,
  buildInboxSplits,
  clampInboxSplitRatio,
  deriveInboxSplits,
  durableInboxProjectKey,
  extendInboxHeldOrder,
  inboxProjectName,
  inboxPinnedAncestorIds,
  migrateInboxProjectPins,
  newSessionPresetForInboxSplit,
  inboxSelectionAfterMove,
  inboxSelectionAfterArchive,
  inboxSelectionAfterRemoval,
  inboxSplitByKey,
  isInboxActiveStatus,
  isInboxBlocked,
  isInboxRunning,
  parseInboxSplitRatio,
  nextInboxSplitKey,
  repairInboxSelection,
  repairInboxSelectionAfterSnapshot,
  inboxThreadChildrenLabel,
  threadInboxRows,
  repairInboxSelectionForHeldOrder,
  reconcileInboxItems,
  reconcileInboxOrder,
  shouldRestoreInboxScroll,
  sortInboxSessions,
} from "./inbox.js";

function project(id: string, options: Partial<ProjectView> = {}): ProjectView {
  return {
    id,
    name: id,
    hidden: false,
    locations: [],
    activeSessionCount: 0,
    unarchivedSessionCount: 0,
    totalSessionCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...options,
  };
}

function session(
  id: string,
  options: Partial<SessionView> & { status?: SessionStatus } = {},
): SessionView {
  return {
    id,
    runnerId: "runner-1",
    workspaceId: "workspace-1",
    workspaceName: "Project One",
    agentId: "agent-1",
    agentName: "Codex",
    title: id,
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
    driver: "codex",
    model: null,
    effort: null,
    permissionMode: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: false,
    ...options,
  };
}

test("a pinned quiet session leads an unpinned session ready for review", () => {
  const review = session("review", { attention: { version: 1, meaningfulAt: 20,
    humanActions: [], acknowledgedRevision: null,
    result: { revision: "result", at: 20, owner: "human" } } });
  assert.deepEqual(sortInboxSessions([review, session("pinned")], new Set(["pinned"]))
    .map(({ id }) => id), ["pinned", "review"]);
});

test("sortInboxSessions pins within a priority group and ignores noisy event recency", () => {
  const sorted = sortInboxSessions([
    session("old", { lastEventAt: 10 }),
    session("none", { lastEventAt: null, updatedAt: 100 }),
    session("new", { lastEventAt: 30 }),
    session("pinned", { lastEventAt: 1 }),
  ], new Set(["pinned"]));
  assert.deepEqual(sorted.map(({ id }) => id), ["pinned", "new", "none", "old"]);
});

test("pins lead while input, results at rest, work, and quiet keep their order; a working result waits (#3074)", () => {
  const attention = (at: number, revision: string | null, acknowledgedRevision: string | null = null) => ({
    version: 1 as const, meaningfulAt: at, humanActions: [], acknowledgedRevision,
    result: revision ? { revision, at, owner: "human" as const } : null,
  });
  const input = session("input", { status: "running", attention: { ...attention(2, "also-a-result"),
    humanActions: [{ requestId: "question", rank: 3, requestedAt: 2 }] } });
  const readyRunning = session("ready-running", { status: "running", attention: attention(10, "r1") });
  const readyIdle = session("ready-idle", { status: "idle", attention: attention(9, "r2") });
  const reviewed = session("reviewed", { status: "completed", attention: attention(30, "r3", "r3") });
  const quiet = session("quiet", { status: "idle", column: "review", attention: attention(40, null) });
  const working = session("working", { status: "running", attention: attention(50, null) });
  assert.deepEqual(sortInboxSessions([quiet, reviewed, readyIdle, working, input, readyRunning],
    new Set(["quiet", "working"])).map(({ id }) => id),
  ["working", "quiet", "input", "ready-idle", "ready-running", "reviewed"]);
  assert.equal(sessionFollowUp(input).group, "needs_input");
  assert.equal(sessionFollowUp(readyRunning).group, "working");
  assert.equal(sessionFollowUp({ ...readyRunning, status: "idle" }).group, "ready_for_review", "the turn ended");
  for (const status of ["starting", "queued"] as const) assert.equal(sessionFollowUp({ ...readyRunning, status }).group, "working");
  assert.equal(sessionFollowUp({ ...readyIdle, stopOperation: { operationId: "stop", status: "stop_pending", requestedAt: 1,
    lastAttemptAt: 1, attemptCount: 1, capacityReleased: false } }).group, "working", "a pending stop is still working");
  assert.equal(outstandingSessionResult(reviewed), null);
  assert.equal(sessionFollowUp(session("legacy", { status: "idle", preview: "Old text", messageCount: 99 })).group, "quiet");
});

test("canonical request ranks then oldest requests win; results use newest revision time", () => {
  const input = (id: string, rank: number, requestedAt: number) => session(id, { status: "running",
    attention: { version: 1, humanActions: [{ requestId: id, rank, requestedAt }], meaningfulAt: 1,
      result: null, acknowledgedRevision: null } });
  assert.deepEqual(sortInboxSessions([input("new-question", 3, 30), input("old-permission", 4, 1),
    input("auth", 1, 40), input("old-question", 3, 10)]).map(({ id }) => id),
  ["auth", "old-question", "new-question", "old-permission"]);
});

test("agent-owned child results and requests stay unattended; handed-off results roll up a family", () => {
  const parent = session("parent", { status: "running" });
  const child = session("child", { parentSessionId: "parent", status: "input_required",
    pendingRequestOwners: { human: 0, orchestrator: 1 },
    attention: { version: 1, humanActions: [], meaningfulAt: 2,
      result: { revision: "r1", at: 2, owner: "orchestrator" }, acknowledgedRevision: null } });
  const human = session("human", { status: "idle", attention: { version: 1, humanActions: [], meaningfulAt: 3,
    result: { revision: "r2", at: 3, owner: "human" }, acknowledgedRevision: null } });
  assert.deepEqual(sortInboxSessions([parent, child, human]).map(({ id }) => id), ["human", "parent", "child"]);
  const handedOff = { ...child, attention: { ...child.attention!, result: { ...child.attention!.result!, at: 4, owner: "human" as const } } };
  const rows = threadInboxRows(sortInboxSessions([parent, handedOff, human]).map((session) => ({ session })), new Set());
  assert.deepEqual(rows.map(({ session }) => session.id), ["human", "parent", "child"]);
  assert.doesNotMatch(inboxThreadChildrenLabel(rows[1]!.thread.children!), /Ready for Review/);
});

test("a family's Ready for Review counts only descendants at rest, and a working parent keeps its status (#3074)", () => {
  const result = (revision: string, at: number) => ({ version: 1 as const, humanActions: [], meaningfulAt: at,
    result: { revision, at, owner: "human" as const }, acknowledgedRevision: null });
  const family = (parentStatus: SessionStatus, childStatus: SessionStatus) => threadInboxRows([
    { session: session("parent", { status: parentStatus }) },
    { session: session("child", { status: childStatus, parentSessionId: "parent", attention: result("old", 2) }) },
  ], new Set())[0]!;
  // At-rest parent, running child with an old unacknowledged result: no family Ready for Review.
  const runningChild = family("idle", "running");
  assert.equal(runningChild.thread.children?.followUpLabel, undefined);
  assert.equal(sessionRowStatus(runningChild.session, { familyFollowUpLabel: runningChild.thread.children?.followUpLabel }).badge, null);
  assert.doesNotMatch(inboxThreadChildrenLabel(runningChild.thread.children!), /Ready for Review/);
  // Once the child's turn ends, the family's Ready for Review appears on the at-rest parent.
  const restingChild = family("idle", "idle");
  assert.equal(restingChild.thread.children?.followUpLabel, "Ready for Review");
  assert.equal(sessionRowStatus(restingChild.session, { familyFollowUpLabel: "Ready for Review" }).badge?.meta.label, "Ready for Review");
  // Running parent, at-rest child with a result: the parent shows its working status.
  const runningParent = family("running", "idle");
  assert.equal(runningParent.thread.children?.followUpLabel, undefined);
  assert.equal(sessionRowStatus(runningParent.session, { familyFollowUpLabel: "Ready for Review" }).lifecycle.meta.label, "Running");
  // A family request that needs the person still shows on a working parent.
  const asking = threadInboxRows([{ session: session("parent", { status: "running" }) },
    { session: session("child", { status: "input_required", parentSessionId: "parent",
      pendingApproval: { requestId: "q", title: "Choose", kind: "question", options: [] } }) }], new Set())[0]!;
  assert.equal(asking.thread.children?.followUpLabel, "Needs Your Input");
  assert.equal(sessionRowStatus(asking.session, { familyFollowUpLabel: "Needs Your Input" }).badge?.meta.label, "Needs Your Input");
});

test("a due reminder surfaces follow-up but cannot outrank human input or split a family", () => {
  const parent = session("parent");
  const child = session("child", { status: "running", parentSessionId: "parent" });
  const input = session("input", { pendingApproval: { requestId: "request", title: "Choose", kind: "question", options: [] } });
  const due = { reminderId: "due", sessionId: "child", state: "fired" as const, revision: 1,
    createdAt: 1, updatedAt: 2, firedAt: 2, originalExpression: "tomorrow", wakePolicy: "regardless" as const,
    scheduledFor: 2, timeZone: "UTC" };
  assert.deepEqual(sortSessionsForReminders([parent, child, input], new Map([["child", due]]), "ordinary")
    .map(({ id }) => id), ["input", "parent", "child"]);
  assert.deepEqual(sortSessionsForReminders([parent, child, input], new Map([["child", due]]), "ordinary",
    new Set(["child"])).map(({ id }) => id), ["parent", "child", "input"]);
  // A due reminder ranks with results only once the session has stopped working (#3074).
  const result = session("result", { status: "idle", attention: { version: 1, humanActions: [], meaningfulAt: 1,
    result: { revision: "r1", at: 1, owner: "human" }, acknowledgedRevision: null } });
  const lone = { ...child, parentSessionId: null };
  assert.deepEqual(sortSessionsForReminders([lone, result], new Map([["child", due]]), "ordinary").map(({ id }) => id),
    ["result", "child"]);
  assert.deepEqual(sortSessionsForReminders([result, { ...lone, status: "idle" }], new Map([["child", due]]), "ordinary")
    .map(({ id }) => id), ["child", "result"]);
});

test("sortInboxSessions ignores updated time and uses stable creation time and id for old peers", () => {
  const sorted = sortInboxSessions([
    session("b", { lastEventAt: 5, updatedAt: 8 }),
    session("c", { lastEventAt: 5, updatedAt: 9 }),
    session("a", { lastEventAt: 5, updatedAt: 8 }),
    session("null-b", { lastEventAt: null, updatedAt: 7 }),
    session("null-a", { lastEventAt: null, updatedAt: 8 }),
  ]);
  assert.deepEqual(sorted.map(({ id }) => id), ["a", "b", "c", "null-a", "null-b"]);
});

test("deriveInboxSplits emits All, pinned projects, other projects, then Chats", () => {
  const alphaKey = workspaceLocationKey("runner-1", "alpha");
  const zuluKey = workspaceLocationKey("runner-1", "zulu");
  const splits = deriveInboxSplits([
    session("alpha", { workspaceId: "alpha", workspaceName: "Alpha", lastEventAt: 20 }),
    session("zulu", { workspaceId: "zulu", workspaceName: "Zulu", lastEventAt: 10 }),
    session("chat", { workspaceId: null, workspaceName: null, lastEventAt: 30 }),
    session("archived", { workspaceId: "alpha", workspaceName: "Alpha", archived: true, lastEventAt: 40 }),
  ], new Set([zuluKey]));

  assert.deepEqual(splits.map(({ key, name }) => [key, name]), [
    [null, "All"],
    [zuluKey, "Zulu"],
    [alphaKey, "Alpha"],
    [" chats", "Chats"],
  ]);
  assert.deepEqual(splits[0]!.sessions.map(({ id }) => id), ["alpha", "chat", "zulu"]);
  assert.equal(splits.some((split) => split.sessions.some(({ id }) => id === "archived")), false);
});

test("authoritative Project splits preserve empty Projects, exclude hidden tabs, and keep No Project explicit", () => {
  const alpha = project("alpha", {
    name: "Alpha",
    unarchivedSessionCount: 2,
    locations: [{
      id: "loc-alpha", projectId: "alpha", runnerId: "runner-1", workspaceId: "alpha-ws",
      name: "Alpha", path: "/alpha", source: "managed", availability: "available", isDefault: true,
      createdAt: 1, updatedAt: 1,
    }],
  });
  const empty = project("empty", { name: "Empty", unarchivedSessionCount: 0 });
  const hidden = project("hidden", { name: "Hidden", hidden: true, unarchivedSessionCount: 1 });
  const sameName = project("same", { name: "Alpha", unarchivedSessionCount: 0 });
  const sessions = [
    session("alpha-one", { projectId: "alpha", workspaceId: "alpha-ws" }),
    session("hidden-one", { projectId: "hidden", workspaceId: "hidden-ws" }),
    session("unassigned", { projectId: null, workspaceId: "alpha-ws" }),
    session("missing", { projectId: "missing", workspaceId: "missing-ws" }),
    session("archived", { projectId: "alpha", archived: true }),
  ];
  const legacyAlphaKey = workspaceLocationKey("runner-1", "alpha-ws");
  const splits = deriveInboxSplits(
    sessions,
    new Set([legacyAlphaKey]),
    new Set(),
    [empty, hidden, sameName, alpha],
    true,
  );

  assert.deepEqual(splits.map(({ key, name }) => [key, name]), [
    [null, "All"],
    [durableInboxProjectKey("alpha"), "Alpha"],
    [durableInboxProjectKey("same"), "Alpha"],
    [durableInboxProjectKey("empty"), "Empty"],
    [INBOX_NO_PROJECT_SPLIT_KEY, "No Project"],
  ]);
  assert.deepEqual(splits[0]!.sessions.map(({ id }) => id).sort(), ["alpha-one", "hidden-one", "missing", "unassigned"]);
  assert.equal(splits.some((split) => split.name === "Hidden"), false);
  assert.equal(splits.find((split) => split.key === durableInboxProjectKey("empty"))?.sessions.length, 0);
  assert.equal(splits.find((split) => split.key === durableInboxProjectKey("alpha"))?.count, 2, "server Project count is authoritative");
  assert.deepEqual(splits.at(-1)?.sessions.map(({ id }) => id), ["unassigned"]);
});

test("new-session presets distinguish durable Projects, No Project, and All", () => {
  const selectedLocation = {
    id: "location-1",
    projectId: "project-1",
    runnerId: "runner-1",
    workspaceId: "workspace-1",
    name: "Project One",
    path: "/repos/project-one",
    source: "managed" as const,
    availability: "available" as const,
    isDefault: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const splits = deriveInboxSplits(
    [],
    new Set(),
    new Set(),
    [project("project-1", { locations: [selectedLocation] })],
    true,
  );

  assert.deepEqual(newSessionPresetForInboxSplit(inboxSplitByKey(splits, durableInboxProjectKey("project-1"))), {
    projectId: "project-1",
    runnerId: "runner-1",
    workspaceId: "workspace-1",
    projectLocationId: "location-1",
  });
  assert.deepEqual(newSessionPresetForInboxSplit(inboxSplitByKey(splits, INBOX_NO_PROJECT_SPLIT_KEY)), {
    projectId: null,
  });
  assert.equal(newSessionPresetForInboxSplit(inboxSplitByKey(splits, INBOX_ALL_SPLIT_KEY)), undefined);

  const legacyKey = workspaceLocationKey("runner-legacy", "workspace-legacy");
  const legacySplits = deriveInboxSplits([
    session("legacy", {
      runnerId: "runner-legacy",
      workspaceId: "workspace-legacy",
      workspaceName: "Legacy Project",
    }),
  ]);
  assert.deepEqual(newSessionPresetForInboxSplit(inboxSplitByKey(legacySplits, legacyKey)), {
    runnerId: "runner-legacy",
    workspaceId: "workspace-legacy",
    projectName: "Legacy Project",
  });
});

test("durable Project grouping follows stable Project IDs across Locations and migrates exact legacy selection", () => {
  const durable = project("project-1", {
    name: "One Project",
    unarchivedSessionCount: 2,
    locations: [
      { id: "loc-1", projectId: "project-1", runnerId: "r1", workspaceId: "w1", name: "one", path: "/one", source: "managed", availability: "available", isDefault: false, createdAt: 1, updatedAt: 1 },
      { id: "loc-2", projectId: "project-1", runnerId: "r2", workspaceId: "w2", name: "two", path: "/two", source: "managed", availability: "runner_offline", isDefault: true, createdAt: 1, updatedAt: 1 },
    ],
  });
  const splits = deriveInboxSplits([
    session("one", { projectId: "project-1", runnerId: "r1", workspaceId: "w1" }),
    session("two", { projectId: "project-1", runnerId: "r2", workspaceId: "w2" }),
  ], new Set(), new Set(), [durable], true);
  const split = splits.find((candidate) => candidate.kind === "project")!;
  assert.deepEqual(split.sessions.map(({ id }) => id), ["one", "two"]);
  assert.equal(split.project?.kind === "durable" ? split.project.primaryLocation?.id : null, "loc-1",
    "an available secondary Location is preferred over an offline default");
  assert.equal(inboxSplitByKey(splits, workspaceLocationKey("r1", "w1"))?.key, durableInboxProjectKey("project-1"));
});

test("Projects with multiple available Locations require an explicit or default Location", () => {
  const locationOne = {
    id: "loc-1", projectId: "project-1", runnerId: "r1", workspaceId: "w1",
    name: "one", path: "/one", source: "managed" as const, availability: "available" as const,
    isDefault: false, createdAt: 1, updatedAt: 1,
  };
  const locationTwo = {
    id: "loc-2", projectId: "project-1", runnerId: "r2", workspaceId: "w2",
    name: "two", path: "/two", source: "managed" as const, availability: "available" as const,
    isDefault: false, createdAt: 1, updatedAt: 1,
  };
  const ambiguous = project("project-1", { locations: [locationOne, locationTwo] });
  const ambiguousSplit = deriveInboxSplits([], new Set(), new Set(), [ambiguous], true)
    .find((candidate) => candidate.kind === "project")!;
  assert.equal(ambiguousSplit.project?.kind === "durable" ? ambiguousSplit.project.primaryLocation : undefined, null,
    "the Inbox must not make an arbitrary Location the Project default");

  const withDefault = project("project-1", {
    locations: [locationOne, { ...locationTwo, isDefault: true }],
  });
  const defaultSplit = deriveInboxSplits([], new Set(), new Set(), [withDefault], true)
    .find((candidate) => candidate.kind === "project")!;
  assert.equal(defaultSplit.project?.kind === "durable" ? defaultSplit.project.primaryLocation?.id : null, "loc-2");
});

test("legacy Location pins canonicalize to one durable Project key without retaining movable aliases", () => {
  const durable = project("project-1", {
    locations: [
      { id: "loc-1", projectId: "project-1", runnerId: "r1", workspaceId: "w1", name: "one", path: "/one", source: "managed", availability: "available", isDefault: true, createdAt: 1, updatedAt: 1 },
      { id: "loc-2", projectId: "project-1", runnerId: "r2", workspaceId: "w2", name: "two", path: "/two", source: "managed", availability: "available", isDefault: false, createdAt: 1, updatedAt: 1 },
    ],
  });
  const unknown = workspaceLocationKey("unknown", "workspace");
  const migrated = migrateInboxProjectPins(new Set([workspaceLocationKey("r1", "w1"), unknown]), [durable]);
  assert.deepEqual([...migrated].sort(), [durableInboxProjectKey("project-1"), unknown].sort());
  assert.equal(migrated.has(workspaceLocationKey("r1", "w1")), false);
  assert.equal(migrated.has(workspaceLocationKey("r2", "w2")), false);
});

test("Project names come from live inventory while legacy names keep the workspace fallback", () => {
  const value = session("one", { projectId: "project-1", workspaceName: "Stale Name" });
  assert.equal(inboxProjectName(value, new Map([["project-1", project("project-1", { name: "Renamed" })]])), "Renamed");
  assert.equal(inboxProjectName({ ...value, projectId: null }, new Map()), "No Project");
  assert.equal(inboxProjectName(value), "Stale Name");
});

test("split counts include blocked sessions and every split uses inbox card ordering", () => {
  const key = workspaceLocationKey("runner-1", "workspace-1");
  const splits = deriveInboxSplits([
    session("new", { status: "running", lastEventAt: 20 }),
    session("blocked", { status: "input_required", lastEventAt: 10 }),
    session("pinned", { status: "idle", lastEventAt: 1 }),
  ], new Set(), new Set(["pinned"]));
  for (const split of [splits[0]!, splits.find(({ key: candidate }) => candidate === key)!]) {
    assert.equal(split.count, 3);
    assert.equal(split.blockedCount, 1);
    assert.deepEqual(split.sessions.map(({ id }) => id), ["pinned", "blocked", "new"]);
  }
});

test("sortInboxSessions puts pins first, then input above work and quiet, independently of stalls and noisy recency", () => {
  const sorted = sortInboxSessions([
    session("settled-new", { status: "completed", lastEventAt: 50 }),
    session("running", { status: "running", lastEventAt: 40 }),
    session("blocked", { status: "input_required", lastEventAt: 30 }),
    session("stalled-blocked", { status: "input_required", lastEventAt: 20 }),
    session("blocked-newer", { status: "input_required", lastEventAt: 35 }),
    session("pinned-settled", { status: "idle", lastEventAt: 1 }),
  ], new Set(["pinned-settled"]));
  assert.deepEqual(sorted.map(({ id }) => id),
    ["pinned-settled", "blocked", "blocked-newer", "stalled-blocked", "running", "settled-new"]);
});

test("sortInboxSessions keeps a family together, placed by its strongest member, parent first", () => {
  const sorted = sortInboxSessions([
    session("lone-newest", { status: "running", lastEventAt: 100 }),
    session("parent", { status: "running", lastEventAt: 10 }),
    session("child-quiet", { status: "completed", lastEventAt: 5, parentSessionId: "parent" }),
    session("child-waiting", { status: "input_required", lastEventAt: 8, parentSessionId: "parent" }),
    session("grandchild", { status: "running", lastEventAt: 9, parentSessionId: "child-quiet" }),
    session("orphan-child", { status: "running", lastEventAt: 50, parentSessionId: "absent-parent" }),
    session("self-parent", { status: "idle", lastEventAt: 60, parentSessionId: "self-parent" }),
  ]);
  assert.deepEqual(sorted.map(({ id }) => id), [
    // The family's strongest member is a blocked child, so the whole thread leads the running rows.
    "parent", "child-waiting", "child-quiet", "grandchild",
    "lone-newest", "orphan-child", "self-parent",
  ]);
  const pinnedChild = sortInboxSessions([
    session("lone", { status: "input_required", lastEventAt: 100 }),
    session("parent", { status: "idle", lastEventAt: 1 }),
    session("child", { status: "idle", lastEventAt: 2, parentSessionId: "parent" }),
  ], new Set(["child"]));
  assert.deepEqual(pinnedChild.map(({ id }) => id), ["parent", "child", "lone"], "a pinned child promotes its whole family above unpinned input");
});

test("review sessions are children of their requester and never promoted when the requester is filtered out", () => {
  const parent = session("requester", { status: "running" });
  const review = session("review", { kind: "review", parentSessionId: parent.id, status: "running" });
  assert.deepEqual(sortInboxSessions([review, parent]).map(s => s.id), [parent.id, review.id]);
  const rows = threadInboxRows([{ session: review }, { session: parent }], new Set());
  assert.deepEqual(rows.map(row => [row.session.id, row.thread.depth]), [[parent.id, 0], [review.id, 1]]);
  assert.equal(rows[0]!.thread.children!.count, 1);
  assert.deepEqual(sortInboxSessions([review]), [], "a filtered or archived requester cannot leave a top-level reviewer");
  assert.deepEqual(threadInboxRows([{ session: review }], new Set()), []);
  assert.deepEqual(sortInboxSessions([session("legacy-review", { kind: "review" })]), [], "unreconciled old rows stay hidden");
});

test("a row found by its ID leads on its own: above its parent, out of a collapsed thread, and as a review without its requester (#4240)", () => {
  const parent = { session: session("parent", { status: "running" }) };
  const sibling = { session: session("sibling", { status: "running", parentSessionId: "parent" }) };
  const child = { session: session("child", { status: "running", parentSessionId: "parent" }) };
  const review = { session: session("review", { kind: "review", parentSessionId: "child", status: "running" }) };
  const shape = (rows: ReturnType<typeof threadInboxRows>) => rows.map((row) => [row.session.id, row.thread.depth]);
  const family = [parent, sibling, child, review].map((row) => row.session);
  const byId = (id: string) => (candidate: string) => candidate === id;
  assert.deepEqual(shape(threadInboxRows([parent, sibling, child], new Set(), family, byId("child"))),
    [["child", 0], ["parent", 0], ["sibling", 1]]);
  assert.deepEqual(shape(threadInboxRows([parent, child], new Set(["parent"]), family, byId("child"))),
    [["child", 0], ["parent", 0]]);
  assert.deepEqual(shape(threadInboxRows([review], new Set(), family, byId("review"))), [["review", 0]]);
  assert.deepEqual(shape(threadInboxRows([parent, child], new Set(), family, null)), [["parent", 0], ["child", 1]]);
});

test("inboxPinnedAncestorIds finds every present ancestor without treating it as directly pinned", () => {
  const sessions = [
    session("parent"),
    session("child", { parentSessionId: "parent" }),
    session("grandchild", { parentSessionId: "child" }),
    session("orphan", { parentSessionId: "missing" }),
    session("cycle-a", { parentSessionId: "cycle-b" }),
    session("cycle-b", { parentSessionId: "cycle-a" }),
  ];
  assert.deepEqual(
    [...inboxPinnedAncestorIds(sessions, new Set(["grandchild", "orphan", "cycle-a"]))].sort(),
    ["child", "cycle-b", "parent"],
  );
});

test("threadInboxRows nests children under a present parent and drops a collapsed parent's descendants", () => {
  const rows = [
    { session: session("parent", { status: "running" }) },
    { session: session("a", { status: "input_required", parentSessionId: "parent", title: "Child A" }) },
    { session: session("b", { status: "completed", parentSessionId: "parent", title: "Child B" }) },
    { session: session("b1", { status: "running", parentSessionId: "b", title: "Grandchild" }) },
    { session: session("lone", { status: "idle" }) },
    { session: session("orphan", { status: "idle", parentSessionId: "absent" }) },
  ];
  const expanded = threadInboxRows(rows, new Set());
  assert.deepEqual(expanded.map((row) => [row.session.id, row.thread.depth, row.thread.parentId, row.thread.last]), [
    ["parent", 0, null, false],
    ["a", 1, "parent", false],
    ["b", 1, "parent", true],
    ["b1", 2, "b", true],
    ["lone", 0, null, false],
    ["orphan", 0, null, false],
  ]);
  const parent = expanded[0]!.thread;
  assert.equal(parent.collapsed, false);
  assert.deepEqual(parent.children, { followUpLabel: "Needs Your Input", count: 2, visibleCount: 2, hasActiveWork: true, working: 1, waiting: 1, children: [
    { id: "a", title: "Child A", state: "blocked", statusLabel: "Awaiting Input" },
    { id: "b", title: "Child B", state: "done", statusLabel: "Completed" },
  ] });
  assert.equal(inboxThreadChildrenLabel(parent.children!), "2 Children · Needs Your Input · 1 Working");
  assert.equal(expanded[2]!.thread.children?.count, 1, "a child with children carries its own rollup");
  assert.equal(expanded[4]!.thread.children, null);

  const collapsed = threadInboxRows(rows, new Set(["parent"]));
  assert.deepEqual(collapsed.map((row) => row.session.id), ["parent", "lone", "orphan"]);
  assert.equal(collapsed[0]!.thread.collapsed, true);
  assert.equal(collapsed[0]!.thread.children?.count, 2, "the rollup survives collapse");
  const inner = threadInboxRows(rows, new Set(["b"]));
  assert.deepEqual(inner.map((row) => row.session.id), ["parent", "a", "b", "lone", "orphan"]);
  assert.equal(inner[2]!.thread.last, true);

  // A held browsing order that listed a child before its parent still threads it under the parent.
  const held = threadInboxRows([rows[1]!, rows[0]!, rows[4]!], new Set());
  assert.deepEqual(held.map((row) => row.session.id), ["parent", "a", "lone"]);
  assert.deepEqual(threadInboxRows([], new Set()), []);
});

test("a review or grandchild indents one step under its own parent, and spines end at their last sibling (#4077)", () => {
  const orchestrator = { session: session("orch", { status: "running", role: "orchestrator" }) };
  const childA = { session: session("a", { status: "running", parentSessionId: "orch", title: "Child A" }) };
  const reviewA = { session: session("review-a", { status: "running", parentSessionId: "a", kind: "review", title: "Review A" }) };
  const childB = { session: session("b", { status: "completed", parentSessionId: "orch", title: "Child B" }) };
  const place = (rows: Array<{ session: SessionView }>, collapsed = new Set<string>()) =>
    threadInboxRows(rows, collapsed).map((row) =>
      [row.session.id, row.thread.depth, row.thread.parentId, row.thread.last, row.thread.outerSpine]);

  // The review sits between A and B, one step deeper than A, on A's spine; the Orchestrator's spine
  // runs past the review to B, where it ends.
  assert.deepEqual(place([orchestrator, childA, reviewA, childB]), [
    ["orch", 0, null, false, false],
    ["a", 1, "orch", false, false],
    ["review-a", 2, "a", true, true],
    ["b", 1, "orch", true, false],
  ]);
  // A as the last child: the Orchestrator's spine ends at A, and only A's spine reaches its review.
  assert.deepEqual(place([orchestrator, childB, childA, reviewA]), [
    ["orch", 0, null, false, false],
    ["b", 1, "orch", false, false],
    ["a", 1, "orch", true, false],
    ["review-a", 2, "a", true, false],
  ]);
  // Collapsing A hides only its review; collapsing the Orchestrator hides A, B, and the review.
  assert.deepEqual(place([orchestrator, childA, reviewA, childB], new Set(["a"])).map(([id]) => id), ["orch", "a", "b"]);
  const collapsedA = threadInboxRows([orchestrator, childA, reviewA, childB], new Set(["a"]));
  assert.equal(collapsedA[1]!.thread.collapsed, true);
  assert.equal(collapsedA[2]!.thread.last, true, "B still ends the Orchestrator's spine");
  assert.deepEqual(place([orchestrator, childA, reviewA, childB], new Set(["orch"])).map(([id]) => id), ["orch"]);

  // A review of a top-level normal session is that session's child, at depth 1.
  const normal = { session: session("normal", { status: "running" }) };
  const reviewNormal = { session: session("review-normal", { status: "running", parentSessionId: "normal", kind: "review" }) };
  assert.deepEqual(place([normal, reviewNormal]), [
    ["normal", 0, null, false, false],
    ["review-normal", 1, "normal", true, false],
  ]);

  // Anything deeper indents at depth 2 under its nearest ancestor, which stays its parent, and the
  // deeper row extends the depth-2 spine rather than ending it early.
  const grandchild = { session: session("a1", { status: "running", parentSessionId: "a", title: "Grandchild" }) };
  const great = { session: session("a1x", { status: "running", parentSessionId: "a1", title: "Great-Grandchild" }) };
  assert.deepEqual(place([orchestrator, childA, grandchild, great, reviewA, childB]), [
    ["orch", 0, null, false, false],
    ["a", 1, "orch", false, false],
    ["a1", 2, "a", false, true],
    ["a1x", 2, "a1", false, true],
    ["review-a", 2, "a", true, true],
    ["b", 1, "orch", true, false],
  ]);
  const nested = threadInboxRows([orchestrator, childA, grandchild, great, reviewA, childB], new Set(["a1"]));
  assert.deepEqual(nested.map((row) => row.session.id), ["orch", "a", "a1", "review-a", "b"]);
  assert.equal(nested[2]!.thread.collapsed, true, "a depth-2 parent collapses like a top-level one");
});

test("a family chip names reviews as reviews, not children (#4077)", () => {
  const rows = [
    { session: session("orch", { status: "running" }) },
    { session: session("a", { status: "running", parentSessionId: "orch" }) },
    { session: session("review-a", { status: "completed", parentSessionId: "a", kind: "review" }) },
    { session: session("b", { status: "running", parentSessionId: "orch" }) },
    { session: session("review-orch", { status: "running", parentSessionId: "orch", kind: "review" }) },
  ];
  const threaded = new Map(threadInboxRows(rows, new Set()).map((row) => [row.session.id, row.thread.children]));
  assert.equal(threaded.get("a")!.reviews, 1);
  assert.equal(inboxThreadChildrenLabel(threaded.get("a")!, { includeWorking: false }), "1 Review · 1 Completed");
  assert.equal(threaded.get("orch")!.count, 3);
  assert.equal(inboxThreadChildrenLabel(threaded.get("orch")!, { includeWorking: false }), "2 Children · 1 Review");
  assert.equal(inboxThreadChildrenLabel(threaded.get("orch")!), "2 Children · 1 Review · 3 Working");
  assert.equal(threaded.get("b"), null);
  assert.equal(inboxThreadChildrenLabel({ count: 1, reviews: 1, waiting: 0,
    children: [{ id: "r", title: "Review", state: "idle" }] }), "1 Review");
  assert.equal(inboxThreadChildrenLabel({ count: 2, reviews: 2, waiting: 0,
    children: [{ id: "r1", title: "Review", state: "idle" }, { id: "r2", title: "Review", state: "idle" }] }), "2 Reviews");
});

test("a parent cycle and a child placed ahead of its parent both keep every session", () => {
  // Two sessions naming each other as parent have no root; they must not vanish from every split.
  const cycle = [session("a", { parentSessionId: "b" }), session("b", { parentSessionId: "a" }), session("c")];
  assert.deepEqual(sortInboxSessions(cycle).map(({ id }) => id).sort(), ["a", "b", "c"]);
  const threadedCycle = threadInboxRows(cycle.map((s) => ({ session: s })), new Set());
  assert.deepEqual(threadedCycle.map((row) => row.session.id).sort(), ["a", "b", "c"]);
  assert.equal(threadedCycle.length, 3, "no member is emitted twice");
  // A fired reminder (or a held browsing order) can put a child ahead of its parent: the whole
  // family takes that earlier slot rather than sinking to the parent's.
  const ahead = threadInboxRows([
    { session: session("child", { parentSessionId: "parent" }) },
    { session: session("other") },
    { session: session("parent") },
  ], new Set());
  assert.deepEqual(ahead.map((row) => [row.session.id, row.thread.depth]), [["parent", 0], ["child", 1], ["other", 0]]);
});

test("the family chip label leads with the count and follows with the most pressing fact", () => {
  const child = (state: "blocked" | "running" | "done" | "idle") => ({ id: state, title: state, state });
  assert.equal(inboxThreadChildrenLabel({ count: 1, waiting: 0, children: [child("running")] }), "1 Child · 1 Working");
  assert.equal(inboxThreadChildrenLabel({ count: 3, waiting: 0, children: [child("done"), child("done"), child("done")] }), "3 Children · 3 Completed");
  assert.equal(inboxThreadChildrenLabel({ count: 2, waiting: 0, children: [child("done"), child("idle")] }), "2 Children");
  assert.equal(inboxThreadChildrenLabel({ count: 2, waiting: 2, children: [child("blocked"), child("blocked")] }), "2 Children · 2 Awaiting Input");
});

test("list summaries omit a separately rendered working count while full rollups keep it", () => {
  const running = { id: "running", title: "Running", state: "running" as const };
  const children = { count: 1, waiting: 0, children: [running] };
  assert.equal(inboxThreadChildrenLabel(children), "1 Child · 1 Working");
  assert.equal(inboxThreadChildrenLabel(children, { includeWorking: false }), "1 Child");
  const waiting = { ...children, count: 2, waiting: 1, working: 1, followUpLabel: "Needs Your Input" as const,
    children: [running, { id: "blocked", title: "Blocked", state: "blocked" as const }] };
  assert.equal(inboxThreadChildrenLabel(waiting), "2 Children · Needs Your Input · 1 Working");
  assert.equal(inboxThreadChildrenLabel(waiting, { includeWorking: false }), "2 Children · Needs Your Input");
  assert.equal(inboxThreadChildrenLabel({ ...waiting, followUpLabel: undefined }, { includeWorking: false }),
    "2 Children · 1 Awaiting Input");
  assert.equal(inboxThreadChildrenLabel({ count: 1, waiting: 0,
    children: [{ id: "done", title: "Done", state: "done" }] }, { includeWorking: false }), "1 Child · 1 Completed");
  assert.equal(inboxThreadChildrenLabel({ count: 1, waiting: 0, working: 1,
    children: [{ id: "done", title: "Done", state: "done" }] }, { includeWorking: false }), "1 Child",
  "working descendants still outrank completed direct children");
});

test("split counts keep stalled sessions separate from blocked sessions", () => {
  const sessions = [
    session("both", { status: "input_required", workspaceId: "p1", workspaceName: "Project One" }),
    session("stalled", { status: "running", workspaceId: "p1", workspaceName: "Project One" }),
    session("blocked", { status: "input_required", workspaceId: null, workspaceName: null }),
  ];
  const splits = buildInboxSplits(sessions, new Set(), new Set());
  const all = splits[0]!;
  assert.equal(all.blockedCount, 2);
  const project = splits.find((split) => split.name === "Project One")!;
  assert.equal(project.blockedCount, 1);
  const chats = splits.find((split) => split.name === "Chats")!;
  assert.equal(chats.blockedCount, 1);
});

test("status predicates distinguish active, running, and blocked states", () => {
  for (const status of ["queued", "starting", "running", "input_required"] satisfies SessionStatus[]) {
    assert.equal(isInboxActiveStatus(status), true, status);
  }
  for (const status of ["idle", "completed", "failed", "stopped"] satisfies SessionStatus[]) {
    assert.equal(isInboxActiveStatus(status), false, status);
  }
  assert.equal(isInboxRunning(session("running", { status: "running" })), true);
  assert.equal(isInboxRunning(session("queued", { status: "queued" })), false);
  assert.equal(isInboxRunning(session("starting", { status: "starting" })), false);
  assert.equal(isInboxRunning(session("blocked", { status: "input_required" })), false);
  assert.equal(isInboxBlocked(session("blocked", { status: "input_required" })), true);
  assert.equal(isInboxBlocked(session("approval", {
    pendingApproval: { requestId: "request-1", title: "Allow command?", options: [] },
  })), true);
  assert.equal(isInboxBlocked(session("orchestrator-action", {
    status: "input_required",
    pendingApproval: { requestId: "request-agent", title: "Pick an implementation", options: [] },
    pendingRequestOwners: { human: 0, orchestrator: 1 },
  })), false, "Orchestrator-owned child work is not a human-blocked Inbox session");
  assert.equal(isInboxBlocked(session("campaign-human", {
    status: "idle",
    orchestratorCampaign: { pendingRequests: { human: 1, orchestrator: 2 } } as never,
  })), true, "an idle campaign with human-owned descendant work is blocked in the Inbox");
  assert.equal(isInboxBlocked(session("legacy-idle", { pendingApproval: undefined as never })), false,
    "an omitted legacy pendingApproval does not invent a blocked state");
});

test("split lookup falls back to All and selection repair follows split order", () => {
  const splits = deriveInboxSplits([session("new", { lastEventAt: 20 }), session("old", { lastEventAt: 10 })]);
  const all = inboxSplitByKey(splits, "missing");
  assert.equal(all?.key, INBOX_ALL_SPLIT_KEY);
  assert.equal(repairInboxSelection(all, "old"), "old");
  assert.equal(repairInboxSelection(all, "removed"), "new");
  assert.equal(repairInboxSelection({ ...all!, sessions: [], count: 0 }, "old"), null);
});

test("selection repair preserves a persisted row until the first snapshot arrives", () => {
  assert.equal(repairInboxSelectionAfterSnapshot(false, null, "remembered"), "remembered");
  assert.equal(repairInboxSelectionAfterSnapshot(true, null, "remembered"), null);
});

test("displayed row movement clamps at the ends and repairs filtered-out selections", () => {
  const ids = ["first", "middle", "last"];
  assert.equal(inboxSelectionAfterMove(ids, "first", "previous"), "first");
  assert.equal(inboxSelectionAfterMove(ids, "first", "next"), "middle");
  assert.equal(inboxSelectionAfterMove(ids, "last", "next"), "last");
  assert.equal(inboxSelectionAfterMove(ids, "filtered-out", "next"), "first");
  assert.equal(inboxSelectionAfterMove(ids, null, "previous"), "last");
  assert.equal(inboxSelectionAfterMove([], "first", "next"), null);
});

test("archive selection advances into the removed slot including from the final row", () => {
  const ids = ["first", "middle", "last"];
  assert.equal(inboxSelectionAfterRemoval(ids, "first"), "middle");
  assert.equal(inboxSelectionAfterRemoval(ids, "middle"), "last");
  assert.equal(inboxSelectionAfterRemoval(ids, "last"), "middle");
  assert.equal(inboxSelectionAfterRemoval(["only"], "only"), null);
  assert.equal(inboxSelectionAfterRemoval(ids, "missing"), "first");
});

test("archive completion preserves unrelated mouse selection and newer keyboard navigation", () => {
  const ids = ["first", "middle", "last"];
  assert.deepEqual(inboxSelectionAfterArchive(ids, "middle", "first", "first"), {
    apply: false,
    sessionId: "first",
  });
  assert.deepEqual(inboxSelectionAfterArchive(ids, "middle", "middle", "last"), {
    apply: false,
    sessionId: "last",
  });
  assert.deepEqual(inboxSelectionAfterArchive(ids, "middle", "middle", "middle"), {
    apply: true,
    sessionId: "last",
  });
});

test("split cycling wraps in both directions and tolerates a removed active split", () => {
  const keys = [null, "alpha", "beta"];
  assert.equal(nextInboxSplitKey(keys, null, "next"), "alpha");
  assert.equal(nextInboxSplitKey(keys, "beta", "next"), null);
  assert.equal(nextInboxSplitKey(keys, null, "previous"), "beta");
  assert.equal(nextInboxSplitKey(keys, "removed", "next"), null);
  assert.equal(nextInboxSplitKey(keys, "removed", "previous"), "beta");
  assert.equal(nextInboxSplitKey([], "removed", "next"), "removed");
});

test("interaction order retains existing rows, removes vanished rows, and appends arrivals", () => {
  assert.deepEqual(
    reconcileInboxOrder(["selected", "older", "newest"], ["arrived", "newest", "selected"]),
    ["selected", "newest", "arrived"],
  );
});

test("successive arrivals append without moving an earlier arrival", () => {
  const afterFirst = extendInboxHeldOrder(["older", "newest"], ["arrival-1", "newest", "older"]);
  const afterSecond = extendInboxHeldOrder(afterFirst, ["arrival-2", "arrival-1", "newest", "older"]);
  assert.deepEqual(afterSecond, ["older", "newest", "arrival-1", "arrival-2"]);
  assert.deepEqual(reconcileInboxOrder(afterSecond, ["arrival-2", "arrival-1", "newest", "older"]), afterSecond);
});

test("a held order drops departed rows but keeps a vanished selection for repair", () => {
  const afterRemoval = extendInboxHeldOrder(["removed", "kept", "newest"], ["kept", "newest"], "removed");
  assert.deepEqual(afterRemoval, ["removed", "kept", "newest"]);
  // Once the selection has been repaired off the removed row, nothing pins the tombstone: a
  // day-long desktop lease must not accumulate one entry per departed session.
  assert.deepEqual(extendInboxHeldOrder(afterRemoval, ["kept", "newest", "arrival"], "kept"),
    ["kept", "newest", "arrival"]);
  assert.deepEqual(extendInboxHeldOrder(["gone-1", "gone-2"], ["kept"], null), ["kept"]);
});

test("interaction order uses current row data instead of freezing live content", () => {
  const current = [{ id: "older", status: "idle" }, { id: "newest", status: "idle" }];
  const next = [{ id: "newest", status: "needs-input" }, { id: "older", status: "failed" }];
  assert.deepEqual(reconcileInboxItems(current.map(({ id }) => id), next, ({ id }) => id), [
    { id: "older", status: "failed" },
    { id: "newest", status: "needs-input" },
  ]);
});

test("selection repair follows the held visual slot after external removal", () => {
  const held = ["first", "selected", "last"];
  assert.equal(repairInboxSelectionForHeldOrder(true, ["last", "first"], held, "selected"), "last");
  assert.equal(repairInboxSelectionForHeldOrder(true, ["first", "selected"], held, "last"), "selected");
  assert.equal(repairInboxSelectionForHeldOrder(true, ["last", "first"], held, "first"), "first");
  assert.equal(repairInboxSelectionForHeldOrder(true, ["hidden", "first"], ["first", "selected"], "selected"), "first");
  assert.equal(repairInboxSelectionForHeldOrder(false, [], held, "selected"), "selected");
  assert.equal(repairInboxSelectionForHeldOrder(true, ["third", "fourth"],
    ["first-tombstone", "selected", "third", "fourth"], "selected"), "third");
  assert.equal(repairInboxSelectionForHeldOrder(true, ["first", "last"], held, null, true), null,
    "a deliberately cleared selection must stay cleared");
});

test("approval keyboard intents require one exact semantic option and never guess", () => {
  const pending = {
    requestId: "approval",
    title: "Run command?",
    options: [
      { optionId: "yes", name: "Do It", kind: "allow_once" },
      { optionId: "no", name: "No Thanks", kind: "reject_once" },
      { optionId: "always", name: "Always", kind: "allow_always" },
    ],
  };
  assert.equal(approvalOptionForIntent(pending, "approve")?.optionId, "yes");
  assert.equal(approvalOptionForIntent(pending, "deny")?.optionId, "no");
  assert.equal(approvalOptionForIntent({ ...pending, options: pending.options.filter(({ kind }) => kind !== "reject_once") }, "deny"), null);
  assert.equal(approvalOptionForIntent({ ...pending, options: [...pending.options, { optionId: "also", name: "Also", kind: "allow_once" }] }, "approve"), null);
  assert.equal(approvalOptionForIntent({ ...pending, kind: "question", options: [] }, "deny"), null);
  assert.equal(approvalOptionForIntent(null, "approve"), null);
});

test("authentication approval is selected only when exactly one method is available", () => {
  const authentication = {
    requestId: "auth",
    title: "Choose Sign-In Method",
    kind: "authentication" as const,
    options: [
      { optionId: "browser", name: "Browser", kind: "allow_once" },
      { optionId: "cancel", name: "Cancel Sign-In", kind: "reject_once" },
    ],
  };
  assert.equal(approvalOptionForIntent(authentication, "approve")?.optionId, "browser");
  assert.equal(approvalOptionForIntent(authentication, "deny")?.optionId, "cancel");
  assert.equal(approvalOptionForIntent({
    ...authentication,
    options: [
      ...authentication.options,
      { optionId: "device", name: "Device Code", kind: "allow_once" },
    ],
  }, "approve"), null);
});

test("split ratio parsing clamps values and fails closed to 45 percent", () => {
  assert.equal(parseInboxSplitRatio(null), INBOX_SPLIT_RATIO_DEFAULT);
  assert.equal(parseInboxSplitRatio(""), INBOX_SPLIT_RATIO_DEFAULT);
  assert.equal(parseInboxSplitRatio("garbage"), INBOX_SPLIT_RATIO_DEFAULT);
  assert.equal(parseInboxSplitRatio("0.1"), INBOX_SPLIT_RATIO_MIN);
  assert.equal(parseInboxSplitRatio("0.9"), INBOX_SPLIT_RATIO_MAX);
  assert.equal(clampInboxSplitRatio(0.575), 0.575);
  // #2217 moved the default from 0.4; a ratio stored under the old default is still honored.
  assert.equal(parseInboxSplitRatio("0.4"), 0.4);
});

test("shouldRestoreInboxScroll only restores when collapsing out of the expanded view", () => {
  // Collapsing back from the expanded view: the list was unmounted, so restore.
  assert.equal(shouldRestoreInboxScroll({ expanded: true }, false), true);

  // Moving the selection with J/K while already collapsed. Restoring here would clobber the
  // scrollIntoView that moveSelection just performed and strand the highlighted row off-screen.
  assert.equal(shouldRestoreInboxScroll({ expanded: false }, false), false);

  // First run, before any surface has been recorded: nothing to restore to.
  assert.equal(shouldRestoreInboxScroll(null, false), false);

  // Opening the expanded view never restores the list position.
  assert.equal(shouldRestoreInboxScroll({ expanded: false }, true), false);
  assert.equal(shouldRestoreInboxScroll({ expanded: true }, true), false);
});


test("collapsed families keep working counts and defer review until all descendants finish", () => {
  const rows = [
    { session: session("parent") },
    { session: session("result", { parentSessionId: "parent", status: "completed", attention: {
      version: 1, humanActions: [], meaningfulAt: 1,
      result: { revision: "r1", at: 1, owner: "human" }, acknowledgedRevision: null } }) },
    { session: session("grandchild", { parentSessionId: "result", status: "running" }) },
    { session: session("queued", { parentSessionId: "parent", status: "queued" }) },
  ];
  const collapsed = threadInboxRows(rows, new Set(["parent"]));
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0]!.thread.children?.working, 2);
  assert.match(inboxThreadChildrenLabel(collapsed[0]!.thread.children!), /^2 Children · 2 Working$/);
  const stalled = threadInboxRows(rows, new Set(["parent"]));
  assert.equal(stalled[0]!.thread.children?.working, 2, "silence does not negate reported work");
  assert.match(inboxThreadChildrenLabel(stalled[0]!.thread.children!), /^2 Children · 2 Working$/);
  const stopped = threadInboxRows(rows.map((row) => ({ session: { ...row.session,
    status: "completed" as const } })), new Set(["parent"]));
  assert.equal(stopped[0]!.thread.children?.working, 0);
});


test("family review readiness waits for every descendant, including background work (#3328)", () => {
  const attention = { version: 1 as const, humanActions: [], meaningfulAt: 10,
    result: { revision: "result", at: 10, owner: "human" as const }, acknowledgedRevision: null };
  const parent = session("parent", { status: "idle", attention });
  const finished = session("finished", { status: "completed", parentSessionId: parent.id, attention });
  const nested = session("nested", { status: "idle", parentSessionId: parent.id });
  const child = session("child", { status: "running", parentSessionId: nested.id });
  const standalone = session("standalone", { status: "idle", attention: { ...attention,
    result: { ...attention.result, at: 1 } } });
  for (const work of [{ status: "running" as const }, { status: "idle" as const, backgroundWorkState: "running" as const },
    { status: "idle" as const, backgroundWorkState: "continuation_pending" as const }]) {
    const sessions = [parent, finished, nested, { ...child, ...work }, standalone];
    const ordered = sortInboxSessions(sessions);
    assert.equal(ordered[0]!.id, standalone.id, "an unfinished family is below a completed result");
    const rows = threadInboxRows(sessions.map((session) => ({ session })), new Set([parent.id]));
    const row = rows.find(({ session }) => session.id === parent.id)!;
    const family = row.thread.children!;
    assert.equal(family.hasActiveWork, true);
    assert.equal(family.followUpLabel, undefined, "a finished sibling does not make the family ready");
    assert.equal(family.working, 1);
    assert.match(inboxThreadChildrenLabel(family), /1 Working/);
    assert.equal(sessionRowStatus(parent, { familyWorking: family.hasActiveWork,
      familyFollowUpLabel: family.followUpLabel }).badge?.meta.label, "Children Working");
  }
  const rows = threadInboxRows([parent, finished, nested, { ...child, status: "completed" as const }]
    .map((session) => ({ session })), new Set());
  const family = rows[0]!.thread.children!;
  assert.equal(family.hasActiveWork, false);
  assert.equal(sessionRowStatus(parent, { familyWorking: family.hasActiveWork }).badge?.meta.label, "Ready for Review");
});

test("background child dots and working counts follow job and continuation transitions (#3328)", () => {
  for (const backgroundWorkState of ["running", "continuation_pending", "resumed", "orphaned", undefined] as const) {
    const rows = threadInboxRows([{ session: session("parent") },
      { session: session("child", { status: "idle", parentSessionId: "parent", backgroundWorkState }) }], new Set());
    const family = rows[0]!.thread.children!;
    const active = backgroundWorkState === "running" || backgroundWorkState === "continuation_pending";
    assert.equal(family.children[0]!.state, active ? "running" : "idle", String(backgroundWorkState));
    assert.equal(family.working, active ? 1 : 0, String(backgroundWorkState));
    assert.equal(family.hasActiveWork, active, String(backgroundWorkState));
    if (active) assert.match(family.children[0]!.statusLabel!, /Waiting on External Job|Follow-Up Pending/);
  }
});


test("filtered-out descendants still prevent family review readiness (#3328)", () => {
  const parent = session("parent");
  const child = session("child", { parentSessionId: parent.id, status: "idle", backgroundWorkState: "running" });
  const rows = threadInboxRows([{ session: parent }], new Set(), [parent, child]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.thread.children!.hasActiveWork, true);
  assert.equal(rows[0]!.thread.children!.working, 1);
  assert.equal(rows[0]!.thread.children!.children[0]!.state, "running");
});


test("an archived child does not reappear in the full-inventory family summary (#3328)", () => {
  const parent = session("parent");
  const child = session("child", { parentSessionId: parent.id, status: "completed", archived: true });
  assert.equal(threadInboxRows([{ session: parent }], new Set(), [parent, child])[0]!.thread.children, null);
});


test("a hidden child contributes status without creating an expandable empty thread (#3328)", () => {
  const parent = session("parent");
  const child = session("child", { parentSessionId: parent.id, status: "running" });
  const row = threadInboxRows([{ session: parent }], new Set([parent.id]), [parent, child])[0]!;
  assert.equal(row.thread.children!.visibleCount, 0);
  assert.equal(row.thread.children!.hasActiveWork, true);
  assert.equal(row.thread.collapsed, false);
});

test("project and reminder ordering use children outside the visible split (#3328)", () => {
  const attention = { version: 1 as const, humanActions: [], meaningfulAt: 10,
    result: { revision: "r", at: 10, owner: "human" as const }, acknowledgedRevision: null };
  const parent = session("parent", { status: "idle", projectId: "alpha", attention });
  const child = session("child", { status: "idle", projectId: "beta", parentSessionId: parent.id, backgroundWorkState: "running" });
  const result = session("result", { status: "idle", projectId: "alpha", attention: { ...attention,
    result: { ...attention.result, at: 1 } } });
  const splits = deriveInboxSplits([parent, child, result], new Set(), new Set(), [project("alpha"), project("beta")], true);
  const alpha = splits.find((split) => split.name === "alpha")!;
  assert.deepEqual(alpha.sessions.map(({ id }) => id), ["result", "parent"]);
  assert.deepEqual(sortSessionsForReminders(alpha.sessions, new Map(), "ordinary", new Set(), [parent, child, result])
    .map(({ id }) => id), ["result", "parent"]);
});
