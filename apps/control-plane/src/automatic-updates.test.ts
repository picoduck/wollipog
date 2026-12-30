import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import { PROTOCOL_VERSION, type HarnessUpdateResultMessage, type RunnerMetadata } from "@wollipog/protocol";
import { AutomaticUpdates, registerAutomaticUpdates } from "./automatic-updates.js";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";

const hour = 3_600_000;
function fixture(t: TestContext, ssh = false) {
  let now = Date.now();
  const db = ControlPlaneDb.open(":memory:");
  t.after(() => db.close());
  const identity = db.localIdentityContext();
  const owner = db.operatingHumanPrincipal(identity.userId, identity.organizationId)!;
  const id = "lab";
  const metadata: RunnerMetadata = { runnerId: id, hostname: id, os: "linux", version: "1.0.0", workspaces: [],
    agents: [{ id: "codex", name: "Codex", source: "discovered", context: { kind: "native" },
      version: "1.1.0", env: {}, command: "/fixture/codex", args: [], bin: "codex",
      installation: { id: "one", path: "/fixture/codex", targetIdentity: "identity", via: "path" },
      update: { operatorApproved: true, status: "update_available", installedVersion: "1.1.0",
        latestKnownCompatibleVersion: "1.2.0", offerId: "a".repeat(64), channel: "stable", checkedAt: now,
        evidenceSource: "Machine", managedExternally: false, guidance: "" } }] };
  if (ssh) {
    db.createBox({ runnerId: id, boxId: "box", sshTarget: id, sshPort: 22, workspaces: [], autoReconnect: false, now });
    db.setBoxStatus("box", "online", now);
    db.setBoxTriple("box", "x86_64-unknown-linux-gnu", now);
    db.setBoxDeployedVersion("box", "a".repeat(16), now);
  }
  db.registerRunner(metadata, now, PROTOCOL_VERSION);
  const update = metadata.agents[0]!.update!;
  const advance = (hours = 0) => {
    now += hours * hour;
    update.checkedAt = now;
    db.updateRunnerAgents(id, metadata.agents, now);
  };
  advance();
  const hub = new Hub(db);
  const requests: string[] = [];
  const downloads: string[] = [];
  hub.isRunnerOnline = () => true;
  hub.sendToRunner = (_, msg) => {
    assert.equal(msg.type, "prepare_idle_harness_update");
    requests.push(msg.requestId);
    return true;
  };
  const locks = new Set<string>();
  const service = new AutomaticUpdates(db, hub, { async downloadRunnerRelease(triple) {
    downloads.push(triple);
    return "b".repeat(64);
  } }, locks, () => now);
  const view = () => service.list(owner)[0]!;
  const choose = (policy: "notify" | "download" | "idle", hours = 0) => {
    const { revision, targets } = view();
    const target = targets.find(t => policy === "notify" ? t.policy !== "notify" : t.supported === policy)!;
    assert.ok(target);
    assert.ok(service.change(owner, { runnerId: id, revision, id: target.id, policy, hours }));
  };
  const start = () => {
    const count = requests.length;
    const result = service.tick();
    assert.equal(requests.length, count + 1);
    const requestId = requests[count]!;
    return {
      authorize: () => service.authorize(id, requestId),
      finish(outcome: HarnessUpdateResultMessage["outcome"]) {
        hub.resolveRunnerRequest({ type: "harness_update_result", requestId, outcome }, id);
        return result;
      },
    };
  };
  const queue = () => db.createSession({ id: "work", runnerId: id, workspaceId: null, agentId: "codex", title: "Work",
    driver: "codex-app-server", config: {}, useWorktree: false, archived: true, now });
  return { db, owner, service, view, choose, advance, start, requests, update, id, queue, locks, downloads, metadata, hub };
}

test("default off, scoped approval, stable exact offer, idle work and verified history", async t => {
  const f = fixture(t);
  assert.equal(f.view().targets[0]?.policy, "notify");
  assert.equal(f.view().targets[0]?.hours, 24);
  await f.service.tick();
  f.choose("idle", 24);
  await f.service.tick();
  assert.match(f.view().activity[0]!.detail, /24-hour/);
  f.update.offerId = "b".repeat(64);
  f.advance(25);
  await f.service.tick();
  f.advance(23);
  await f.service.tick();
  f.advance(1);
  f.queue();
  await f.service.tick();
  f.db.updateSessionStatus("work", "idle", Date.now());
  f.db.setPendingApproval("work", { requestId: "approval", title: "Allow", options: [] });
  await f.service.tick();
  f.db.setPendingApproval("work", null);
  f.locks.add(f.id);
  await f.service.tick();
  f.locks.clear();
  assert.equal(f.requests.length, 0);
  const attempt = f.start();
  await f.service.tick();
  assert.equal(f.service.authorize("other", f.requests[0]!), false);
  assert.ok(attempt.authorize());
  assert.equal(attempt.authorize(), false);
  await attempt.finish("verified");
  assert.equal(f.view().activity[0]?.outcome, "Installed");
  assert.equal(f.view().activity[0]?.from, "1.1.0");
  assert.equal(f.view().activity[0]?.to, "1.2.0");
  assert.ok(f.view().activity[0]?.at);
  await f.service.tick();
  assert.equal(f.requests.length, 1);
});

for (const change of ["work", "permission", "pin", "offer", "disable", "exclusion", "disconnect"]) {
  test("activation refuses concurrent " + change, async t => {
    const f = fixture(t);
    f.choose("idle");
    const attempt = f.start();
    switch (change) {
      case "work": f.queue(); break;
      case "permission": f.db.canManageRunner = () => false; break;
      case "pin": f.update.managedExternally = true; f.advance(); break;
      case "offer": f.update.offerId = "c".repeat(64); f.advance(); break;
      case "disable": f.choose("notify"); break;
      case "exclusion": assert.ok(f.service.change(f.owner, { runnerId: f.id, revision: f.view().revision, excluded: true })); break;
      case "disconnect": f.db.markOffline(f.id, Date.now()); break;
    }
    assert.equal(attempt.authorize(), false);
    await attempt.finish("busy");
    if (change === "offer") f.choose("notify");
    await f.service.tick();
    assert.equal(f.requests.length, 1);
  });
}

test("failed checks back off, a new offer recovers, lost verification never replays", async t => {
  const f = fixture(t);
  f.choose("idle");
  for (let index = 1; index <= 3; index++) {
    await f.start().finish("failed");
    await f.service.tick();
    assert.equal(f.requests.length, index);
    f.advance(index);
  }
  await f.service.tick();
  assert.equal(f.requests.length, 3);
  assert.match(f.view().activity[0]!.detail, /manually/);
  f.update.offerId = "b".repeat(64);
  f.advance();
  const attempt = f.start();
  assert.ok(attempt.authorize());
  await attempt.finish("unverified");
  f.advance(48);
  await f.service.tick();
  assert.equal(f.view().activity[0]?.outcome, "Unverified");
  assert.equal(f.requests.length, 4);
});

test("revoking the consenting device during preparation stops activation and retires consent", async t => {
  const f = fixture(t);
  f.db.createDevice({ id: "tablet", name: "Tablet", tokenHash: "fixture", now: Date.now() });
  f.owner.deviceId = "tablet";
  f.choose("idle");
  const attempt = f.start();
  assert.ok(f.db.deleteDevice("tablet"));
  assert.equal(attempt.authorize(), false);
  await attempt.finish("busy");
  await f.service.tick();
  assert.equal(f.view().targets[0]?.policy, "notify");
  assert.match(f.view().activity[0]!.detail, /Access changed/);
});

test("offline revocation survives reconnect, stale edits and a late preparation result", async t => {
  const f = fixture(t);
  f.choose("idle");
  const prior = f.view();
  const attempt = f.start();
  f.db.markOffline(f.id, Date.now());
  f.choose("notify");
  f.db.registerRunner(f.metadata, Date.now() + 1, PROTOCOL_VERSION);
  f.advance();
  assert.equal(f.service.change(f.owner, { runnerId: f.id, revision: prior.revision,
    id: prior.targets[0]!.id, hours: 0, policy: "idle" }), false);
  assert.equal(attempt.authorize(), false);
  await attempt.finish("busy");
  await f.service.tick();
  assert.equal(f.view().targets[0]?.policy, "notify");
  assert.equal(f.requests.length, 1);
});

test("a committed grant can finish once but cannot restore revoked consent", async t => {
  const f = fixture(t);
  f.choose("idle");
  const attempt = f.start();
  assert.ok(attempt.authorize());
  f.choose("notify");
  assert.equal(attempt.authorize(), false);
  await attempt.finish("verified");
  f.update.offerId = "d".repeat(64);
  f.advance(1);
  await f.service.tick();
  assert.equal(f.requests.length, 1);
  assert.equal(f.view().targets[0]?.policy, "notify");
  assert.equal(f.view().activity[0]?.outcome, "Installed");
});

test("a fresh scheduler recovers an interrupted activation as unverified and does not replay it", async t => {
  const f = fixture(t);
  f.choose("idle");
  const attempt = f.start();
  assert.ok(attempt.authorize());
  const interrupted = f.db.automaticUpdateState(f.id)!;
  await attempt.finish("verified");
  // Restore the last durable snapshot available to a new server after an acknowledgement was lost.
  f.db.saveAutomaticUpdateState(f.id, interrupted);
  const restarted = new AutomaticUpdates(f.db, f.hub, { downloadRunnerRelease: async () => assert.fail() }, new Set());
  await restarted.tick();
  await restarted.tick();
  assert.equal(f.requests.length, 1);
  assert.equal(f.view().activity[0]?.outcome, "Unverified");
  assert.equal(restarted.authorize(f.id, f.requests[0]!), false);
});

test("persistent local activity defers without exhausting attempts or flooding history", async t => {
  const f = fixture(t);
  f.choose("idle");
  for (let i = 0; i < 4; i++) await f.start().finish("busy");
  assert.equal(f.view().activity.length, 1);
  const idle = f.start();
  assert.ok(idle.authorize());
  await idle.finish("verified");
  assert.equal(f.view().activity[0]?.outcome, "Installed");
});

test("alternating server work and a resident provider preserve failed checks", async t => {
  const f = fixture(t);
  f.choose("idle");
  await f.start().finish("failed");
  f.advance(1);
  f.queue();
  for (let cycle = 0; cycle < 30; cycle++) {
    await f.service.tick();
    f.db.updateSessionStatus("work", "idle", Date.now());
    await f.start().finish("busy");
    f.db.updateSessionStatus("work", "running", Date.now());
  }
  assert.deepEqual(f.view().activity.map(row => row.outcome), ["Deferred", "Failed"]);
  assert.match(f.view().activity[0]!.detail, /idle Machine/);
});

for (const granted of [false, true]) {
  test("losing the runner " + (granted ? "after" : "before") + " activation authorization", async t => {
    const f = fixture(t);
    const socket = { send() {} };
    f.hub.attachRunner(f.id, socket);
    f.choose("idle");
    const pending = f.service.tick();
    const requestId = f.requests[0]!;
    if (granted) assert.ok(f.service.authorize(f.id, requestId));
    assert.ok(f.hub.detachRunner(f.id, socket));
    await pending;
    assert.equal(f.service.authorize(f.id, requestId), false);
    assert.equal(f.view().activity[0]?.outcome, granted ? "Unverified" : "Failed");
    f.hub.attachRunner(f.id, socket);
    await f.service.tick();
    assert.equal(f.requests.length, 1);
    f.advance(1);
    if (granted) {
      await f.service.tick();
      assert.equal(f.requests.length, 1);
    } else {
      const next = f.start();
      assert.ok(next.authorize());
      await next.finish("verified");
    }
  });
}

test("restart during preparation before a grant or during a cache download allows bounded retries", async t => {
  for (const download of [true, false]) {
    const f = fixture(t, download);
    f.choose(download ? "download" : "idle");
    const pending = f.service.tick();
    const interrupted = f.db.automaticUpdateState(f.id)!;
    if (!download) f.hub.resolveRunnerRequest({ type: "harness_update_result", requestId: f.requests[0]!, outcome: "busy" }, f.id);
    await pending;
    f.db.saveAutomaticUpdateState(f.id, interrupted);
    await f.service.tick();
    assert.equal(f.view().activity[0]?.outcome, "Failed");
    await f.service.tick();
    f.advance(1);
    if (download) {
      await f.service.tick();
      assert.equal(f.downloads.length, 2);
    } else {
      await f.start().finish("busy");
    }
  }
});

test("freshness uses the server discovery receipt even if the runner clock is ahead", t => {
  const f = fixture(t);
  const receipt = f.update.checkedAt;
  f.update.checkedAt += hour;
  f.db.updateRunnerAgents(f.id, f.metadata.agents, receipt);
  assert.equal(f.view().targets[0]?.supported, "idle");
  f.db.updateRunnerAgents(f.id, f.metadata.agents, receipt - hour);
  assert.equal(f.view().targets[0]?.supported, null);
});

test("dashboard rejects stale or unsupported grants, pinning and older peers", async t => {
  const f = fixture(t);
  const app = Fastify();
  t.after(() => app.close());
  let user = f.owner;
  registerAutomaticUpdates(app, f.service, () => user);
  const url = "/api/automatic-updates";
  const payload = { runnerId: f.id, revision: "0", id: f.view().targets[0]!.id, hours: 24, policy: "idle" };
  const put = (changes = {}) => app.inject({ method: "PUT", url, payload: { ...payload, ...changes } });
  user = { ...user, role: "viewer" };
  assert.equal((await put()).statusCode, 403);
  assert.equal((await app.inject({ url })).statusCode, 403);
  user = f.owner;
  for (const changes of [{ hours: -1 }, { hours: 0.2 }, { hours: 721 }, { id: "bogus" }, { policy: "download" }]) {
    assert.equal((await put(changes)).statusCode, 409);
  }
  assert.equal((await put()).statusCode, 200);
  assert.equal((await put()).statusCode, 409);
  f.update.managedExternally = true;
  f.advance();
  assert.equal(f.view().targets[0]?.supported, null);
  f.choose("notify");
  assert.equal(f.view().targets.length, 0);
  f.update.managedExternally = false;
  f.db.registerRunner(f.metadata, Date.now(), 443);
  f.advance();
  assert.equal(f.view().targets[0]?.supported, null);
});

test("SSH download cannot deploy, opt in a harness or restart anything", async t => {
  const f = fixture(t, true);
  f.choose("download");
  f.queue();
  const download = f.service.tick();
  assert.equal(f.locks.has(f.id), false);
  await download;
  await f.service.tick();
  assert.deepEqual(f.downloads, ["x86_64-unknown-linux-gnu"]);
  assert.equal(f.requests.length, 0);
  assert.equal(f.view().activity[0]?.outcome, "Downloaded");
  assert.equal(f.db.getBox("box")?.deployedVersion, "a".repeat(16));
});
