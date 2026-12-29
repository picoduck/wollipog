import assert from "node:assert/strict";
import test from "node:test";
import { ANTIGRAVITY_AGENT_ID, PROTOCOL_VERSION, type AgentDefinition, type RunnerView } from "@wollipog/protocol";
import { machineListEntries } from "./runners.js";
import { machineUpdates } from "./update-inventory.js";

const agent: AgentDefinition = {
  id: "codex", name: "Codex", version: "1.0.0", available: true, context: { kind: "native" },
  source: "discovered", command: "codex", args: [], env: {},
  installation: { id: "one", path: "/opt/codex", via: "path" },
  update: { status: "update_available", offerId: "a".repeat(64), releaseManager: "codex_npm",
    managedExternally: false, checkedAt: 1, channel: "stable", latestPublishedVersion: "2.0.0",
    evidenceSource: "npm", guidance: "" },
};
const runner: RunnerView = {
  runnerId: "studio", hostname: "studio", version: "1", os: "linux", status: "online",
  connectedAt: 1, lastSeen: 1, workspaces: [], agentsRefreshed: true, canManage: true,
  protocolVersion: PROTOCOL_VERSION, agents: [agent],
};
function inventory(changes: Partial<RunnerView> = {}, busy = false, connected = true, admin = true) {
  const [entry] = machineListEntries(new Map([[runner.runnerId, { ...runner, ...changes }]]), []);
  return machineUpdates(entry!, connected, busy, false, admin);
}

test("an exact offer counts once per installation and only with a current manageable Machine", () => {
  const rows = inventory({ agents: [agent, { ...agent, id: "alias" }] }).harnesses;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.actionable, true);
  for (const changes of [{ canManage: undefined }, { canManage: false }, { agentsRefreshed: false },
    { protocolVersion: 100 }, { status: "offline" as const }]) {
    assert.equal(inventory(changes).harnesses[0]?.actionable, false);
  }
  const scoped = inventory({}, false, true, false);
  assert.equal(scoped.canRediscover, false);
  assert.equal(scoped.harnesses[0]?.actionable, false);
  assert.equal(scoped.harnesses[0]?.status, "Admin Required");
  assert.equal(inventory({}, false, false).harnesses[0]?.actionable, false);
  assert.equal(inventory({}, true).harnesses[0]?.status, "Waiting for Idle Machine");
  for (const changes of [{ source: "config" as const }, { installation: undefined }, { context: undefined },
    { update: { ...agent.update!, managedExternally: true } }, { update: { ...agent.update!, offerId: undefined } }]) {
    const row = inventory({ agents: [{ ...agent, ...changes }] }).harnesses[0]!;
    assert.equal(row.actionable, false);
    assert.equal(row.status, "New Release Published");
    assert.equal(row.available, "2.0.0");
  }
});

test("SSH compatibility uses one Machine and keeps interruption and access separate", () => {
  const ssh = { ...runner, protocolVersion: 100 };
  const entries = machineListEntries(new Map([[ssh.runnerId, ssh]]), [{
    boxId: "box", runnerId: runner.runnerId, sshTarget: "studio", status: "online", lastError: null, createdAt: 1,
  }]);
  assert.equal(entries.length, 1);
  const group = machineUpdates(entries[0]!, true, true, false, true);
  const review = group.runnerEntry;
  assert.equal(review.status, "Update Required");
  assert.equal(group.reviewRunner, true, "the existing compatibility review stays accessible");
  assert.equal(review.actionable, false, "a protocol warning alone is not a verified installation offer");
  assert.match(review.guidance!, /interrupt/);
  assert.equal(machineUpdates(entries[0]!, true, false, false, false).runnerEntry.actionable, false);
  assert.equal(inventory(ssh).runnerEntry.actionable, false);
});

test("a confirmed SSH build belongs to an idle installation and stays separate from protocol warnings", () => {
  const [machine] = machineListEntries(new Map([[runner.runnerId, runner]]), [{
    boxId: "box", runnerId: runner.runnerId, sshTarget: "studio", status: "online", lastError: null, createdAt: 1,
    deployedVersion: "a".repeat(16),
  }]);
  const key = machineUpdates(machine!, true, false, false, true).buildKey!;
  const target = { releaseTag: "v2", sha256: "b".repeat(64), triple: "x86_64-unknown-linux-gnu", source: "staged" as const };
  const checks = new Map([[key, { target }]]);
  const read = (connected = true, busy = false, admin = true) => machineUpdates(machine!, connected, busy, false, admin, checks);
  assert.equal(read().runnerEntry.actionable, true);
  assert.equal(read().runnerEntry.available, "v2");
  assert.ok(!read().runnerEntry.attention);
  assert.equal(read(false).runnerEntry.actionable, false);
  assert.equal(read(true, true).runnerEntry.actionable, false);
  assert.equal(read(true, false, false).runnerEntry.actionable, false);
  machine!.runner = { ...runner, canManage: false };
  assert.equal(read().runnerEntry.actionable, false);
  machine!.runner = { ...runner, connectedAt: 2 };
  assert.equal(read().runnerEntry.actionable, false);
  machine!.runner = runner;
  machine!.box!.deployedVersion = "b".repeat(16);
  assert.equal(read().runnerEntry.actionable, false);
});

test("Antigravity counts the setup once, distinguishes publication and respects policy", () => {
  const setup: NonNullable<RunnerView["antigravitySetup"]> = {
    status: "ready", checkedAt: 1, version: 1, credentialStore: "shared_os_keyring",
    executable: { source: "managed", path: "/opt/agy", version: "1.0.0" },
    managedInstall: { available: true, active: { version: "1.0.0", activatedAt: 1, installerSha256: "",
      manifestUrl: "", archiveUrl: "", archiveSha512: "" }, latest: { version: "2.0.0", checkedAt: 1 } },
  };
  const rows = () => inventory({ agents: [{ ...agent, id: ANTIGRAVITY_AGENT_ID }], antigravitySetup: setup }).harnesses;
  assert.equal(rows().length, 1);
  assert.equal(rows()[0]?.status, "New Release Published");
  setup.managedInstall!.latest!.offerId = "b".repeat(64);
  assert.equal(rows()[0]?.actionable, true);
  assert.equal(inventory({ antigravitySetup: setup }, false, true, false).harnesses
    .find(item => item.id === "antigravity")?.actionable, true);
  setup.managedInstall!.releaseCheck = { status: "pinned", checkedAt: 1 };
  assert.equal(rows()[0]?.actionable, false);
  assert.equal(rows()[0]?.status, "Pinned by Machine Policy");
});
