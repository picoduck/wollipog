import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { privateTunnelDirectory } from "@wollipog/protocol/ssh-tunnel";
import { startControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { hashToken } from "../../control-plane/src/auth.js";
import { backgroundTunnel, checkServiceSupport, ServiceUnavailable } from "../../control-plane/src/background-ssh.js";
import { ControlPlaneDb } from "../../control-plane/src/db.js";
import { PERSONAL_ORGANIZATION_ID } from "../../control-plane/src/identity.js";
import { contentAddressedRunnerPath, managedBoxRunnerDataDir, runnerAssetNames, tripleFromUname } from "../../control-plane/src/box-orchestrator.js";
import { skipLoopbackSsh, startLoopbackSsh, stopProcess } from "../../control-plane/test-support/loopback-sshd.js";
import { transportRunnerEnvironment } from "./fixtures/transport-runner-environment.js";
import { ProviderHomeLeaseRegistry } from "./provider-home-lease.js";

const cwd = fileURLToPath(new URL("../../..", import.meta.url));

test("older runners and denied private forwarding decline setup before service installation", {
  skip: skipLoopbackSsh,
}, async t => {
  const ssh = await startLoopbackSsh(t, false);
  const { dir, sshTarget, sshPort } = ssh;
  const boxId = "box-" + randomBytes(4).toString("hex");
  const socketDir = privateTunnelDirectory(boxId, process.getuid!());
  mkdirSync(socketDir, { mode: 0o700 });
  t.after(() => rmSync(socketDir, { recursive: true, force: true }));
  const db = ControlPlaneDb.open(join(dir, "test.db"));
  db.createBox({ boxId, runnerId: boxId, sshTarget, sshPort, runnerDataDir: managedBoxRunnerDataDir(boxId),
    workspaces: [], autoReconnect: true, now: Date.now() });
  const cfg = db.getBoxConfig(boxId)!;
  assert.equal(cfg.service, undefined);
  assert.equal(cfg.sshPort, sshPort);
  db.close();
  writeFileSync(join(dir, "ssh"), `#!/bin/sh
exec /usr/bin/ssh ${ssh.prefix.join(" ")} "$@"
`, { mode: 0o700 });
  writeFileSync(join(dir, "runner"), `#!/bin/sh
echo "$*" >> calls
if test "$1" = --version; then cat version; exit 0; fi
test "$2" = status || exit 1
echo '{"ok":true,"installed":false,"running":false}'
`, { mode: 0o700 });
  const original = process.env.PATH;
  process.env.PATH = dir + ":" + original;
  try {
    writeFileSync(join(dir, "version"), "0.1.0");
    await assert.rejects(checkServiceSupport(cfg, "./runner", 12345),
      e => e instanceof ServiceUnavailable && /lacks background SSH/.test(e.message));
    writeFileSync(join(dir, "version"), "ssh-tunnel-v2");
    await assert.rejects(checkServiceSupport(cfg, "./runner", 12345), ServiceUnavailable);
    writeFileSync(join(dir, "version"), "ssh-auto-v1");
    await assert.rejects(checkServiceSupport(cfg, "./runner", 12345),
      e => e instanceof ServiceUnavailable && /refused Unix socket forwarding/.test(e.message));
    assert.deepEqual(readFileSync(join(dir, "calls"), "utf8").trim().split("\n"), [
      ...Array(3).fill("--version --background-ssh --automatic"), "--ssh-service status " + boxId,
    ]);
  } finally {
    process.env.PATH = original;
  }
});

test("background SSH rejoins the same mock-agent runner after stop, kill and tunnel loss", {
  skip: skipLoopbackSsh, timeout: 240_000,
}, async t => {
  let cleanup = async () => {};
  t.after(() => cleanup());
  const ssh = await startLoopbackSsh(t);
  const { dir, sshTarget, sshPort } = ssh;
  const databasePath = join(dir, "plane.db");
  const db = ControlPlaneDb.open(databasePath);
  const owner = "fixture-owner";
  db.createDevice({ id: "fixture", name: "Test", tokenHash: hashToken(owner), now: Date.now() });
  const instance = db.instanceId();
  db.close();
  // Pre-stage the release, but let real Add Machine, SSH preflight, installation,
  // credential delivery and rejoin run. Only the user service manager is a fixture.
  const executable = `#!/bin/sh
if test "$1" = --version; then echo ssh-auto-v1; exit 0; fi
test "$1" = --ssh-service || exit 1
case "$2" in
  install)
    test -f .agent-manager/credentials/"$4" && test "$4" = "$6" || exit 1
    echo "$4" > credential ;;
  start) touch running ;;
  status) if test -e running; then echo "$*" >> commands; fi ;;
  *) exit 1 ;;
esac
if test ! -e credential; then echo '{"ok":true,"installed":false,"running":false}'; exit 0; fi
running=false
if test -e running; then running=true; fi
printf '{"ok":true,"installed":true,"running":%s,"credentialId":"%s"}' "$running" "$(cat credential)"
`;
  const sha256 = createHash("sha256").update(executable).digest("hex");
  const binary = join(dir, contentAddressedRunnerPath(sha256));
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, executable, { mode: 0o700 });
  const triple = tripleFromUname("Linux " + (process.arch === "arm64" ? "aarch64" : "x86_64"))!;
  writeFileSync(join(dir, runnerAssetNames(triple)[0]), executable, { mode: 0o700 });
  writeFileSync(join(dir, "ssh"), `#!/bin/sh
case " $* " in *" -R "*) echo $$ >> ${dir}/tunnels ;; esac
exec /usr/bin/ssh ${ssh.prefix.join(" ")} "$@"
`, { mode: 0o700 });
  const start = () => startControlPlaneProcess({ cwd, env: {
    ...transportRunnerEnvironment(dir), PATH: dir + ":" + process.env.PATH, CONTROL_PLANE_DB: databasePath,
    WOLLIPOG_RUNNER_BIN_DIR: dir,
  } });
  let cp: Awaited<ReturnType<typeof start>> | undefined = await start();
  cleanup = () => cp!.stop();
  const added = await fetch(cp.origin + "/api/boxes", { method: "POST",
    headers: { authorization: "Bearer " + owner, "content-type": "application/json" },
    body: JSON.stringify({ sshTarget, sshPort }) });
  assert.equal(added.status, 201);
  const { box: { boxId: id } } = await added.json() as { box: { boxId: string } };
  const socketDir = privateTunnelDirectory(id, process.getuid!());
  cleanup = async () => { await cp!.stop(); rmSync(socketDir, { recursive: true, force: true }); };
  for (let i = 0; i < 300 && !existsSync(join(dir, "running")); i++) await delay(100);
  assert.ok(existsSync(join(dir, "running")), cp.logs().slice(-1600));
  const credential = { credentialId: readFileSync(join(dir, "credential"), "utf8").trim() };
  const token = readFileSync(join(dir, ".agent-manager/credentials", credential.credentialId), "utf8").trim();
  const check = ControlPlaneDb.open(databasePath);
  const binding = check.getBoxConfig(id)!;
  assert.equal(binding.service?.credentialId, credential.credentialId);
  const legacyPort = check.raw().prepare("SELECT ssh_port FROM boxes").get()?.ssh_port;
  assert.equal(legacyPort, 0);
  assert.throws(() => ssh.run(["-p", String(legacyPort), "--", sshTarget, "true"]), /Bad port/);
  check.close();
  const mock = join(dir, "mock.mjs");
  const turns = join(dir, "turns");
  const gate = join(dir, "gate");
  const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
  // Hold each turn at a deterministic barrier and count actual ACP submissions.
  writeFileSync(mock, read(join(cwd, "apps/mock-agent/index.mjs")).replace("  await sleep(150);", `
  const fs = await import("node:fs");
  if (!process.env.WOLLIPOG_CLI || !fs.existsSync(process.env.WOLLIPOG_CLI) ||
      !process.env.WOLLIPOG_SESSION_ID || !process.env.WOLLIPOG_CONTROL_PLANE_URL) {
    throw new Error("Wollipog tools missing");
  }
  fs.appendFileSync("${turns}", promptText.split(" [Wollipog")[0] + "\\n");
  while (fs.existsSync("${gate}")) await sleep(20);
  if (promptText.startsWith("burst-")) {
    for (let i = 0; i < 750; i++) {
      u({ sessionUpdate: "plan", entries: [{ content: "item-" + i, status: "completed", priority: "high" }] });
    }
    u({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "End of burst" } });
    return "end_turn";
  }
`).replace('"Done. I wrote MOCK_NOTES.md in the workspace."', '"Done with " + promptText')
    .replace("if (/approve|permission|deploy/i.test(promptText))", 'if (promptText.startsWith("stop") || /approve|permission|deploy/i.test(promptText))')
    .replace('  plan[2].status = "completed";', `
  fs.appendFileSync("${dir}/finished", promptText + "\\n");
  plan[2].status = "completed";`));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const config = join(dir, "runner.config.json");
  const runnerEnv = transportRunnerEnvironment(dir);
  const dataDir = runnerEnv.RUNNER_DATA_DIR!;
  writeFileSync(config, JSON.stringify({ runnerId: id, token, controlPlaneUrl: "ssh-tunnel",
    dataDir, workspaces: [{ id: "home", name: "home", path: workspace }],
    maxConcurrentSessions: 2, admission: { idleProcessPolicy: "park_when_needed" },
    agents: [{ id: "mock", name: "Mock", driver: "acp", command: process.execPath, args: [mock],
      context: { kind: "native" }, env: { WOLLIPOG_MOCK_SESSION_LIFECYCLE: "resume" } }] }));
  let output = "";
  const launch = () => {
    const child = spawn(process.execPath, ["--import", "tsx", "apps/runner/src/cli.ts", "--config", config],
      { cwd, env: runnerEnv });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
    return child;
  };
  let runner = launch();
  cleanup = async () => {
    rmSync(gate, { force: true });
    if (cp) await cp.stop();
    await stopProcess(runner, "SIGTERM");
    rmSync(socketDir, { recursive: true, force: true });
  };
  const api = async (path: string, body?: object) => {
    const response = await fetch(cp!.origin + "/api/" + path, { method: body ? "POST" : "GET",
      headers: { authorization: "Bearer " + owner, "content-type": "application/json" },
      body: body && JSON.stringify(body) });
    const result = await response.json() as {
      id: string;
      boxes: [{ status: string }];
      runners: [{ agentsRefreshed: boolean; agents: { id: string; available: boolean }[] }];
      session: { status: string; queued?: unknown[]; pendingApproval: { requestId: string } };
    };
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  };
  async function until(label: string, ok: () => Promise<boolean> | boolean) {
    for (let i = 0; i < 400; i++) {
      if (await ok()) return;
      await delay(100);
    }
    assert.fail(label + "\n" + output.slice(-1500) + "\n" + cp?.logs().slice(-1600));
  }
  const online = async () => (await api("boxes")).boxes[0].status === "online";
  await until("initial registration", async () => await online() &&
    (await api("runners")).runners[0]?.agents.some(agent => agent.id === "mock" && agent.available));
  const create = async (prompt: string) => "sessions/" + (await api("sessions", {
    runnerId: id, workspaceId: "home", agentId: "mock", useWorktree: false, prompt,
  })).id;
  const session = await create("first");
  const idle = async () => (await api(session)).session.status === "idle";
  await until("idle", idle);
  const pid = runner.pid;
  const waiting = await create("ask permission");
  await until("permission", async () => (await api(waiting)).session.status === "input_required");
  const policy = cp.origin + "/api/governance/policies/offline-test";
  const headers = { authorization: "Bearer " + owner, "content-type": "application/json" };
  assert.ok((await fetch(policy, { method: "PUT", headers, body: JSON.stringify({
    policyId: "offline-test", name: "Offline Test", priority: 1, enabled: true, scope: { agentId: "mock" }, effect: "allow",
  }) })).ok);
  for (const mode of ["stop", "kill", "tunnel"]) {
    writeFileSync(gate, "");
    await api(session + "/prompt", { text: mode });
    await until("turn started", async () => read(turns).includes(mode) &&
      (await api(session)).session.status === "running");
    if (mode === "stop") {
      await api(session + "/prompt", { text: "runner-queued" });
      await until("runner queue", async () => (await api(session)).session.queued?.length === 1);
    }
    if (mode === "stop") await cp.stop();
    let cold: string | undefined;
    if (mode === "kill") {
      // Both resident slots are busy. A third session must launch a fresh agent during
      // the outage once the gated turn completes and its provider can park.
      cold = await create("cold permission");
      await until("queued cold launch", async () => (await api(cold!)).session.status === "queued");
      await stopProcess(cp.child);
    }
    if (mode === "tunnel") {
      const tunnelPid = Number(read(join(dir, "tunnels")).trim().split("\n").at(-1));
      assert.ok(Number.isSafeInteger(tunnelPid) && tunnelPid > 1);
      process.kill(tunnelPid, "SIGKILL");
      await until("offline", async () => !await online());
      assert.equal((await api(session)).session.status, "running");
      await api(session + "/prompt", { text: "offline-message" });
    }
    rmSync(gate);
    await until("turn finished", () => read(join(dir, "finished")).includes(mode));
    if (mode === "stop") await until("queued during outage", () => read(turns).includes("runner-queued"));
    if (cold) await until("cold launch during outage", () => read(turns).includes("cold permission"));
    await delay(800);
    if (mode !== "tunnel") cp = await start();
    await until("rejoined", online);
    if (cold) {
      // Answer the first visible card without waiting for agentsRefreshed (#5579).
      await until("offline agent kept permission checks", async () => {
        const approval = (await api(cold!)).session.pendingApproval;
        if (!approval) return false;
        await api(cold + "/approve", { requestId: approval.requestId, optionId: "allow" });
        return true;
      });
      await until("cold turn finished", async () => (await api(cold!)).session.status === "idle");
    }
    if (mode === "stop") {
      const removed = await fetch(cp.origin + "/api/governance/policies/offline-test", { method: "DELETE", headers });
      assert.ok(removed.ok);
    }
    await until("one disconnected decision", async () => {
      const audit = await api(session + "/governance-audit") as unknown as { entries: { auditId: string; outcome: string }[] };
      return audit.entries.filter(entry => entry.auditId.startsWith("disconnected_") && entry.outcome === "allowed").length === 1;
    });
    if (mode === "tunnel") await until("offline delivery", () => read(turns).includes("offline-message"));
    await until("idle again", idle);
    assert.equal(runner.pid, pid);
    assert.equal(runner.exitCode, null);
    assert.equal((await api(waiting)).session.status, "input_required");
    let history = "";
    await until("completed turn in rehydrated history", async () => {
      history = JSON.stringify(await api(session + "/events"));
      return history.includes("Done with " + mode);
    });
    assert.doesNotMatch(history, /session interrupted|turn_interrupted/i);
    assert.equal(history.split("Done with " + mode).length - 1, 1);
    t.diagnostic(id + " " + mode + " rejoined PID " + pid);
  }
  const pending = (await api(waiting)).session.pendingApproval;
  await api(waiting + "/approve", { requestId: pending.requestId, optionId: "allow" });
  await until("answered", async () => (await api(waiting)).session.status === "idle");
  assert.deepEqual(read(turns).trim().split("\n"), [
    "first", "ask permission", "stop", "runner-queued", "kill", "cold permission", "tunnel", "offline-message",
  ]);
  assert.deepEqual(read(join(dir, "commands")).trim().split("\n"), Array(3).fill("--ssh-service status " + id));
  const reconnect = () => fetch(cp!.origin + "/api/boxes/" + id + "/reconnect", {
    method: "POST", headers: { authorization: "Bearer " + owner },
  });
  assert.deepEqual((await Promise.all([reconnect(), reconnect()])).map(r => r.status).sort(), [200, 409]);
  await until("fresh tunnel", () => read(join(dir, "tunnels")).trim().split("\n").length === 5);
  await until("manual reconnect", online);

  const competitor = new ProviderHomeLeaseRegistry("c".repeat(64));
  const home = join(dir, "home");
  assert.throws(() => competitor.acquireHome(home, "codex"), /already in use/);
  const parked = () => output.split("parking idle provider").length - 1;
  const previousParks = parked();
  await cp.stop();
  const disconnected = Date.now();
  await until("both providers parked", () => parked() >= previousParks + 2);
  try {
    await until("second owner acquires the released HOME", () => {
      try { return competitor.acquireHome(home, "codex"); }
      catch { return false; }
    });
    t.diagnostic("second owner acquired HOME after " + (Date.now() - disconnected) + " ms");
  } finally { competitor.releaseAll(); }
  cp = await start();
  await until("rejoined after parking", online);
  await api(session + "/prompt", { text: "resume" });
  await until("resumed", () => read(turns).includes("resume"));
  await until("resumed turn finished", idle);

  // Two simultaneous providers produce more frames than the entire disconnected
  // FIFO. Observe the CP cache directly so an interactive history fetch cannot repair it.
  const bursts: string[][] = [];
  for (const mode of ["online", "offline", "restart"]) {
    writeFileSync(gate, "");
    const paths = await Promise.all([create("burst-a"), create("burst-b")]);
    const ids = paths.map(path => path.split("/")[1]!);
    bursts.push(ids);
    await until("both burst turns started", () => read(turns).split("burst-").length === 2 * bursts.length + 1);
    if (mode !== "online") await cp.stop();
    rmSync(gate);
    await until("both transcripts committed", () => ids.every(sessionId => {
      const meta = JSON.parse(read(join(dataDir, "sessions", sessionId, "meta.json")) || "{}");
      return meta.status === "idle" && meta.seq > 750;
    }));
    if (mode === "restart") {
      await stopProcess(runner);
      runner = launch();
    }
    if (mode !== "online") cp = await start();
    await until("burst runner online", online);
    const cache = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const synced = cache.prepare("SELECT 1 FROM sessions WHERE id=? AND hydrated_seq>750 AND hydrated_seq=runner_history_tail_seq AND status='idle'");
      await until("background catch-up " + mode, () => ids.every(id => !!synced.get(id)));
    } finally { cache.close(); }
    t.diagnostic(mode + " burst rejoined PID " + runner.pid);
  }
  assert.equal(read(turns).split("burst-").length, 7);
  await cp.stop();
  // ControlPlaneDb.open writes startup metadata. Inspect all rejoins, including
  // the one after parking, only once the test control plane has exited.
  assert.ok(cp.child.exitCode !== null || cp.child.signalCode !== null);
  const offline = ControlPlaneDb.open(databasePath);
  try {
    const results = bursts.map(ids => ids.map(id => {
      const view = offline.getSession(id)!;
      const plans = offline.listEvents(id).flatMap(e => e.payload.kind === "plan" ? e.payload.entries : []);
      assert.equal(plans.length, 750);
      return { plans, title: view.title, status: view.status, cost: view.costUsd, tokensIn: view.tokensIn,
        tokensOut: view.tokensOut, calls: offline.countToolCalls(id), approval: view.pendingApproval };
    }));
    assert.deepEqual(results[1], results[0]);
    assert.deepEqual(results[2], results[0]);
    assert.equal(offline.raw().prepare("SELECT count(*) AS n FROM runner_credentials").get()?.n, 1);
    assert.equal(offline.revokeRunnerCredential(id, PERSONAL_ORGANIZATION_ID, Date.now()), true);
  } finally {
    offline.close();
  }
  const tunnels = read(join(dir, "tunnels"));
  cp = await start();
  await until("credential rejection", async () => (await api("boxes")).boxes[0].status === "failed");
  assert.match(JSON.stringify(await api("boxes")), /credential rejected.*Restart the service/i);
  assert.equal(read(join(dir, "tunnels")), tunnels);

  // No control channel exists. Removing without acknowledgement must leave the entry intact.
  const remove = (removeAnyway: boolean) => fetch(cp!.origin + "/api/boxes/" + id, {
    method: "DELETE", headers: { authorization: "Bearer " + owner, "content-type": "application/json" },
    body: JSON.stringify({ removeAnyway }),
  });
  const warning = await remove(false);
  assert.equal(warning.status, 409);
  const { cleanupCommand } = await warning.json() as { cleanupCommand: string };
  assert.equal(cleanupCommand, contentAddressedRunnerPath(sha256) + " --ssh-service uninstall " + id + " " + credential.credentialId + " " + instance);
  assert.ok(!cleanupCommand.includes(token));
  assert.equal((await api("boxes")).boxes.length, 1);
  assert.equal((await remove(true)).status, 204);
  await cp.stop();
  cp = await start();
  // Simulate a lingering forward coming back. The receipt survives control plane death.
  const original = process.env.PATH;
  try {
    process.env.PATH = dir + ":" + original;
    const args = await backgroundTunnel(binding, Number(new URL(cp.origin).port), false);
    const forward = ssh.spawn(args);
    await until("removed runner drains", () => runner.exitCode === 0);
    assert.match(output, /SSH machine removed/);
    assert.equal((await api("boxes")).boxes.length, 0);
    const reboot = launch();
    try {
      await until("removed runner exits before admission", () => reboot.exitCode === 0);
    } finally {
      await stopProcess(reboot);
      await stopProcess(forward);
    }
  } finally { process.env.PATH = original; }
});
