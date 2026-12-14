import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { PROTOCOL_VERSION, SESSION_SUMMARY_UI_PROTOCOL, DEFAULT_ORCHESTRATOR_DEFAULTS, sessionCampaignRequests, campaignHumanAttentionAdded, type SessionView } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { Hub, MAX_UI_BUFFERED_BYTES, serializeUiSnapshot, type Socket } from "./hub.js";
import { LOCAL_OWNER_USER_ID, PERSONAL_ORGANIZATION_ID, type HumanPrincipal, type AgentPrincipal } from "./identity.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { withSessionCommandPermissions } from "./session-command-permissions.js";
import { registerVisibleCampaignChildrenHook } from "./visible-campaign-children-hook.js";
import { registerSessionLookupRoute } from "./session-lookup-route.js";

export const sessionListPrincipal: HumanPrincipal = {
  kind: "human", actorId: LOCAL_OWNER_USER_ID, userId: LOCAL_OWNER_USER_ID, userName: "Synthetic Owner",
  organizationId: PERSONAL_ORGANIZATION_ID, organizationName: "Synthetic", role: "owner",
  deviceId: null, localBootstrap: true,
};

export function seedSessionList(db: ControlPlaneDb, count: number): void {
  db.registerRunner({ runnerId: "r", hostname: "synthetic", os: "linux", version: "test", workspaces: [], agents: [] },1,PROTOCOL_VERSION);
  for (let index=0; index<count; index++) db.createSession({
      id: `s-${index}`, runnerId: "r", workspaceId: null, agentId: null, title: `Synthetic Session ${index}`,
      useWorktree: false, driver: "codex-app-server", config: {}, now: index+1,
  });
}

/** Count every SQLite `prepare()` and statement execution across `ControlPlaneDb` and its satellite stores. */
function instrumentSqliteConnection(db: ControlPlaneDb): {
  reset(): void;
  prepares(): number;
  executions(): number;
  reviewRows(): number;
} {
  let prepareCount = 0;
  let execCount = 0;
  let reviewRowsReturned = 0;
  const wrapStmt = (statement: Record<string, unknown>, isReviewQuery = false): void => {
    if (statement.__instrumented) return;
    statement.__instrumented = true;
    for (const method of ["all", "get", "run"] as const) {
      const original = statement[method];
      if (typeof original !== "function") continue;
      statement[method] = (...args: unknown[]) => {
        execCount++;
        const result = (original as (...a: unknown[]) => unknown).apply(statement, args);
        if (isReviewQuery && method === "all" && Array.isArray(result)) reviewRowsReturned += result.length;
        return result;
      };
    }
  };
  const inspectMap = (map: unknown, isReviewStore = false): void => {
    if (!(map instanceof Map)) return;
    for (const value of map.values()) {
      if (value && typeof value === "object") {
        wrapStmt(value as Record<string, unknown>, isReviewStore);
      }
    }
  };
  const internal = db as unknown as {
    db: DatabaseSync;
    stmts: Map<string, unknown>;
    arrayStmts: Map<string, unknown>;
    reviewSessions: { sql: DatabaseSync; statements: Map<string, unknown> };
    reviewSettings: { sql: DatabaseSync; statements: Map<string, unknown> };
    pullRequestWatches: { sql: DatabaseSync; statements: Map<string, unknown> };
  };
  inspectMap(internal.stmts);
  inspectMap(internal.arrayStmts);
  inspectMap(internal.reviewSessions.statements, true);
  inspectMap(internal.reviewSettings.statements);
  inspectMap(internal.pullRequestWatches.statements);
  const origPrepare = internal.db.prepare.bind(internal.db);
  const wrapDbProxy = (isReviewStore: boolean): DatabaseSync => new Proxy(internal.db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          prepareCount++;
          const st = origPrepare(sql);
          return new Proxy(st, {
            get(stmtTarget, member) {
              const value = Reflect.get(stmtTarget, member, stmtTarget);
              if (typeof value !== "function") return value;
              if (member === "all" || member === "get" || member === "run") {
                return (...args: unknown[]) => {
                  execCount++;
                  const result = Reflect.apply(value, stmtTarget, args);
                  if (isReviewStore && member === "all" && Array.isArray(result)) reviewRowsReturned += result.length;
                  return result;
                };
              }
              return value.bind(stmtTarget);
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const wrappedDb = wrapDbProxy(false);
  internal.db = wrappedDb;
  internal.reviewSessions.sql = wrapDbProxy(true);
  internal.reviewSettings.sql = wrappedDb;
  internal.pullRequestWatches.sql = wrappedDb;
  return {
    reset() { prepareCount = 0; execCount = 0; reviewRowsReturned = 0; },
    prepares() { return prepareCount; },
    executions() { return execCount; },
    reviewRows() { return reviewRowsReturned; },
  };
}

test("summary SQL count stays constant and heavy fields remain on detail", () => {
  const measure = (count: number) => {
    const db = ControlPlaneDb.open(":memory:");
    try {
      seedSessionList(db, count);
      db.raw().prepare("UPDATE sessions SET agent_capabilities=?, worktrees=? WHERE id='s-0'")
        .run(JSON.stringify({ slashCommands: [{ name: "large", description: "x".repeat(1_000_000) }] }), "[]");
      // Warm statement caches BEFORE instrumenting so the spy also proves executions on pre-cached
      // statements are observed through the retry proxy.
      db.listSessionSummaries(sessionListPrincipal);
      const spy = instrumentSqliteConnection(db);
      const summaries = db.listSessionSummaries(sessionListPrincipal);
      const result = { prepares: spy.prepares(), executions: spy.executions(), summaries };
      assert.equal(result.summaries.length, count);
      const row = result.summaries.find((session) => session.id === "s-0")!;
      assert.equal(row.projection, "summary");
      assert.equal(row.agentCapabilities, undefined);
      assert.equal(row.worktrees, undefined);
      assert.ok(JSON.stringify(row).length < 4000);
      assert.equal(db.getSession("s-0")!.agentCapabilities?.slashCommands?.[0]?.description?.length, 1_000_000);
      // Pin own-property presence parity for optional fields initialized to undefined vs conditionally omitted.
      for (const key of [
        "worktrees", "stopOperation", "archiveStatus", "archiveOperation", "costSource",
        "maxToolCalls", "maxToolCallsStep", "toolCallCount", "providerAccountId", "resolvedModel",
      ]) {
        assert.equal(Object.hasOwn(row, key), true, `expected summary to own optional key ${key}`);
      }
      for (const key of [
        "providerProfileId", "providerHomeWait", "worktreeSwitch", "kind", "review",
        "reviewRuns", "reviewPolicy", "pullRequestWatch", "waits", "archivedAt", "historyPruned", "liveUsage",
      ]) {
        assert.equal(Object.hasOwn(row, key), false, `expected summary to omit conditional key ${key} when absent`);
      }
      return { prepares: result.prepares, executions: result.executions };
    } finally { db.close(); }
  };
  const small = measure(20);
  const large = measure(2000);
  assert.equal(small.prepares, 0, "warm summary reads must reuse cached prepared statements");
  assert.equal(large.prepares, 0, "warm summary reads must reuse cached prepared statements");
  assert.ok(small.executions >= 6, `expected pre-cached statements to be counted, got ${small.executions}`);
  assert.equal(large.executions, small.executions, "summary SQL execution count must be independent of session count");
  assert.ok(large.executions <= 11, `expected <= 11 total SQL executions, got ${large.executions}`);
});

test("summary review projection scopes reads to in-scope sessions while keeping all requester history", () => {
  const measureReviewTransfer = (unrelatedCompletedReviews: number) => {
    const db = ControlPlaneDb.open(":memory:");
    try {
      seedSessionList(db, 3);
      db.createSession({
        id: "archived-requester", runnerId: "r", workspaceId: null, agentId: null, title: "Archived Requester",
        useWorktree: false, driver: "codex-app-server", config: {}, now: 500,
      });
      db.setSessionArchived("archived-requester", true, 501);
      for (let i = 0; i < unrelatedCompletedReviews; i++) {
        const reviewId = `unrelated-rev-${i}`;
        db.createReviewSession({
          id: reviewId, runnerId: "r", workspaceId: null, agentId: null, title: `Unrelated ${i}`,
          useWorktree: false, driver: "claude-code", config: {}, now: 600 + i,
          parentSessionId: "archived-requester",
        }, {
          requesterSessionId: "archived-requester",
          pullRequest: { repository: "owner/repo", number: i + 1 },
          headSha: "b".repeat(40),
          reviewer: "claude-code",
        });
        db.setSessionArchived(reviewId, true, 700 + i);
      }
      // Two historical reviews (one archived, one live) for in-scope requester s-0 must both count in reviewRuns.
      db.createReviewSession({
        id: "in-scope-archived-rev", runnerId: "r", workspaceId: null, agentId: null, title: "Old Review",
        useWorktree: false, driver: "claude-code", config: {}, now: 2000,
        parentSessionId: "s-0",
      }, {
        requesterSessionId: "s-0",
        pullRequest: { repository: "owner/repo", number: 99 },
        headSha: "c".repeat(40),
        reviewer: "claude-code",
      });
      db.reviewSessions.abandon("in-scope-archived-rev", "superseded", 2001, false);
      db.setSessionArchived("in-scope-archived-rev", true, 2002);
      db.createReviewSession({
        id: "in-scope-live-rev", runnerId: "r", workspaceId: null, agentId: null, title: "Live Review",
        useWorktree: false, driver: "claude-code", config: {}, now: 2003,
        parentSessionId: "s-0",
      }, {
        requesterSessionId: "s-0",
        pullRequest: { repository: "owner/repo", number: 99 },
        headSha: "d".repeat(40),
        reviewer: "claude-code",
      });

      const spy = instrumentSqliteConnection(db);
      const summaries = db.listSessionSummaries(sessionListPrincipal);
      const s0 = summaries.find((s) => s.id === "s-0")!;
      assert.deepEqual(s0.reviewRuns, { count: 2, active: 1, updatedAt: 2003 });
      assert.equal(summaries.find((s) => s.id === "in-scope-live-rev")!.kind, "review");
      assert.equal(summaries.find((s) => s.id === "in-scope-archived-rev"), undefined);
      return spy.reviewRows();
    } finally { db.close(); }
  };

  const baselineRows = measureReviewTransfer(0);
  const crowdedRows = measureReviewTransfer(150);
  assert.equal(baselineRows, 2, "only the 1 live review link + 1 aggregated requester summary row should transfer");
  assert.equal(crowdedRows, baselineRows, "unrelated archived review history must not transfer during summary reads");
});

test("summary review, policy, watch, wait, and archived-ancestor projections match detail with constant SQL", () => {
  const runScenario = (extraSessions: number) => {
    const db = ControlPlaneDb.open(":memory:");
    try {
      seedSessionList(db, extraSessions);
      const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
      db.createSession({
        id: "archived-root", runnerId: "r", workspaceId: null, agentId: null, title: "Archived Root",
        useWorktree: false, driver: "codex-app-server", config: {}, now: 10_000,
        role: "orchestrator", orchestratorPolicy: policy,
      });
      db.setSessionArchived("archived-root", true, 10_001);
      db.createSession({
        id: "requester", runnerId: "r", workspaceId: null, agentId: null, title: "Requester",
        useWorktree: false, driver: "codex-app-server", config: {}, now: 10_002,
        parentSessionId: "archived-root",
        reviewPolicyCapture: {
          fields: { reviewHarness: "claude-code", reviewModel: null, reviewEffort: "high", reviewRoundBudget: 4 },
          implementer: { driver: "codex-app-server", agentId: "codex", context: { kind: "native" } },
        },
      });
      db.createReviewSession({
        id: "review-active", runnerId: "r", workspaceId: null, agentId: null, title: "Review Active",
        useWorktree: false, driver: "claude-code", config: {}, now: 10_003,
        parentSessionId: "requester",
      }, {
        requesterSessionId: "requester",
        pullRequest: { repository: "owner/repo", number: 42 },
        headSha: "a".repeat(40),
        reviewer: "claude-code",
      });
      db.pullRequestWatches.register({
        watchId: "watch_12345678",
        sessionId: "requester",
        runnerId: "r",
        repository: "owner/repo",
        number: 42,
        headSha: "a".repeat(40),
        now: 10_004,
      });
      db.sessionWaits.report("requester", {
        waitId: "wait_12345678",
        kind: "wait_pull_request",
        state: "active",
        target: { kind: "pull_request", repository: "owner/repo", number: 42 },
        elapsedMs: 1_000,
        remainingMs: 30_000,
        intervalMs: 5_000,
      }, 10_005, () => false);
      db.appendEvent("requester", { kind: "agent_message", text: "Done", final: true }, 10_006);
      db.appendEvent("requester", { kind: "agent_response_completed" }, 10_007);

      const spy = instrumentSqliteConnection(db);
      db.listSessionSummaries(sessionListPrincipal);
      spy.reset();
      const summaries = db.listSessionSummaries(sessionListPrincipal);
      const prepares = spy.prepares();
      const executions = spy.executions();

      for (const id of ["requester", "review-active"]) {
        const summary = summaries.find((s) => s.id === id)!;
        const detail = db.getSession(id)!;
        assert.equal(summary.kind, detail.kind);
        assert.deepEqual(summary.review, detail.review);
        assert.deepEqual(summary.reviewRuns, detail.reviewRuns);
        assert.deepEqual(summary.reviewPolicy, detail.reviewPolicy);
        assert.deepEqual(summary.pullRequestWatch, detail.pullRequestWatch);
        assert.deepEqual(summary.waits, detail.waits);
        assert.deepEqual(summary.attention?.result?.owner, detail.attention?.result?.owner);
      }
      assert.equal(summaries.find((s) => s.id === "requester")!.attention?.result?.owner, "orchestrator",
        "archived orchestrator parent must still be resolved via missing-ancestry CTE");
      assert.equal(summaries.find((s) => s.id === "requester")!.reviewRuns?.count, 1);
      assert.equal(summaries.find((s) => s.id === "requester")!.reviewPolicy?.reviewHarness, "claude-code");
      assert.equal(summaries.find((s) => s.id === "requester")!.pullRequestWatch?.watchId, "watch_12345678");
      assert.equal(summaries.find((s) => s.id === "requester")!.waits?.[0]?.waitId, "wait_12345678");
      assert.equal(summaries.find((s) => s.id === "review-active")!.kind, "review");
      assert.equal(summaries.find((s) => s.id === "review-active")!.review?.requesterSessionId, "requester");

      // Also verify json_array fallback path produces identical summaries when setReturnArrays is absent.
      (db as unknown as { returnArraysSupported: boolean }).returnArraysSupported = false;
      const fallback = db.listSessionSummaries(sessionListPrincipal);
      assert.deepEqual(fallback, summaries);
      return { prepares, executions };
    } finally { db.close(); }
  };

  const small = runScenario(20);
  const large = runScenario(250);
  assert.equal(small.prepares, 0);
  assert.equal(large.prepares, 0);
  assert.equal(large.executions, small.executions, "SQL count must remain constant with reviews, policies, watches, and archived parents");
  assert.ok(large.executions <= 12, `expected <= 12 total SQL executions, got ${large.executions}`);
});

test("summary snapshots retain live hold and turn state while detail retains heavy queued prompts", async () => {
  const db=ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,1);
    const hub=new Hub(db);
    const runner={ send() {} };
    hub.attachRunner("r",runner);
    hub.setSessionQueue("s-0",[{ id: "queued",text: "x".repeat(1_000_000) }],true,"turn-1");
    const read=async () => {
      const frames: string[]=[];
      let complete=false;
      hub.addUiClient({ send(data) { frames.push(data); if (JSON.parse(data).complete) complete=true; } },{
        principal: sessionListPrincipal,deviceId: null,uiProtocolVersion: PROTOCOL_VERSION,close() { assert.fail("closed"); },
      });
      while (!complete) await new Promise<void>((resolve) => setImmediate(resolve));
      return frames.flatMap((frame) => JSON.parse(frame).sessions)[0];
    };
    const summary=await read();
    assert.equal(summary.activeTurnId,"turn-1");
    assert.equal(summary.queueHeld,true);
    assert.equal(summary.queued,undefined,"prompt bodies remain detail-only");
    const detail=hub.withQueue(db.getSession("s-0")!);
    assert.equal(detail.activeTurnId,"turn-1");
    assert.equal(detail.queueHeld,true);
    assert.equal(detail.queued![0]!.text.length,1_000_000);
    hub.detachRunner("r",runner);
    const offline=await read();
    assert.equal(offline.queueHeld,false,"runner detach invalidates the cached live overlay");
    assert.equal(offline.activeTurnId,undefined);
  } finally { db.close(); }
});

test("a verified-complete Full Control root's hub snapshot row carries its campaign status without a projection (#2940)", async () => {
  const db=ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,0);
    const policy=resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS,"system_default");
    policy.behavior.completion="retain";
    policy.issueScope={ repository: "owner/repo",issueNumbers: [12],revision: 1,authorizedByUserId: LOCAL_OWNER_USER_ID,authorizedAt: 1 };
    policy.issueNumbers=[12];
    db.createSession({ id: "campaign",runnerId: "r",workspaceId: null,agentId: null,title: "Campaign",useWorktree: false,
      driver: "codex-app-server",config: { permissionMode: "orchestrator" },orchestratorPolicy: policy,
      parentControlPolicy: { decisions: { ...DEFAULT_ORCHESTRATOR_DEFAULTS.delegation.decisions } },now: 1 });
    assert.equal(db.updateSessionCampaignControl("campaign",{ mode: "full_control",boundary: { version: 1,revision: 2,issueScopeRevision: 1,
      repository: "owner/repo",objective: "Deliver #12",authorizedByUserId: LOCAL_OWNER_USER_ID,authorizedAt: 2,
      operations: ["implementation_question"],delegatablePolicyIds: [] } },1,2),true);
    db.createSession({ id: "child",runnerId: "r",workspaceId: null,agentId: null,title: "Child",useWorktree: false,
      driver: "codex-app-server",config: {},parentSessionId: "campaign",now: 2 });
    db.updateSessionStatus("child","idle",3);
    const report=db.appendEvent("child",{ kind: "agent_message",text: "Report",final: true },4);
    db.verifyCampaignChildReport("campaign","child",report.seq,5);
    // A queued or running root is live work (#4146); the campaign is complete once it is idle.
    db.updateSessionStatus("campaign","idle",6);
    const frames: string[]=[];
    let complete=false;
    new Hub(db).addUiClient({ send(data) { frames.push(data); if (JSON.parse(data).complete) complete=true; } },{
      principal: sessionListPrincipal,deviceId: null,uiProtocolVersion: PROTOCOL_VERSION,close() { assert.fail("closed"); },
    });
    while (!complete) await new Promise<void>((resolve) => setImmediate(resolve));
    const rows: SessionView[]=frames.flatMap((frame) => JSON.parse(frame).sessions ?? []);
    const campaign=rows.find((session) => session.id==="campaign")!;
    assert.equal(campaign.projection,"summary");
    assert.equal(campaign.orchestratorCampaign,undefined,"summaries still carry no campaign projection");
    assert.equal(campaign.fullControlCampaignStatus,"verified_complete");
    assert.equal(campaign.fullControlCampaignStatus,db.campaignProjection("campaign")!.status);
    assert.equal(rows.find((session) => session.id==="child")!.fullControlCampaignStatus,undefined);
  } finally { db.close(); }
});

test("team membership changes invalidate cached REST JSON, including other SQLite connections", () => {
  const directory = mkdtempSync(join(tmpdir(), "session-summary-access-"));
  const path = join(directory, "sessions.db");
  const db = ControlPlaneDb.open(path);
  const external = new DatabaseSync(path);
  try {
    seedSessionList(db, 1);
    db.createIdentityTeam({ teamId: "team", organizationId: PERSONAL_ORGANIZATION_ID,
      name: "Synthetic Team", memberUserIds: [LOCAL_OWNER_USER_ID], now: 1 });
    db.raw().prepare("UPDATE session_ownership SET owner_kind='team',owner_id='team' WHERE session_id='s-0'").run();
    const member = { ...sessionListPrincipal, role: "operator" as const };
    assert.equal(JSON.parse(db.sessionListJsonForPrincipal(member)).sessions.length, 1);
    external.prepare("DELETE FROM identity_team_members WHERE team_id='team'").run();
    assert.equal(JSON.parse(db.sessionListJsonForPrincipal(member)).sessions.length, 0);
    db.updateIdentityTeamMembers({ teamId: "team", organizationId: PERSONAL_ORGANIZATION_ID,
      memberUserIds: [LOCAL_OWNER_USER_ID], now: 2 });
    assert.equal(JSON.parse(db.sessionListJsonForPrincipal(member)).sessions.length, 1);
    assert.equal(JSON.parse(db.sessionListJsonForPrincipal({ ...member, userId: "outsider" })).sessions.length, 0);
  } finally { external.close(); db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("access loss between snapshot pages closes the stream before sending private rows", async () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db, 2);
    const frames: string[] = [];
    let next: (() => void) | undefined;
    let closed: number | undefined;
    const hub = new Hub(db);
    hub.addUiClient({ asyncDelivery: true, send(data, done) { frames.push(data); next = done; } }, {
      principal: { ...sessionListPrincipal, role: "operator" }, deviceId: null,
      uiProtocolVersion: PROTOCOL_VERSION, close(code) { closed = code; },
    });
    while (!frames.length && closed === undefined) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(JSON.parse(frames[0]!).type, "snapshot");
    db.raw().prepare("UPDATE session_ownership SET owner_id='outsider' WHERE session_id='s-0'").run();
    next?.();
    assert.equal(closed, 1012);
    assert.equal(frames.length, 1, "no captured authorized page is sent after access loss");
  } finally { db.close(); }
});

test("ordinary session writes between snapshot pages do not interrupt a reconnect", async () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,2);
    const frames: string[] = [];
    let next: (() => void) | undefined;
    const hub = new Hub(db);
    hub.addUiClient({ asyncDelivery: true,send(data,done) { frames.push(data); next=done; } }, {
      principal: sessionListPrincipal,deviceId: null,uiProtocolVersion: PROTOCOL_VERSION,
      close() { assert.fail("ordinary writes must not close a still-authorized inventory"); },
    });
    while (!frames.length) await new Promise<void>((resolve) => setImmediate(resolve));
    db.createSession({ id: "new",runnerId: "r",workspaceId: null,agentId: null,title: "New",
      useWorktree: false,driver: "codex-app-server",config: {},now: 3 });
    db.setSessionArchived("s-0",true,4);
    next?.();
    assert.equal(JSON.parse(frames.at(-1)!).complete,true);
    assert.equal(frames.flatMap((frame) => JSON.parse(frame).sessions).length,2);
  } finally { db.close(); }
});

test("live rows queued during snapshot preparation retain visibility for later removals", async () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,2000);
    const frames: string[] = [];
    const hub = new Hub(db);
    let complete=false;
    hub.addUiClient({ send(data) { frames.push(data); if (JSON.parse(data).complete) complete=true; } }, {
      principal: sessionListPrincipal,deviceId: null,uiProtocolVersion: PROTOCOL_VERSION,
      close() { assert.fail("closed"); },
    });
    db.createSession({ id: "new",runnerId: "r",workspaceId: null,agentId: null,title: "New",
      useWorktree: false,driver: "codex-app-server",config: {},now: 3000 });
    hub.sessionChanged(db.getSession("new")!,false);
    while (!complete) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(frames.some((frame) => { const msg=JSON.parse(frame); return msg.type === "session_upsert" && msg.session.id === "new"; }));
    hub.sessionRemoved("new",false);
    assert.ok(frames.some((frame) => { const msg=JSON.parse(frame); return msg.type === "session_removed" && msg.sessionId === "new"; }));
  } finally { db.close(); }
});

test("reminder inventories use one authorized read and preserve archived and team boundaries", async () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,2000);
    for (let index=0;index<2000;index++) db.setSessionReminder({ sessionId: `s-${index}`,userId: LOCAL_OWNER_USER_ID,
      scheduledFor: 10000,timeZone: "UTC",originalExpression: "Synthetic",wakePolicy: "regardless",now: 1 });
    db.createIdentityTeam({ teamId: "team",organizationId: PERSONAL_ORGANIZATION_ID,name: "Team",
      memberUserIds: [LOCAL_OWNER_USER_ID],now: 1 });
    db.raw().prepare("UPDATE session_ownership SET owner_kind='team',owner_id='team' WHERE session_id='s-0'").run();
    db.raw().prepare("UPDATE session_ownership SET owner_id='outsider' WHERE session_id='s-1'").run();
    db.setSessionArchived("s-0",true,2);
    const member = { ...sessionListPrincipal,role: "operator" as const };
    const source = db as unknown as { stmt(sql: string): unknown };
    const original = source.stmt.bind(db);
    let queries=0;
    source.stmt = (sql) => { queries++; return original(sql); };
    const reminders = db.listSessionRemindersForPrincipal(LOCAL_OWNER_USER_ID,member);
    assert.equal(queries,1);
    assert.equal(reminders.length,1999);
    assert.ok(reminders.some((reminder) => reminder.sessionId === "s-0"),"archiving does not discard a reminder");
    assert.ok(!reminders.some((reminder) => reminder.sessionId === "s-1"));
    db.canAccessSession = () => { assert.fail("connect must not check each reminder"); };
    let complete=false;
    new Hub(db).addUiClient({ send(data) { if (JSON.parse(data).complete) complete=true; } }, {
      principal: member,deviceId: null,uiProtocolVersion: PROTOCOL_VERSION,close() { assert.fail("closed"); },
    });
    while (!complete) await new Promise<void>((resolve) => setImmediate(resolve));
    db.updateIdentityTeamMembers({ teamId: "team",organizationId: PERSONAL_ORGANIZATION_ID,memberUserIds: [],now: 3 });
    assert.equal(db.listSessionRemindersForPrincipal(LOCAL_OWNER_USER_ID,member).length,1998);
  } finally { db.close(); }
});

test("summary holds retain owed decision resumes and live capacity matches detail", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,3);
    db.raw().prepare("UPDATE sessions SET parent_session_id='s-0' WHERE id IN ('s-1','s-2')").run();
    db.raw().prepare("UPDATE sessions SET status='completed' WHERE id='s-2'").run();
    db.raw().prepare("UPDATE sessions SET queue_hold=? WHERE id='s-0'").run(JSON.stringify({
      kind: "provider_account_switch",holdId: "hold",since: 10,target: "Synthetic",queuedPrompts: 2,
      unfinishedBackgroundJobs: 1,
    }));
    db.raw().prepare(`INSERT INTO workflow_decisions(request_id,occurrence_id,session_id,controlling_session_id,
      category,resource_key,resource_snapshot,resource_digest,policy_revision,authority,status,created_at,
      resolved_at,resume_state,resume_updated_at)
      VALUES ('request','occurrence','s-0','s-0','implementation_question','key','{}','digest',1,'human','approved',1,2,'held',3)`).run();
    const summary = db.listSessionsForPrincipal(sessionListPrincipal).find((row) => row.id === "s-0")!;
    const detail = withSessionCommandPermissions(db,sessionListPrincipal,db.getSession("s-0")!);
    assert.deepEqual(summary.holds,detail.holds);
    assert.deepEqual(summary.liveChildCapacity,detail.liveChildCapacity);
    assert.equal(summary.holds?.[0]?.heldResumes?.[0]?.occurrenceId,"occurrence");
  } finally { db.close(); }
});

test("summary worktrees retain one active branch and PR identity without setup or other inventories", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,1);
    db.raw().prepare("UPDATE sessions SET use_worktree=1,worktree_path='/active',worktrees=? WHERE id='s-0'").run(JSON.stringify([
      { id: "other",path: "/other",branch: "other",source: "created" },
      { id: "active",path: "/active",branch: "feature",source: "created",baseRef: "release",defaultBranch: "main",
        pullRequest: { url: "https://github.com/example/synthetic/pull/1",state: "merged" },
        setup: { status: "completed",output: "x".repeat(1_000_000) } },
    ]));
    const summary=db.listSessionSummaries(sessionListPrincipal)[0]!;
    assert.deepEqual(summary.worktrees,[{ id: "active",path: "/active",branch: "feature",source: "created",
      baseRef: "release",defaultBranch: "main",pullRequest: { url: "https://github.com/example/synthetic/pull/1",state: "merged" } }]);
    assert.equal(db.getSession("s-0")!.worktrees?.length,2);
    assert.ok(JSON.stringify(summary).length<4000);
  } finally { db.close(); }
});

test("summary child owners preserve ambiguous and duplicate request identity", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db, 1);
    for (const [now, parentToolUseId] of [[2, "parent-a"], [3, "parent-b"]] as const) {
      db.appendEvent("s-0", { kind: "tool_call", toolCallId: "duplicate", parentToolUseId,
        title: "Task", toolKind: "agent", status: "running", subagentName: "Unsafe" }, now);
    }
    db.setPendingApproval("s-0", { requestId: "first", ownerToolUseId: "duplicate", title: "Allow?", options: [],
      additionalRequests: [{ requestId: "second", ownerToolUseId: "duplicate", title: "Allow?", options: [] }] });
    assert.deepEqual(db.listSessionSummaries(sessionListPrincipal)[0]!.attentionOwners,
      db.getSession("s-0")!.attentionOwners);
  } finally { db.close(); }
});

test("background summary recovery and observation metadata match the detail's actionable deliveries", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db, 1);
    db.updateSessionFromSnapshot("s-0", { ...db.getSession("s-0")!, config: {}, seq: 0,
      backgroundWorkState: "running", backgroundJobs: [
        { id: "shell", parentTurnId: "turn", runnerId: "r", workspaceId: null, launchType: "shell",
          registeredAt: 100, terminalStatus: "completed", terminalObservedAt: 110, continuationRequired: true },
        { id: "monitor", parentTurnId: "turn", runnerId: "r", workspaceId: null, launchType: "monitor", registeredAt: 100 },
      ] }, 200);
    const summary = db.listSessionSummaries(sessionListPrincipal)[0]!;
    const detail = db.getSession("s-0")!;
    assert.deepEqual(summary.backgroundDeliveries, detail.backgroundDeliveries);
    assert.deepEqual(summary.attention?.humanActions, detail.attention?.humanActions);
    const legacyFrames: string[] = [];
    new Hub(db).addUiClient({ send(data) { legacyFrames.push(data); } }, {
      principal: sessionListPrincipal, deviceId: null, uiProtocolVersion: SESSION_SUMMARY_UI_PROTOCOL - 1, close() { assert.fail("legacy closed"); },
    });
    assert.equal(legacyFrames.length, 1);
    assert.equal(JSON.parse(legacyFrames[0]!).sessions[0].projection, undefined);
  } finally { db.close(); }
});

test("summary audiences, ownership verdicts, result acknowledgments and delegated requests match detail", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,3);
    db.raw().prepare("INSERT INTO session_role_conversions(session_id,conversion_id,command,state,created_at) VALUES ('s-1','conversion',?,'preparing',1)")
      .run(JSON.stringify({ targetRole: "orchestrator" }));
    assert.deepEqual(db.listSessionSummaries(sessionListPrincipal).find((session) => session.id === "s-1")!.roleConversion,
      { targetRole: "orchestrator", phase: "preparing" });
    db.raw().prepare("UPDATE session_ownership SET owner_kind='user',owner_id='other' WHERE session_id='s-2'").run();
    const member = { ...sessionListPrincipal,role: "operator" as const };
    assert.deepEqual(db.listSessionsForPrincipal(member).map((s) => s.id),["s-1","s-0"]);
    for (const row of db.listSessionsForPrincipal(sessionListPrincipal)) {
      assert.deepEqual(row.commandPermissions,withSessionCommandPermissions(db,sessionListPrincipal,db.getSession(row.id)!).commandPermissions);
    }
    db.appendEvent("s-0",{ kind: "agent_message", text: "Result",final: true },10);
    db.appendEvent("s-0",{ kind: "agent_response_completed" },11);
    const revision = db.getSession("s-0")!.attention!.result!.revision;
    db.acknowledgeSessionResult("s-0",LOCAL_OWNER_USER_ID,revision,12);
    assert.deepEqual(db.listSessionsForPrincipal(member).find((s) => s.id === "s-0")!.attention,
      db.sessionAttentionForUser(db.getSession("s-0")!,LOCAL_OWNER_USER_ID).attention);
    db.createSession({ id: "parent", runnerId: "r", workspaceId: null, agentId: null,title: "Parent",useWorktree: false,
      driver: "codex-app-server",config: {},now: 13,role: "orchestrator",
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS,"system_default") });
    db.raw().prepare("UPDATE sessions SET parent_session_id='parent' WHERE id='s-0'").run();
    db.raw().prepare("UPDATE sessions SET parent_control='questions_and_approvals' WHERE id='parent'").run();
    db.setPendingApproval("s-0",{ requestId: "q",kind: "question", title: "Question",options: [],
      questions: [{ id: "q",question: "Which implementation?",options: [] }] });
    const summary = db.listSessionsForPrincipal(member).find((s) => s.id === "s-0")!;
    assert.deepEqual(summary.pendingRequestOwners,db.getSession("s-0")!.pendingRequestOwners);
    assert.equal(summary.pendingApproval?.requestId,"q");
    assert.equal(summary.pendingApproval?.questions,undefined);
    assert.equal(summary.attention?.result?.owner,"orchestrator");
    db.raw().prepare("UPDATE sessions SET parent_session_id='parent' WHERE id IN ('s-1','s-2')").run();
    db.setPendingApproval("s-2",{ requestId: "private",kind: "authentication",title: "Private sign-in",options: [] });
    db.raw().prepare(`INSERT INTO workflow_decisions(request_id,occurrence_id,session_id,controlling_session_id,
      category,resource_key,resource_snapshot,resource_digest,policy_revision,authority,status,created_at)
      VALUES ('gate','gate-occurrence','s-1','parent','implementation_question','key','{}','digest',1,'human','pending',14)`).run();
    const memberRequests=db.listSessionSummaries(member).find((row) => row.id === "parent")!.campaignRequests!;
    assert.deepEqual({ human: memberRequests.human,orchestrator: memberRequests.orchestrator },
      { human: 1,orchestrator: 1 },"campaign counts exclude private children but retain authorized typed/provider requests");
    const ownerRequests=db.listSessionSummaries(sessionListPrincipal).find((row) => row.id === "parent")!.campaignRequests!;
    assert.deepEqual({ human: ownerRequests.human,orchestrator: ownerRequests.orchestrator },
      { human: 2,orchestrator: 1 });
    assert.equal(memberRequests.humanRequestTokens!.length,1);
    assert.equal(ownerRequests.humanRequestTokens!.length,2);
    assert.deepEqual(db.campaignRequestsForPrincipal(member,"parent"),memberRequests);
    assert.deepEqual(db.campaignRequestsForPrincipal(sessionListPrincipal,"parent"),ownerRequests);
    db.raw().prepare("UPDATE workflow_decisions SET occurrence_id='replacement' WHERE request_id='gate'").run();
    const replacement=db.listSessionSummaries(member).find((row) => row.id === "parent")!.campaignRequests!;
    assert.equal(replacement.human,memberRequests.human);
    assert.notDeepEqual(replacement.humanRequestTokens,memberRequests.humanRequestTokens);
    const agent: AgentPrincipal = { kind: "agent",actorId: "agent",organizationId: PERSONAL_ORGANIZATION_ID,
      credentialSessionId: "parent",orchestrator: true,delegatedScope: {
        organizationId: PERSONAL_ORGANIZATION_ID,owner: { kind: "user",userId: LOCAL_OWNER_USER_ID } } };
    for (const row of db.listSessionsForPrincipal(agent)) assert.deepEqual(row.commandPermissions,
      withSessionCommandPermissions(db,agent,db.getSession(row.id)!).commandPermissions);
    assert.equal(db.campaignRequestsForPrincipal(agent,"parent"),undefined,"a user-scoped credential cannot read an organization-owned root");
    const organizationAgent: AgentPrincipal = { ...agent,delegatedScope: {
      organizationId: PERSONAL_ORGANIZATION_ID,owner: { kind: "organization",organizationId: PERSONAL_ORGANIZATION_ID } } };
    assert.deepEqual(db.campaignRequestsForPrincipal(organizationAgent,"parent"),
      db.listSessionSummaries(organizationAgent).find((row) => row.id === "parent")!.campaignRequests);
    assert.equal(db.listSessionsForPrincipal({ ...agent,organizationId: "other-org" }).length,0);
  } finally { db.close(); }
});

test("dashboard frames are byte bounded, share a principal snapshot, and invalidate after writes", async () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,2000);
    const hub = new Hub(db);
    let reads=0;
    const original = db.listSessionSummaries.bind(db);
    const originalAsync = db.listSessionSummariesAsync.bind(db);
    db.listSessionSummariesAsync = (...args) => { reads++; return originalAsync(...args); };
    const callbacks: Array<() => void> = [];
    const frames: string[][] = [];
    for (let index=0; index<4; index++) {
      frames.push([]);
      const socket: Socket = { asyncDelivery: true,send(data,done) { frames[index]!.push(data); if (done) callbacks.push(() => done()); } };
      assert.equal(hub.addUiClient(socket,{ principal: sessionListPrincipal,deviceId: null,uiProtocolVersion: PROTOCOL_VERSION,close: () => assert.fail("unexpected close") }),true);
    }
    while (!frames[0]!.length) await new Promise<void>((resolve) => setImmediate(resolve));
    while (callbacks.length) callbacks.shift()!();
    assert.equal(reads,1);
    for (const sent of frames) {
      assert.deepEqual(sent,frames[0]);
      assert.ok(sent.every((frame) => Buffer.byteLength(frame)<=MAX_UI_BUFFERED_BYTES));
      assert.equal(sent.flatMap((frame) => JSON.parse(frame).sessions ?? []).length,2000);
    }
    db.raw().prepare("UPDATE sessions SET title='Updated' WHERE id='s-0'").run();
    hub.addUiClient({ send() {} },{ principal: sessionListPrincipal,deviceId: null,uiProtocolVersion: PROTOCOL_VERSION,close() {} });
    assert.equal(reads,2);
    const huge = { type: "snapshot" as const,runners: [],boxes: [],sessions: [{ ...original()[0]!,title: "x".repeat(MAX_UI_BUFFERED_BYTES) }] };
    assert.equal(serializeUiSnapshot(huge,true),null);
    assert.equal(serializeUiSnapshot(huge,false),null);
    db.raw().prepare("UPDATE sessions SET title=? WHERE id='s-0'").run("x".repeat(MAX_UI_BUFFERED_BYTES));
    for (const version of [PROTOCOL_VERSION-1,PROTOCOL_VERSION]) {
      let closed: number | undefined;
      new Hub(db).addUiClient({ send() { assert.fail("oversized inventory sent a frame"); } }, {
        principal: sessionListPrincipal,deviceId: null,uiProtocolVersion: version,close(code) { closed=code; },
      });
      while (closed === undefined) await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(closed,1009);
    }
  } finally { db.close(); }
});


test("campaign summaries, lookup, mutation responses and live rows keep one viewer's request audience", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const app = Fastify();
  try {
    seedSessionList(db, 2);
    db.createSession({ id: "root", runnerId: "r", workspaceId: null, agentId: null, title: "Root", useWorktree: false,
      driver: "codex-app-server", config: {}, now: 3, role: "orchestrator",
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default") });
    db.raw().prepare("UPDATE sessions SET parent_session_id='root' WHERE id IN ('s-0','s-1')").run();
    db.createIdentityMember({ userId: "other-reader", displayName: "Other Reader",
      organizationId: PERSONAL_ORGANIZATION_ID, role: "operator", now: 4 });
    db.createIdentityTeam({ teamId: "team", organizationId: PERSONAL_ORGANIZATION_ID, name: "Team",
      memberUserIds: [LOCAL_OWNER_USER_ID, "other-reader"], now: 4 });
    db.raw().prepare("UPDATE session_ownership SET owner_kind='team',owner_id='team' WHERE session_id IN ('root','s-0')").run();
    db.raw().prepare("UPDATE session_ownership SET owner_kind='user',owner_id=? WHERE session_id='s-1'").run(LOCAL_OWNER_USER_ID);
    for (const id of ["s-0", "s-1"]) {
      db.setPendingApproval(id, { requestId: id, kind: "authentication", title: "Sign In", options: [] });
    }
    const local = { ...sessionListPrincipal, role: "operator" as const };
    const other = { ...local, actorId: "other-reader", userId: "other-reader", localBootstrap: false };
    const principals = { local, other };
    const requestPrincipal = (req: { headers: { authorization?: string } }) =>
      principals[req.headers.authorization as keyof typeof principals] ?? null;
    registerVisibleCampaignChildrenHook(app, { db, requestPrincipal });
    registerSessionLookupRoute(app, { db, requestPrincipal });
    app.post("/api/sessions/root/title", async () => db.getSession("root"));
    await app.ready();

    const hub = new Hub(db);
    const viewers = Object.entries(principals).map(([name, principal]) => {
      const frames: Array<{ type: string; sessions?: SessionView[]; session?: SessionView; complete?: boolean }> = [];
      let complete = false;
      hub.addUiClient({ send(data) {
        const message = JSON.parse(data);
        frames.push(message);
        if (message.complete) complete = true;
      } }, { principal, deviceId: null, uiProtocolVersion: PROTOCOL_VERSION, close() { assert.fail("closed"); } });
      return { name, principal, frames, get complete() { return complete; } };
    });
    while (viewers.some((viewer) => !viewer.complete)) await new Promise<void>((resolve) => setImmediate(resolve));
    const summaryFor = (viewer: typeof viewers[number]) => viewer.frames.flatMap((frame) => frame.sessions ?? [])
      .find((session) => session.id === "root")!;
    assert.equal(sessionCampaignRequests(summaryFor(viewers[0]!))?.human, 2);
    assert.equal(sessionCampaignRequests(summaryFor(viewers[1]!))?.human, 1);
    const full = viewers.map((viewer) => withSessionCommandPermissions(db, viewer.principal, db.getSession("root")!));
    assert.deepEqual(full[0]!.commandPermissions, full[1]!.commandPermissions,
      "equal command verdicts do not imply equal child-request audiences");
    for (const viewer of viewers) {
      const summary = summaryFor(viewer);
      for (const request of [
        { method: "GET" as const, url: "/api/sessions/lookup/by-id?id=root" },
        { method: "POST" as const, url: "/api/sessions/root/title" },
      ]) {
        const response = await app.inject({ ...request, headers: { authorization: viewer.name } });
        assert.equal(response.statusCode, 200);
        const body = response.json();
        const detail = (body.session ?? body) as SessionView;
        assert.deepEqual(sessionCampaignRequests(detail), sessionCampaignRequests(summary));
        assert.equal(detail.status, summary.status);
        assert.equal(campaignHumanAttentionAdded(sessionCampaignRequests(summary), sessionCampaignRequests(detail)), false);
      }
    }
    hub.sessionChanged(db.getSession("root")!, false);
    const liveFor = (viewer: typeof viewers[number]) => viewer.frames.slice().reverse().find((frame) => frame.type === "session_upsert")!.session!;
    for (const viewer of viewers) {
      assert.deepEqual(sessionCampaignRequests(liveFor(viewer)), sessionCampaignRequests(summaryFor(viewer)));
      assert.equal(campaignHumanAttentionAdded(sessionCampaignRequests(summaryFor(viewer)), sessionCampaignRequests(liveFor(viewer))), false,
        "summary-to-live hydration cannot announce an unchanged or invisible request");
    }
    const before = viewers.map(liveFor);
    db.setPendingApproval("s-1", { requestId: "private-replacement", kind: "authentication", title: "Sign In", options: [] });
    hub.sessionChanged(db.getSession("root")!, false);
    assert.equal(campaignHumanAttentionAdded(sessionCampaignRequests(before[0]!), sessionCampaignRequests(liveFor(viewers[0]!))), true, "a visible replacement still notifies");
    assert.equal(campaignHumanAttentionAdded(sessionCampaignRequests(before[1]!), sessionCampaignRequests(liveFor(viewers[1]!))), false, "a private replacement never notifies another reader");
    db.setSessionArchived("root", true, 10);
    const archived = withSessionCommandPermissions(db, other, db.getSession("root")!);
    assert.deepEqual(sessionCampaignRequests(archived), sessionCampaignRequests(summaryFor(viewers[1]!)),
      "authorized archived detail keeps the same scoped request facts");
  } finally { await app.close(); db.close(); }
});

test("one campaign's counts use two scoped reads regardless of unrelated archive size", () => {
  const db=ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,1);
    db.createSession({ id: "root",runnerId: "r",workspaceId: null,agentId: null,title: "Root",useWorktree: false,
      driver: "codex-app-server",config: {},now: 2,role: "orchestrator",
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS,"system_default") });
    db.raw().prepare("UPDATE sessions SET parent_session_id='root' WHERE id='s-0'").run();
    db.setPendingApproval("s-0",{ requestId: "visible",kind: "authentication",title: "Sign In",options: [] });
    const expected=db.listSessionSummaries(sessionListPrincipal).find((row) => row.id === "root")!.campaignRequests;
    const source=db as unknown as { stmt(sql: string): unknown; listSessionSummaries: typeof db.listSessionSummaries };
    const original=source.stmt.bind(db);
    let queries=0;
    source.stmt=(sql) => { queries++;return original(sql); };
    source.listSessionSummaries=() => { assert.fail("a campaign read must not hydrate or encode the installation's list"); };
    assert.deepEqual(db.campaignRequestsForPrincipal(sessionListPrincipal,"root"),expected);
    assert.equal(queries,2);
    for (let index=0;index<2000;index++) db.createSession({ id: `archive-${index}`,runnerId: "r",workspaceId: null,
      agentId: null,title: "Unrelated",useWorktree: false,driver: "codex-app-server",config: {},now: 3+index });
    db.raw().prepare("UPDATE sessions SET archived=1 WHERE id LIKE 'archive-%' OR id='root'").run();
    queries=0;
    assert.deepEqual(db.campaignRequestsForPrincipal(sessionListPrincipal,"root",true),expected);
    assert.equal(queries,2,"an archived root cannot read the unrelated live/archive inventory");
    queries=0;
    assert.equal(db.campaignRequestsForPrincipal(sessionListPrincipal,"root"),undefined);
    assert.equal(queries,1,"the live-only filter still excludes an archived root");
    queries=0;
    assert.equal(db.campaignRequestsForPrincipal({ ...sessionListPrincipal,role: "operator" as const,organizationId: "other" },"root",true),undefined);
    assert.equal(queries,1,"authorization happens before reading campaign requests");
  } finally { db.close(); }
});

test("scoped campaign requests preserve outermost ownership and the 64-row ancestry refusal", () => {
  const db=ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,65);
    const policy=resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS,"system_default");
    db.createSession({ id: "root",runnerId: "r",workspaceId: null,agentId: null,title: "Root",useWorktree: false,
      driver: "codex-app-server",config: {},now: 100,role: "orchestrator",orchestratorPolicy: policy });
    for (let index=0;index<65;index++) db.raw().prepare("UPDATE sessions SET parent_session_id=? WHERE id=?")
      .run(index===0 ? "root" : `s-${index-1}`,`s-${index}`);
    db.setPendingApproval("s-62",{ requestId: "at-bound",kind: "authentication",title: "Sign In",options: [] });
    db.setPendingApproval("s-63",{ requestId: "over-bound",kind: "authentication",title: "Sign In",options: [] });
    const compare=() => assert.deepEqual(db.campaignRequestsForPrincipal(sessionListPrincipal,"root"),
      db.listSessionSummaries(sessionListPrincipal).find((row) => row.id === "root")!.campaignRequests);
    compare();
    assert.equal(db.campaignRequestsForPrincipal(sessionListPrincipal,"root")!.human,1);
    db.raw().prepare("UPDATE sessions SET session_role='orchestrator',orchestrator_policy=? WHERE id='s-1'").run(JSON.stringify(policy));
    compare();
    assert.equal(db.campaignRequestsForPrincipal(sessionListPrincipal,"s-1"),undefined,"nested roots do not own a second aggregate");
    // Exercise a malformed read in a rolled-back transaction; never commit invalid foreign keys.
    db.raw().exec("BEGIN; PRAGMA defer_foreign_keys=ON");
    try {
      db.raw().prepare("UPDATE sessions SET parent_session_id='missing' WHERE id='root'").run();
      compare();
      assert.equal(db.campaignRequestsForPrincipal(sessionListPrincipal,"root"),undefined);
    } finally { db.raw().exec("ROLLBACK"); }
    db.raw().prepare("UPDATE sessions SET parent_session_id='s-64' WHERE id='root'").run();
    compare();
    assert.equal(db.campaignRequestsForPrincipal(sessionListPrincipal,"root"),undefined,"a cycle refuses the entire boundary");
    // Put the root below 63 ordinary ancestors: it is valid, but any child would be row65.
    db.raw().prepare("UPDATE sessions SET session_role='normal',orchestrator_policy=NULL WHERE id LIKE 's-%'").run();
    for (let index=0;index<65;index++) db.raw().prepare("UPDATE sessions SET parent_session_id=? WHERE id=?")
      .run(index<62 ? `s-${index+1}` : index===62 ? null : "root",`s-${index}`);
    db.raw().prepare("UPDATE sessions SET parent_session_id='s-0' WHERE id='root'").run();
    compare();
    assert.equal(db.campaignRequestsForPrincipal(sessionListPrincipal,"root")!.human,0);
    db.raw().prepare("UPDATE sessions SET parent_session_id='s-63' WHERE id='s-62'").run();
    db.raw().prepare("UPDATE sessions SET parent_session_id=NULL WHERE id='s-63'").run();
    compare();
    assert.equal(db.campaignRequestsForPrincipal(sessionListPrincipal,"root"),undefined,"65 ancestors refuse instead of naming a partial root");
  } finally { db.close(); }
});


test("current and legacy serialized lists share bounded authorized reads without losing canonical exhaustion", () => {
  const db=ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,1);
    db.updateSessionFromSnapshot("s-0", { ...db.getSession("s-0")!, config: {}, seq: 0,
      backgroundJobs: [{ id: "job", parentTurnId: "turn", runnerId: "r", workspaceId: null,
        launchType: "agent", registeredAt: 1, terminalStatus: "completed", terminalObservedAt: 2,
        continuationRequired: true, continuationId: "continuation", continuationQueuedAt: 3,
        continuationSubmittedAt: 4, continuationRetryExhaustedAt: 5 }] },10);
    const original=db.listSessionSummaries.bind(db);
    let reads=0;
    db.listSessionSummaries=(...args) => { reads++; return original(...args); };
    const current=db.sessionListJsonForPrincipal(sessionListPrincipal);
    assert.match(current,/capacity_retry_exhausted/);
    const legacy=db.sessionListJsonForPrincipal(sessionListPrincipal,false,false);
    assert.doesNotMatch(legacy,/capacity_retry_exhausted|retryExhaustedAt/);
    assert.equal(db.sessionListJsonForPrincipal(sessionListPrincipal),current);
    assert.equal(db.sessionListJsonForPrincipal(sessionListPrincipal,false,false),legacy);
    assert.equal(reads,1,"negotiation does not repeat authorized summary queries");
    assert.equal(db.cachedSessionSummariesForPrincipal(sessionListPrincipal)![0]!.backgroundDeliveries![0]!.retryExhaustedAt,5);
    assert.equal(db.acknowledgeBackgroundRetryExhaustion("s-0","continuation",20),true);
    assert.doesNotMatch(db.sessionListJsonForPrincipal(sessionListPrincipal),/capacity_retry_exhausted/);
    assert.doesNotMatch(db.sessionListJsonForPrincipal(sessionListPrincipal,false,false),/retryExhaustionAcknowledgedAt/);
    assert.equal(db.getSession("s-0")!.backgroundDeliveries![0]!.retryExhaustionAcknowledgedAt,20,
      "bounded attention summaries omit resolved deliveries while detail retains the audit");
    assert.equal(reads,2,"writes invalidate both cached views together");
  } finally { db.close(); }
});

test("an agent's cached session list names accounts only by reference, and never serves a person (#4508)", () => {
  const db=ControlPlaneDb.open(":memory:");
  try {
    seedSessionList(db,0);
    db.createSession({ id: "child",runnerId: "r",workspaceId: null,agentId: null,title: "Child",useWorktree: false,
      driver: "claude-code",config: {},providerAccountId: "first-person-example-com-1234",
      providerAccountLabel: "first.person@example.com",now: 1 });
    const agent: AgentPrincipal={ kind: "agent",actorId: "parent",organizationId: PERSONAL_ORGANIZATION_ID,
      credentialSessionId: "parent",delegatedScope: db.sessionScope("child")! };
    const read=(principal: HumanPrincipal | AgentPrincipal) =>
      (JSON.parse(db.sessionListJsonForPrincipal(principal)) as { sessions: SessionView[] }).sessions.find((row) => row.id==="child")!;
    const revision=db.sessionListRevision();
    const asAgent=read(agent);
    assert.doesNotMatch(db.sessionListJsonForPrincipal(agent),/first/u);
    assert.equal(asAgent.providerAccountId,undefined);
    assert.equal(asAgent.providerAccountLabel,undefined);
    assert.match(asAgent.providerAccountRef ?? "",/^acct:[0-9a-f]{16}$/u);
    const asPerson=read(sessionListPrincipal);
    assert.equal(asPerson.providerAccountId,"first-person-example-com-1234","the agent's narrowed entry never serves a person");
    assert.equal(asPerson.providerAccountLabel,"first.person@example.com");
    assert.equal(asPerson.providerAccountRef,undefined);
    assert.equal(read(agent).providerAccountLabel,undefined,"nor does the person's full entry serve the agent");
    assert.equal(db.listSessionsForPrincipal(agent).find((row) => row.id==="child")!.providerAccountId,undefined);
    assert.equal(db.sessionListRevision(),revision,"every read came from the same cached revision");
  } finally { db.close(); }
});
