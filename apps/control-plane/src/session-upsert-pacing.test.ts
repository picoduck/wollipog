import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type {
  ControlPlaneToRunner,
  ControlPlaneToUi,
  RunnerMetadata,
  SessionEventPayload,
  SessionSnapshot,
  SessionView,
} from "@wollipog/protocol";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, PROTOCOL_VERSION, SESSION_UPSERT_BACKGROUND_REUSE_UI_PROTOCOL } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { Hub, SESSION_STREAMING_UPSERT_INTERVAL_MS, type Socket } from "./hub.js";
import { LOCAL_OWNER_USER_ID, PERSONAL_ORGANIZATION_ID } from "./identity.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { SessionsService } from "./sessions.js";

/**
 * #2760: streaming-only session changes reach dashboards at a bounded rate, transitions are sent
 * at once, and on every delivery path a session upsert arrives after the event that caused it.
 * Every event moves `messageCount` to its own seq, so a dashboard that has seen events through
 * seq N must never hold an upsert claiming more than N.
 */

const RUNNER_ID = "pacing-runner";
const NOOP_LOG = { info() {}, warn() {}, error() {} };
/** About 30 streamed chunks per second, the audit's streaming scenario. */
const CHUNK_MS = 33;

function runnerMeta(): RunnerMetadata {
  return {
    runnerId: RUNNER_ID, hostname: "host", os: "linux", version: "1.0.0",
    workspaces: [{ id: "ws", name: "Repo", path: "/tmp/pacing" }],
    agents: [{ id: "agent", name: "Agent", command: "claude", args: [], env: {}, driver: "claude-code",
      available: true, context: { kind: "native" } }],
  };
}

/** A dashboard socket that checks the ordering rule on every frame it actually receives. A slow
 * dashboard holds frames until drained, so the hub's per-client queue and coalescing are exercised. */
class Dashboard implements Socket {
  readonly asyncDelivery: boolean;
  readonly frames: ControlPlaneToUi[] = [];
  readonly receivedAt: number[] = [];
  readonly violations: string[] = [];
  private readonly held: Array<{ data: string; complete?: (error?: Error) => void }> = [];
  private readonly seenSeq = new Map<string, number>();

  constructor(private readonly slow = false) {
    this.asyncDelivery = slow;
  }

  send(data: string, complete?: (error?: Error) => void): void {
    if (this.slow) this.held.push({ data, complete });
    else this.receive(data);
  }

  /** Deliver up to `limit` held frames; each completion lets the hub's writer send the next. */
  drain(limit = Number.POSITIVE_INFINITY): void {
    while (limit-- > 0) {
      const frame = this.held.shift();
      if (!frame) return;
      this.receive(frame.data);
      frame.complete?.();
    }
  }

  upserts(sessionId: string): SessionView[] {
    return this.frames.flatMap((frame) =>
      frame.type === "session_upsert" && frame.session.id === sessionId ? [frame.session] : []);
  }

  upsertTimes(sessionId: string): number[] {
    return this.frames.flatMap((frame, index) =>
      frame.type === "session_upsert" && frame.session.id === sessionId ? [this.receivedAt[index]!] : []);
  }

  eventSeqs(sessionId: string): number[] {
    return this.frames.flatMap((frame) =>
      frame.type === "session_event" && frame.event.sessionId === sessionId ? [frame.event.seq] : []);
  }

  private receive(data: string): void {
    const frame = JSON.parse(data) as ControlPlaneToUi;
    this.frames.push(frame);
    this.receivedAt.push(Date.now());
    if (frame.type === "snapshot") {
      // A reconnecting dashboard starts from the snapshot and loads earlier history over REST.
      for (const session of frame.sessions) this.seenSeq.set(session.id, session.messageCount);
    } else if (frame.type === "session_event") {
      const id = frame.event.sessionId;
      this.seenSeq.set(id, Math.max(this.seenSeq.get(id) ?? 0, frame.event.seq));
    } else if (frame.type === "session_upsert") {
      const seen = this.seenSeq.get(frame.session.id) ?? 0;
      if (frame.session.messageCount > seen) {
        this.violations.push(`upsert claiming event ${frame.session.messageCount} arrived after only event ${seen}`);
      }
    }
  }
}

function harness(t: TestContext, protocolVersion = PROTOCOL_VERSION) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const db = ControlPlaneDb.open(":memory:");
  t.after(() => db.close());
  db.registerRunner(runnerMeta(), Date.now(), protocolVersion);
  const hub = new Hub(db);
  const svc = new SessionsService(db, hub, NOOP_LOG);
  return { db, hub, svc };
}

function startSession(h: ReturnType<typeof harness>, id = "s_stream"): string {
  h.hub.attachRunner(RUNNER_ID, { send() {} });
  h.db.createSession({ id, runnerId: RUNNER_ID, workspaceId: "ws", agentId: "agent", title: "Streaming",
    useWorktree: false, driver: "claude-code", config: {}, now: Date.now() });
  h.svc.onSessionStatus(id, "running");
  return id;
}

/** Streams `count` runner events at 30 per second with contiguous runner seqs. */
function stream(t: TestContext, h: ReturnType<typeof harness>, id: string, count: number,
  payload: (index: number) => SessionEventPayload = (index) => ({ kind: "agent_message", text: `chunk ${index} ` })): void {
  for (let i = 0; i < count; i++) {
    h.svc.onSessionEvent(id, payload(i), h.db.getHydratedSeq(id) + 1, Date.now());
    t.mock.timers.tick(CHUNK_MS);
  }
}

test("steady streaming sends each dashboard at most four session upserts per second", (t) => {
  const h = harness(t);
  const dashboard = new Dashboard();
  h.hub.addUiClient(dashboard);
  const id = startSession(h);
  const before = dashboard.upserts(id).length;

  stream(t, h, id, 90); // three seconds at 30 chunks per second
  t.mock.timers.tick(SESSION_STREAMING_UPSERT_INTERVAL_MS);

  const times = dashboard.upsertTimes(id).slice(before);
  assert.ok(times.length >= 8 && times.length <= 13, `about four per second over three seconds, got ${times.length}`);
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i]! - times[i - 1]! >= SESSION_STREAMING_UPSERT_INTERVAL_MS,
      `streaming upserts ${i - 1} and ${i} are ${times[i]! - times[i - 1]!} ms apart`);
  }
  assert.equal(dashboard.eventSeqs(id).length, 90, "every event is still delivered losslessly");
  const last = dashboard.upserts(id).at(-1)!;
  assert.equal(last.messageCount, 90, "the trailing flush converges on the final record");
  assert.equal(last.preview, h.db.getSession(id)!.preview);
  assert.deepEqual(dashboard.violations, []);
});

test("status, attention and request transitions are sent at once, after their causing event", (t) => {
  const h = harness(t);
  const dashboard = new Dashboard();
  h.hub.addUiClient(dashboard);
  const id = startSession(h);
  stream(t, h, id, 3);
  // Inside a pacing window: the next streaming change would wait, a transition must not.
  h.svc.onSessionEvent(id, { kind: "agent_message", text: "streamed" }, h.db.getHydratedSeq(id) + 1, Date.now());

  const permission = h.db.getHydratedSeq(id) + 1;
  h.svc.onSessionEvent(id, { kind: "permission_request", requestId: "perm-1", title: "Run tests",
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } as SessionEventPayload, permission, Date.now());
  let last = dashboard.frames.at(-1)!;
  assert.equal(last.type, "session_upsert", "the request transition is sent without waiting");
  assert.equal(last.type === "session_upsert" && last.session.status, "input_required");
  assert.equal(last.type === "session_upsert" && last.session.pendingApproval?.requestId, "perm-1");
  assert.equal(last.type === "session_upsert" && last.session.messageCount, permission,
    "the immediate upsert carries every streamed change before it");

  h.svc.onSessionEvent(id, { kind: "permission_resolved", requestId: "perm-1", optionId: "allow" } as SessionEventPayload,
    h.db.getHydratedSeq(id) + 1, Date.now());
  h.svc.onSessionStatus(id, "running");
  stream(t, h, id, 2);
  const completedSeq = h.db.getHydratedSeq(id) + 1;
  const attentionBefore = JSON.stringify(dashboard.upserts(id).at(-1)?.attention);
  h.svc.onSessionEvent(id, { kind: "agent_response_completed" }, completedSeq, Date.now());
  last = dashboard.frames.at(-1)!;
  assert.equal(last.type, "session_upsert", "the attention transition is sent without waiting");
  assert.notEqual(JSON.stringify(last.type === "session_upsert" && last.session.attention), attentionBefore);
  const eventIndex = dashboard.frames.findIndex((frame) =>
    frame.type === "session_event" && frame.event.seq === completedSeq);
  assert.ok(eventIndex !== -1 && eventIndex < dashboard.frames.length - 1, "the causing event came first");

  const beforeIdle = dashboard.frames.length;
  h.svc.onSessionStatus(id, "idle");
  assert.ok(dashboard.frames.slice(beforeIdle).some((frame) =>
    frame.type === "session_upsert" && frame.session.id === id && frame.session.status === "idle"),
  "a status transition is sent at once");
  assert.deepEqual(dashboard.violations, []);
});

test("a slow dashboard's queue keeps every upsert behind its causing event", (t) => {
  const h = harness(t);
  const dashboard = new Dashboard(true);
  h.hub.addUiClient(dashboard);
  dashboard.drain();
  const id = startSession(h);
  dashboard.drain();

  for (let burst = 0; burst < 12; burst++) {
    stream(t, h, id, 8);
    // The socket drains only part of its backlog, so paced upserts replace queued ones mid-queue.
    dashboard.drain(3);
  }
  h.svc.onSessionStatus(id, "idle");
  t.mock.timers.tick(SESSION_STREAMING_UPSERT_INTERVAL_MS);
  dashboard.drain();

  const seqs = dashboard.eventSeqs(id);
  assert.deepEqual(seqs, Array.from({ length: 96 }, (_, index) => index + 1), "events stay lossless and ordered");
  assert.equal(dashboard.upserts(id).at(-1)?.status, "idle");
  assert.equal(dashboard.upserts(id).at(-1)?.messageCount, 96);
  assert.deepEqual(dashboard.violations, []);
});

test("a dashboard that reconnects mid-stream receives pending upserts only behind their events", (t) => {
  const h = harness(t);
  const first = new Dashboard();
  h.hub.addUiClient(first);
  const id = startSession(h);
  stream(t, h, id, 10);
  // A paced flush is pending when the replacement connection arrives and subscribes.
  h.svc.onSessionEvent(id, { kind: "agent_message", text: "pending" }, h.db.getHydratedSeq(id) + 1, Date.now());
  h.hub.removeUiClient(first);
  const reconnected = new Dashboard();
  assert.ok(h.hub.addUiClient(reconnected));
  assert.equal(h.hub.setUiSessionSubscriptions(reconnected, 1, [id]).ok, true);

  stream(t, h, id, 30);
  t.mock.timers.tick(SESSION_STREAMING_UPSERT_INTERVAL_MS);

  assert.equal(reconnected.upserts(id).at(-1)?.messageCount, h.db.getSession(id)!.messageCount);
  assert.deepEqual(reconnected.violations, []);
  assert.deepEqual(first.violations, []);
});

test("events replayed through gap hydration still precede the paced upsert that reflects them", async (t) => {
  const h = harness(t, 53);
  const snapshot: SessionSnapshot = {
    id: "s_box", workspaceId: "ws", agentId: "agent", title: "Boxed", status: "running", driver: "claude-code",
    useWorktree: false, worktreePath: null, config: {}, preview: null, pendingApproval: null,
    tokensIn: 0, tokensOut: 0, costUsd: 0, seq: 0, createdAt: 1, updatedAt: 2,
  };
  h.svc.hydrateRunnerSessions(RUNNER_ID, [snapshot]);
  const requests: Array<{ requestId: string; afterSeq: number }> = [];
  h.hub.attachRunner(RUNNER_ID, { send(data: string) {
    const message = JSON.parse(data) as ControlPlaneToRunner;
    if (message.type === "session_history") requests.push({ requestId: message.requestId, afterSeq: message.afterSeq });
  } });
  const dashboard = new Dashboard();
  h.hub.addUiClient(dashboard);

  // Live seq 6 arrives ahead of the cursor: the control plane pulls 1-6 from the runner.
  h.svc.onSessionEvent("s_box", { kind: "agent_message", text: "six" }, 6, Date.now());
  assert.equal(requests.length, 1);
  h.hub.resolveRunnerRequest({ type: "session_history_result", requestId: requests[0]!.requestId,
    sessionId: "s_box", ok: true, events: Array.from({ length: 6 }, (_, index) => ({
      seq: index + 1, ts: 1_000 + index, payload: { kind: "agent_message", text: `m${index + 1}` } })) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.db.getHydratedSeq("s_box"), 6);
  stream(t, h, "s_box", 12);
  t.mock.timers.tick(SESSION_STREAMING_UPSERT_INTERVAL_MS);

  assert.deepEqual(dashboard.eventSeqs("s_box"), Array.from({ length: 18 }, (_, index) => index + 1));
  assert.equal(dashboard.upserts("s_box").at(-1)?.messageCount, 18);
  assert.deepEqual(dashboard.violations, []);
});

test("a dashboard not viewing a streaming session pays a bounded rate, not a per-token cost", (t) => {
  const h = harness(t);
  const elsewhere = new Dashboard();
  h.hub.addUiClient(elsewhere);
  assert.equal(h.hub.setUiSessionSubscriptions(elsewhere, 1, []).ok, true);
  const id = startSession(h);
  const before = elsewhere.frames.length;

  stream(t, h, id, 60);
  t.mock.timers.tick(SESSION_STREAMING_UPSERT_INTERVAL_MS);

  const received = elsewhere.frames.slice(before);
  assert.equal(received.filter((frame) => frame.type === "session_event").length, 0);
  const upserts = received.filter((frame) => frame.type === "session_upsert");
  assert.ok(upserts.length <= 9, `two seconds of streaming cost ${upserts.length} upserts, not 60`);
  assert.equal(upserts.at(-1)?.type === "session_upsert" && upserts.at(-1)?.session.messageCount, 60,
    "the session list still converges on the latest preview and counters");
});

test("an upsert whose only change is a nested timestamp is a transition, not a streaming update", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5_000 });
  const db = { listRunners: () => [], listSessions: () => [], listProjects: () => [], listBoxes: () => [],
    listSessionReminders: () => [], worktreeSetupNoticeDismissals: () => [],
    getSession: () => null } as unknown as ControlPlaneDb;
  const hub = new Hub(db);
  const dashboard = new Dashboard();
  hub.addUiClient(dashboard);
  const view = (jobUpdatedAt: number, preview: string) => ({ id: "s", title: "T", preview, messageCount: 0,
    backgroundJobs: [{ jobId: "j", updatedAt: jobUpdatedAt }] }) as unknown as SessionView;
  hub.sessionChanged(view(1, "a"));
  hub.sessionChanged(view(1, "b"));
  assert.equal(dashboard.upserts("s").length, 1, "a top-level streaming field alone is paced");
  hub.sessionChanged(view(2, "c"));
  assert.equal(dashboard.upserts("s").length, 2, "a nested record's own timestamp is sent at once");
  assert.equal(dashboard.upserts("s").at(-1)?.preview, "c");
});

test("identical views are suppressed across pacing windows while a new socket gets its own first upsert", (t) => {
  const h = harness(t);
  const dashboard = new Dashboard();
  h.hub.addUiClient(dashboard);
  const id = startSession(h);
  const before = dashboard.upserts(id).length;
  h.hub.sessionChangedById(id);
  t.mock.timers.tick(60_000);
  h.hub.sessionChangedById(id);
  assert.equal(dashboard.upserts(id).length, before);
  const next = new Dashboard();
  h.hub.addUiClient(next);
  h.hub.sessionChangedById(id);
  assert.equal(next.upserts(id).length, 1);
  assert.equal(dashboard.upserts(id).length, before);
});

test("an identical shared view still publishes an acknowledgment to the viewer whose projection changed", (t) => {
  const h = harness(t);
  const id = startSession(h);
  const owner = new Dashboard();
  const shared = new Dashboard();
  h.hub.addUiClient(owner, { deviceId: null, close() {}, principal: {
    kind: "human", actorId: LOCAL_OWNER_USER_ID, userId: LOCAL_OWNER_USER_ID, userName: "Owner",
    organizationId: PERSONAL_ORGANIZATION_ID, organizationName: "Personal", role: "owner",
    deviceId: null, localBootstrap: true,
  } });
  h.hub.addUiClient(shared);
  h.svc.onSessionEvent(id, { kind: "agent_message", text: "Delivered", final: true }, 1, Date.now());
  h.svc.onSessionEvent(id, { kind: "agent_response_completed" }, 2, Date.now());
  const revision = h.db.getSession(id)?.attention?.result?.revision;
  assert.ok(revision);
  assert.equal(owner.upserts(id).at(-1)?.attention?.acknowledgedRevision, null);
  const sharedCount = shared.upserts(id).length;
  assert.ok(h.db.acknowledgeSessionResult(id, LOCAL_OWNER_USER_ID, revision));
  h.hub.sessionChangedById(id);
  assert.equal(owner.upserts(id).at(-1)?.attention?.acknowledgedRevision, revision);
  assert.equal(shared.upserts(id).length, sharedCount);
});

test("session upserts reuse retained background history only after that socket was sent the same inventory", async (t) => {
  const h = harness(t);
  const id = "s_campaign";
  h.db.createSession({ id, runnerId: RUNNER_ID, workspaceId: "ws", agentId: "agent", title: "Campaign",
    useWorktree: false, driver: "claude-code", config: { permissionMode: "orchestrator" }, now: Date.now(),
    orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default") });
  const current = new Dashboard(true);
  const legacy = new Dashboard();
  let snapshotSent = () => {};
  let snapshotFailed = () => {};
  const firstFrame = new Promise<void>((resolve, reject) => {
    snapshotSent = resolve;
    snapshotFailed = () => reject(new Error("campaign fixture snapshot could not be sent"));
  });
  const send = current.send.bind(current);
  current.send = (data, complete) => { send(data, complete); snapshotSent(); };
  assert.ok(h.hub.addUiClient(current, {
    deviceId: null, close: snapshotFailed, uiProtocolVersion: SESSION_UPSERT_BACKGROUND_REUSE_UI_PROTOCOL,
  }));
  h.hub.addUiClient(legacy);
  const initial: SessionView = {
    ...h.db.getSession(id)!,
    backgroundJobsTruncated: true,
    backgroundJobsAvailable: true,
    backgroundJobs: Array.from({ length: 128 }, (_, i) => ({
      id: `job-shell-${i}`, parentTurnId: `turn-${i}`, launchType: "shell", sourcePresent: true,
      registeredAt: 1_000_000, lastObservedAt: 1_000_001,
      ...(i < 126 ? { terminalStatus: "completed", terminalObservedAt: 1_000_002,
        continuationId: `background-continuation-${i}`, assistantResultPersistedAt: 1_000_003 } as const : {}),
    })),
    backgroundDeliveries: Array.from({ length: 32 }, (_, i) => ({
      parentTurnId: `turn-${i}`, continuationId: `background-continuation-${i}`, jobCount: 4, terminalCount: 4,
      acceptedAt: 1_000_002, transcriptProjectedAt: 1_000_003, dashboardObservedAt: 1_000_004,
    })),
  };
  assert.ok(initial.orchestratorCampaign);
  const lastUpsert = (dashboard: Dashboard) => dashboard.frames.filter((frame) => frame.type === "session_upsert").at(-1)!;
  const upsert = () => lastUpsert(current);
  h.hub.sessionChanged(initial);
  h.hub.sessionChanged({ ...initial, title: "Renamed before the first upsert is dispatched" });
  await firstFrame;
  current.drain();
  const first = upsert();
  assert.equal(first.reuseBackgroundInventory, undefined);
  assert.deepEqual(first.session.backgroundJobs, initial.backgroundJobs,
    "coalescing must not discard the inventory a later upsert would need");
  h.hub.sessionChanged({ ...initial, title: "Renamed after the first upsert is dispatched" });
  current.drain();
  const compact = upsert();
  const full = lastUpsert(legacy);
  assert.equal(compact.reuseBackgroundInventory, true);
  assert.equal(compact.session.backgroundJobs, undefined);
  assert.equal(compact.session.backgroundJobsTruncated, undefined);
  assert.equal(compact.session.backgroundDeliveries, undefined);
  assert.deepEqual(full.session.backgroundJobs, initial.backgroundJobs);
  assert.deepEqual(full.session.backgroundDeliveries, initial.backgroundDeliveries);
  const bytes = (frame: ControlPlaneToUi) => Buffer.byteLength(JSON.stringify(frame));
  t.diagnostic(`Retained-history fixture: ${bytes(full)} bytes full, ${bytes(compact)} bytes when inventory is unchanged`);
  assert.ok(bytes(compact) < bytes(full) / 4);

  const settled = { ...initial, backgroundJobs: [], backgroundJobsTruncated: undefined, backgroundDeliveries: [] };
  h.hub.sessionChanged(settled);
  current.drain();
  assert.equal(upsert().reuseBackgroundInventory, undefined);
  assert.deepEqual(upsert().session.backgroundJobs, []);
  assert.deepEqual(upsert().session.backgroundDeliveries, []);

  h.hub.sessionChanged(initial);
  h.hub.sessionRemoved(id);
  h.hub.sessionChanged({ ...initial, title: "Reappeared" });
  current.drain();
  assert.equal(upsert().session.title, "Reappeared");
  assert.equal(upsert().reuseBackgroundInventory, undefined, "a remove followed by reappearance needs a fresh base");
  assert.deepEqual(upsert().session.backgroundJobs, initial.backgroundJobs);
});

test("a paced flush that finds the database closing neither throws nor sends", (t) => {
  const h = harness(t);
  const dashboard = new Dashboard();
  h.hub.addUiClient(dashboard);
  const id = startSession(h);
  stream(t, h, id, 2);
  h.svc.onSessionEvent(id, { kind: "agent_message", text: "pending" }, h.db.getHydratedSeq(id) + 1, Date.now());
  const frames = dashboard.frames.length;
  // What a closed database's prepared statements throw at shutdown.
  h.db.getSession = () => { throw new Error("statement has been finalized"); };
  assert.doesNotThrow(() => t.mock.timers.tick(SESSION_STREAMING_UPSERT_INTERVAL_MS));
  assert.equal(dashboard.frames.length, frames);
});

test("alternating streaming-only updates across concurrent sessions preserve per-session pacing, ordering, and final views (CR-4.4)", (t) => {
  const h = harness(t);
  const dashboard = new Dashboard();
  h.hub.addUiClient(dashboard);
  const sessionIds = ["s_rr_0", "s_rr_1", "s_rr_2"];
  for (const id of sessionIds) startSession(h, id);

  // Alternate 12 streaming-only updates across all 3 sessions within ~400 ms under fake clock.
  const startedAt = Date.now();
  for (let round = 0; round < 12; round++) {
    t.mock.timers.tick(11);
    const id = sessionIds[round % sessionIds.length]!;
    const seq = h.db.getHydratedSeq(id) + 1;
    h.svc.onSessionEvent(id, { kind: "agent_message", text: `chunk ${round}` }, seq, Date.now());
  }
  t.mock.timers.tick(SESSION_STREAMING_UPSERT_INTERVAL_MS);

  assert.deepEqual(dashboard.violations, [], "no upsert ever precedes its causing event");
  for (const id of sessionIds) {
    const upserts = dashboard.upserts(id);
    const times = dashboard.upsertTimes(id);
    const finalSeq = h.db.getHydratedSeq(id);
    // Streaming pacing bounds rate (initial + at most 1-2 paced sends across ~400 ms, never 4 unpaced sends).
    const streamingTimes = times.filter((ts) => ts > startedAt);
    assert.ok(streamingTimes.length <= 3, `${id} streaming upserts stayed paced (got ${streamingTimes.length})`);
    assert.equal(upserts.at(-1)?.messageCount, finalSeq, `${id} delivered its exact final view`);
  }
});

test("expired pacing entries are reclaimed after quiet bursts and on last dashboard disconnect (CR-5.3)", (t) => {
  const h = harness(t);
  const dashboard = new Dashboard();
  h.hub.addUiClient(dashboard);
  h.hub.attachRunner(RUNNER_ID, { send() {} });

  // Publish 600 nonterminal sessions within one fake-clock pacing interval.
  const now = Date.now();
  const raw = h.db.raw();
  const local = h.db.localIdentityContext();
  const ins = raw.prepare(
    "INSERT INTO sessions (id, runner_id, workspace_id, agent_id, title, use_worktree, driver, status, archived, created_at, updated_at) VALUES (?, ?, 'ws', 'agent', ?, 0, 'claude-code', 'running', 0, ?, ?)",
  );
  const own = raw.prepare(
    "INSERT INTO session_ownership (session_id, organization_id, owner_kind, owner_id, created_at, updated_at) VALUES (?, ?, 'organization', ?, ?, ?)",
  );
  raw.exec("BEGIN");
  for (let i = 0; i < 600; i++) {
    const id = `s_burst_${String(i).padStart(4, "0")}`;
    ins.run(id, RUNNER_ID, `Burst ${i}`, now, now);
    own.run(id, local.organizationId, local.organizationId, now, now);
  }
  raw.exec("COMMIT");

  for (let i = 0; i < 600; i++) {
    h.hub.sessionChangedById(`s_burst_${String(i).padStart(4, "0")}`, false);
  }
  assert.equal(h.hub.cacheStats().sessionUpsertPacing, 600);

  // Streaming updates on session 0 still pace under the 600-session burst load.
  const beforeStreamCount = dashboard.upserts("s_burst_0000").length;
  h.svc.onSessionEvent("s_burst_0000", { kind: "agent_message", text: "a" }, 1, Date.now());
  h.svc.onSessionEvent("s_burst_0000", { kind: "agent_message", text: "b" }, 2, Date.now());
  assert.equal(
    dashboard.upserts("s_burst_0000").length,
    beforeStreamCount,
    "streaming updates within the open pacing window remain paced under >512 active sessions",
  );

  // Advance clock past two pacing intervals with zero new traffic: trailing flush runs, then all expired entries reclaim.
  t.mock.timers.tick(SESSION_STREAMING_UPSERT_INTERVAL_MS);
  assert.equal(dashboard.upserts("s_burst_0000").at(-1)?.messageCount, 2, "trailing flush delivered latest view");
  t.mock.timers.tick(SESSION_STREAMING_UPSERT_INTERVAL_MS);
  assert.equal(
    h.hub.cacheStats().sessionUpsertPacing,
    0,
    "all expired pacing entries are reclaimed automatically without new traffic",
  );

  // Repopulate a burst and remove the last UI client: pacing entries clear immediately.
  for (let i = 0; i < 50; i++) {
    h.hub.sessionChangedById(`s_burst_${String(i).padStart(4, "0")}`, false);
  }
  assert.equal(h.hub.cacheStats().sessionUpsertPacing, 50);
  h.hub.removeUiClient(dashboard);
  assert.equal(
    h.hub.cacheStats().sessionUpsertPacing,
    0,
    "disconnecting the last UI client clears all remaining pacing state immediately",
  );
});

test("expired pacing entries are reclaimed when trailing flush views match the last send (CR-6.3, CR-7.3)", (t) => {
  const h = harness(t);
  const dashboard = new Dashboard();
  h.hub.addUiClient(dashboard);
  h.hub.attachRunner(RUNNER_ID, { send() {} });

  const ids: string[] = [];
  const sentPreviews = new Map<string, string | null>();
  for (let i = 0; i < 8; i++) {
    const id = `s_revert_${i}`;
    ids.push(id);
    startSession(h, id);
    // Capture the exact preview actually delivered to the dashboard on the initial send.
    sentPreviews.set(id, dashboard.upserts(id).at(-1)?.preview ?? null);
  }
  assert.equal(h.hub.cacheStats().sessionUpsertPacing, 8);

  // Schedule trailing timers by changing only preview (a streaming field), then restore the exact last-sent preview before flush.
  t.mock.timers.tick(20);
  for (let i = 0; i < ids.length; i++) {
    h.db.raw().prepare("UPDATE sessions SET preview=? WHERE id=?").run(`temp-${i}`, ids[i]!);
    h.hub.sessionChangedById(ids[i]!, false);
  }
  for (const id of ids) {
    h.db.raw().prepare("UPDATE sessions SET preview=? WHERE id=?").run(sentPreviews.get(id) ?? null, id);
  }

  const upsertCountBeforeFlush = dashboard.frames.filter((f) => f.type === "session_upsert").length;

  // Keep dashboard connected and advance ONE pacing interval with zero new traffic:
  // the trailing flush sees the reverted view matching the last send, sends no new upsert, and reclaims all 8 entries.
  t.mock.timers.tick(SESSION_STREAMING_UPSERT_INTERVAL_MS);
  const upsertCountAfterFlush = dashboard.frames.filter((f) => f.type === "session_upsert").length;
  assert.equal(
    upsertCountAfterFlush,
    upsertCountBeforeFlush,
    "trailing flush sends no changed upsert when persisted view matches the last sent view",
  );
  assert.equal(
    h.hub.cacheStats().sessionUpsertPacing,
    0,
    "trailing flush immediately reclaims expired pacing entries when persisted view matches the last sent view",
  );
});
