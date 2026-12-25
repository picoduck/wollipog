import { storeDeviceToken } from "./device-token.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionView } from "@wollipog/protocol";
import { sessionsReadWith, Store } from "./store.js";
import { completedFullControlCampaign, outstandingSessionResult } from "./session-follow-up.js";
import { sessionRowStatus } from "./session-row-status.js";

const session=(id: string,eventEpoch=1): SessionView => ({ id,eventEpoch,status: "idle",title: id } as SessionView);
test("detail hydration preserves legacy live state and rejects stale responses", () => {
  const store=new Store({ name: "session",id: "active" });
  const live={ ...session("active"),activeTurnId: "turn-1",queueHeld: true,queued: [{ id: "prompt",text: "Queued" }] };
  store.loadSession(live);
  assert.equal(store.beginSessionDetailLoad("active").apply(session("active")),true);
  assert.equal(store.getSession("active")!.activeTurnId,"turn-1");
  assert.equal(store.getSession("active")!.queueHeld,true);
  assert.deepEqual(store.getSession("active")!.queued,live.queued);
  assert.equal(store.beginSessionDetailLoad("active").apply({ ...session("active"),queueHeld: false }),true);
  assert.equal(store.getSession("active")!.activeTurnId,undefined,"a current server's explicit live state is authoritative");
  const pending=store.beginSessionDetailLoad("active");
  store.loadSession({ ...session("active"),status: "running",activeTurnId: "new-turn" });
  assert.equal(pending.apply(live),false);
  assert.equal(store.getSession("active")!.activeTurnId,"new-turn");
  const removed=store.beginSessionDetailLoad("active");
  store.dispatch({ type: "msg",msg: { type: "session_removed",sessionId: "active" } });
  assert.equal(removed.apply(live),false);
  assert.equal(store.getSession("active"),undefined);
  const reconnect=store.beginSessionDetailLoad("active");
  store.dispatch({ type: "msg",msg: { type: "snapshot",runners: [],boxes: [],sessions: [] } });
  assert.equal(reconnect.apply(live),false);
});

test("a session read before pairing again is neither loaded nor taken for the next person's answer (#5362)", () => {
  const store = new Store({ name: "session", id: "archived" });
  storeDeviceToken("first");
  store.dispatch({ type: "conn", conn: "connecting", credential: "first" });
  const read = store.beginSessionDetailLoad("archived");
  storeDeviceToken("second");
  assert.equal(read.isCurrent(), false);
  assert.equal(read.apply({ ...session("archived"), archived: true }), false);
  store.dispatch({ type: "conn", conn: "connecting", credential: "second" });
  store.dispatch({ type: "msg", msg: { type: "snapshot", runners: [], boxes: [], sessions: [] } });
  store.loadSession({ ...session("archived"), archived: true }, "first");
  assert.equal(store.getState().sessions.size, 0);
});

test("paged snapshots retain the routed history until its row arrives and reconcile inventory at completion", () => {
  const store=new Store({ name: "session",id: "active" });
  store.dispatch({ type: "msg",msg: { type: "snapshot",capabilities: { sessionSubscriptionsV2: true },
    runners: [],boxes: [],sessions: [session("active"),session("removed")] } });
  store.dispatch({ type: "msg",msg: { type: "session_event",event: {
    id: 1,sessionId: "active",seq: 1,ts: 1,payload: { kind: "agent_message",text: "Retained" },
  } } });
  store.dispatch({ type: "msg",msg: { type: "snapshot",sessionsComplete: false,
    capabilities: { sessionSubscriptionsV2: true },runners: [],boxes: [],sessions: [] } });
  assert.equal(store.getState().snapshotLoaded,false);
  assert.equal(store.getState().sessions.has("removed"),true,"keep the inventory during a reconnect");
  assert.equal(store.getState().events.get("active")?.[0]?.seq,1);
  store.dispatch({ type: "msg",msg: { type: "session_snapshot_page",sessions: [session("other")],complete: false } });
  assert.equal(store.getState().snapshotLoaded,false);
  store.dispatch({ type: "msg",msg: { type: "session_snapshot_page",sessions: [{ ...session("active"),projection: "summary",title: "Fresh Title" }],complete: true } });
  assert.equal(store.getState().snapshotLoaded,true);
  assert.deepEqual([...store.getState().sessions.keys()].sort(),["active","other"]);
  assert.equal(store.getState().events.get("active")?.[0]?.seq,1);
  assert.equal(store.getState().sessions.get("active")?.projection,undefined,"keep the mounted detail across summary pages");
  assert.equal(store.getState().sessions.get("active")?.title,"Fresh Title","refresh list facts while retaining detail");
});

test("a reconnect's summary page keeps how a campaign allowance governs the open session", () => {
  const store=new Store({ name: "session",id: "active" });
  const campaignAllocation={ rootSessionId: "active",generation: "gen-1",revision: 0,cost: "allocated",toolCalls: "allocated",
    reserved: true,exhausted: ["cost"] } as const;
  store.dispatch({ type: "msg",msg: { type: "snapshot",capabilities: { sessionSubscriptionsV2: true },
    runners: [],boxes: [],sessions: [{ ...session("active"),campaignAllocation: { ...campaignAllocation,exhausted: ["cost"] } }] } });
  store.dispatch({ type: "msg",msg: { type: "snapshot",sessionsComplete: false,
    capabilities: { sessionSubscriptionsV2: true },runners: [],boxes: [],sessions: [] } });
  store.dispatch({ type: "msg",msg: { type: "session_snapshot_page",sessions: [{ ...session("active"),projection: "summary" }],complete: true } });
  assert.deepEqual(store.getSession("active")!.campaignAllocation,campaignAllocation);
});

test("a page invalidates a replaced timeline and final absence removes a stale routed session", () => {
  const store=new Store({ name: "session",id: "active" });
  const header={ type: "snapshot" as const,capabilities: { sessionSubscriptionsV2: true },runners: [],boxes: [],sessions: [session("active")] };
  store.dispatch({ type: "msg",msg: header });
  store.dispatch({ type: "msg",msg: { type: "session_event",event: {
    id: 1,sessionId: "active",seq: 1,ts: 1,payload: { kind: "agent_message",text: "Old" },
  } } });
  store.dispatch({ type: "msg",msg: { ...header,sessions: [],sessionsComplete: false } });
  store.dispatch({ type: "msg",msg: { type: "session_snapshot_page",sessions: [session("active",2)],complete: true } });
  assert.equal(store.getState().events.has("active"),false);
  store.dispatch({ type: "msg",msg: { ...header,sessions: [],sessionsComplete: false } });
  store.dispatch({ type: "msg",msg: { type: "session_snapshot_page",sessions: [session("other")],complete: true } });
  assert.equal(store.getState().sessions.has("active"),false);
  assert.equal(store.getState().eventEpochs.has("active"),false);
  store.dispatch({ type: "msg",msg: { type: "session_snapshot_page",sessions: [session("stale")],complete: true } });
  assert.equal(store.getState().sessions.has("stale"),false,"pages outside an initial inventory are ignored");
});

test("paged summary hydration preserves a current-turn opening and its unread range", () => {
  const store=new Store({ name: "session",id: "active" });
  store.dispatch({ type: "msg",msg: { type: "snapshot",sessionsComplete: false,
    capabilities: { sessionSubscriptionsV2: true,currentTurnOpening: true },
    runners: [],boxes: [],sessions: [] } });
  assert.equal(store.getState().snapshotLoaded,false);
  assert.equal(store.getState().currentTurnOpeningSupported,true);
  store.dispatch({ type: "msg",msg: { type: "session_snapshot_page",
    sessions: [{ ...session("active"),projection: "summary" }],complete: true } });
  assert.equal(store.getState().snapshotLoaded,true);
  assert.equal(store.getState().currentTurnOpeningSupported,true);
  assert.equal(store.getState().sessionSummarySnapshots,true);
  const detail=store.beginSessionDetailLoad("active");
  const generation=store.getState().snapshotRevision;
  store.beginEventHistoryLoad("active",1,-1,generation);
  assert.equal(store.loadTurnStartWindow("active", {
    events: [{ id: 10,sessionId: "active",seq: 10,ts: 10,
      payload: { kind: "user_message",text: "Opening",images: [] } }],
    eventEpoch: 1,turnStartSeq: 10,nextAfter: 10,tailSeq: 100,
    hasMoreLater: true,hasMoreOlder: true,turnAligned: true,cacheComplete: true,
  },-1,generation),true);
  assert.equal(detail.apply({ ...session("active"),queueHeld: false }),true);
  assert.equal(store.getState().events.get("active")?.[0]?.seq,10);
  assert.equal(store.getState().eventWindows.get("active")?.openingStartSeq,10);
  assert.equal(store.getState().eventWindows.get("active")?.laterGap?.tailSeq,100);
  assert.equal(store.getState().eventHistory.get("active")?.everComplete,false);
  store.dispatch({ type: "msg",msg: { type: "snapshot",
    runners: [],boxes: [],sessions: [session("active")] } });
  assert.equal(store.getState().currentTurnOpeningSupported,false,"legacy reconnect cannot retain a stale capability");
  assert.equal(store.getState().sessionSummarySnapshots,false);
});

test("authoritative summary omissions clear optional list facts without discarding detail-only fields", () => {
  const store=new Store({ name: "inbox" });
  const previous={ ...session("active"),stopOperation: { status: "stop_pending" },holds: [{ kind: "queue" }],
    queueHold: { holdId: "old" },backgroundDeliveries: [{ parentTurnId: "old" }],
    roleConversion: { targetRole: "orchestrator",phase: "preparing" },capacityWait: { reason: "old" },
    worktreePath: "/active",worktrees: [{ id: "active",path: "/active",branch: "Old",source: "created" }],
    campaignRequests: { human: 3,orchestrator: 0 },queueHeld: true,activeTurnId: "old-turn",
    agentCapabilities: { slashCommands: [{ name: "retained",description: "Detail" }] } } as unknown as SessionView;
  store.dispatch({ type: "msg",msg: { type: "snapshot",runners: [],boxes: [],sessions: [previous] } });
  store.dispatch({ type: "msg",msg: { type: "snapshot",runners: [],boxes: [],sessions: [], sessionsComplete: false } });
  store.dispatch({ type: "msg",msg: { type: "session_snapshot_page",sessions: [{ ...session("active"),projection: "summary" }],complete: true } });
  const current=store.getState().sessions.get("active")!;
  for (const field of ["stopOperation","holds","queueHold","backgroundDeliveries","roleConversion","capacityWait","campaignRequests","worktrees","queueHeld","activeTurnId"] as const) {
    assert.equal(current[field],undefined,`${field} must clear when omitted from the authoritative summary`);
  }
  assert.deepEqual(current.agentCapabilities,previous.agentCapabilities);
});

test("a retained Full Control detail never makes a reconnected Custom summary read as Campaign Complete (#2940)", () => {
  // Full Control was revoked while disconnected: the store keeps the earlier detail's projection, but
  // the fresh summary's own policy is Custom and it carries no Full Control status.
  const store=new Store({ name: "inbox" });
  const fullControl={ mode: "full_control",boundary: { version: 1,revision: 2,issueScopeRevision: 1,repository: "owner/repo",
    objective: "Deliver",authorizedByUserId: "user",authorizedAt: 1,operations: [],delegatablePolicyIds: [] } };
  const attention={ version: 1,humanActions: [],meaningfulAt: 1,result: { revision: "r1",at: 1,owner: "human" },acknowledgedRevision: null };
  const detail={ ...session("root"),role: "orchestrator",attention,orchestratorPolicy: { control: fullControl },
    fullControlCampaignStatus: "verified_complete",orchestratorCampaign: { status: "verified_complete",policyRevision: 2,control: fullControl } } as unknown as SessionView;
  store.dispatch({ type: "msg",msg: { type: "snapshot",runners: [],boxes: [],sessions: [detail] } });
  assert.equal(completedFullControlCampaign(store.getState().sessions.get("root")!),true,"before the revoke");
  store.dispatch({ type: "msg",msg: { type: "snapshot",runners: [],boxes: [],sessions: [], sessionsComplete: false } });
  store.dispatch({ type: "msg",msg: { type: "session_snapshot_page",sessions: [{ ...session("root"),projection: "summary",role: "orchestrator",
    attention,orchestratorPolicy: { control: { mode: "custom" } } } as unknown as SessionView],complete: true } });
  const current=store.getState().sessions.get("root")!;
  assert.equal(current.projection,undefined,"the mounted detail is retained");
  assert.equal(current.orchestratorCampaign?.control?.mode,"full_control","with its pre-revoke projection");
  assert.equal(completedFullControlCampaign(current),false);
  assert.notEqual(outstandingSessionResult(current),null);
  assert.equal(sessionRowStatus(current).badge?.meta.label,"Ready for Review");
});

test("held sessions are the previous credential's until the next inventory is complete, also when no inventory came before (#5362)", () => {
  for (const first of ["inventory", "one session read alone"]) {
    const store = new Store();
    const connect = (credential: string | null) => store.dispatch({ type: "conn", conn: "connecting", credential });
    const inventory = (over: object) => store.dispatch({ type: "msg", msg: { type: "snapshot", runners: [], boxes: [], sessions: [], ...over } });
    const own = () => [null, "second"].map((credential) => sessionsReadWith(store.getState(), credential));
    connect(null);
    if (first === "inventory") inventory({ sessions: [session("private")] });
    else store.loadSession(session("private"));
    assert.deepEqual(own(), [true, false], first);
    connect(null);
    assert.deepEqual(own(), [true, false], "a reconnect changes nothing");
    connect("second");
    store.dispatch({ type: "conn", conn: "online" });
    assert.deepEqual(own(), [false, false]);
    inventory({ sessionsComplete: false });
    store.dispatch({ type: "msg", msg: { type: "session_snapshot_page", sessions: [session("shared")], complete: false } });
    assert.deepEqual(own(), [false, false], "the earlier sessions are still held");
    store.dispatch({ type: "msg", msg: { type: "session_snapshot_page", sessions: [], complete: true } });
    assert.deepEqual([own(), [...store.getState().sessions.keys()]], [[false, true], ["shared"]]);
  }
});

for (const paged of [false, true]) {
  test(`a ${paged ? "paged" : "whole"} inventory keeps the archived session on screen for the same credential only (#5362)`, () => {
    const store = new Store({ name: "session", id: "archived" });
    const connect = (credential: string) => {
      storeDeviceToken(credential);
      store.dispatch({ type: "conn", conn: "connecting", credential });
    };
    const current = () => store.getState().inventoryCurrent;
    const inventory = (): boolean => {
      const header = { type: "snapshot" as const, runners: [], boxes: [], sessions: [] };
      store.dispatch({ type: "conn", conn: "online" });
      assert.equal(current(), false, "the first frame alone is no inventory");
      store.dispatch({ type: "msg", msg: paged ? { ...header, sessionsComplete: false } : header });
      if (paged) {
        assert.equal(current(), false);
        store.dispatch({ type: "msg", msg: { type: "session_snapshot_page", sessions: [], complete: true } });
      }
      assert.equal(current(), true);
      return store.getState().sessions.has("archived");
    };
    connect("first");
    // A link to it was opened before the first inventory arrived.
    store.loadSession({ ...session("archived"), archived: true });
    assert.equal(inventory(), true);
    store.dispatch({ type: "conn", conn: "offline" });
    assert.equal(current(), false);
    connect("first");
    assert.equal(inventory(), true, "across a reconnect");
    connect("second");
    assert.equal(inventory(), false, "not across a pairing");
    store.loadSession({ ...session("archived"), archived: true });
    connect("third");
    const read = store.beginSessionDetailLoad("archived");
    assert.equal(read.apply({ ...session("archived"), archived: true, title: "Read as the third" }), true);
    assert.equal(inventory(), true, "but one read again since the pairing stays");
    assert.equal(store.getState().sessions.get("archived")!.title, "Read as the third");
  });

  test(`a ${paged ? "paged" : "whole"} inventory drops an archived session opened after pairing again unless this person read it (#5362)`, () => {
    const archived = { ...session("archived"), archived: true };
    const rows: Array<[string, (store: Store) => void, boolean]> = [
      ["a row still listed from before", (store) => store.loadSession(archived), false],
      ["a row known to be read as the first", (store) => store.loadSession(archived, "first"), false],
      ["a row read as the second", (store) => store.loadSession(archived, "second"), true],
      ["the first's late answer over it", (store) => { store.loadSession(archived, "second"); store.loadSession({ ...archived, title: "Late" }); }, false],
      ["a row read with a third token, set in another tab", (store) => { storeDeviceToken("third"); store.loadSession(archived, "third"); }, false],
      ["a frame on the second's socket over it", (store) => { store.loadSession(archived, "second"); store.receiveFrame({ type: "session_upsert", session: { ...archived, title: "Live" } }); }, true],
    ];
    for (const [name, open, kept] of rows) {
      const store = new Store({ name: "session", id: "archived" });
      for (const credential of ["first", "second"]) {
        storeDeviceToken(credential);
        store.dispatch({ type: "conn", conn: "connecting", credential });
        if (credential === "first") store.dispatch({ type: "msg", msg: { type: "snapshot", runners: [], boxes: [], sessions: [] } });
      }
      open(store);
      assert.equal(sessionsReadWith(store.getState(), "second"), false, name);
      store.dispatch({ type: "msg", msg: { type: "snapshot", runners: [], boxes: [], sessions: [], ...(paged ? { sessionsComplete: false } : {}) } });
      if (paged) store.dispatch({ type: "msg", msg: { type: "session_snapshot_page", sessions: [], complete: true } });
      assert.equal(store.getState().sessions.has("archived"), kept, name);
    }
  });
}
