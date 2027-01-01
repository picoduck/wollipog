import { lstatSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { detachedProcess } from "./detached-ssh.js";
import { providerContainmentIdentity } from "./linux-cgroup.js";
import { defaultServiceHost, type ServiceHost } from "./service-cli.js";
import { execQuote, parseSystemctlShow, runnerShutdown, unitPath, unitQuote } from "./systemd-service.js";
import { VERSION } from "./version.js";
import { runnerDataDirOwnerHash } from "./runner-data-dir.js";

const marker = "# Wollipog SSH service ";
const fail = (reason: string) => ({ ok: false as const, reason });
class UnsafePath extends Error {}

function launchArgs(host: ServiceHost, box: string, dir: string, port: string, workspaces: string[], adopted: boolean) {
  return [
    "--runner-id", box,
    ...(port === "ssh-tunnel" ? (workspaces.length ? workspaces : ["home:."]).flatMap(spec => {
      const colon = spec.indexOf(":");
      return ["--workspace", spec.slice(0, colon + 1) + resolve(host.home, spec.slice(colon + 1))];
    }) : []),
    "--control-plane-url", port === "ssh-tunnel" ? port : `ws://127.0.0.1:${port}/runner`, "--token-file", join(dir, "token"),
    "--data-dir", adopted ? join(host.home, ".agent-manager") : join(host.home, ".agent-manager/runner-data", box),
  ];
}

function render(host: ServiceHost, shell: string, box: string, dir: string, port: string, credential: string,
  args: string[]) {
  const words = [
    "/usr/bin/env", "-u", "WOLLIPOG_SSH_SUPERVISED", "-u", "BASH_ENV",
    "WOLLIPOG_SSH_REQUIRE_CGROUP=1", host.execPath, ...args,
  ];
  // sshd starts a non-login Bash that reads .bashrc. Source it at the top level
  // only. Exporting BASH_ENV would recursively source it in Bash-based setup tools.
  const bash = basename(shell) === "bash";
  const startup = bash ? "if [ -r ~/.bashrc ]; then . ~/.bashrc; fi; " : "";
  const command = startup + "exec " + words.map(word => "'" + word.replace(/'/gu, "'\\''") + "'").join(" ");
  const digest = basename(dirname(host.execPath));
  return [
    marker + box, `# Build ${VERSION} ${/^[a-f0-9]{64}$/u.test(digest) ? digest : "-"}`,
    ...(port === "ssh-tunnel" ? ["# Credential " + credential] : []),
    "[Unit]", "Description=Wollipog SSH Runner " + box,
    "StartLimitIntervalSec=300", "StartLimitBurst=5",
    "[Service]", "Type=exec", "Delegate=yes", "OOMPolicy=continue",
    "Restart=on-failure", "RestartSec=5s", ...runnerShutdown,
    `WorkingDirectory=${unitPath(dir)}`,
    "UnsetEnvironment=BASH_ENV",
    `ExecStart=${execQuote(shell)} ${bash ? "--norc -c" : "-lc"} ${execQuote(command)}`,
    // Result resets across automatic restarts. Keep only systemd's reason, never journal text.
    "ExecStopPost=:/bin/sh -c " + unitQuote('f=$(mktemp ./stop.XXXXXX) && echo "$SERVICE_RESULT" > "$f" && mv -f "$f" last-stop'),
    "[Install]", "WantedBy=default.target", "",
  ].join("\n");
}

// Check each existing path component before recursive mkdir, read or replacement.
function checkPath(host: ServiceHost, path: string, file = false, privateMode = false): void {
  if (path === host.home) return;
  checkPath(host, dirname(path));
  if (!host.exists(path)) return;
  const stat = lstatSync(path);
  if (stat.uid !== host.uid || (file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) ||
      (stat.mode & (privateMode ? 0o077 : 0o022))) throw new UnsafePath(relative(host.home, file ? dirname(path) : path));
}

const results = new Set(["success", "resources", "protocol", "timeout", "exit-code", "signal",
  "core-dump", "watchdog", "start-limit-hit", "oom-kill", "exec-condition", "condition", "assert"]);

// The runner stages a separate credential for local consumers after attestation.
// Retain the store, including its owner marker and all session files.
function removeConsumerTokens(host: ServiceHost, box: string, instance: string) {
  const hash = runnerDataDirOwnerHash({ runnerId: box, controlPlaneInstanceId: instance, controlPlaneUrl: "ssh-tunnel" });
  const legacy = join(host.home, ".agent-manager");
  const roots = [join(legacy, "runner-data", box), legacy];
  for (const data of roots.flatMap(root => [root, join(root, "runner-instances", hash)])) {
    const dir = join(data, "credentials/instances", hash);
    checkPath(host, dir);
    if (!host.exists(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (name !== "active-runner-token" && !/^\.pending-runner-token-\d+-[a-f0-9-]{36}$/u.test(name)) continue;
      const path = join(dir, name);
      checkPath(host, path, true, true);
      host.removeFile(path);
    }
  }
}

async function manage(host: ServiceHost, shell: string, action: string, box: string, args: string[], automatic: boolean) {
  const unit = `wollipog-ssh-${box}.service`;
  const file = join(host.home, ".config/systemd/user", unit);
  const dir = join(host.home, ".agent-manager/ssh-services", box);
  const token = join(dir, "token");
  const last = join(dir, "last-stop");
  const ctl = (...args: string[]) => host.exec("/usr/bin/systemctl", ["--user", "--no-ask-password", ...args], { timeoutMs: 45_000 });
  const manifest = join(dir, "detached.json");
  checkPath(host, manifest, true, true);
  const detached = host.exists(manifest);
  const manager = !detached && (await ctl("show", "--property=Version")).code === 0;

  checkPath(host, file, true);
  checkPath(host, dir, false, true);
  checkPath(host, token, true, true);
  checkPath(host, last, true);
  const installed = host.exists(file) ? host.readFile(file) : null;
  if (installed !== null && !installed.startsWith(marker + box + "\n")) return fail("unit-conflict");
  const absent = { ok: true, installed: false, running: false };
  if (detached && installed !== null) return fail("unit-conflict");
  if (!manager && !detached && (installed !== null || !automatic && action !== "status" && action !== "uninstall")) {
    return fail("user-manager-unavailable");
  }
  if (!detached && installed === null && action !== "install" && action !== "uninstall") {
    return action === "start" ? fail("not-installed") : absent;
  }

  async function inspect() {
    const reply = await ctl("show", "--property=LoadState,ActiveState,MainPID,Result,FragmentPath", unit);
    if (reply.code !== 0 || !reply.stdout.split("\n").includes("FragmentPath=" + file)) throw new Error("unknown unit");
    const state = parseSystemctlShow(unit, reply.stdout);
    if (state.loadState !== "loaded") throw new Error("unit unavailable");
    const build = /^# Build ([\w.+-]+) ([a-f0-9]{64}|-)$/mu.exec(host.readFile(file));
    const credentialId = /^# Credential (rcred_[a-f0-9]{32})$/mu.exec(host.readFile(file))?.[1];
    const result = /^Result=(.+)$/mu.exec(reply.stdout)?.[1];
    const reason = result && result !== "success" ? result : host.exists(last) ? host.readFile(last).trim() : "";
    return {
      ok: true, installed: true, running: state.activeState === "active" && state.mainPid !== null,
      ...(credentialId ? { credentialId } : {}),
      pid: state.mainPid, version: build?.[1] ?? null, sha256: build?.[2] === "-" ? null : build?.[2] ?? null,
      lastStop: results.has(reason) ? reason : null,
      transitioning: !["active", "failed", "inactive"].includes(state.activeState),
    };
  }

  type Deployment = { credentialId: string; sha256: string; version: string; args: string[]; reason: string };
  const deployment: Deployment | null = detached ? JSON.parse(host.readFile(manifest)) : null;
  if (detached) {
    if (!deployment || !/^rcred_[a-f0-9]{32}$/u.test(deployment.credentialId) ||
        !/^[a-f0-9]{64}$/u.test(deployment.sha256)) return fail("invalid-deployment");
    checkPath(host, token + "." + deployment.credentialId, true, true);
    checkPath(host, join(dir, "launch"), true, true);
  }
  async function inspectDetached(record: Deployment, operation: string) {
    if (operation === "start" && basename(dirname(host.execPath)) !== record.sha256) return fail("build-mismatch");
    const live = await detachedProcess(host, box, dir, operation, record.args);
    return { ok: true, installed: true, detached: true, running: !!live, pid: live?.pid ?? null,
      generation: live?.generation, credentialId: record.credentialId, sha256: record.sha256,
      version: record.version, reason: record.reason, transitioning: false };
  }
  const state = deployment ? await inspectDetached(deployment, "status") : installed === null ? null : await inspect();
  if (state && !state.ok) return state;
  // Check ownership under the service lock, including when a cleanup command is copied
  // from an offline control plane and run much later on a shared SSH account.
  const owner = action === "install" ? args[2] : args[0];
  const retiring = action === "uninstall" ? args[2] : undefined;
  if (owner && state && state.credentialId !== owner &&
      (!retiring || state.credentialId !== retiring)) return fail("credential-mismatch");
  if (action === "status") return state ?? absent;
  async function serviceBlocker() {
    // Probe the daemon's actual native helper and delegation in a transient user unit.
    const probe = await host.exec("/usr/bin/systemd-run", ["--user", "--wait", "--collect", "--quiet",
      "--no-ask-password", "--property=Delegate=yes", "--setenv=TMPDIR=" + host.home,
      "--", host.execPath, "--ssh-service", "probe"], { timeoutMs: 30_000 });
    if (probe.code !== 0) return "cgroup-delegation-unavailable";
    const login = (...args: string[]) => host.exec("/usr/bin/loginctl", ["--no-ask-password", ...args], { timeoutMs: 10_000 });
    const linger = await login("show-user", String(host.uid), "--property=Linger", "--value");
    if (linger.code !== 0 || (linger.stdout.trim() !== "yes" &&
        (await login("enable-linger")).code !== 0)) return "linger-refused";
    return null;
  }
  if (action === "check") {
    if (!deployment || !state?.running) return fail("not-detached");
    if ((await ctl("show", "--property=Version")).code !== 0) return fail("user-manager-unavailable");
    const reason = await serviceBlocker();
    return reason ? fail(reason) : state;
  }
  if (action === "start") {
    if (state?.running) return state;
    if (deployment) return inspectDetached(deployment, action);
    // Allow explicit recovery after fixing a crash. Inactive units may have
    // been unloaded already, so let the actual start determine success.
    await ctl("reset-failed", unit);
    if ((await ctl("start", unit)).code !== 0) return fail("start-failed");
    const started = await inspect();
    return started.running ? started : fail("start-failed");
  }
  if (action === "stop" || action === "uninstall") {
    if (deployment) {
      const result = await inspectDetached(deployment, action);
      if (action === "stop") return result;
    }
    if (installed !== null && (await ctl("stop", unit)).code !== 0) return fail("stop-failed");
    if (installed !== null) {
      const stopped = await inspect();
      if (stopped.running || stopped.transitioning || stopped.pid !== null) return fail("stop-unconfirmed");
      if (action === "stop") return stopped;
    }
    if (installed !== null && (await ctl("disable", unit)).code !== 0) return fail("disable-failed");
    if (args[1]) removeConsumerTokens(host, box, args[1]);
    for (const credential of [owner ?? state?.credentialId, retiring]) {
      if (!credential) continue;
      const staged = join(host.home, ".agent-manager/credentials", credential);
      checkPath(host, staged, true, true);
      host.removeFile(staged);
    }
    // Complete partial installs and interrupted uninstalls even without the unit.
    host.removeFile(token);
    host.removeFile(last);
    // ServiceHost.writeFile stages before rename. A crash can leave a private
    // copy behind. Only unlink its exact staging names inside this checked box.
    if (host.exists(dir)) {
      for (const name of readdirSync(dir)) {
        if (/^(?:token\.tmp-\d+|token\.rcred_[a-f0-9]{32}(?:\.tmp-\d+)?|(?:launch|detached\.json)\.tmp-\d+)$/u.test(name)) host.removeFile(join(dir, name));
      }
    }
    if (detached) {
      host.removeFile(join(dir, "runner.log"));
      host.removeFile(join(dir, "runner.log.1"));
      host.removeFile(manifest);
    }
    if (installed !== null) host.removeFile(file);
    if (manager && (await ctl("daemon-reload")).code !== 0) return fail("reload-failed");
    return absent;
  }

  const [credential, port] = args;
  if (!credential || !/^rcred_[a-f0-9]{32}$/u.test(credential) ||
      !port || (port !== "ssh-tunnel" && (!/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535))) return fail("invalid-arguments");
  const source = join(host.home, ".agent-manager/credentials", credential);
  checkPath(host, source, true, true);
  // Staging files expire after seven days. An update keeps the bound private copy.
  const bound = deployment ? token + "." + credential : token;
  checkPath(host, bound, true, true);
  const current = state?.credentialId === credential && host.exists(bound) ? bound : source;
  if (!host.exists(current)) return fail("credential-unavailable");
  const secret = host.readFile(current).trim();
  if (!secret) return fail("credential-unavailable");
  // This selects the original root. It never authorizes adoption or bypasses owner checks.
  const adopted = args[3] === "--adopted";
  const workspaces = args.slice(adopted ? 4 : 3).map(arg => Buffer.from(arg, "base64url").toString());
  if (workspaces.some(spec => !/^[\w.-]+:[^\x00-\x1f]+$/u.test(spec))) return fail("invalid-workspace");
  const launch = launchArgs(host, box, dir, port, workspaces, adopted);
  const contents = render(host, shell, box, dir, port, credential, launch);
  if (state?.running || state?.transitioning) {
    if (deployment && deployment.credentialId === credential && deployment.sha256 === basename(dirname(host.execPath)) &&
        port === "ssh-tunnel" && JSON.stringify(deployment.args) === JSON.stringify(launch.map(arg => arg === token ? bound : arg))) return state;
    return installed === contents && host.readFile(token) === secret ? state : fail("stop-before-refresh");
  }
  function fallback(reason: string) {
    if ((!automatic && !deployment) || installed !== null || port !== "ssh-tunnel" || !credential || !owner) return fail(reason);
    const sha256 = basename(dirname(host.execPath));
    if (!/^[a-f0-9]{64}$/u.test(sha256) || Buffer.byteLength(join(dir, "runner.sock")) > 107) return fail("unsupported-host");
    const privateToken = token + "." + credential;
    launch[launch.indexOf("--token-file") + 1] = privateToken;
    const record = { credentialId: credential, sha256, version: VERSION, args: launch, reason };
    host.ensureDir(dir, 0o700);
    // Keep the binding and token together even across an interrupted renewal.
    host.writeFile(privateToken, secret, 0o600);
    host.writeFile(manifest, JSON.stringify(record), 0o600);
    if (owner !== credential) {
      host.removeFile(token + "." + owner);
      const retired = join(host.home, ".agent-manager/credentials", owner);
      checkPath(host, retired, true, true);
      host.removeFile(retired);
    }
    return inspectDetached(record, "status");
  }
  if (deployment) return fallback(deployment.reason);
  if (!manager) return fallback("user-manager-unavailable");
  const reason = await serviceBlocker();
  if (reason) return fallback(reason);

  host.ensureDir(dir, 0o700);
  host.ensureDir(dirname(file), 0o700);
  // A failed enable must not make a later reconnect mistake a partial install for
  // a stopped service. Keep the previous credential paired with its old unit.
  const previous = host.exists(token) ? host.readFile(token) : null;
  try {
    host.writeFile(token, secret, 0o600);
    host.writeFile(file, contents, 0o600);
    if ((await ctl("daemon-reload")).code !== 0 || (await ctl("enable", unit)).code !== 0) {
      throw new Error("enable failed");
    }
    const result = await inspect();
    if (owner && owner !== credential) {
      const retired = join(host.home, ".agent-manager/credentials", owner);
      checkPath(host, retired, true, true);
      host.removeFile(retired);
    }
    return result;
  } catch {
    if (installed === null) {
      await ctl("disable", unit);
      host.removeFile(file);
    } else host.writeFile(file, installed, 0o600);
    if (previous === null) host.removeFile(token);
    else host.writeFile(token, previous, 0o600);
    await ctl("daemon-reload");
    return fail("enable-failed");
  }
}

export async function runSshService(host: ServiceHost, shell: string, argv: string[]) {
  const [operation, box, ...args] = argv;
  const automatic = operation === "auto-install";
  const action = automatic ? "install" : operation;
  if (host.platform !== "linux" || !host.uid || !host.isSea || resolve(host.home) !== host.home || host.home === "/") {
    return fail("unsupported-host");
  }
  if (!action || !["install", "start", "stop", "status", "uninstall", "check"].includes(action) ||
      !box || !/^box-[a-f0-9]{8}$/u.test(box)) return fail("invalid-arguments");
  const required = action === "install" ? 2 : 0;
  const scopedCleanup = action === "uninstall" &&
    (args.length === 2 || (args.length === 3 && /^rcred_[a-f0-9]{32}$/u.test(args[2]!))) &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(args[1]!);
  if (args.length < required || (action !== "install" && args.length > 1 && !scopedCleanup) ||
      (args.length > required && !/^rcred_[a-f0-9]{32}$/u.test(args[required]!))) return fail("invalid-arguments");
  // Abstract Linux sockets have no filesystem residue and release on process death.
  const lock = createServer(socket => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      lock.once("error", reject);
      lock.listen(`\0wollipog-ssh-${host.uid}-${box}`, resolve);
    });
  } catch { return fail("service-busy"); }
  try {
    return await manage(host, shell, action, box, args, automatic);
  } catch (error) {
    return error instanceof UnsafePath ? { ...fail("unsafe-path"), path: error.message } : fail("service-error");
  }
  finally { lock.close(); }
}

export async function sshServiceMain(args: string[]) {
  if (args.length === 1 && args[0] === "probe") {
    process.exitCode = providerContainmentIdentity() ? 0 : 1;
    return;
  }
  const account = userInfo();
  const host = defaultServiceHost();
  host.home = account.homedir;
  process.env.XDG_RUNTIME_DIR ||= `/run/user/${account.uid}`;
  const result = await runSshService(host, account.shell ?? "/bin/sh", args);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
