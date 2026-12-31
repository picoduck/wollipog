import assert from "node:assert/strict";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { logLimit, runnerLog } from "./detached-ssh.js";
import { defaultServiceHost } from "./service-cli.js";
import { runSshService } from "./ssh-service.js";
import { stageRunnerCredentialFile } from "./runner-credential-file.js";
import { scopedRunnerCredentialFile } from "./runner-data-dir.js";
import { resolveRunnerEntry } from "./runner-entry.js";
import { VERSION } from "./version.js";

const box = "box-12345678";
const credential = "rcred_" + "a".repeat(32);
const digest = "b".repeat(64);
const linux = { skip: process.platform !== "linux" || process.getuid?.() === 0 };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "ssh-service-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const unit = join(home, ".config/systemd/user/wollipog-ssh-" + box + ".service");
  const source = join(home, ".agent-manager/credentials", credential);
  const dir = join(home, ".agent-manager/ssh-services", box);
  const token = join(dir, "token");
  mkdirSync(join(home, ".agent-manager/credentials"), { recursive: true, mode: 0o700 });
  writeFileSync(source, "fixture-secret", { mode: 0o600 });
  const host = defaultServiceHost();
  host.home = home;
  host.execPath = join(home, ".agent-manager/runners", digest, "wollipog-runner");
  host.isSea = true;
  host.env = { ANTHROPIC_API_KEY: "only-in-shell" };
  const calls: string[][] = [];
  const writes: string[] = [];
  let running = false;
  let linger = false;
  let refuse = "";
  host.exec = async (command, args) => {
    calls.push([command, ...args]);
    if (refuse && (command.endsWith(refuse) || args.includes(refuse))) {
      return { code: 1, stdout: "", stderr: "fixture-secret" };
    }
    let stdout = "";
    if (args.includes("enable-linger")) linger = true;
    if (args.includes("show-user")) stdout = linger ? "yes" : "no";
    if (args.includes("start")) running = true;
    if (args.includes("stop")) running = false;
    if (args.includes("show")) stdout = [
      "LoadState=loaded", "ActiveState=" + (running ? "active" : "inactive"),
      "MainPID=" + (running ? 123 : 0), "FragmentPath=" + unit, "Result=success",
    ].join("\n");
    return { code: 0, stdout, stderr: "" };
  };
  const { ensureDir, writeFile, removeFile } = host;
  host.ensureDir = (path, mode) => { writes.push(path); return ensureDir(path, mode); };
  host.writeFile = (path, data, mode) => { writes.push(path); writeFile(path, data, mode); };
  host.removeFile = path => { writes.push(path); removeFile(path); };
  t.after(() => {
    for (const path of writes) assert.ok(resolve(path).startsWith(home + "/"));
    for (const [command, ...args] of calls) {
      assert.ok(["/usr/bin/systemctl", "/usr/bin/systemd-run", "/usr/bin/loginctl"].includes(command!));
      assert.ok(args.includes("--no-ask-password"));
      if (command !== "/usr/bin/loginctl") assert.ok(args.includes("--user"));
      assert.doesNotMatch(args.join(" "), /\b(sudo|pkexec|su)\b|fixture-secret|only-in-shell/u);
    }
  });
  const run = (action: string) => runSshService(host, "/bin/bash", [action, box, ...(action === "install" ? [credential, "31234"] : [])]);
  return { home, unit, source, token, dir, host, calls, writes, run, refuse: (name: string) => { refuse = name; } };
}

test("a previously adopted account uses its owner-aware home root without adopting twice", linux, async t => {
  const { host, unit } = fixture(t);
  const installed = await runSshService(host, "/bin/bash", ["install", box, credential, "ssh-tunnel", credential,
    "--adopted", Buffer.from("home:.").toString("base64url")]);
  assert.ok(installed.ok);
  const contents = readFileSync(unit, "utf8");
  assert.ok(contents.includes("--data-dir' '" + host.home + "/.agent-manager'"));
  assert.doesNotMatch(contents, /--adopt-legacy-data-dir/);
});

test("private SSH service uses the stable tunnel and reports its credential identity", linux, async t => {
  const { host, unit, run } = fixture(t);
  const installed = await runSshService(host, "/bin/bash", ["install", box, credential, "ssh-tunnel"]);
  assert.ok(installed.ok);
  const contents = readFileSync(unit, "utf8");
  assert.match(contents, /--control-plane-url' 'ssh-tunnel'/);
  assert.doesNotMatch(contents, /fixture-secret|ws:\/\//);
  assert.equal((await run("status") as { credentialId?: string }).credentialId, credential);
});

test("a background upgrade reuses its private token and only its owner can interrupt or uninstall", linux, async t => {
  const { host, source, unit, token, run, calls } = fixture(t);
  const invoke = (...args: string[]) => runSshService(host, "/bin/bash", args);
  assert.ok((await invoke("install", box, credential, "ssh-tunnel")).ok);
  await run("start");
  const other = "rcred_" + "c".repeat(32);
  for (const action of ["stop", "uninstall"]) {
    assert.deepEqual(await invoke(action, box, other), { ok: false, reason: "credential-mismatch" });
  }
  assert.ok(!calls.some(args => args.includes("stop")));
  assert.ok((await invoke("stop", box, credential)).ok);
  rmSync(source);
  host.execPath = host.execPath.replace(digest, "d".repeat(64));
  const workspace = Buffer.from("work:my new folder").toString("base64url");
  assert.ok((await invoke("install", box, credential, "ssh-tunnel", credential, workspace)).ok);
  assert.match(readFileSync(unit, "utf8"), /d{64}/);
  assert.ok(readFileSync(unit, "utf8").includes("work:" + join(host.home, "my new folder")));
  assert.equal(readFileSync(token, "utf8"), "fixture-secret");
  writeFileSync(source, "staged", { mode: 0o600 });
  const dataDir = join(host.home, ".agent-manager/runner-data", box);
  const identity = { runnerId: box, controlPlaneUrl: "ssh-tunnel", controlPlaneInstanceId: "11111111-1111-4111-8111-111111111111" };
  mkdirSync(dirname(scopedRunnerCredentialFile(dataDir, identity)), { recursive: true, mode: 0o700 });
  const active = stageRunnerCredentialFile(dataDir, "fixture-secret", identity).promote();
  stageRunnerCredentialFile(dataDir, "pending", identity);
  const neighbor = stageRunnerCredentialFile(dataDir, "other", { ...identity,
    controlPlaneInstanceId: "22222222-2222-4222-8222-222222222222" }).promote();
  assert.ok((await invoke("uninstall", box, credential, identity.controlPlaneInstanceId)).ok);
  assert.deepEqual(readdirSync(dirname(active)), []);
  assert.equal(readFileSync(neighbor, "utf8"), "other");
  assert.ok(!existsSync(unit) && !existsSync(token) && !existsSync(source));
});

test("cleanup of an interrupted renewal accepts either bound owner and removes both staged files", linux, async t => {
  const { host, source, unit, token } = fixture(t);
  const invoke = (...args: string[]) => runSshService(host, "/bin/bash", args);
  const next = "rcred_" + "c".repeat(32);
  const staged = join(dirname(source), next);
  assert.ok((await invoke("install", box, credential, "ssh-tunnel")).ok);
  writeFileSync(staged, "replacement", { mode: 0o600 });
  assert.ok((await invoke("uninstall", box, next, "11111111-1111-4111-8111-111111111111", credential)).ok);
  for (const path of [source, staged, unit, token]) assert.equal(existsSync(path), false);
});

test("a copied cleanup command cannot remove a replacement credential or its unit", linux, async t => {
  const { host, source, unit, token, calls } = fixture(t);
  const invoke = (...args: string[]) => runSshService(host, "/bin/bash", args);
  const instance = "11111111-1111-4111-8111-111111111111";
  const next = "rcred_" + "c".repeat(32);
  assert.ok((await invoke("install", box, credential, "ssh-tunnel")).ok);
  writeFileSync(join(dirname(source), next), "replacement", { mode: 0o600 });
  assert.ok((await invoke("install", box, next, "ssh-tunnel", credential)).ok);
  assert.equal(existsSync(source), false);
  assert.ok((await invoke("start", box)).ok);
  assert.deepEqual(await invoke("uninstall", box, credential, instance), { ok: false, reason: "credential-mismatch" });
  assert.ok(!calls.some(args => args.includes("stop") || args.includes("disable")));
  assert.ok(existsSync(unit));
  assert.equal(readFileSync(token, "utf8"), "replacement");
});

test("SSH service mode is opt-in and only selected at the entry position", () => {
  assert.equal(resolveRunnerEntry(["runner", "runner", "--ssh-service", "status"]).mode, "--ssh-service");
  assert.equal(resolveRunnerEntry(["runner", "runner", "--runner-id", "--ssh-service"]).mode, "daemon");
});

test("user service lifecycle is repeatable, retains a private credential and preserves neighboring data", linux, async t => {
  const { home, run, calls, unit, token, source, dir } = fixture(t);
  const first = await run("install");
  assert.equal(first.ok, true);
  assert.deepEqual(await run("install"), first);
  assert.equal(calls.filter(args => args.includes("enable-linger")).length, 1);
  const contents = readFileSync(unit, "utf8");
  assert.doesNotMatch(contents, /fixture-secret|only-in-shell|credentials\/|\b(sudo|su|pkexec)\b/u);
  for (const setting of ["Delegate=yes", "OOMPolicy=continue", "KillMode=control-group", "TimeoutStopSec=30s",
    "SendSIGKILL=yes", "StartLimitBurst=5", "Restart=on-failure", "WOLLIPOG_SSH_REQUIRE_CGROUP=1", ".bashrc", token]) {
    assert.ok(contents.includes(setting), setting);
  }
  assert.equal(statSync(token).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  rmSync(source);
  const [one, two] = await Promise.all([run("start"), run("start")]);
  assert.deepEqual(two, { ok: false, reason: "service-busy" });
  assert.deepEqual(one, { ok: true, installed: true, running: true, transitioning: false, pid: 123, version: VERSION, sha256: digest, lastStop: null });
  assert.deepEqual(await run("start"), one);
  assert.equal(calls.filter(args => args.includes("start")).length, 1);
  assert.equal(readFileSync(token, "utf8"), "fixture-secret");
  writeFileSync(join(dir, "last-stop"), "signal\n", { mode: 0o600 });
  assert.deepEqual(await run("status"), { ...one, lastStop: "signal" });
  writeFileSync(join(dir, "last-stop"), "fixture-secret");
  assert.deepEqual(await run("status"), one);
  assert.deepEqual(await run("stop"), await run("stop"));
  const other = unit.replace(box, "box-87654321");
  writeFileSync(other, "other");
  const sessions = join(home, ".agent-manager/runner-data", box);
  mkdirSync(sessions, { recursive: true });
  const absent = { ok: true, installed: false, running: false };
  assert.deepEqual(await run("uninstall"), absent);
  assert.deepEqual(await run("uninstall"), absent);
  assert.deepEqual(await run("status"), absent);
  assert.ok(!existsSync(unit) && !existsSync(token) && existsSync(sessions) && existsSync(other));
  assert.ok(!calls.some(args => args.includes("disable-linger")));
});

for (const [command, reason] of Object.entries({
  systemctl: "user-manager-unavailable", "systemd-run": "cgroup-delegation-unavailable", "enable-linger": "linger-refused",
})) test("install makes no persistent writes on " + reason, linux, async t => {
  const { run, refuse, writes } = fixture(t);
  refuse(command);
  assert.deepEqual(await run("install"), { ok: false, reason });
  assert.deepEqual(writes, []);
});

for (const [command, reason] of Object.entries({
  systemctl: "user-manager-unavailable", "systemd-run": "cgroup-delegation-unavailable", "enable-linger": "linger-refused",
})) test("automatic setup uses a private detached installation on " + reason, linux, async t => {
  const { host, unit, dir, refuse } = fixture(t);
  refuse(command);
  const invoke = (...args: string[]) => runSshService(host, "/bin/bash", args);
  const install = () => invoke("auto-install", box, credential, "ssh-tunnel", credential);
  const result = await install();
  assert.ok(result.ok && "detached" in result && result.detached && "reason" in result && result.reason === reason);
  assert.equal(existsSync(unit), false);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  // A stale launch record containing another program's PID cannot prove liveness
  // or authorize a signal. Stop succeeds and the test process keeps running.
  writeFileSync(join(dir, "launch"), String(process.pid), { mode: 0o600 });
  assert.deepEqual(await invoke("status", box), result);
  assert.deepEqual(await invoke("stop", box, credential), result);
  const log = join(dir, "runner.log");
  const output = runnerLog(log);
  for (let i = 0; i < 4; i++) output.log("a".repeat(logLimit + 1024));
  for (const name of [log, log + ".1"]) {
    assert.equal(statSync(name).size, logLimit);
    assert.equal(statSync(name).mode & 0o077, 0);
  }
  refuse("");
  host.execPath = host.execPath.replace(digest, "d".repeat(64));
  const updated = await install();
  assert.ok(updated.ok && "detached" in updated && updated.detached && "sha256" in updated && updated.sha256 === "d".repeat(64));
  assert.deepEqual(await invoke("uninstall", box, credential), { ok: true, installed: false, running: false });
  assert.deepEqual(readdirSync(dir), []);
});

test("failed enable leaves no new unit and restores the previous credential on refresh", linux, async t => {
  const { run, refuse, source, token, unit } = fixture(t);
  refuse("enable");
  assert.deepEqual(await run("install"), { ok: false, reason: "enable-failed" });
  assert.ok(!existsSync(unit) && !existsSync(token));
  refuse("");
  assert.equal((await run("install")).ok, true);
  writeFileSync(source, "replacement");
  refuse("enable");
  assert.equal((await run("install")).ok, false);
  assert.equal(readFileSync(token, "utf8"), "fixture-secret");
  refuse("");
  assert.equal((await run("start")).ok, true);
  assert.deepEqual(await run("install"), { ok: false, reason: "stop-before-refresh" });
  assert.equal(readFileSync(token, "utf8"), "fixture-secret");
});

test("the rendered Bash command sources .bashrc once even when it runs another Bash script", linux, async t => {
  const { host, home, unit, run } = fixture(t);
  host.execPath = join(home, "daemon");
  writeFileSync(host.execPath, '#!/bin/sh\necho "$FIXTURE_KEY"\n', { mode: 0o700 });
  writeFileSync(join(home, "tool"), "#!/bin/bash\necho export FIXTURE_KEY=loaded\n", { mode: 0o700 });
  writeFileSync(join(home, ".bashrc"), 'echo read >> "$HOME/count"\nif (( SHLVL < 6 )); then eval "$("$HOME/tool")"; fi\n');
  assert.equal((await run("install")).ok, true);
  const contents = readFileSync(unit, "utf8");
  assert.doesNotMatch(contents, /^Environment=.*BASH_ENV=/mu);
  const word = /^ExecStart="\/bin\/bash" --norc -c (.+)$/mu.exec(contents)?.[1];
  assert.ok(word);
  const command = JSON.parse(word).replaceAll("%%", "%").replaceAll("$$", "$");
  const output = execFileSync("/bin/bash", ["--norc", "-c", command], {
    cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin" }, timeout: 4_000, encoding: "utf8",
  });
  assert.equal(output.trim(), "loaded");
  assert.equal(readFileSync(join(home, "count"), "utf8"), "read\n");
});

test("explicit start resets the per-unit crash limit but repeated start leaves a running unit alone", linux, async t => {
  const { calls, run } = fixture(t);
  assert.equal((await run("install")).ok, true);
  calls.length = 0;
  await run("start");
  await run("start");
  assert.deepEqual(calls.filter(args => args.includes("start") || args.includes("reset-failed"))
    .map(args => args.slice(-2)), ["reset-failed", "start"].map(action => [action, "wollipog-ssh-" + box + ".service"]));
});

test("uninstall completes interrupted removal and retries a failed manager reload", linux, async t => {
  const { token, unit, run, refuse, calls } = fixture(t);
  assert.equal((await run("install")).ok, true);
  rmSync(unit);
  writeFileSync(token + ".tmp-999", "fixture-secret", { mode: 0o600 });
  writeFileSync(token + ".unrelated", "preserve", { mode: 0o600 });
  refuse("daemon-reload");
  assert.deepEqual(await run("uninstall"), { ok: false, reason: "reload-failed" });
  assert.equal(existsSync(token), false);
  assert.equal(existsSync(token + ".tmp-999"), false);
  assert.equal(existsSync(token + ".unrelated"), true);
  calls.length = 0;
  refuse("");
  assert.equal((await run("uninstall")).ok, true);
  assert.ok(calls.some(args => args.includes("daemon-reload")));
});

test("legacy group-writable parents identify the unsafe directory without changing it", linux, async t => {
  const { home, run, writes } = fixture(t);
  chmodSync(join(home, ".agent-manager"), 0o775);
  for (const action of ["status", "install"]) {
    assert.deepEqual(await run(action), { ok: false, reason: "unsafe-path", path: ".agent-manager" });
  }
  assert.deepEqual(writes, []);
});

test("unsafe inputs, broad credential permissions and redirected unit paths fail closed", linux, async t => {
  const { host, run, source, home, writes } = fixture(t);
  assert.equal((await runSshService(host, "/bin/bash", ["uninstall", "../other"])).ok, false);
  chmodSync(source, 0o644);
  assert.equal((await run("install")).ok, false);
  chmodSync(source, 0o600);
  symlinkSync(home, join(home, ".config"));
  assert.equal((await run("install")).ok, false);
  assert.deepEqual(writes, []);
});
