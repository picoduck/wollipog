import assert from "node:assert/strict";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { privateTunnelDirectory } from "@wollipog/protocol/ssh-tunnel";
import { startControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { hashToken } from "../../control-plane/src/auth.js";
import { ControlPlaneDb } from "../../control-plane/src/db.js";
import { contentAddressedRunnerPath, managedBoxRunnerDataDir, runnerAssetNames, tripleFromUname } from "../../control-plane/src/box-orchestrator.js";
import { makeManagedBoxRunnerCredentialIssuer } from "../../control-plane/src/runner-credentials.js";
import { skipLoopbackSsh, startLoopbackSsh, stopProcess } from "../../control-plane/test-support/loopback-sshd.js";
import { transportRunnerEnvironment } from "./fixtures/transport-runner-environment.js";

const cwd = fileURLToPath(new URL("../../..", import.meta.url));

// Use real SSH commands, control planes, agents and runner processes. The test owns
// the service processes instead of the user's service manager. Never call loginctl.
for (const scenario of ["replace", "v1 cleanup", "connected removal", "migration"]) test("background service lifecycle: " + scenario, {
  skip: skipLoopbackSsh, timeout: 300_000,
}, async t => {
  let cleanup = async () => {};
  t.after(() => cleanup());
  const { dir, sshTarget, sshPort, prefix } = await startLoopbackSsh(t);
  const id = "box-" + randomBytes(4).toString("hex");
  const socketDir = privateTunnelDirectory(id, process.getuid!());
  mkdirSync(socketDir, { mode: 0o700 });
  const path = (name: string) => join(dir, name);
  const read = (name: string) => existsSync(path(name)) ? readFileSync(path(name), "utf8").trim() : "";
  const write = (name: string, data: string) => writeFileSync(path(name), data, { mode: 0o700 });
  const migration = scenario === "migration";
  const root = migration ? path("repo") : dir;
  if (migration) {
    const repo = path("source");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 5000,
      env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "-b", "main");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "initial");
    git("worktree", "add", "-b", "example", root);
    write("repo/unfinished.txt", "keep this change");
  }
  const db = ControlPlaneDb.open(path("db"));
  const owner = "owner";
  db.createDevice({ id: "owner", name: "Test", tokenHash: hashToken(owner), now: Date.now() });
  db.createBox({ boxId: id, runnerId: id, sshTarget, sshPort, runnerDataDir: managedBoxRunnerDataDir(id),
    workspaces: [{ id: "home", name: "home", path: migration ? root : "." }], autoReconnect: true, now: Date.now() });
  const { token, credential } = makeManagedBoxRunnerCredentialIssuer(db)(id);
  const binary = (name: string, legacy = false) => {
    const bytes = `#!/bin/sh
# ${name}
if test "$3" = --automatic; then
  if test -f pause; then
    touch checking
    for n in $(seq 1 300); do test -e pause || break; sleep 0.1; done
  fi
  if test -f detached; then echo ssh-auto-v2; else echo ssh-auto-v1; fi
  exit 0
fi
if test "$1" = --version; then echo ${legacy ? "ssh-tunnel-v1" : "ssh-tunnel-v2"}; exit 0; fi
if test "$1" = --runner-id; then
  cd "${cwd}" || exit 1
  export HOME=${dir}/home WOLLIPOG_TEST_PROVIDER_BIN=""
  exec "${process.execPath}" --import tsx apps/runner/src/cli.ts --config ${dir}/original.json \\
    --runner-id "$2" --control-plane-url "$4" --token-file "${dir}/$6" --data-dir "${dir}/$8"
fi
test "$1" = --ssh-service && test "$3" = ${id} || exit 1
if test ${legacy} = true; then
  if test "$2" = install; then
    test "$#" = 5 && test -f .agent-manager/credentials/"$4" || exit 1
  else
    test "$#" = 3 || exit 1
  fi
fi
digest=$(basename "$(dirname "$0")")
case "$2" in
  status) ;;
  check) test -f detached && test -f available || { echo '{"ok":false,"reason":"user-manager-unavailable"}'; exit 1; } ;;
  install|auto-install)
    test ! -e running && { test ${legacy} = true || test "$6" = "$4" || test "$6" = "$(cat credential)"; } || exit 1
    echo "$4" > credential
    echo "$digest" > installed
    ;;
  stop|uninstall|start)
    if test "$2" = uninstall && test -e refuse; then exit 1; fi
    echo "$2" > next && mv next request
    for n in $(seq 1 1000); do test -e request || break; sleep 0.02; done
    test ! -e request || exit 1
    if test "$2" = uninstall; then
      rm -f installed detached
      if test -e cut-after-uninstall; then exit 1; fi
    fi
    ;;
  *) exit 1 ;;
esac
if test ! -e installed; then echo '{"ok":true,"installed":false,"running":false}'; exit 0; fi
running=false
if test -e running; then running=true; fi
extra=""
if test -f detached; then extra=',"detached":true,"pid":123,"generation":"fixture"'; fi
printf '{"ok":true,"installed":true,"running":%s,"credentialId":"%s","sha256":"%s"%s}' "$running" "$(cat credential)" "$(cat installed)" "$extra"
`;
    const digest = createHash("sha256").update(bytes).digest("hex");
    const remote = contentAddressedRunnerPath(digest);
    mkdirSync(dirname(path(remote)), { recursive: true });
    write(remote, bytes);
    return digest;
  };
  const legacy = !migration && scenario !== "connected removal";
  const initial = binary("initial", legacy);
  const healthy = binary("healthy");
  const broken = binary("start fails");
  const missing = binary("agent missing");
  const silent = binary("no connection");
  const cut = binary("killed");
  write("installed", initial);
  write("credential", credential.credentialId);
  write("ssh", `#!/bin/sh
case "$*" in
  *"umask 077; mkdir -p .agent-manager/credentials"*)
    if test -f "${dir}/drop-copy"; then cat >/dev/null; exit 255; fi ;;
esac
exec /usr/bin/ssh ${prefix.join(" ")} "$@"
`);
  if (legacy) {
    mkdirSync(path(".agent-manager/credentials"));
    mkdirSync(path(".agent-manager/ssh-services/" + id), { recursive: true });
    write(".agent-manager/ssh-services/" + id + "/token", token);
  }
  if (migration) {
    db.setBoxTriple(id, tripleFromUname("Linux " + (process.arch === "arm64" ? "aarch64" : "x86_64"))!, Date.now());
    write(runnerAssetNames(db.getBoxConfig(id)!.triple!)[0], read(contentAddressedRunnerPath(initial)) + "\n");
  }
  db.bindBackgroundService(id, { ...(!legacy && { lifecycle: true }), port: sshPort, sha256: initial, credentialId: credential.credentialId });
  db.close();

  const environment = transportRunnerEnvironment(dir);
  if (migration) environment.RUNNER_DATA_DIR = path(managedBoxRunnerDataDir(id));
  const start = () => startControlPlaneProcess({ cwd, env: {
    ...environment, PATH: dir + ":" + process.env.PATH, CONTROL_PLANE_DB: path("db"), WOLLIPOG_RUNNER_BIN_DIR: dir,
  } });
  let cp = await start();
  let child: ChildProcess | undefined;
  let output = "";
  let done = false;
  let starts = 0;
  const manage = async () => {
    while (!done) {
      const action = read("request");
      if (action) {
        if (action === "start") {
          assert.ok(!child, "never start a second service");
          if (read("installed") !== broken) {
            const next = read("credential");
            write("config.json", JSON.stringify({ runnerId: id, controlPlaneUrl: "ssh-tunnel",
              token: next === credential.credentialId ? token : read(".agent-manager/credentials/" + next),
              dataDir: path("data"), workspaces: [{ id: "home", name: "home", path: root }],
              agents: [{ id: read("installed") === missing || read("hide-agent") ? "other" : "mock", name: "Mock", driver: "acp",
                command: process.execPath, args: [join(cwd, "apps/mock-agent/index.mjs")], context: { kind: "native" },
                env: { WOLLIPOG_MOCK_SESSION_LIFECYCLE: "resume" } }] }));
            if (migration && !existsSync(path("original.json"))) write("original.json", read("config.json"));
            child = spawn(process.execPath, read("installed") === silent ? ["-e", "setInterval(() => {}, 10000)"] :
              ["--import", "tsx", "apps/runner/src/cli.ts", "--config", path("config.json")],
              { cwd, env: environment });
            for (const stream of [child.stdout, child.stderr]) stream?.on("data", chunk => { output += chunk; });
            starts++;
            write("running", String(child.pid));
          }
        } else {
          if (child) await stopProcess(child, "SIGTERM");
          child = undefined;
          rmSync(path("running"), { force: true });
        }
        rmSync(path("request"));
      }
      await delay(20);
    }
  };
  const manager = manage();
  cleanup = async () => {
    done = true;
    await manager;
    if (child) await stopProcess(child, "SIGTERM");
    await cp.stop();
    rmSync(socketDir, { recursive: true, force: true });
  };
  const request = (url: string, body?: object, method = body ? "POST" : "GET") =>
    fetch(cp.origin + "/api/" + url, { method, headers: { authorization: "Bearer " + owner,
      ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  const machine = "boxes/" + id;
  const wait = async (check: () => boolean | Promise<boolean>, attempts = 600) => {
    for (let i = 0; i < attempts; i++) {
      if (await check()) return;
      await delay(100);
    }
    assert.fail(JSON.stringify(await (await request("boxes")).json()) + output.slice(-1200) + cp.logs().slice(-900));
  };
  const ready = (digest: string) => wait(async () => {
    const { boxes } = await (await request("boxes")).json() as { boxes: {
      status: string; deployedVersion: string; harnessReadiness?: { state: string };
    }[] };
    return boxes[0]?.status === "online" && boxes[0].deployedVersion === digest.slice(0, 16) &&
      boxes[0].harnessReadiness?.state === "ready" && read("installed") === digest && !!read("running");
  });
  const update = (digest: string, force = false) => {
    const triple = tripleFromUname("Linux " + (process.arch === "arm64" ? "aarch64" : "x86_64"))!;
    write(runnerAssetNames(triple)[0], readFileSync(path(contentAddressedRunnerPath(digest)), "utf8"));
    return request(machine + "/update-runner", { force });
  };
  await ready(initial);
  if (migration) {
    const mode = (background: boolean, when = "now") => request(machine + "/disconnect-mode", { background, when });
    const change = async (background: boolean, when = "now") => {
      const response = await mode(background, when);
      assert.equal(response.status, 200, await response.text());
    };
    // Generic ACP sessions cannot create a managed worktree. Run in a real linked checkout.
    const created = await request("sessions", { runnerId: id, workspaceId: "home", agentId: "mock",
      useWorktree: false, prompt: "ask permission" });
    if (!created.ok) assert.fail(await created.text());
    const { id: sid } = await created.json() as { id: string };
    const session = async () => (await (await request("sessions/" + sid)).json() as {
      session: { status: string; pendingApproval?: { requestId: string } }
    }).session;
    await wait(async () => (await session()).status === "input_required");
    const before = await session();
    assert.ok(existsSync(path("repo/.git")));
    assert.equal((await mode(false)).status, 409);
    await change(false, "idle");
    await cp.stop();
    cp = await start();
    await ready(initial);
    assert.match(await (await request("boxes")).text(), /"modeChange":"waiting"/);
    await change(false, "cancel");
    assert.doesNotMatch(await (await request("boxes")).text(), /"modeChange"/);
    await change(false, "idle");
    await request("sessions/" + sid + "/approve", { requestId: before.pendingApproval!.requestId, optionId: "allow" });
    const supervised = () => wait(async () => !read("installed") &&
      (await (await request("boxes")).text()).includes('"status":"online"') && (await session()).status === "idle");
    await supervised();
    const resume = async (text: string) => {
      assert.ok(existsSync(path("repo/.git")));
      assert.equal(read("repo/unfinished.txt"), "keep this change");
      const sent = await request("sessions/" + sid + "/prompt", { text });
      assert.ok(sent.ok, await sent.text());
      await wait(async () => (await session()).status === "idle" &&
        (await (await request("sessions/" + sid + "/events")).text()).includes(text));
    };
    await resume("after reverse");
    const shells = "sessions/" + sid + "/shells";
    const opened = await request(shells, {});
    if (!opened.ok) assert.fail(await opened.text());
    const { shell } = await opened.json() as { shell: { shellId: string } };
    const terminal = shells + "/" + shell.shellId;
    assert.ok((await request(terminal + "/input", { data: "sleep 7\n" })).ok);
    assert.equal((await mode(true)).status, 409, "a running shell prevents migration");
    await change(true, "idle");
    await delay(5500);
    assert.ok((await request(terminal + "/input", { data: "\n" })).ok, "When Idle left the terminal running");
    await change(true, "cancel");
    // Closing a tab acknowledges dispatch before the process has necessarily
    // exited. Wait for the runner's exit frame before testing a separate race.
    assert.ok((await request(terminal + "/input", { data: "exit\n" })).ok);
    await wait(async () => (await (await request(shells)).text()).includes('"status":"exited"'));
    assert.ok((await request(terminal, undefined, "DELETE")).ok);
    write("pause", "yes");
    const race = mode(true);
    await wait(() => existsSync(path("checking")));
    const more = await request("sessions/" + sid + "/prompt", { text: "ask permission again" });
    assert.ok(more.ok, await more.text());
    await wait(async () => (await session()).status === "input_required");
    rmSync(path("pause"));
    assert.equal((await race).status, 409);
    assert.equal(read("installed"), "");
    await request("sessions/" + sid + "/approve", { requestId: (await session()).pendingApproval!.requestId, optionId: "allow" });
    await wait(async () => (await session()).status === "idle");
    write("drop-copy", "yes");
    await change(true, "idle");
    await wait(async () => (await (await request("boxes")).text()).includes("ssh exited 255"));
    assert.match(await (await request("boxes")).text(), /"modeChange":"waiting"/);
    await change(true, "cancel");
    rmSync(path("drop-copy"));
    write("hide-agent", "yes");
    await change(true);
    await wait(async () => (await (await request("boxes")).text()).includes("Agent unavailable: mock"));
    await supervised();
    await resume("after rollback");
    rmSync(path("hide-agent"));
    write("detached", "yes");
    await change(true);
    await ready(initial);
    await resume("after migration");
    assert.match(await (await request("boxes")).text(), /"disconnectMode":"until_reboot"/);
    const upgrade = () => request(machine + "/disconnect-mode", { when: "now", background: true, upgrade: true });
    const pid = read("running");
    const denied = await upgrade();
    assert.equal(denied.status, 409);
    assert.match(await denied.text(), /systemd user manager/);
    assert.equal(read("running"), pid);
    write("available", "yes");
    const switched = await upgrade();
    assert.ok(switched.ok, await switched.text());
    await wait(async () => (await (await request("boxes")).text()).includes('"disconnectMode":"service"'));
    await ready(initial);
    assert.notEqual(read("running"), pid);
    const persisted = ControlPlaneDb.open(path("db"));
    try { assert.equal(persisted.getBoxConfig(id)?.service?.allowDetached, false); }
    finally { persisted.close(); }
    await resume("after service switch");
    const history = await (await request("sessions/" + sid + "/events")).text();
    for (const message of ["ask permission", "after reverse", "after rollback", "after migration"]) assert.ok(history.includes(message));
    return;
  }
  if (scenario === "connected removal") {
    write("refuse", "refuse");
    assert.equal((await request(machine, undefined, "DELETE")).status, 409);
    assert.equal((await request(machine, { removeAnyway: true }, "DELETE")).status, 204);
    await wait(() => child?.exitCode === 0);
    assert.match(output, /SSH machine removed; draining runner-owned work/);
    return;
  }
  if (scenario === "v1 cleanup") {
    assert.equal((await request(machine + "/restart-runner", { force: true })).status, 200);
    await ready(initial);
    assert.equal(read(".agent-manager/credentials/" + credential.credentialId), token);
    assert.equal((await update(broken, true)).status, 409);
    await ready(initial);
    write("credential", "rcred_" + "a".repeat(32));
    const warning = await request(machine, undefined, "DELETE");
    assert.equal(warning.status, 409);
    const { cleanupCommand } = await warning.json() as { cleanupCommand: string };
    assert.ok(cleanupCommand.includes(credential.credentialId) && !cleanupCommand.includes(token));
    assert.ok(read("running"));
    write("credential", credential.credentialId);
    write("cut-after-uninstall", "cut");
    assert.equal((await request(machine, undefined, "DELETE")).status, 409);
    assert.ok(!child && !read("installed") && existsSync(path(".agent-manager/credentials/" + credential.credentialId)));
    rmSync(path("cut-after-uninstall"));
    assert.equal((await request(machine, undefined, "DELETE")).status, 204);
    assert.ok(!child && !read("installed") && !existsSync(path(".agent-manager/credentials/" + credential.credentialId)));
    return;
  }
  const bytes = readFileSync(path(contentAddressedRunnerPath(initial)), "utf8");
  write(contentAddressedRunnerPath(initial), "tampered");
  assert.equal((await request(machine + "/restart-runner", { force: true })).status, 409);
  await ready(initial);
  write(contentAddressedRunnerPath(initial), bytes);
  // No sessions in the dashboard and a connected but unresponsive runner.
  const initialProcess = child as ChildProcess | undefined;
  assert.ok(initialProcess);
  assert.ok(initialProcess.kill("SIGSTOP"));
  try {
    const denied = await request(machine + "/restart-runner", {});
    assert.equal(denied.status, 409);
    const conflict = await denied.json() as { code: string; workUnknown: boolean };
    assert.equal(conflict.code, "BOX_HAS_ACTIVE_SESSIONS");
    assert.equal(conflict.workUnknown, true);
    assert.equal(starts, 1);
  } finally { initialProcess.kill("SIGCONT"); }
  assert.equal((await update(healthy)).status, 200);
  await ready(healthy);
  const session = await request("sessions", { runnerId: id, workspaceId: "home", agentId: "mock",
    useWorktree: false, prompt: "keep me" });
  const { id: sid } = await session.json() as { id: string };
  const intact = () => wait(async () => (await (await request("sessions/" + sid)).json() as {
    session?: { status: string };
  }).session?.status === "idle");
  await intact();
  assert.equal((await request(machine + "/restart-runner", {})).status, 409);
  assert.equal((await update(broken)).status, 409);
  assert.equal(starts, 2);
  assert.equal((await request(machine + "/restart-runner", { force: true })).status, 200);
  await ready(healthy);
  await intact();
  assert.equal((await update(broken, true)).status, 409);
  await ready(healthy);
  await intact();
  assert.equal((await update(missing, true)).status, 200);
  await ready(healthy);
  await intact();
  assert.equal((await update(silent, true)).status, 200);
  await wait(() => read("installed") === healthy, 1250);
  await ready(healthy);
  await intact();
  const pending = update(cut, true).catch(() => null);
  await wait(() => read("installed") === cut);
  await stopProcess(cp.child);
  await pending;
  cp = await start();
  await ready(healthy);
  await intact();
  assert.ok(existsSync(path(contentAddressedRunnerPath(healthy))));
  const revoked = await request("runner-credentials/" + id, undefined, "DELETE");
  assert.ok(revoked.ok);
  await wait(async () => (await (await request("boxes")).text()).includes("credential rejected"));
  assert.equal((await request(machine + "/restart-runner", { force: true })).status, 200);
  await ready(healthy);
  assert.notEqual(read("credential"), credential.credentialId);
  await intact();
  assert.equal((await request(machine, undefined, "DELETE")).status, 204);
  assert.ok(!child && !read("installed") && existsSync(path("runner-data")));
  await cp.stop();
  const removed = ControlPlaneDb.open(path("db"));
  assert.equal(removed.removedSshCredential(id, hashToken(token)), true);
  assert.equal(removed.removedSshCredential(id, hashToken("wrong")), false);
  assert.equal(removed.verifyRunnerCredentialForAttestation(id, hashToken(token), Date.now()), false);
  removed.close();
});
