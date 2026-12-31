import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { privateTunnelDirectory } from "@wollipog/protocol/ssh-tunnel";
import { startControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { hashToken } from "../../control-plane/src/auth.js";
import { ControlPlaneDb } from "../../control-plane/src/db.js";
import { contentAddressedRunnerPath, runnerAssetNames, tripleFromUname } from "../../control-plane/src/box-orchestrator.js";
import { skipLoopbackSsh, startLoopbackSsh } from "../../control-plane/test-support/loopback-sshd.js";
import { transportRunnerEnvironment } from "./fixtures/transport-runner-environment.js";

const cwd = fileURLToPath(new URL("../../..", import.meta.url));
test("detached SSH runner survives logout, works offline, rejoins and starts after process loss", {
  skip: skipLoopbackSsh, timeout: 240_000,
}, async t => {
  let cleanup = async () => {};
  t.after(() => cleanup());
  const ssh = await startLoopbackSsh(t);
  const { dir, sshTarget, sshPort } = ssh;
  const path = (file: string) => join(dir, file);
  const read = (file: string) => existsSync(path(file)) ? readFileSync(path(file), "utf8") : "";
  const databasePath = path("plane.db");
  const db = ControlPlaneDb.open(databasePath);
  const owner = "fixture-owner";
  db.createDevice({ id: "fixture", name: "Test", tokenHash: hashToken(owner), now: Date.now() });
  db.close();
  const executable = `#!/bin/sh
binary="$PWD/$0"
cd "${cwd}" || exit 1
export WOLLIPOG_TEST_PROVIDER_BIN=""
if test "$1" = --version; then exec "${process.execPath}" --import tsx apps/runner/src/cli.ts "$@"; fi
if test "$1" = --ssh-service; then
  exec "${process.execPath}" --import tsx apps/runner/src/fixtures/detached-host.ts "$binary" "$@"
fi
exec "${process.execPath}" --import tsx apps/runner/src/cli.ts --config "${dir}/mock.json" "$@"
`;
  const sha256 = createHash("sha256").update(executable).digest("hex");
  const remote = contentAddressedRunnerPath(sha256);
  mkdirSync(dirname(path(remote)), { recursive: true, mode: 0o700 });
  writeFileSync(path(remote), executable, { mode: 0o700 });
  const triple = tripleFromUname("Linux " + (process.arch === "arm64" ? "aarch64" : "x86_64"))!;
  writeFileSync(path(runnerAssetNames(triple)[0]), executable, { mode: 0o700 });
  writeFileSync(path("ssh"), `#!/bin/sh
exec /usr/bin/ssh ${ssh.prefix.join(" ")} "$@"
`, { mode: 0o700 });
  const mock = path("mock.mjs");
  writeFileSync(mock, readFileSync(join(cwd, "apps/mock-agent/index.mjs"), "utf8").replace("  await sleep(150);", `
  const fs = await import("node:fs");
  fs.appendFileSync("${dir}/turns", promptText.split(" [Wollipog")[0] + "\\n");
  while (fs.existsSync("${dir}/gate")) await sleep(20);
  fs.appendFileSync("${dir}/finished", promptText + "\\n");
`).replace('"Done. I wrote MOCK_NOTES.md in the workspace."', '"Done with " + promptText'));
  writeFileSync(path("mock.json"), JSON.stringify({
    agents: [{ id: "mock", name: "Mock", driver: "acp", command: process.execPath, args: [mock],
      context: { kind: "native" }, env: { WOLLIPOG_MOCK_SESSION_LIFECYCLE: "resume" } }],
  }));
  const start = () => startControlPlaneProcess({ cwd, env: {
    ...transportRunnerEnvironment(dir), PATH: dir + ":" + process.env.PATH, CONTROL_PLANE_DB: databasePath,
    WOLLIPOG_RUNNER_BIN_DIR: dir,
  } });
  let cp = await start();
  cleanup = () => cp.stop();
  const api = async (route: string, data?: object) => {
    const response = await fetch(cp.origin + "/api/" + route, { method: data ? "POST" : "GET",
      headers: { authorization: "Bearer " + owner, "content-type": "application/json" },
      body: data && JSON.stringify(data) });
    const value = await response.json() as { id: string; box: { boxId: string };
      boxes: [{ status: string; disconnectMode: string }]; session: { status: string };
      runners: [{ agents: { id: string; available: boolean }[] }] };
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  const id = (await api("boxes", { sshTarget, sshPort })).box.boxId;
  const service = ".agent-manager/ssh-services/" + id;
  const command = (action: string) => ["-p", String(sshPort), "--", sshTarget, remote + " --ssh-service " + action + " " + id];
  const run = (action: string) => JSON.parse(ssh.run(command(action)));
  cleanup = async () => {
    rmSync(path("gate"), { force: true });
    await cp.stop();
    if (existsSync(path(service + "/detached.json"))) run("uninstall");
    rmSync(privateTunnelDirectory(id, process.getuid!()), { recursive: true, force: true });
  };
  async function until(ok: () => Promise<boolean> | boolean) {
    for (let i = 0; i < 450; i++) {
      if (await ok()) return;
      await delay(100);
    }
    assert.fail(String(ok) + "\n" + read(service + "/runner.log").slice(-1200) + "\n" + cp.logs().slice(-1400));
  }
  const online = async () => (await api("boxes")).boxes[0].status === "online" &&
    (await api("runners")).runners[0]?.agents.some(a => a.id === "mock" && a.available);
  await until(online);
  assert.equal((await api("boxes")).boxes[0].disconnectMode, "until_reboot");
  // Lose the runner while the SSH reader and control plane are still up.
  // Exercise the same disconnect without signalling any process by PID.
  const lost = run("status");
  assert.equal(run("stop").running, false);
  await until(async () => !await online());
  await until(online);
  const initial = run("status");
  assert.notEqual(initial.generation, lost.generation);
  assert.ok(initial.detached && initial.running);
  assert.equal(statSync(path(service)).mode & 0o777, 0o700);
  for (const name of readdirSync(path(service))) {
    const stat = statSync(path(service + "/" + name));
    if (stat.isFile()) assert.equal(stat.mode & 0o077, 0);
  }
  writeFileSync(path("gate"), "");
  const session = "sessions/" + (await api("sessions", {
    runnerId: id, workspaceId: "home", agentId: "mock", useWorktree: false, prompt: "offline",
  })).id;
  await until(() => read("turns").includes("offline"));
  await cp.stop();
  rmSync(path("gate"));
  await until(() => read("finished").includes("offline"));
  await delay(1000);
  assert.equal(run("status").generation, initial.generation);
  cp = await start();
  await until(online);
  await until(async () => (await api(session)).session.status === "idle");
  assert.equal(run("status").pid, initial.pid);
  const history = JSON.stringify(await api(session + "/events"));
  assert.equal(history.split("Done with offline").length, 2);
  assert.doesNotMatch(history, /turn_interrupted|session interrupted/i);
  assert.equal(read("turns"), "offline\n");
  t.diagnostic(id + " rejoined PID " + initial.pid + " with one offline submission and result");
  await cp.stop();
  assert.equal(run("stop").running, false);
  // No tunnel and no attestation. One start may report service-busy.
  const starts = [ssh.spawn(command("start")), ssh.spawn(command("start"))];
  const codes = await Promise.all(starts.map(async child => (await once(child, "exit"))[0]));
  assert.ok(codes.includes(0));
  const offline = run("status");
  assert.ok(offline.running && offline.generation !== initial.generation);
  assert.equal(run("start").generation, offline.generation);
  assert.equal(run("stop").running, false);
  // A reboot loses every process. The persisted binding must suffice on its own.
  cp = await start();
  await until(online);
  assert.notEqual(run("status").generation, offline.generation);
  await api(session + "/prompt", { text: "continue" });
  await until(async () => JSON.stringify(await api(session + "/events")).includes("Done with continue"));
  assert.equal(read("turns"), "offline\ncontinue\n");
  await cp.stop();
  assert.equal(run("uninstall").installed, false);
  assert.deepEqual(readdirSync(path(service)), []);
});
