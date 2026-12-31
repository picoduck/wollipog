import assert from "node:assert/strict";
import test from "node:test";
import { PROTOCOL_VERSION, type RunnerView } from "@wollipog/protocol";
import { machineUpdates } from "./update-inventory.js";
import { machineListEntries } from "./runners.js";
import { ApiError, type ApiClient } from "./api.js";
import { installReviewedDesktopUpdate, type DesktopUpdateSetting } from "./desktop-updates.js";
import { prepareChoices, reconcile, runUpdates, stillOffered, type UpdateResult } from "./coordinated-updates.js";
import type { UpdateInventory } from "./use-update-inventory.js";

const desktop = {
  desktop: true, status: {
    reviewedInstall: true, currentVersion: "1.0", checksAllowed: true, install: { mode: "inPlace" },
    lastCheck: { state: "available", checkedAt: 1, version: "2.0", releaseUrl: "https://example.test/v2" },
  },
} as DesktopUpdateSetting;
function inventory(): UpdateInventory {
  const runner: RunnerView = {
    runnerId: "local", hostname: "local", version: "1.0", os: "linux", status: "online",
    connectedAt: 1, lastSeen: 1, workspaces: [], agentsRefreshed: true, canManage: true,
    protocolVersion: PROTOCOL_VERSION, agents: [{
      id: "codex", name: "Codex", version: "1.0", available: true, context: { kind: "native" },
      source: "discovered", command: "codex", args: [], env: {},
      installation: { id: "one", path: "/opt/codex", via: "path" },
      update: { status: "update_available", offerId: "a".repeat(64), releaseManager: "codex_npm",
        managedExternally: false, checkedAt: 1, channel: "stable", latestPublishedVersion: "2.0",
        evidenceSource: "npm", guidance: "" },
    }],
  };
  const ssh = { ...runner, runnerId: "ssh", hostname: "ssh", protocolVersion: 150 };
  const entries = machineListEntries(new Map([["local", runner], ["ssh", ssh]]), [
    { boxId: "box", runnerId: "ssh", sshTarget: "ssh", status: "online", lastError: null, createdAt: 1, deployedVersion: "a".repeat(16) },
  ]);
  return { connected: true, desktop: structuredClone(desktop), local: true,
    machines: entries.map(entry => machineUpdates(entry, true, false, entry.runnerId === "local", true)),
    count: 3, loading: false, unavailable: false, retry() {} };
}

function fixture() {
  const calls: string[] = [];
  const target = { sha256: "b".repeat(64), triple: "x86_64-unknown-linux-gnu", source: "release-cache" as const, releaseTag: "v1" };
  let live: UpdateInventory | null = inventory();
  let saved: UpdateResult[] = [];
  const api: Pick<ApiClient, "reviewedRunnerUpdate" | "updateHarness" | "installAntigravity"> = {
    async reviewedRunnerUpdate(_, body) {
      calls.push(body.action);
      if (body.action === "review") return { status: "ready", target: { ...target } };
      assert.deepEqual(body.target, target);
      const box = live!.machines.find(g => g.machine.box)!.machine.box!;
      box.deployedVersion = target.sha256.slice(0, 16);
      box.harnessReadiness = { state: "ready", checkedAt: 5 };
      return { status: "started", target };
    },
    async updateHarness(id, body) {
      assert.equal(id, "local");
      assert.equal(body.offerId, "a".repeat(64));
      calls.push("harness");
      return { version: "2.0" };
    },
    async installAntigravity() { throw new Error("unexpected"); },
  };
  return { api, calls, target, live, disconnect() { live = null; }, read: () => live, saved: () => saved,
    save(rows: UpdateResult[]) { saved = structuredClone(rows); return true; },
    async installDesktop(target: { version: string }) {
      assert.equal(target.version, "2.0");
      assert.equal(saved.find(r => r.kind === "desktop")?.state, "Installing");
      calls.push("restart");
      return { outcome: "restarting" as const };
    } };
}

test("one reviewed bundle, a verified harness, then renewed review on the restarted controller before SSH", async () => {
  const f = fixture();
  const choices = await prepareChoices(f.live, f.api);
  const selected = new Set(choices.filter(c => c.install).map(c => c.id));
  assert.equal(selected.size, 3, "the old runner cannot update its harness and the bundled runner is included");
  await runUpdates({ ...f, choices, selected, previous: [] });
  assert.deepEqual(f.calls, ["review", "harness", "restart"]);
  f.live.desktop.status!.currentVersion = "2.0";
  f.live.desktop.status!.lastCheck = null;
  assert.equal(reconcile(f.saved(), f.live, "1.0").find(r => r.kind === "desktop")?.state, "Unverified");
  f.live.machines.find(g => g.bundled)!.machine.runner!.version = "2.0";
  const previous = reconcile(f.saved(), f.live, "2.0");
  assert.equal(previous.find(r => r.kind === "desktop")?.state, "Verified");
  assert.equal(previous.find(r => r.runnerId === "ssh" && r.kind === "runner")?.state, "Deferred");
  f.target.releaseTag = "v2";
  f.target.sha256 = "c".repeat(64);
  const renewed = await prepareChoices(f.live, f.api);
  assert.equal(renewed.find(c => c.install?.kind === "runner")?.to, "v2");
  await runUpdates({ ...f, choices: renewed, selected, previous });
  assert.deepEqual(f.calls, ["review", "harness", "restart", "review", "install"]);
  assert.equal(f.saved().filter(row => row.state === "Verified").length, 3);
});

test("disconnection after dispatch keeps an uncertain outcome and does not replay or continue on reconnect", async () => {
  const f = fixture();
  const choices = await prepareChoices(f.live, f.api);
  f.api.updateHarness = async () => { f.disconnect(); throw new Error("lost acknowledgement"); };
  await runUpdates({ ...f, choices, selected: new Set(choices.map(c => c.id)), previous: [] });
  assert.equal(f.saved().filter(row => row.state === "Unverified").length, 1);
  assert.equal(f.saved().filter(row => row.state === "Deferred").length, 2);
  const fresh = inventory();
  const agent = fresh.machines.find(g => g.bundled)!.harnesses[0]!.agent!;
  agent.version = "2.0";
  agent.update!.status = "up_to_date";
  const restored = reconcile(f.saved(), fresh);
  assert.equal(restored.filter(row => row.state === "Verified").length, 1);
  assert.deepEqual(f.calls, ["review"]);
});

test("active work, changed release or channel, lost permission, legacy shells and unavailable storage prevent dispatch", async () => {
  const f = fixture();
  const choices = await prepareChoices(f.live, f.api);
  const app = choices.find(item => item.kind === "desktop")!;
  const agent = choices.find(item => item.install?.kind === "harness")!;
  assert.equal(stillOffered(f.live, app), true);
  f.live.desktop.status!.prereleaseUpdates = true;
  assert.equal(stillOffered(f.live, app), false);
  f.live.desktop.status!.prereleaseUpdates = false;
  f.live.desktop.status!.reviewedInstall = undefined;
  assert.equal(stillOffered(f.live, app), false);
  const group = f.live.machines.find(g => g.bundled)!;
  group.harnesses[0]!.agent!.update!.offerId = "b".repeat(64);
  assert.equal(stillOffered(f.live, agent), false);
  group.harnesses[0]!.agent!.update!.offerId = "a".repeat(64);
  for (const [active, admin] of [[true, true], [false, false]] as const) {
    const changed = machineUpdates(group.machine, true, active, true, admin);
    assert.equal(stillOffered({ ...f.live, machines: [changed] }, agent), false);
  }
  assert.equal(await runUpdates({ ...f, choices, selected: new Set([agent.id]), previous: [], save: () => false }), false);
  assert.deepEqual(f.calls, ["review"]);
});

test("Antigravity requires a matching verified managed executable and operation on the reviewed Machine", async () => {
  const f = fixture();
  const local = f.live.machines.find(g => g.bundled)!.machine;
  local.name = "ssh";
  const setup: NonNullable<RunnerView["antigravitySetup"]> = {
    status: "ready", checkedAt: 1, version: 1, credentialStore: "shared_os_keyring",
    executable: { source: "managed", path: "/opt/agy", version: "1.0.0" },
    managedInstall: { available: true, active: { version: "1.0.0", activatedAt: 1, installerSha256: "",
      manifestUrl: "", archiveUrl: "", archiveSha512: "" },
      latest: { version: "2.0.0", checkedAt: 1, offerId: "c".repeat(64) } },
  };
  local.runner!.antigravitySetup = setup;
  f.live.machines = f.live.machines.map(g => machineUpdates(g.machine, true, false, g.bundled, true));
  const choices = await prepareChoices(f.live, f.api);
  const agy = choices.find(choice => choice.kind === "antigravity")!;
  assert.equal(agy.machine, "ssh (local)");
  assert.ok(agy.install);
  f.api.installAntigravity = async (id, offer) => {
    assert.equal(id, "local");
    assert.equal(offer, "c".repeat(64));
    setup.managedInstall!.operation = { operationId: "op", startedAt: 1, status: "succeeded", kind: "update" };
    setup.executable!.version = "2.0.0";
    setup.managedInstall!.active!.version = "2.0.0";
    return { setup };
  };
  await runUpdates({ ...f, choices, selected: new Set([agy.id]), previous: [] });
  const row = f.saved().find(row => row.kind === "antigravity")!;
  assert.equal(row.state, "Verified");
  setup.managedInstall!.activeCheckFailed = true;
  assert.equal(reconcile([{ ...row, state: "Installing" }], f.live)[0]?.state, "Unverified");
});

test("background SSH work blocks its own runner update but leaves the desktop eligible", async () => {
  const f = fixture();
  const ssh = f.live.machines.find(g => g.machine.box)!;
  ssh.machine.box!.background = true;
  for (const active of [true, false]) {
    f.live.machines = [machineUpdates(ssh.machine, true, active, false, true, undefined, !active)];
    const choices = await prepareChoices(f.live, f.api);
    assert.equal(choices.find(c => c.kind === "desktop")?.install?.kind, "desktop");
    assert.equal(choices.find(c => c.kind === "runner")?.install, undefined);
  }
});

test("parked SSH sessions block both restarts with guidance, leaving harnesses eligible", async () => {
  const f = fixture();
  const ssh = f.live.machines.find(g => g.machine.box)!;
  ssh.machine.runner!.protocolVersion = PROTOCOL_VERSION;
  f.live.machines = [machineUpdates(ssh.machine, true, false, false, true, undefined, true)];
  const choices = await prepareChoices(f.live, f.api);
  assert.deepEqual(f.calls, []);
  for (const choice of choices.filter(c => c.kind !== "harness")) {
    assert.ok(!choice.install);
    assert.match(choice.detail, /idle sessions/);
  }
  assert.equal(choices.find(c => c.kind === "harness")?.install?.kind, "harness");
});

test("a failed harness leaves independent work available and a held desktop never confirms over work", async () => {
  const f = fixture();
  const choices = await prepareChoices(f.live, f.api);
  f.api.updateHarness = async () => { throw new ApiError("busy", 409); };
  const commands: unknown[] = [];
  await runUpdates({ ...f, choices, selected: new Set(choices.map(c => c.id)), previous: [],
    installDesktop: target => installReviewedDesktopUpdate(target, {
      isTauri: () => true,
      invoke: async <T>(name: string, args?: Record<string, unknown>) => {
        commands.push([name, args]);
        return { outcome: "heldForWork", sessions: 1 } as T;
      },
    }),
  });
  assert.deepEqual(commands, [["install_desktop_update", { confirmed: false,
    reviewed: { kind: "desktop", version: "2.0", prereleaseUpdates: false, releaseUrl: "https://example.test/v2" } }]]);
  assert.equal(f.saved().find(row => row.kind === "desktop")?.state, "Deferred");
  assert.equal(f.saved().filter(row => row.state === "Failed").length, 1);
  assert.deepEqual(f.calls, ["review", "install"]);
});
