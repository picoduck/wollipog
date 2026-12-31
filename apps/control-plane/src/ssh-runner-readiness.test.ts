import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { PROTOCOL_VERSION, type AgentDefinition } from "@wollipog/protocol";
import { BoxOrchestrator, stopAndWaitForManagedChild } from "./box-orchestrator.js";
import { ControlPlaneDb } from "./db.js";
import type { Hub } from "./hub.js";

const agent: AgentDefinition = { id: "codex", name: "Codex", command: "codex", args: [], env: {}, available: true };

test("migration records the missing authenticated account before restoring supervision", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const db = ControlPlaneDb.open(":memory:");
  const id = "box-0123abcd";
  const credentialId = "rcred_" + "c".repeat(32);
  db.createBox({ boxId: id, runnerId: id, sshTarget: "fixture.invalid", sshPort: 22, workspaces: [],
    autoReconnect: false, runnerDataDir: ".agent-manager/runner-data/" + id, now: 1 });
  db.registerRunner({ runnerId: id, hostname: "test", os: "linux", version: "test", agents: [agent], workspaces: [] }, 2, PROTOCOL_VERSION);
  db.updateRunnerAgents(id, [agent], 3);
  const baseline = { connectedAt: 1, refreshed: true, agents: [{ id: agent.id, available: true, ownershipBlocked: false }],
    accounts: [{ id: "work-codex", authStatus: "authenticated" as const }] };
  db.bindBackgroundService(id, { port: 22, sha256: "a".repeat(64), credentialId, transition: "verify", baseline });
  const orchestrator = new BoxOrchestrator({ db, hub: { boxChanged() {} } as unknown as Hub, cpPort: 4317,
    issueCredential: () => { throw new Error("unexpected launch"); },
    resolveBinary: async () => { throw new Error("unexpected launch"); } });
  const rt = (orchestrator as unknown as { runtimeFor(id: string): object }).runtimeFor(id);
  Object.assign(rt, { activeCredentialId: credentialId, readiness: { registered: true, baseline } });
  orchestrator.onRunnerAgentsUpdated(id);
  assert.equal(db.getBoxConfig(id)?.service?.transition, "verify");
  t.mock.timers.tick(10_000);
  assert.equal(db.getBoxConfig(id)?.service?.transition, "remove");
  assert.match(db.getBoxConfig(id)?.service?.reason ?? "", /Sign-in missing for work-codex/);
  await orchestrator.shutdown();
  db.close();
});

for (const rejected of [false, true]) test("migration restores supervision after " +
  (rejected ? "credential rejection" : "socket loss during verification"), async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const db = ControlPlaneDb.open(":memory:");
  const id = "box-0123abcd";
  const credentialId = "rcred_" + "c".repeat(32);
  db.createBox({ boxId: id, runnerId: id, sshTarget: "fixture.invalid", sshPort: 22, workspaces: [],
    autoReconnect: false, runnerDataDir: ".agent-manager/runner-data/" + id, now: 1 });
  db.bindBackgroundService(id, { port: 22, sha256: "a".repeat(64), credentialId, transition: "verify" });
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill() { return true; } }) as unknown as ChildProcess;
  const orchestrator = new BoxOrchestrator({ db, hub: { boxChanged() {} } as unknown as Hub, cpPort: 4317,
    issueCredential: () => { throw new Error("unexpected bootstrap"); },
    resolveBinary: async () => { throw new Error("unexpected bootstrap"); }, spawnTunnel: () => child });
  const internal = orchestrator as unknown as {
    runtimeFor(id: string): { activeCredentialId: string; privateTunnel: boolean; serviceOperation?: boolean };
    launch(cfg: unknown, runtime: unknown, epoch: number, token: string, adoption: null, path: string): void;
    remoteRunnerMatches(): Promise<boolean>;
  };
  const rt = internal.runtimeFor(id);
  rt.activeCredentialId = credentialId;
  internal.launch(db.getBoxConfig(id), rt, 0, "", null, "runner");
  rt.privateTunnel = true;
  db.serviceCredentialAccepted = () => !rejected;
  orchestrator.onRunnerRegistered(id, credentialId);
  orchestrator.onRunnerDisconnected(id);
  if (!rejected) {
    orchestrator.onRunnerRegistered(id, credentialId);
    t.mock.timers.tick(90_000);
  }
  const cfg = db.getBoxConfig(id)!;
  assert.equal(cfg.service?.transition, "remove");
  assert.match(cfg.service.reason!, rejected ? /credential rejected/ : /timed out/);
  internal.remoteRunnerMatches = async () => false;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.match((await orchestrator.uninstallService(cfg))!, /uninstall/);
  assert.equal(orchestrator.canRemoveService(id), true, "confirmed deletion available between retries");
  rt.serviceOperation = true;
  assert.equal(orchestrator.canRemoveService(id), false);
  await orchestrator.shutdown();
  db.close();
});

test("SSH replacement requires fresh discovery, reports regressions, and recovers without replacing the tunnel", t => {
  const db = ControlPlaneDb.open(":memory:");
  const metadata = { runnerId: "runner", hostname: "host", os: "linux" as const, version: "test", agents: [agent], workspaces: [] };
  db.createBox({ boxId: "box-0123abcd", runnerId: "runner", sshTarget: "user@host", sshPort: 22,
    workspaces: [], autoReconnect: false, runnerDataDir: ".agent-manager/runner-data/box-0123abcd", now: 3 });
  db.registerRunner(metadata, 1, PROTOCOL_VERSION);
  db.updateRunnerAgents("runner", [agent], 2);
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false,
    kill() { this.killed = true; return true; } }) as unknown as ChildProcess;
  const logs: string[] = [];
  const orchestrator = new BoxOrchestrator({ db, hub: { boxChanged() {} } as unknown as Hub, cpPort: 4317,
    issueCredential: () => { throw new Error("unexpected bootstrap"); },
    resolveBinary: async () => { throw new Error("unexpected bootstrap"); }, spawnTunnel: () => child,
    log: line => logs.push(line),
  });
  t.after(() => { orchestrator.shutdown(); db.close(); });
  const internal = orchestrator as unknown as {
    runtimeFor(id: string): { activeCredentialId: string };
    launch(cfg: unknown, runtime: unknown, epoch: number, token: string, adoption: null, path: string): void;
  };
  const rt = internal.runtimeFor("box-0123abcd");
  rt.activeCredentialId = "current";
  internal.launch(db.getBoxConfig("box-0123abcd"), rt, 0, "credential-file", null, "runner");
  db.registerRunner(metadata, 4, PROTOCOL_VERSION);
  orchestrator.onRunnerRegistered("runner", "stale");
  assert.notEqual(db.getBox("box-0123abcd")?.status, "online");
  orchestrator.onRunnerRegistered("runner", "current");
  assert.equal(db.getBox("box-0123abcd")?.status, "online", "registration proves transport connectivity");
  assert.equal(db.getBox("box-0123abcd")?.harnessReadiness?.state, "checking", "registration is not discovery readiness");
  db.updateRunnerAgents("runner", [{ ...agent, available: false, unavailableReason: "Provider HOME ownership blocked discovery." }], 5);
  orchestrator.onRunnerAgentsUpdated("runner");
  assert.equal(db.getBox("box-0123abcd")?.status, "online");
  assert.equal(db.getBox("box-0123abcd")?.harnessReadiness?.reason, "ownership_blocked");
  assert.equal(child.killed, false);
  db.updateRunnerAgents("runner", [], 6);
  orchestrator.onRunnerAgentsUpdated("runner");
  assert.equal(db.getBox("box-0123abcd")?.harnessReadiness?.reason, "installation_regressed");
  db.updateRunnerAgents("runner", [agent], 7);
  orchestrator.onRunnerAgentsUpdated("runner");
  assert.equal(db.getBox("box-0123abcd")?.status, "online");
  assert.equal(db.getBox("box-0123abcd")?.lastError, null);
  assert.ok(logs.some(line => line.includes('"event":"ssh_runner_readiness"')));
  const account = { id: "work", label: "Work", provider: "codex" as const, authStatus: "authenticated" as const };
  db.updateRunnerAgents("runner", [agent], 8, undefined, [account]);
  internal.launch(db.getBoxConfig("box-0123abcd"), rt, 0, "credential-file", null, "runner");
  db.registerRunner(metadata, 9, PROTOCOL_VERSION);
  orchestrator.onRunnerRegistered("runner", "current");
  db.updateRunnerAgents("runner", [agent], 10, undefined, [{ ...account, authStatus: "unknown" }]);
  orchestrator.onRunnerAgentsUpdated("runner");
  assert.equal(db.getBox("box-0123abcd")?.harnessReadiness?.reason, "authentication_regressed");
  db.updateRunnerAgents("runner", [agent], 11, undefined, [account]);
  orchestrator.onRunnerAgentsUpdated("runner");
  assert.equal(db.getBox("box-0123abcd")?.status, "online");
  // A later launch with no inventory must time out, but disconnect supersedes that timeout.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  internal.launch(db.getBoxConfig("box-0123abcd"), rt, 0, "credential-file", null, "runner");
  db.registerRunner(metadata, 12, PROTOCOL_VERSION);
  orchestrator.onRunnerRegistered("runner", "current");
  t.mock.timers.tick(90_000);
  assert.equal(db.getBox("box-0123abcd")?.status, "online");
  assert.equal(db.getBox("box-0123abcd")?.harnessReadiness?.reason, "report_timeout");
  orchestrator.onRunnerDisconnected("runner");
  db.updateRunnerAgents("runner", [agent], 13);
  orchestrator.onRunnerAgentsUpdated("runner");
  assert.notEqual(db.getBox("box-0123abcd")?.status, "online", "an offline inventory cannot clear a readiness failure");
  // A healthy installation with a busy launch account is separate from a broken executable.
  const installed: AgentDefinition = { ...agent, driver: "codex-app-server",
    codexAppServer: { status: "supported", appServerAvailable: true } };
  db.updateRunnerAgents("runner", [installed], 20, undefined, [account]);
  internal.launch(db.getBoxConfig("box-0123abcd"), rt, 0, "credential-file", null, "runner");
  db.registerRunner({ ...metadata, agents: [installed], providerAccounts: [account] }, 21, PROTOCOL_VERSION);
  orchestrator.onRunnerRegistered("runner", "current");
  db.updateRunnerAgents("runner", [{ ...installed, available: false, authStatus: "unknown",
    unavailableReason: "The launch account could not be inspected. Another runner is using it." }], 22, undefined, [account]);
  orchestrator.onRunnerAgentsUpdated("runner");
  assert.equal(db.getBox("box-0123abcd")?.status, "online", "account contention must not turn a healthy SSH reconnect into a Machine failure");
  assert.equal(db.getBox("box-0123abcd")?.lastError, null);
});

test("SSH stop closes stdin and waits for remote drain acknowledgement", async t => {
  const child = spawn(process.execPath, ["-e", `
    process.stdin.resume();
    process.stdin.on('end', () => setTimeout(() => process.exit(0), 40));
  `], { stdio: ["pipe", "ignore", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await stopAndWaitForManagedChild(child, 5_000);
  assert.equal(child.exitCode, 0);
  assert.equal(child.killed, false, "do not kill the transport before remote cleanup acknowledges EOF");
});

test("SSH stop refuses failed or missing remote drain acknowledgement", async t => {
  for (const code of [1, null]) {
    const child = spawn(process.execPath, ["-e", code === null ? "setInterval(() => {}, 1000)" : `
      process.stdin.resume(); process.stdin.on('end', () => process.exit(1));
    `], { stdio: ["pipe", "ignore", "pipe"] });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    await assert.rejects(stopAndWaitForManagedChild(child, code === null ? 50 : 5_000), /acknowledged|acknowledge/);
    if (code === null) assert.equal(child.killed, true, "timeout must terminate the owned transport, without claiming remote cleanup");
  }
});

for (const action of ["remove", "shutdown"] as const) {
  test(`SSH ${action} bounds legacy runners that ignore EOF`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const db = ControlPlaneDb.open(":memory:");
    t.after(() => db.close());
    const orchestrator = new BoxOrchestrator({ db, hub: { boxChanged() {} } as unknown as Hub, cpPort: 4317,
      issueCredential: () => { throw new Error("unexpected bootstrap"); },
      resolveBinary: async () => { throw new Error("unexpected bootstrap"); },
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), exitCode: null, signalCode: null, killed: false,
      kill() { this.killed = true; return true; } }) as unknown as ChildProcess;
    const internal = orchestrator as unknown as { runtimeFor(id: string): { child: ChildProcess } };
    internal.runtimeFor("box-0123abcd").child = child;
    const stopped = action === "remove" ? orchestrator.remove("box-0123abcd") : orchestrator.shutdown();
    const closing = orchestrator.shutdown();
    let closed = false;
    void closing.then(() => { closed = true; });
    await Promise.resolve();
    assert.equal(closed, false, "control-plane shutdown must await transports whose Machine was already removed");
    assert.equal(child.stdin?.writableEnded, true, "request graceful shutdown first");
    assert.equal(child.killed, false);
    t.mock.timers.tick(20_000);
    await stopped;
    await closing;
    assert.equal(child.killed, true, "never leave a legacy tunnel running after the drain deadline");
  });
}
