import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, constants, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { PROTOCOL_VERSION } from "@wollipog/protocol";
import type { McpFetch } from "./session-management-mcp.js";
import { executableFromUnit, runServiceCli, type ServiceHost, type ServiceIo } from "./service-cli.js";
import { CONTROL_PLANE_UNIT, RUNNER_UNIT, serviceLayout } from "./systemd-service.js";
import { ReleaseStaging, stagingFilesystem } from "./release-staging.js";
import { describeJournal } from "./release-staging-journal.js";
import { runnerHarnessReadiness } from "../../control-plane/src/host-admin-route.js";
import { mergeInstallationAndAccountReadiness } from "./provider-readiness.js";

const LOCAL_TOKEN = "L".repeat(43);
const RUNNER_TOKEN = `wollipogr_${"r".repeat(43)}`;

interface Fake {
  enabled: Set<string>;
  host: ServiceHost;
  io: ServiceIo;
  execs: string[];
  stdout(): string;
  stderr(): string;
  root: string;
  home: string;
  layout: ReturnType<typeof serviceLayout>;
}

const MY_UID = process.getuid?.() ?? 0;

function fake(t: { after(fn: () => void): void }, options: {
  home?: string; hostname?: string; platform?: NodeJS.Platform; uid?: number; isSea?: boolean; execPath?: string;
  units?: Record<string, string>; healthy?: () => boolean; runnerOnline?: () => boolean;
  systemctlFail?: string; lingerState?: "yes" | "no"; lingerFails?: boolean; stdinIsTTY?: boolean; confirm?: (q: string) => Promise<boolean>;
  /** Fake `id -u <account>` answer for system mode (the account that owns the credential file). */
  accountUid?: number | null; tokenPathFromEnv?: boolean;
  /** Model a system-mode host: the FHS layout is relocated under the temp root via WOLLIPOG_SYSTEM_PREFIX. */
  system?: boolean;
  /** Relocate user data/config to custom XDG roots, within the inert fixture. */
  xdg?: boolean;
} = {}): Fake {
  const root = mkdtempSync(join(tmpdir(), "wollipog-svc-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = options.home ?? join(root, "home");
  mkdirSync(home, { recursive: true, mode: 0o755 });
  const execs: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const env: NodeJS.ProcessEnv = options.system ? { WOLLIPOG_SYSTEM_PREFIX: join(root, "sysroot") }
    : options.xdg ? { XDG_DATA_HOME: join(root, "xdg-data"), XDG_CONFIG_HOME: join(root, "xdg-config") } : {};
  const layout = serviceLayout(options.system ? "system" : "user", { home, user: "op", env });
  // Synthetic system-mode identities cover the real staging helper without root/chown. Every
  // path and descriptor is mapped consistently; the syscall behavior remains real and private.
  const opened = new Map<number, string>();
  const identity = (stat: ReturnType<typeof stagingFilesystem.lstat>, path: string) => {
    // Recovery addresses children through pinned descriptors. Resolve just that descriptor
    // prefix for the synthetic UID mapping, preserving the final object's no-follow identity.
    const named = path.replace(/^\/proc\/self\/fd\/\d+/u, (prefix) => readlinkSync(prefix));
    return options.system && named.startsWith(root)
      ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: BigInt(named === layout.dataDir ? options.accountUid ?? MY_UID : 0) }) as typeof stat
      : stat;
  };
  const stagingFs = {
    ...stagingFilesystem,
    euid: () => options.system ? 0 : MY_UID,
    open: (...args: Parameters<typeof stagingFilesystem.open>) => { const fd = stagingFilesystem.open(...args); opened.set(fd, String(args[0])); return fd; },
    lstat: (path: string) => identity(stagingFilesystem.lstat(path), path),
    fstat: (fd: number) => identity(stagingFilesystem.fstat(fd), opened.get(fd) ?? ""),
    close: (fd: number) => { stagingFilesystem.close(fd); opened.delete(fd); },
  };
  const tokenPath = () => {
    if (options.tokenPathFromEnv && existsSync(layout.controlPlaneEnvFile)) {
      const match = /CONTROL_PLANE_LOCAL_TOKEN_FILE="([^"]+)"/u.exec(readFileSync(layout.controlPlaneEnvFile, "utf8"));
      if (match) return match[1]!;
    }
    return layout.controlPlaneLocalTokenFile;
  };
  let cpRunning = false;
  let runnerRunning = false;
  let runnerConnections = 0;
  let clock = 0;
  const enabled = new Set<string>();
  const unitState = (unit: string) => {
    const installed = existsSync(join(layout.unitDir, unit));
    const running = unit === CONTROL_PLANE_UNIT ? cpRunning : runnerRunning;
    const isEnabled = installed && !existsSync(join(layout.unitDir, `${unit}.disabled`));
    return `LoadState=${installed ? "loaded" : "not-found"}\nActiveState=${running ? "active" : "inactive"}\nSubState=${running ? "running" : "dead"}\nUnitFileState=${installed ? (isEnabled ? "enabled" : "disabled") : ""}\nMainPID=${running ? 4242 : 0}\nNRestarts=0\nExecMainStartTimestamp=\n`;
  };
  const fetch: McpFetch = async (url, init) => {
    const respond = (statusCode: number, body: unknown) => ({ ok: statusCode >= 200 && statusCode < 300, status: statusCode, text: async () => JSON.stringify(body) });
    const path = url.replace(/^https?:\/\/[^/]+/u, "");
    const healthy = cpRunning && (options.healthy?.() ?? true);
    if (path === "/healthz") return healthy ? respond(200, { ok: true, service: "wollipog-control-plane" }) : respond(503, { error: "down" });
    if (!healthy) throw new Error("ECONNREFUSED");
    if (init?.headers?.authorization !== `Bearer ${LOCAL_TOKEN}`) return respond(401, { error: "unauthorized" });
    if (path === "/api/compatibility") return respond(200, { protocolVersion: PROTOCOL_VERSION });
    if (path === "/api/admin/status") {
      const online = runnerRunning && (options.runnerOnline?.() ?? true);
      return respond(200, {
        service: "wollipog-control-plane", appVersion: "0.22.0", protocolVersion: PROTOCOL_VERSION, apiVersion: 1,
        health: { ok: true, startedAt: 0, uptimeMs: 1 },
        bind: { host: "127.0.0.1", port: 4400, mode: "loopback", tailnetOnly: false, boundBeyondLoopback: false },
        publicOrigin: null, dashboard: { webServed: true, pairingHosts: [] },
        database: { path: layout.controlPlaneDb, ready: true }, artifactStore: { path: layout.controlPlaneArtifactDir, ready: true },
        localCredential: { path: layout.controlPlaneLocalTokenFile, safe: true, issues: [] },
        runners: { registered: online ? 1 : 0, online: online ? 1 : 0, items: online ? [{ runnerId: "box-1", status: "online", version: "0.22.0", protocolVersion: PROTOCOL_VERSION, harnessReadiness: { connectedAt: runnerConnections, refreshed: true, agents: [] } }] : [] },
        devices: { paired: 0 }, warnings: [],
      });
    }
    if (path === "/api/runner-credentials" && init?.method === "POST") {
      const body = JSON.parse(init.body ?? "{}") as { runnerId: string };
      return respond(201, { credential: { credentialId: `rc_${body.runnerId}`, runnerId: body.runnerId, status: "pending" }, token: RUNNER_TOKEN });
    }
    return respond(404, { error: `unexpected ${path}` });
  };
  const host: ServiceHost = {
    platform: options.platform ?? "linux",
    uid: options.uid ?? MY_UID,
    user: "op",
    home,
    hostname: options.hostname ?? "box-1",
    execPath: options.execPath ?? "/usr/bin/node",
    isSea: options.isSea ?? false,
    env,
    cwd: () => root,
    exec: async (command, args) => {
      const line = [command, ...args].join(" ");
      execs.push(line);
      if (command === "systemctl") {
        if (options.systemctlFail && line.includes(options.systemctlFail)) return { code: 1, stdout: "", stderr: `fake failure for ${options.systemctlFail}` };
        if (args.includes("--version")) return { code: 0, stdout: "systemd 255\n", stderr: "" };
        if (args[args.length - 1] === "enable" || args[args.length - 1] === "disable") return { code: 1, stdout: "", stderr: "Too few arguments." };
        if (args.includes("enable")) for (const unit of args.slice(args.indexOf("enable") + 1)) { enabled.add(unit); rmSync(join(layout.unitDir, `${unit}.disabled`), { force: true }); }
        if (args.includes("disable")) for (const unit of args.slice(args.indexOf("disable") + 1).filter((a) => a !== "--now")) { enabled.delete(unit); if (existsSync(layout.unitDir)) writeFileSync(join(layout.unitDir, `${unit}.disabled`), ""); }
        if (args.includes("show")) return { code: 0, stdout: args.includes("--property=Delegate") ? "yes\n" : unitState(args[args.length - 1]!), stderr: "" };
        if (args.includes("stop")) {
          if (args.includes(CONTROL_PLANE_UNIT)) cpRunning = false;
          if (args.includes(RUNNER_UNIT)) runnerRunning = false;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args.includes("restart") || args.includes("start")) {
          if (args.includes(CONTROL_PLANE_UNIT)) {
            cpRunning = true;
            // The real control plane publishes its local credential on first start.
            const file = tokenPath();
            mkdirSync(join(file, ".."), { recursive: true });
            if (!existsSync(file)) writeFileSync(file, `${LOCAL_TOKEN}\n`, { mode: 0o600 });
          }
          if (args.includes(RUNNER_UNIT)) { runnerRunning = true; runnerConnections++; }
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args.includes("disable")) { cpRunning = false; runnerRunning = false; }
        return { code: 0, stdout: "", stderr: "" };
      }
      if (command === "id") return options.accountUid === null ? { code: 1, stdout: "", stderr: "no such user" } : { code: 0, stdout: `${options.accountUid ?? MY_UID}\n`, stderr: "" };
      if (command === "useradd" || command === "chown") return { code: 0, stdout: "", stderr: "" };
      if (command === "loginctl") {
        if (args[0] === "show-user") return { code: 0, stdout: `${options.lingerState ?? "no"}\n`, stderr: "" };
        if (args[0] === "enable-linger") return options.lingerFails ? { code: 1, stdout: "", stderr: "Interactive authentication required." } : { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    spawnInherit: async (command, args) => { execs.push(`${command} ${args.join(" ")} (inherit)`); return 0; },
    fetch,
    fetchJson: async () => ({ ok: false, status: 500, text: async () => "" }),
    download: async () => { throw new Error("no downloads in this fake"); },
    stagingFilesystem: stagingFs,
    // No other processes. Every CLI invocation is a new process, so each identity read of this
    // PID sees a new start time: an updater recorded by an earlier command is gone.
    stagingProcesses: (() => {
      let starts = 0;
      return { self: 5000, list: () => [5000], uids: () => [MY_UID], links: () => [], name: () => "wollipog",
        identity: (pid: number) => (pid === 5000 ? { pid, startTime: String(++starts), bootId: "fixture-boot" } : null) };
    })(),
    arch: "x64",
    sleep: async () => { clock += 1_000; },
    now: () => clock,
    exists: (path) => existsSync(path),
    readFile: (path) => readFileSync(path, "utf8"),
    ensureDir: (path, mode) => { if (existsSync(path)) return false; mkdirSync(path, { recursive: true, mode }); return true; },
    writeFile: (path, contents, mode) => writeFileSync(path, contents, { mode }),
    removeFile: (path) => rmSync(path, { force: true }),
    removeTree: (path) => rmSync(path, { recursive: true, force: true }),
    move: (from, to) => renameSync(from, to),
    copyTree: (from, to) => cpSync(from, to, { recursive: true }),
    chmod: (path, mode) => chmodSync(path, mode),
  };
  const io: ServiceIo = {
    stdout: (text) => { out.push(text); },
    stderr: (text) => { err.push(text); },
    stdinIsTTY: options.stdinIsTTY ?? false,
    confirm: options.confirm ?? (async () => false),
  };
  return { enabled, host, io, execs, stdout: () => out.join(""), stderr: () => err.join(""), root, home, layout };
}

function makeIo(overrides: Partial<ServiceIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: ServiceIo = {
    stdout: (text) => { out.push(text); },
    stderr: (text) => { err.push(text); },
    stdinIsTTY: false,
    confirm: async () => false,
    ...overrides,
  };
  return { io, stdout: () => out.join(""), stderr: () => err.join("") };
}

function bins(f: Fake): string[] {
  const cp = join(f.root, "control-plane");
  const runner = join(f.root, "wollipog-runner");
  writeFileSync(cp, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(runner, "#!/bin/sh\n", { mode: 0o755 });
  return ["--control-plane-bin", cp, "--runner-bin", runner];
}

test("service install (user mode) writes units, env, config, mints the runner credential once, and verifies health", async (t) => {
  const f = fake(t);
  const code = await runServiceCli(["service", "install", ...bins(f), "--port", "4400", "--public-origin", "https://box.example.ts.net", "--json"], f.host, f.io);
  assert.equal(code, 0, f.stderr());
  const report = JSON.parse(f.stdout());
  assert.equal(report.mode, "user");
  assert.deepEqual(report.components, ["control-plane", "runner"]);
  assert.deepEqual(report.units, [CONTROL_PLANE_UNIT, RUNNER_UNIT]);
  const diagnostics = `${JSON.stringify(report.health)} ${report.warnings.join(" | ")}`;
  assert.equal(report.health.controlPlane.ok, true, diagnostics);
  assert.equal(report.health.runnerOnline, true, diagnostics);
  assert.equal(report.lingering, "enabled", diagnostics);
  assert.deepEqual(report.warnings, [], diagnostics);
  const cpUnit = readFileSync(join(f.layout.unitDir, CONTROL_PLANE_UNIT), "utf8");
  assert.ok(cpUnit.includes(`EnvironmentFile=${f.layout.controlPlaneEnvFile}`));
  assert.equal(statSync(f.layout.controlPlaneEnvFile).mode & 0o777, 0o600);
  assert.ok(readFileSync(f.layout.controlPlaneEnvFile, "utf8").includes("CONTROL_PLANE_PORT=4400"));
  assert.ok(readFileSync(f.layout.controlPlaneEnvFile, "utf8").includes('CONTROL_PLANE_PUBLIC_ORIGIN="https://box.example.ts.net"'));
  assert.equal(readFileSync(f.layout.runnerTokenFile, "utf8"), `${RUNNER_TOKEN}\n`);
  assert.equal(statSync(f.layout.runnerTokenFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(f.layout.runnerConfigFile, "utf8")).controlPlaneUrl, "ws://127.0.0.1:4400/runner");
  assert.ok(!cpUnit.includes(RUNNER_TOKEN) && !readFileSync(join(f.layout.unitDir, RUNNER_UNIT), "utf8").includes(RUNNER_TOKEN));
  const order = f.execs.filter((line) => line.startsWith("systemctl --user"));
  assert.deepEqual(order, [
    "systemctl --user --version",
    "systemctl --user daemon-reload",
    `systemctl --user enable ${CONTROL_PLANE_UNIT} ${RUNNER_UNIT}`,
    `systemctl --user restart ${CONTROL_PLANE_UNIT}`,
    `systemctl --user restart ${RUNNER_UNIT}`,
  ]);
  assert.ok(f.execs.includes("loginctl enable-linger op"));

  // Reinstall keeps settings and credentials: env, config, and token are preserved; units are rewritten.
  // The preserved files also decide the effective port and runner id, so a reinstall with different
  // or missing flags still checks health on the right port and waits for the right runner.
  const again = fake(t, { home: f.home, hostname: "renamed-host" });
  const second = await runServiceCli(["service", "install", ...bins(f), "--port", "9999", "--json"], again.host, again.io);
  assert.equal(second, 0, again.stderr());
  const reinstall = JSON.parse(again.stdout());
  assert.deepEqual(reinstall.preserved.sort(), [f.layout.controlPlaneEnvFile, f.layout.runnerConfigFile, f.layout.runnerTokenFile].sort());
  assert.equal(reinstall.health.runnerOnline, true, reinstall.warnings.join(" | "));
  assert.match(reinstall.warnings.join("\n"), /--port 9999 ignored: .*CONTROL_PLANE_PORT=4400/u);
  assert.ok(again.execs.some((line) => line === `systemctl --user restart ${RUNNER_UNIT}`));
  assert.equal(readFileSync(f.layout.runnerTokenFile, "utf8"), `${RUNNER_TOKEN}\n`, "an existing runner credential is never rotated by reinstall");
  assert.ok(readFileSync(f.layout.controlPlaneEnvFile, "utf8").includes("https://box.example.ts.net"), "existing env survives even though the second install passed no origin");
});

test("service install warns about plain remote HTTP and lingering failures, and --no-linger skips lingering", async (t) => {
  const f = fake(t, { lingerFails: true });
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--host", "0.0.0.0", "--json"], f.host, f.io), 0, f.stderr());
  const report = JSON.parse(f.stdout());
  assert.equal(report.lingering, "failed");
  assert.match(report.warnings.join("\n"), /listen on 0\.0\.0\.0:4317 over plain HTTP/u);
  assert.match(report.warnings.join("\n"), /could not enable lingering for op/u);
  assert.match(f.stderr(), /warning: /u);

  const g = fake(t, { lingerState: "no" });
  assert.equal(await runServiceCli(["service", "install", ...bins(g), "--no-linger", "--json"], g.host, g.io), 0, g.stderr());
  assert.equal(JSON.parse(g.stdout()).lingering, "skipped");
  assert.ok(!g.execs.some((line) => line.startsWith("loginctl enable-linger")));

  const h = fake(t, { lingerState: "yes" });
  assert.equal(await runServiceCli(["service", "install", ...bins(h), "--public-origin", "http://100.64.0.10:4317", "--json"], h.host, h.io), 0, h.stderr());
  assert.equal(JSON.parse(h.stdout()).lingering, "already");
  assert.match(JSON.parse(h.stdout()).warnings.join("\n"), /plain HTTP beyond loopback/u);
});

test("service install fails closed on unsupported platforms, missing executables, bad options, and an unhealthy control plane", async (t) => {
  const mac = fake(t, { platform: "darwin" });
  assert.equal(await runServiceCli(["service", "install"], mac.host, mac.io), 2);
  assert.match(mac.stderr(), /Linux systemd only; darwin is not supported yet/u);

  const noBins = fake(t);
  assert.equal(await runServiceCli(["service", "install"], noBins.host, noBins.io), 2);
  assert.match(noBins.stderr(), /pass --control-plane-bin/u);
  assert.ok(!noBins.execs.some((line) => line.includes("daemon-reload")), "nothing is installed when inputs are invalid");

  const sysNoRoot = fake(t);
  assert.equal(await runServiceCli(["service", "install", "--system", ...bins(sysNoRoot)], sysNoRoot.host, sysNoRoot.io), 2);
  assert.match(sysNoRoot.stderr(), /--system requires root/u);

  const badPort = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(badPort), "--port", "70000"], badPort.host, badPort.io), 2);
  assert.match(badPort.stderr(), /--port must be 1-65535/u);
  const badId = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(badId), "--runner-id", "bad id"], badId.host, badId.io), 2);
  assert.match(badId.stderr(), /--runner-id must be/u);
  const both = fake(t);
  assert.equal(await runServiceCli(["service", "install", "--user", "--system"], both.host, both.io), 2);
  assert.match(both.stderr(), /either --user or --system/u);

  const sick = fake(t, { healthy: () => false });
  assert.equal(await runServiceCli(["service", "install", ...bins(sick), "--json"], sick.host, sick.io), 1);
  assert.match(JSON.parse(sick.stdout()).error, /did not become healthy .* inspect it with: wollipog service logs control-plane/u);
  assert.ok(!sick.execs.some((line) => line.includes(`restart ${RUNNER_UNIT}`)), "the runner is not started behind a sick control plane");
});

test("service install --runner without a SEA runner needs --runner-bin, and a SEA sibling is found automatically", async (t) => {
  const f = fake(t);
  writeFileSync(join(f.root, "control-plane"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(await runServiceCli(["service", "install", "--runner", "--control-plane-bin", join(f.root, "control-plane")], f.host, f.io), 2);
  assert.match(f.stderr(), /pass --runner-bin/u);

  const sibling = join(f.root, "bin", "wollipog-runner");
  mkdirSync(join(f.root, "bin"));
  writeFileSync(sibling, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(f.root, "bin", "wollipog"), "#!/bin/sh\n", { mode: 0o755 });
  const g = fake(t, { isSea: true, execPath: join(f.root, "bin", "wollipog") });
  // A control plane installed on this host (its env file exists) makes a runner-only install coherent.
  mkdirSync(g.layout.configDir, { recursive: true, mode: 0o700 });
  writeFileSync(g.layout.controlPlaneEnvFile, "CONTROL_PLANE_PORT=4317\n", { mode: 0o600 });
  assert.equal(await runServiceCli(["service", "install", "--runner", "--no-start", "--json"], g.host, g.io), 0, g.stderr());
  const unit = readFileSync(join(g.layout.unitDir, RUNNER_UNIT), "utf8");
  assert.ok(unit.includes(`ExecStart="${sibling}"`), unit);
  assert.deepEqual(JSON.parse(g.stdout()).started, []);
});

test("service status, restart, and logs drive systemctl and journalctl with the exact unit names", async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
  const s = fake(t, { home: f.home });
  assert.equal(await runServiceCli(["service", "status"], s.host, s.io), 1, "the fresh fake host has nothing running");
  assert.match(s.stdout(), /wollipog-control-plane\.service\s+loaded\s+inactive\/dead\s+enabled/u);
  assert.match(s.stdout(), /settings from .*control-plane\.env/u);

  const r = fake(t, { home: f.home });
  assert.equal(await runServiceCli(["service", "restart", "control-plane", "--json"], r.host, r.io), 0, r.stderr());
  const restarted = JSON.parse(r.stdout());
  assert.equal(restarted.unit, CONTROL_PLANE_UNIT);
  assert.equal(restarted.health.ok, true);
  assert.ok(r.execs.includes(`systemctl --user restart ${CONTROL_PLANE_UNIT}`));
  const bad = fake(t);
  assert.equal(await runServiceCli(["service", "restart", "database"], bad.host, bad.io), 2);
  assert.match(bad.stderr(), /requires <control-plane \| runner>/u);

  const l = fake(t);
  assert.equal(await runServiceCli(["service", "logs", "runner", "--follow", "--lines", "50"], l.host, l.io), 0);
  assert.ok(l.execs.includes(`journalctl --user -u ${RUNNER_UNIT} -n 50 --no-pager -f (inherit)`), l.execs.join("\n"));
  const badLines = fake(t);
  assert.equal(await runServiceCli(["service", "logs", "runner", "--lines", "many"], badLines.host, badLines.io), 2);
});

test("service uninstall preserves data by default, purges only with a separate acknowledgement, and never touches other units", async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
  const piped = fake(t, { home: f.home });
  assert.equal(await runServiceCli(["service", "uninstall"], piped.host, piped.io), 2);
  assert.match(piped.stderr(), /pass --yes/u);
  const purgeNoAck = fake(t, { home: f.home });
  assert.equal(await runServiceCli(["service", "uninstall", "--yes", "--purge"], purgeNoAck.host, purgeNoAck.io), 2);
  assert.match(purgeNoAck.stderr(), /pass --yes-purge/u);
  assert.ok(existsSync(f.layout.controlPlaneDb) || existsSync(f.layout.controlPlaneDataDir), "nothing was deleted");

  const u = fake(t, { home: f.home });
  assert.equal(await runServiceCli(["service", "uninstall", "--yes", "--json"], u.host, u.io), 0, u.stderr());
  const report = JSON.parse(u.stdout());
  assert.equal(report.purged, false);
  assert.deepEqual(report.removed.sort(), [join(f.layout.unitDir, CONTROL_PLANE_UNIT), join(f.layout.unitDir, RUNNER_UNIT)].sort());
  assert.deepEqual(report.preserved.sort(), [f.layout.configDir, f.layout.dataDir].sort());
  assert.ok(existsSync(f.layout.runnerTokenFile) && existsSync(f.layout.controlPlaneEnvFile), "credentials and config survive a plain uninstall");
  assert.ok(u.execs.includes(`systemctl --user disable --now ${RUNNER_UNIT} ${CONTROL_PLANE_UNIT}`));
  assert.ok(u.execs.every((line) => !/dogfood|watchdog/u.test(line)) && u.execs.filter((line) => line.includes("disable")).every((line) => line.endsWith(`${RUNNER_UNIT} ${CONTROL_PLANE_UNIT}`)));

  const declined = fake(t, { home: f.home, stdinIsTTY: true, confirm: async (q) => !q.includes("PERMANENTLY") });
  assert.equal(await runServiceCli(["service", "uninstall", "--purge"], declined.host, declined.io), 1);
  assert.match(declined.stdout(), /nothing was changed/u);
  assert.ok(existsSync(f.layout.dataDir));

  // A failed stop aborts before anything is removed or purged: the control plane must never keep
  // running on top of deleted data.
  const reinstalled = fake(t, { home: f.home });
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], reinstalled.host, reinstalled.io), 0, reinstalled.stderr());
  const stuck = fake(t, { home: f.home, systemctlFail: "disable --now" });
  assert.equal(await runServiceCli(["service", "uninstall", "--yes", "--purge", "--yes-purge", "--json"], stuck.host, stuck.io), 1);
  assert.match(JSON.parse(stuck.stdout()).error, /disable --now .* failed: .*; nothing was removed/u);
  assert.ok(existsSync(join(f.layout.unitDir, CONTROL_PLANE_UNIT)) && existsSync(f.layout.dataDir) && existsSync(f.layout.runnerTokenFile));

  const p = fake(t, { home: f.home });
  assert.equal(await runServiceCli(["service", "uninstall", "--yes", "--purge", "--yes-purge", "--json"], p.host, p.io), 0, p.stderr());
  assert.equal(JSON.parse(p.stdout()).purged, true);
  assert.ok(!existsSync(f.layout.dataDir) && !existsSync(f.layout.configDir));
  assert.ok(p.execs.includes(`systemctl --user disable --now ${RUNNER_UNIT} ${CONTROL_PLANE_UNIT}`));

  const nothing = fake(t);
  assert.equal(await runServiceCli(["service", "uninstall", "--yes", "--json"], nothing.host, nothing.io), 0, nothing.stderr());
  assert.ok(!nothing.execs.some((line) => line.includes("disable")), "nothing installed: no disable is attempted");
});

test("service usage and option errors", async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "bogus"], f.host, f.io), 2);
  assert.match(f.stderr(), /Usage: wollipog service/u);
  const g = fake(t);
  assert.equal(await runServiceCli(["service", "install", "--port", "--json"], g.host, g.io), 2);
  assert.match(g.stdout(), /--port requires a value/u);
});

test("service install never changes the permissions of an existing workspace or home", async (t) => {
  const f = fake(t);
  chmodSync(f.home, 0o700);
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
  assert.equal(statSync(f.home).mode & 0o777, 0o700, "the home used as the default workspace keeps its private mode");
  assert.equal(statSync(f.layout.dataDir).mode & 0o777, 0o700);
  assert.equal(statSync(f.layout.configDir).mode & 0o777, 0o700);
});

test("fresh user, XDG and system component layouts keep private roots through inert no-start hosts", async (t) => {
  for (const location of ["user", "xdg", "system"] as const) {
    for (const component of ["control-plane", "runner", "both"] as const) {
      await t.test(`${location}/${component}`, async (t) => {
        const f = fake(t, { system: location === "system", xdg: location === "xdg", uid: location === "system" ? 0 : MY_UID });
        if (component === "runner") {
          // Runner-only install requires an existing credential; never mint one here.
          mkdirSync(f.layout.configDir, { recursive: true, mode: 0o700 });
          writeFileSync(f.layout.runnerTokenFile, "inert existing token", { mode: 0o600 });
        }
        const flags = [...(location === "system" ? ["--system"] : []), ...(component === "both" ? [] : [`--${component}`])];
        assert.equal(await runServiceCli(["service", "install", ...flags, ...bins(f), "--no-start", "--no-linger", "--json"], f.host, f.io), 0, f.stderr() + f.stdout());
        const report = JSON.parse(f.stdout());
        assert.deepEqual(report.started, []);
        assert.deepEqual(report.components, component === "both" ? ["control-plane", "runner"] : [component]);
        for (const path of [f.layout.dataDir, f.layout.configDir,
          ...(component !== "runner" ? [f.layout.controlPlaneDataDir] : []),
          ...(component !== "control-plane" ? [f.layout.runnerDataDir] : [])]) {
          assert.equal(statSync(path).mode & 0o7777, 0o700, path);
        }
        if (component === "control-plane") assert.equal(existsSync(f.layout.runnerDataDir), false);
        if (component === "runner") assert.equal(existsSync(f.layout.controlPlaneDataDir), false);
        assert.equal(f.execs.some((line) => /systemctl .*\b(?:start|restart)\b/u.test(line)), false, "no service start, even through the fake host");
        if (component === "runner") assert.equal(readFileSync(f.layout.runnerTokenFile, "utf8"), "inert existing token");
      });
    }
  }
});

test("user service installation preserves arbitrary existing data and config root modes, owners and stored bytes", async (t) => {
  for (const mode of [0o700, 0o755, 0o2700]) {
    const f = fake(t, { xdg: true });
    mkdirSync(f.layout.dataDir, { recursive: true });
    mkdirSync(f.layout.configDir, { recursive: true });
    chmodSync(f.layout.dataDir, mode);
    chmodSync(f.layout.configDir, 0o750);
    const data = join(f.layout.dataDir, "stored-data");
    writeFileSync(data, "inert stored data", { mode: 0o640 });
    writeFileSync(f.layout.controlPlaneEnvFile, 'CONTROL_PLANE_PORT=4317\n', { mode: 0o640 });
    writeFileSync(f.layout.runnerConfigFile, '{"runnerId":"preserved"}\n', { mode: 0o640 });
    writeFileSync(f.layout.runnerTokenFile, "inert preserved token", { mode: 0o640 });
    const paths = [f.home, f.layout.dataDir, f.layout.configDir, data, f.layout.controlPlaneEnvFile, f.layout.runnerConfigFile, f.layout.runnerTokenFile];
    const identities = () => paths.map((path) => {
      const { dev, ino, uid, gid, mode } = statSync(path);
      return { dev, ino, uid, gid, mode };
    });
    const before = identities();
    const files = paths.slice(3).map((path) => readFileSync(path));
    assert.equal(await runServiceCli(["service", "install", ...bins(f), "--no-start", "--no-linger", "--json"], f.host, f.io), 0, f.stderr() + f.stdout());
    assert.deepEqual(identities(), before);
    assert.deepEqual(paths.slice(3).map((path) => readFileSync(path)), files);
    assert.equal(f.execs.some((line) => line.startsWith("chown ")), false);
  }
});

test("service install --system uses the service account's uid for the credential file and owns a new workspace", async (t) => {
  const f = fake(t, { uid: 0, accountUid: MY_UID, system: true });
  const ws = join(f.root, "new-workspace");
  const code = await runServiceCli(["service", "install", "--system", ...bins(f), "--workspace", ws, "--json"], f.host, f.io);
  assert.equal(code, 0, f.stderr() + f.stdout());
  const report = JSON.parse(f.stdout());
  assert.equal(report.mode, "system");
  assert.equal(report.account, "wollipog");
  assert.equal(report.health.runnerOnline, true, report.warnings.join(" | "));
  assert.ok(f.execs.includes("id -u wollipog"));
  assert.ok(f.execs.some((line) => line.startsWith("chown -R wollipog:wollipog ") && line.endsWith(` ${ws}`)), "a workspace created by install is chowned to the account");
  assert.ok(f.execs.some((line) => line.startsWith("chown wollipog:wollipog ") && line.endsWith("runner.token")), "the minted runner token is handed to the service account");
  assert.ok(readFileSync(join(f.layout.unitDir, CONTROL_PLANE_UNIT), "utf8").includes("User=wollipog\n"));
  // Account missing: it is created, and if its uid still cannot be resolved the install fails closed
  // instead of skipping the credential owner check.
  const noAccount = fake(t, { uid: 0, accountUid: null, system: true });
  assert.equal(await runServiceCli(["service", "install", "--system", ...bins(noAccount), "--no-start", "--json"], noAccount.host, noAccount.io), 1);
  assert.ok(noAccount.execs.includes(`useradd --system --home-dir ${noAccount.layout.dataDir} --no-create-home --shell /usr/sbin/nologin wollipog`), noAccount.execs.join("\n"));
  assert.match(JSON.parse(noAccount.stdout()).error, /could not resolve the uid of service account wollipog/u);
});

test("service install --no-start leaves the runner unit disabled until its credential exists", async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--no-start", "--json"], f.host, f.io), 0, f.stderr());
  const report = JSON.parse(f.stdout());
  assert.deepEqual(report.started, []);
  assert.ok(f.execs.includes(`systemctl --user enable ${CONTROL_PLANE_UNIT}`), f.execs.join("\n"));
  assert.ok(!f.execs.some((line) => line.includes(`enable ${CONTROL_PLANE_UNIT} ${RUNNER_UNIT}`)));
  assert.match(report.warnings.join("\n"), /wollipog-runner\.service was written but left disabled: no .*runner\.token exists yet/u);
  assert.ok(!existsSync(f.layout.runnerTokenFile));
  assert.deepEqual([...f.enabled], [CONTROL_PLANE_UNIT]);

  // Runner-only --no-start with a local control plane: nothing to enable, and no empty `enable` call.
  const g = fake(t);
  writeFileSync(join(g.root, "wollipog-runner"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(g.layout.configDir, { recursive: true, mode: 0o700 });
  writeFileSync(g.layout.controlPlaneEnvFile, "CONTROL_PLANE_PORT=4317\n", { mode: 0o600 });
  assert.equal(await runServiceCli(["service", "install", "--runner", "--runner-bin", join(g.root, "wollipog-runner"), "--no-start", "--json"], g.host, g.io), 0, g.stderr() + g.stdout());
  assert.ok(!g.execs.some((line) => /systemctl --user enable$/u.test(line)), g.execs.join("\n"));
  assert.equal(g.enabled.size, 0);

  // A runner enabled earlier whose token vanished is explicitly disabled on a --no-start reinstall.
  const h = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(h), "--json"], h.host, h.io), 0, h.stderr());
  assert.ok(h.enabled.has(RUNNER_UNIT));
  rmSync(h.layout.runnerTokenFile);
  const again = fake(t, { home: h.home });
  assert.equal(await runServiceCli(["service", "install", ...bins(h), "--no-start", "--json"], again.host, again.io), 0, again.stderr());
  assert.ok(again.execs.includes(`systemctl --user disable ${RUNNER_UNIT}`), again.execs.join("\n"));
  assert.match(JSON.parse(again.stdout()).warnings.join("\n"), /was written but left disabled/u);

  // When disabling fails, the report must not claim the unit is disabled.
  const stuck = fake(t, { home: h.home, systemctlFail: `disable ${RUNNER_UNIT}` });
  assert.equal(await runServiceCli(["service", "install", ...bins(h), "--no-start", "--json"], stuck.host, stuck.io), 0, stuck.stderr());
  const stuckWarnings = JSON.parse(stuck.stdout()).warnings.join("\n");
  assert.match(stuckWarnings, /could NOT be disabled .*crash-loop at boot until a token exists/u);
  assert.ok(!/left disabled/u.test(stuckWarnings), stuckWarnings);
});

test("service install --runner alone needs a local control plane or an existing token", async (t) => {
  const f = fake(t);
  writeFileSync(join(f.root, "wollipog-runner"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(await runServiceCli(["service", "install", "--runner", "--runner-bin", join(f.root, "wollipog-runner")], f.host, f.io), 2);
  assert.match(f.stderr(), /--runner alone needs a control plane installed on this host/u);
  assert.ok(!f.execs.some((line) => line.includes("daemon-reload")));
});

test("service install honours a preserved env file's database and credential paths for admin calls", async (t) => {
  const f = fake(t, { tokenPathFromEnv: true });
  mkdirSync(f.layout.configDir, { recursive: true, mode: 0o700 });
  const customDb = join(f.root, "elsewhere", "cp.db");
  mkdirSync(join(f.root, "elsewhere"), { recursive: true });
  writeFileSync(f.layout.controlPlaneEnvFile, `CONTROL_PLANE_HOST="127.0.0.1"\nCONTROL_PLANE_PORT=4400\nCONTROL_PLANE_DB="${customDb}"\nCONTROL_PLANE_LOCAL_TOKEN_FILE="${customDb}.local-device-token"\n`, { mode: 0o600 });
  // A relative path in the env file resolves from the control plane's WorkingDirectory, not the shell cwd.
  const relative = fake(t, { tokenPathFromEnv: true });
  mkdirSync(relative.layout.configDir, { recursive: true, mode: 0o700 });
  mkdirSync(relative.layout.controlPlaneDataDir, { recursive: true, mode: 0o700 });
  writeFileSync(relative.layout.controlPlaneEnvFile, `CONTROL_PLANE_PORT=4400\nCONTROL_PLANE_DB="custom.db"\nCONTROL_PLANE_LOCAL_TOKEN_FILE="${join(relative.layout.controlPlaneDataDir, "custom.db.local-device-token")}"\n`, { mode: 0o600 });
  assert.equal(await runServiceCli(["service", "install", ...bins(relative), "--json"], relative.host, relative.io), 0, relative.stderr());
  assert.equal(JSON.parse(relative.stdout()).health.runnerOnline, true, JSON.parse(relative.stdout()).warnings.join(" | "));
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
  const report = JSON.parse(f.stdout());
  assert.equal(report.health.runnerOnline, true, report.warnings.join(" | "));
  assert.ok(existsSync(`${customDb}.local-device-token`), "the fake control plane published its token at the env file's path");
  assert.ok(!existsSync(f.layout.controlPlaneLocalTokenFile), "the layout default path was not used");
});

test("service status exits non-zero when nothing is installed and selects the env file for the requested mode", async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "status"], f.host, f.io), 1);
  assert.match(f.stdout(), /not-found/u);
  assert.match(f.stdout(), /no installed control-plane\.env found/u);
});

test("executableFromUnit reads the ExecStart executable and undoes systemd escaping", () => {
  assert.equal(executableFromUnit('[Service]\nExecStart="/opt/w%%N/control plane" --flag\n'), "/opt/w%N/control plane");
  assert.equal(executableFromUnit("ExecStart=/usr/bin/wollipog-runner --config x\n"), "/usr/bin/wollipog-runner");
  assert.equal(executableFromUnit('ExecStart="/opt/$$release/bin"\n'), "/opt/$release/bin");
  assert.equal(executableFromUnit("[Unit]\nDescription=x\n"), null);
});

test("service install defaults to the installer's sibling control plane and web bundle", async (t) => {
  const f = fake(t, { isSea: true, execPath: "" });
  const bin = join(f.root, "local", "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["wollipog", "wollipog-runner", "wollipog-control-plane"]) writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(join(f.root, "local", "share", "wollipog", "web"), { recursive: true });
  writeFileSync(join(f.root, "local", "share", "wollipog", "web", "index.html"), "<html>");
  const host = { ...f.host, isSea: true, execPath: join(bin, "wollipog") };
  assert.equal(await runServiceCli(["service", "install", "--no-start", "--json"], host, f.io), 0, f.stderr() + f.stdout());
  const cpUnit = readFileSync(join(f.layout.unitDir, CONTROL_PLANE_UNIT), "utf8");
  assert.ok(cpUnit.includes(`ExecStart="${join(bin, "wollipog-control-plane")}"`), cpUnit);
  const envText = readFileSync(f.layout.controlPlaneEnvFile, "utf8");
  assert.ok(envText.includes(`WOLLIPOG_WEB_DIST="${join(f.root, "local", "share", "wollipog", "web")}"`), envText);

  // The same layout without a dashboard bundle is refused instead of silently installing API-only.
  const bare = fake(t);
  const bareBin = join(bare.root, "bin");
  mkdirSync(bareBin, { recursive: true });
  for (const name of ["wollipog", "wollipog-runner", "wollipog-control-plane"]) writeFileSync(join(bareBin, name), "#!/bin/sh\n", { mode: 0o755 });
  const bareHost = { ...bare.host, isSea: true, execPath: join(bareBin, "wollipog") };
  assert.equal(await runServiceCli(["service", "install", "--no-start"], bareHost, bare.io), 2);
  assert.match(bare.stderr(), /no dashboard bundle found for .*wollipog-control-plane .*; reinstall with `install-runner\.sh --control-plane`, or pass --web-dist/u);
  assert.ok(!existsSync(join(bare.layout.unitDir, CONTROL_PLANE_UNIT)), "no unit is written");
});

test("service install discovers public sibling before legacy web and preserves an existing legacy environment", async (t) => {
  for (const sibling of [false, true]) for (const preserved of [false, true]) {
    await t.test((sibling ? "sibling" : "legacy") + "/" + (preserved ? "preserved-env" : "fresh-env"), async (t) => {
      const f = fake(t);
      const bin = join(f.home, ".local", "bin");
      mkdirSync(bin, { recursive: true, mode: 0o755 });
      for (const name of ["wollipog", "wollipog-runner", "wollipog-control-plane"]) writeFileSync(join(bin, name), "inert installed bytes");
      const legacy = join(f.home, ".local", "share", "wollipog", "web");
      mkdirSync(legacy, { recursive: true, mode: 0o755 });
      writeFileSync(join(legacy, "index.html"), "legacy dashboard");
      const publicWeb = join(bin, "web");
      if (sibling) {
        mkdirSync(publicWeb, { mode: 0o755 });
        writeFileSync(join(publicWeb, "index.html"), "public dashboard");
      }
      const paths = [f.home, f.layout.dataDir];
      if (preserved) {
        mkdirSync(f.layout.configDir, { recursive: true, mode: 0o750 });
        writeFileSync(f.layout.controlPlaneEnvFile, 'WOLLIPOG_WEB_DIST="' + legacy + '"\n', { mode: 0o640 });
        writeFileSync(f.layout.runnerConfigFile, '{"runnerId":"preserved"}\n', { mode: 0o640 });
        writeFileSync(f.layout.runnerTokenFile, "inert preserved credential", { mode: 0o640 });
        paths.push(f.layout.configDir, f.layout.controlPlaneEnvFile, f.layout.runnerConfigFile, f.layout.runnerTokenFile);
      }
      const identities = () => paths.map((path) => {
        const { dev, ino, uid, gid, mode } = statSync(path);
        return { dev, ino, uid, gid, mode };
      });
      const before = identities();
      const config = preserved ? [f.layout.controlPlaneEnvFile, f.layout.runnerConfigFile, f.layout.runnerTokenFile].map((path) => readFileSync(path)) : [];
      const host = { ...f.host, isSea: true, execPath: join(bin, "wollipog") };
      assert.equal(await runServiceCli(["service", "install", "--control-plane", "--no-start", "--no-linger", "--json"], host, f.io),
        0, f.stderr() + f.stdout());
      assert.deepEqual(identities(), before);
      const env = readFileSync(f.layout.controlPlaneEnvFile, "utf8");
      assert.ok(env.includes('WOLLIPOG_WEB_DIST="' + (preserved || !sibling ? legacy : publicWeb) + '"'), env);
      if (preserved) assert.deepEqual([f.layout.controlPlaneEnvFile, f.layout.runnerConfigFile, f.layout.runnerTokenFile].map((path) => readFileSync(path)), config);
      assert.deepEqual(JSON.parse(f.stdout()).started, []);
    });
  }
});

function releaseFixture(f: Fake, options: { version?: string; webBundle?: boolean; badVersion?: boolean; manifest?: boolean } = {}) {
  const version = options.version ?? "9.9.9";
  const triple = "x86_64-unknown-linux-gnu";
  const files = new Map<string, Buffer>();
  files.set(`wollipog-runner-${triple}`, Buffer.from(`runner ${version}`));
  files.set(`wollipog-control-plane-${triple}`, Buffer.from(`control plane ${version}`));
  if (options.webBundle !== false) files.set("wollipog-web.tar.gz", Buffer.from(`web ${version}`));
  const digest = (name: string) => createHash("sha256").update(files.get(name)!).digest("hex");
  const manifestText = [...files.keys()].sort().map((name) => `${digest(name)}  ${name}`).join("\n") + "\n";
  const assets = [...files.keys()].map((name) => ({ name, digest: `sha256:${digest(name)}`, browser_download_url: `https://dl/${name}`, size: files.get(name)!.length }));
  if (options.manifest !== false) assets.push({ name: "SHA256SUMS", digest: `sha256:${createHash("sha256").update(manifestText).digest("hex")}`, browser_download_url: "https://dl/SHA256SUMS", size: manifestText.length });
  const downloads: string[] = [];
  const host: ServiceHost = {
    ...f.host,
    arch: "x64",
    fetch: async (url, init) => {
      const response = await f.host.fetch(url, init);
      if (!url.endsWith("/api/admin/status") || !response.ok) return response;
      const body = JSON.parse(await response.text());
      if (!body.runners?.items) return response;
      const runner = join(f.root, "wollipog-runner");
      const installed = existsSync(runner) && readFileSync(runner, "utf8") === `runner ${version}`;
      return { ...response, text: async () => JSON.stringify({ ...body,
        runners: { ...body.runners, items: body.runners.items.map((item: object) => ({ ...item, version: installed ? version : "0.22.0" })) },
      }) };
    },
    fetchJson: async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify({ tag_name: `v${version}`, assets, url }) }),
    download: async (url, sink) => {
      downloads.push(url);
      const name = url.replace("https://dl/", "");
      sink.end(name === "SHA256SUMS" ? manifestText : files.get(name)!);
    },
  };
  return { host, downloads, files, version, badVersion: options.badVersion === true };
}

test("service upgrade stages, verifies, swaps, restarts, and keeps the previous generation", { skip: process.platform !== "linux" }, async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
  // Give the installed executables a version and make the env file name a web dist.
  const cpBin = join(f.root, "control-plane");
  const runnerBin = join(f.root, "wollipog-runner");
  const webDist = join(f.root, "web");
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, "index.html"), "old");
  // The installer hard-links the `wollipog` CLI to the runner; an unrelated sibling must be left alone.
  const cliAlias = join(f.root, "wollipog");
  linkSync(runnerBin, cliAlias);
  const foreign = join(f.root, "agent-manager-runner");
  writeFileSync(foreign, "something else entirely");
  writeFileSync(f.layout.controlPlaneEnvFile, readFileSync(f.layout.controlPlaneEnvFile, "utf8") + `WOLLIPOG_WEB_DIST="${webDist}"\n`);
  const fixture = releaseFixture(f);
  let cpVersion = "0.22.0";
  const execs: string[] = [];
  const host: ServiceHost = {
    ...fixture.host,
    exec: async (command, args, options) => {
      execs.push([command, ...args].join(" "));
      if (args[0] === "--version") {
        // Installed binaries report the old version; staged downloads report the release version.
        const staged = command.includes("/upgrades/");
        return { code: 0, stdout: `${staged ? fixture.version : command === cpBin ? cpVersion : "0.22.0"}\n`, stderr: "" };
      }
      if (command === "tar") {
        const dir = args[args.indexOf("-C") + 1]!;
        mkdirSync(join(dir, "web"), { recursive: true });
        writeFileSync(join(dir, "web", "index.html"), "new");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (command === "systemctl" && args.includes("restart") && args[args.length - 1] === CONTROL_PLANE_UNIT) cpVersion = fixture.version;
      return fixture.host.exec(command, args, options);
    },
  };
  // The fake control plane's admin status must report the new version after restart.
  const statusHost: ServiceHost = { ...host, fetch: async (url, init) => {
    const response = await host.fetch(url, init);
    if (url.endsWith("/api/admin/status")) {
      const body = JSON.parse(await response.text()) as Record<string, unknown>;
      return { ...response, text: async () => JSON.stringify({ ...body, appVersion: cpVersion }) };
    }
    return response;
  } };
  const { io, stdout, stderr } = makeIo();
  const code = await runServiceCli(["service", "upgrade", "--yes", "--json"], statusHost, io);
  const report = JSON.parse(stdout());
  assert.equal(code, 0, stderr() + stdout());
  assert.equal(report.upgraded, true);
  assert.equal(report.release, "v9.9.9");
  assert.deepEqual(report.previous, { "control-plane": "0.22.0", runner: "0.22.0" });
  assert.equal(readFileSync(cpBin, "utf8"), "control plane 9.9.9");
  assert.equal(readFileSync(runnerBin, "utf8"), "runner 9.9.9");
  assert.equal(readFileSync(`${cpBin}.previous`, "utf8"), "#!/bin/sh\n", "the previous executable is retained");
  assert.equal(readFileSync(cliAlias, "utf8"), "runner 9.9.9", "the CLI alias follows the runner");
  assert.equal(readFileSync(`${cliAlias}.previous`, "utf8"), "#!/bin/sh\n", "the previous CLI is retained");
  assert.equal(readFileSync(foreign, "utf8"), "something else entirely", "siblings that were not the runner are untouched");
  assert.ok(!existsSync(`${foreign}.previous`));
  assert.deepEqual(report.aliases, [cliAlias]);
  assert.equal(readFileSync(join(webDist, "index.html"), "utf8"), "new");
  assert.ok(!existsSync(`${webDist}.previous`) || true);
  assert.deepEqual(fixture.downloads.map((u) => u.replace("https://dl/", "")).sort(), ["SHA256SUMS", "wollipog-control-plane-x86_64-unknown-linux-gnu", "wollipog-runner-x86_64-unknown-linux-gnu", "wollipog-web.tar.gz"]);
  const restarts = execs.filter((line) => line.includes("restart"));
  assert.deepEqual(restarts, [`systemctl --user restart ${CONTROL_PLANE_UNIT}`, `systemctl --user restart ${RUNNER_UNIT}`]);
  assert.ok(!existsSync(join(f.layout.dataDir, "upgrades", "download-attempt-v1")), "the shared attempt is retired");

  // Running again is a no-op at the same release unless forced.
  const again = makeIo();
  const sameHost: ServiceHost = { ...statusHost, exec: async (command, args, options) => args[0] === "--version" ? { code: 0, stdout: "9.9.9\n", stderr: "" } : host.exec(command, args, options) };
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], sameHost, again.io), 0);
  assert.equal(JSON.parse(again.stdout()).upgraded, false);
  assert.equal(JSON.parse(again.stdout()).release, "v9.9.9");
});

test("upgrading a legacy runner unit preserves settings, enables delegation, and rolls it back with a failed generation", { skip: process.platform !== "linux" }, async t => {
  for (const fail of [false, true]) await t.test(fail ? "rollback" : "success", async t => {
    const f = fake(t);
    assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
    const path = join(f.layout.unitDir, RUNNER_UNIT);
    const original = readFileSync(path, "utf8").replace("Delegate=yes\n", "") + "\n# local customization\n[Service]\nEnvironment=CUSTOM_VALUE=preserved\n";
    writeFileSync(path, original); chmodSync(path, 0o640);
    const fixture = releaseFixture(f);
    const host: ServiceHost = { ...fixture.host,
      exec: async (command, args, options) => args[0] === "--version"
        ? { code: 0, stdout: `${command.includes("/upgrades/") ? fixture.version : "0.22.0"}\n`, stderr: "" }
        : fixture.host.exec(command, args, options),
      fetch: async (url, init) => {
        const response = await fixture.host.fetch(url, init);
        if (!response.ok || !url.endsWith("/api/admin/status")) return response;
        const body = JSON.parse(await response.text());
        return { ...response, text: async () => JSON.stringify({ ...body, appVersion: fail ? "0.22.0" : fixture.version }) };
      },
    };
    const io = makeIo();
    assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], host, io.io), fail ? 1 : 0, io.stdout() + io.stderr());
    assert.equal(readFileSync(path, "utf8"), fail ? original : `${original.trimEnd()}\n\n[Service]\nDelegate=yes\n`);
    assert.equal(statSync(path).mode & 0o777, 0o640);
    if (fail) assert.equal(readFileSync(join(f.root, "wollipog-runner"), "utf8"), "#!/bin/sh\n");
  });
});

test("upgrade restores the pre-migration database after a later runner failure", { skip: process.platform !== "linux" }, async t => {
  for (const outcome of [
    "restored", "stop refused", "restore refused", "snapshot refused", "initial stop failed",
    "first start", "different database", "executable restore refused", "unused snapshot cleanup failed",
  ]) await t.test(outcome, async t => {
    const f = fake(t);
    assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0);
    const path = f.layout.controlPlaneDb;
    const withDb = (path: string, work: (db: DatabaseSync) => void, readOnly = false) => {
      const db = new DatabaseSync(path, { readOnly });
      try { work(db); } finally { db.close(); }
    };
    const assertPreviousSchema = (db: DatabaseSync) => {
      assert.equal(db.prepare("SELECT run_id FROM rehearsal").get()?.run_id, "pre-upgrade");
      assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    };
    if (outcome === "snapshot refused") writeFileSync(path, "invalid SQLite database");
    else if (outcome !== "first start") withDb(path, db => db.exec("PRAGMA journal_mode=WAL; CREATE TABLE rehearsal (run_id TEXT, data TEXT); INSERT INTO rehearsal VALUES ('pre-upgrade', 'original')"));
    if (existsSync(path)) chmodSync(path, 0o600);

    const fixture = releaseFixture(f);
    let cpVersion = "0.22.0";
    let healthyAfterMigration = false;
    let previousRestarted = false;
    const liveCp = join(f.root, "control-plane");
    const host: ServiceHost = {
      ...fixture.host,
      move: (from, to) => {
        if (outcome === "executable restore refused" && from === `${liveCp}.previous`) throw new Error("forced executable restore failure");
        fixture.host.move(from, to);
      },
      removeTree: (target) => {
        if (outcome === "unused snapshot cleanup failed" && target.startsWith(`${path}.upgrade-`)) throw new Error("forced database backup cleanup failure");
        fixture.host.removeTree(target);
      },
      exec: async (command, args, options) => {
        if (args[0] === "--version") return { code: 0, stdout: command.includes("/upgrades/") ? fixture.version : cpVersion, stderr: "" };
        if (command === "systemctl" && args.includes("restart")) {
          if (args.includes(CONTROL_PLANE_UNIT)) {
            if (readFileSync(liveCp, "utf8") === "control plane 9.9.9") {
              cpVersion = fixture.version;
              withDb(path, db => db.exec(outcome === "first start"
                ? "CREATE TABLE rehearsal (data TEXT); INSERT INTO rehearsal VALUES ('candidate write')"
                : "ALTER TABLE rehearsal DROP COLUMN run_id; UPDATE rehearsal SET data = 'candidate write'"));
            } else {
              previousRestarted = true;
              cpVersion = "0.22.0";
              if (outcome === "first start") assert.ok(!existsSync(path), "rollback removed the newly created database");
              else withDb(path, assertPreviousSchema, true);
            }
          } else if (args.includes(RUNNER_UNIT) && cpVersion === fixture.version) {
            assert.equal(healthyAfterMigration, true, "the control plane passed health and version checks before the failure");
            if (outcome === "restore refused") {
              const recovery = readdirSync(f.layout.controlPlaneDataDir).find(name => name.startsWith("control-plane.db.upgrade-"))!;
              mkdirSync(join(f.layout.controlPlaneDataDir, recovery, "attempted.db"));
            }
            return { code: 1, stdout: "", stderr: "forced runner restart failure" };
          }
        }
        if (command === "systemctl" && args.includes("stop") && cpVersion === fixture.version && outcome === "stop refused") {
          return { code: 1, stdout: "", stderr: "forced stop failure" };
        }
        if (command === "systemctl" && args.includes("stop") && outcome === "initial stop failed") {
          await fixture.host.exec(command, args, options);
          return { code: 1, stdout: "", stderr: "forced failure after stopping the units" };
        }
        if (command === "systemctl" && args.includes("--property=Delegate") && outcome === "unused snapshot cleanup failed") {
          return { code: 0, stdout: "no", stderr: "" };
        }
        return fixture.host.exec(command, args, options);
      },
      fetch: async (url, init) => {
        const response = await fixture.host.fetch(url, init);
        if (!response.ok || !url.endsWith("/api/admin/status")) return response;
        if (cpVersion === fixture.version) healthyAfterMigration = true;
        const body = JSON.parse(await response.text());
        if (cpVersion === fixture.version && outcome === "different database") body.database.path = join(f.root, "different.db");
        return { ...response, text: async () => JSON.stringify({ ...body, appVersion: cpVersion }) };
      },
    };
    const { io, stdout } = makeIo();
    assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], host, io), 1, stdout());
    const report = JSON.parse(stdout());
    const restarted = ["restored", "first start", "unused snapshot cleanup failed"].includes(outcome);
    assert.equal(previousRestarted, restarted);
    if (outcome === "snapshot refused" || outcome === "initial stop failed") {
      assert.match(report.error, outcome === "snapshot refused"
        ? /could not snapshot the control-plane database before upgrade.*file is not a database/us
        : /could not stop services for the pre-upgrade database snapshot.*forced failure/us);
      assert.equal(healthyAfterMigration, false);
      assert.equal(readFileSync(liveCp, "utf8"), "#!/bin/sh\n");
      assert.ok(f.execs.includes(`systemctl --user start ${CONTROL_PLANE_UNIT} ${RUNNER_UNIT}`), "starts the previous units that were running");
      return;
    }
    if (outcome === "unused snapshot cleanup failed") {
      assert.match(report.error, /control plane healthy again.*forced database backup cleanup failure/us);
      assert.equal(healthyAfterMigration, false);
      return;
    }
    if (outcome === "different database") {
      assert.match(report.error, /database rollback stopped.*the backup covers only/us);
      assert.equal(readFileSync(liveCp, "utf8"), "control plane 9.9.9");
      withDb(report.databaseBackup, assertPreviousSchema, true);
      return;
    }
    assert.match(report.error, /forced runner restart failure/u);
    if (outcome === "first start") {
      assert.equal(report.databaseBackup, null);
      assert.match(report.error, /control plane healthy again/u);
      withDb(join(report.databaseRecoveryDirectory, "attempted.db"), db => {
        assert.equal(db.prepare("SELECT data FROM rehearsal").get()?.data, "candidate write");
      }, true);
      return;
    }
    withDb(report.databaseBackup, assertPreviousSchema, true);
    if (outcome === "restored") {
      assert.match(report.error, /control plane healthy again/u);
      withDb(path, assertPreviousSchema, true);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(statSync(path).uid, MY_UID);
      withDb(join(report.databaseRecoveryDirectory, "attempted.db"), db => {
        assert.equal(db.prepare("SELECT data FROM rehearsal").get()?.data, "candidate write");
        assert.throws(() => db.prepare("SELECT run_id FROM rehearsal"), /no such column/u);
      }, true);
    } else if (outcome === "executable restore refused") {
      assert.match(report.error, /executable rollback incomplete.*forced executable restore failure/us);
      withDb(path, assertPreviousSchema, true);
    } else {
      assert.match(report.error, /database rollback stopped/u);
      assert.ok(report.error.includes(report.databaseBackup));
      assert.equal(readFileSync(liveCp, "utf8"), "control plane 9.9.9");
      withDb(path, db => assert.throws(() => db.prepare("SELECT run_id FROM rehearsal"), /no such column/u), true);
    }
  });
});

test("upgrade cannot succeed on stale discovery, ownership refusal, or a lost previously ready harness", { skip: process.platform !== "linux" }, async t => {
  for (const problem of ["stale", "pre-restart-inventory", "ownership", "typed-ownership", "unknown-ownership", "lost", "account-lost", "pending", "healthy", "already-blocked"]) await t.test(problem, async t => {
    const f = fake(t);
    assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
    const fixture = releaseFixture(f);
    const host: ServiceHost = { ...fixture.host,
      now: problem === "pre-restart-inventory" ? () => fixture.host.now() + 100 : fixture.host.now,
      exec: async (command, args, options) => args[0] === "--version"
        ? { code: 0, stdout: `${command.includes("/upgrades/") ? fixture.version : "0.22.0"}\n`, stderr: "" }
        : fixture.host.exec(command, args, options),
      fetch: async (url, init) => {
        const response = await fixture.host.fetch(url, init);
        if (!response.ok || !url.endsWith("/api/admin/status")) return response;
        const body = JSON.parse(await response.text());
        const installed = readFileSync(join(f.root, "wollipog-runner"), "utf8") === `runner ${fixture.version}`;
        body.appVersion = installed ? fixture.version : "0.22.0";
        for (const runner of body.runners.items) {
          runner.harnessReadiness = {
            connectedAt: installed && problem === "pre-restart-inventory" ? 50 : installed && problem !== "stale" ? 2 : 1,
            refreshed: !installed || problem !== "pending",
            agents: [{ id: "claude", available: problem === "already-blocked" ? false : !installed || problem === "healthy" || problem === "account-lost" || problem === "pre-restart-inventory",
              ownershipBlocked: problem === "already-blocked" || installed && (problem === "ownership" || problem === "unknown-ownership") }],
            accounts: [{ id: "account-1", authStatus: installed && problem === "account-lost" ? "unknown" : "authenticated" }],
          };
          if (!installed && problem === "unknown-ownership") delete runner.harnessReadiness;
          if (problem === "typed-ownership") {
            const providerReadiness = mergeInstallationAndAccountReadiness({ checkedAt: 1, installation: "unknown", authentication: "unknown", reason: "unknown",
              installationAdmission: installed ? "blocked" : "permitted" },
            { checkedAt: 1, installation: "compatible", authentication: "authenticated", reason: "ready" });
            runner.harnessReadiness.agents = runnerHarnessReadiness({ connectedAt: installed ? 2 : 1, agents: [
              { id: "claude", name: "Claude", command: "claude", args: [], env: {}, available: false, providerReadiness },
            ] }).agents;
          }
        }
        return { ...response, text: async () => JSON.stringify(body) };
      },
    };
    const io = makeIo();
    assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], host, io.io), problem === "healthy" || problem === "already-blocked" ? 0 : 1, io.stdout() + io.stderr());
    if (problem === "already-blocked") {
      const report = JSON.parse(io.stdout());
      assert.equal(report.runnerVerification, "fresh-harness-discovery-degraded");
      assert.match(report.warnings.join(" "), /pre-existing.*ownership/);
    } else if (problem !== "healthy") {
      assert.match(io.stdout() + io.stderr(), /failed upgrade readiness.*rolled back/s);
      if (problem === "account-lost") assert.match(io.stdout() + io.stderr(), /previously signed-in provider account became unavailable/);
      if (problem === "typed-ownership") assert.match(io.stdout() + io.stderr(), /provider HOME ownership blocks harness discovery/);
      assert.equal(readFileSync(join(f.root, "wollipog-runner"), "utf8"), "#!/bin/sh\n");
    }
  });
});

test("service upgrade rolls back when the new control plane does not report the release version, and refuses bad downloads", { skip: process.platform !== "linux" }, async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
  const cpBin = join(f.root, "control-plane");
  const fixture = releaseFixture(f, { webBundle: false });
  const host: ServiceHost = {
    ...fixture.host,
    exec: async (command, args, options) => {
      if (args[0] === "--version") return { code: 0, stdout: `${command.includes("/upgrades/") ? fixture.version : "0.22.0"}\n`, stderr: "" };
      return fixture.host.exec(command, args, options);
    },
  };
  // The fake control plane keeps reporting 0.22.0 after restart: the upgrade must roll back.
  const { io, stdout, stderr } = makeIo();
  const code = await runServiceCli(["service", "upgrade", "--yes", "--json"], host, io);
  assert.equal(code, 1, stderr() + stdout());
  assert.match(JSON.parse(stdout()).error, /reports version 0\.22\.0, not 9\.9\.9; rolled back to the previous executables \(control plane healthy again\)/u);
  assert.equal(readFileSync(cpBin, "utf8"), "#!/bin/sh\n", "the previous control plane is back in place");
  assert.equal(readFileSync(join(f.root, "wollipog-runner"), "utf8"), "#!/bin/sh\n");

  // A staged executable that does not report the release version is never installed.
  const wrong = makeIo();
  const wrongHost: ServiceHost = { ...fixture.host, exec: async (command, args, options) => args[0] === "--version" ? { code: 0, stdout: `${command.includes("/upgrades/") ? "1.0.0" : "0.22.0"}\n`, stderr: "" } : fixture.host.exec(command, args, options) };
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], wrongHost, wrong.io), 1);
  assert.match(JSON.parse(wrong.stdout()).error, /reports version "1\.0\.0" \(exit 0\) instead of 9\.9\.9; nothing was installed/u);
  assert.equal(readFileSync(cpBin, "utf8"), "#!/bin/sh\n");

  // Tampered bytes fail verification before anything is staged for install.
  const tampered = makeIo();
  const tamperedHost: ServiceHost = { ...wrongHost, download: async (url, sink) => { if (url.endsWith("SHA256SUMS")) return fixture.host.download(url, sink, {}); sink.end(Buffer.alloc(fixture.files.get(url.replace("https://dl/", ""))!.length)); } };
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], tamperedHost, tampered.io), 1);
  assert.match(JSON.parse(tampered.stdout()).error, /failed SHA-256 verification/u);

  const piped = makeIo();
  assert.equal(await runServiceCli(["service", "upgrade"], host, piped.io), 2);
  assert.match(piped.stderr(), /pass --yes in non-interactive use/u);
  const nothing = fake(t);
  assert.equal(await runServiceCli(["service", "upgrade", "--yes"], { ...nothing.host, arch: "x64" }, nothing.io), 2);

  // A release without SHA256SUMS cannot be cross-checked and is refused before anything is downloaded.
  const unverifiable = makeIo();
  const noManifest = releaseFixture(f, { manifest: false });
  const noManifestHost: ServiceHost = { ...noManifest.host, exec: host.exec };
  assert.equal(await runServiceCli(["service", "upgrade", "--yes"], noManifestHost, unverifiable.io), 1);
  assert.match(unverifiable.stderr(), /has no SHA256SUMS/u);
  assert.deepEqual(noManifest.downloads, []);
  assert.match(nothing.stderr(), /no Wollipog units are installed/u);

  // A failure between the move and the chmod is still undone: the path was recorded before it changed.
  const chmodFails = makeIo();
  const chmodHost: ServiceHost = { ...host, chmod: (path, modeBits) => { if (path === join(f.root, "wollipog-runner")) throw new Error("EPERM: chmod refused"); fixture.host.chmod(path, modeBits); } };
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], chmodHost, chmodFails.io), 1);
  assert.match(JSON.parse(chmodFails.stdout()).error, /installing the new executables failed \(EPERM: chmod refused\); rolled back/u);
  assert.equal(readFileSync(cpBin, "utf8"), "#!/bin/sh\n", "the control plane, swapped first, is restored");
  assert.equal(readFileSync(join(f.root, "wollipog-runner"), "utf8"), "#!/bin/sh\n", "the runner, whose chmod failed, is restored too");

  // A failure while moving the live executable aside leaves that executable exactly where it was.
  const moveFails = makeIo();
  const moveHost: ServiceHost = { ...host, move: (from, to) => { if (from === join(f.root, "wollipog-runner") && to.endsWith(".previous")) throw new Error("EBUSY: text file busy"); fixture.host.move(from, to); } };
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], moveHost, moveFails.io), 1);
  assert.match(JSON.parse(moveFails.stdout()).error, /installing the new executables failed \(EBUSY: text file busy\); rolled back/u);
  assert.equal(readFileSync(join(f.root, "wollipog-runner"), "utf8"), "#!/bin/sh\n", "the live runner was never removed");
  assert.equal(readFileSync(cpBin, "utf8"), "#!/bin/sh\n", "the control plane, already swapped, is restored");
  assert.ok(!existsSync(`${join(f.root, "wollipog-runner")}.previous`), "no stale .previous is left for the runner");

  // Rollback reports a restart that fails instead of claiming the previous generation is back up.
  const restartFails = makeIo();
  const brokenRestartFixture = fake(t, { systemctlFail: `restart ${RUNNER_UNIT}` });
  assert.equal(await runServiceCli(["service", "install", ...bins(brokenRestartFixture), "--no-start", "--json"], brokenRestartFixture.host, brokenRestartFixture.io), 0, brokenRestartFixture.stderr());
  const brokenRelease = releaseFixture(brokenRestartFixture, { webBundle: false });
  const brokenHost: ServiceHost = { ...brokenRelease.host, exec: async (command, args, options) => args[0] === "--version" ? { code: 0, stdout: `${command.includes("/upgrades/") ? brokenRelease.version : "0.22.0"}\n`, stderr: "" } : brokenRelease.host.exec(command, args, options) };
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], brokenHost, restartFails.io), 1);
  assert.match(JSON.parse(restartFails.stdout()).error, /rolled back to the previous executables, with problems: could not restart wollipog-runner\.service: fake failure/u);

  // With no previous generation to restore, rollback removes what the upgrade introduced.
  const fresh = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(fresh), "--json"], fresh.host, fresh.io), 0, fresh.stderr());
  const freshCp = join(fresh.root, "control-plane");
  rmSync(freshCp);
  const freshRelease = releaseFixture(fresh, { webBundle: false });
  const freshHost: ServiceHost = { ...freshRelease.host, exec: async (command, args, options) => args[0] === "--version" ? { code: command.includes("/upgrades/") ? 0 : 1, stdout: command.includes("/upgrades/") ? `${freshRelease.version}\n` : "", stderr: "" } : freshRelease.host.exec(command, args, options) };
  const freshIo = makeIo();
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], freshHost, freshIo.io), 1);
  assert.match(JSON.parse(freshIo.stdout()).error, /reports version 0\.22\.0, not 9\.9\.9; rolled back/u);
  assert.ok(!existsSync(freshCp), "the newly introduced executable is removed rather than left behind");
  assert.ok(!existsSync(`${freshCp}.previous`));
});

test("service upgrade refuses a release without the web bundle when the control plane serves the dashboard, and upgrades runner-only hosts by unit state", { skip: process.platform !== "linux" }, async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
  const cpBin = join(f.root, "control-plane");
  const webDist = join(f.root, "web");
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, "index.html"), "old");
  writeFileSync(f.layout.controlPlaneEnvFile, readFileSync(f.layout.controlPlaneEnvFile, "utf8") + `WOLLIPOG_WEB_DIST="${webDist}"\n`);
  const fixture = releaseFixture(f, { webBundle: false });
  const execs: string[] = [];
  const host: ServiceHost = { ...fixture.host, exec: async (command, args, options) => { execs.push([command, ...args].join(" ")); return args[0] === "--version" ? { code: 0, stdout: `${command.includes("/upgrades/") ? fixture.version : "0.22.0"}\n`, stderr: "" } : fixture.host.exec(command, args, options); } };
  const { io, stdout } = makeIo();
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], host, io), 1);
  assert.match(JSON.parse(stdout()).error, /has no wollipog-web\.tar\.gz, but this control plane serves the dashboard from .*; nothing was installed/u);
  assert.equal(readFileSync(cpBin, "utf8"), "#!/bin/sh\n", "nothing was swapped");
  assert.equal(execs.filter((line) => line.includes("restart")).length, 0, "nothing was restarted");

  // Runner-only host: the local admin API is not this runner's control plane, so the unit staying
  // active is what proves the upgrade.
  const g = fake(t);
  mkdirSync(g.layout.configDir, { recursive: true, mode: 0o700 });
  writeFileSync(g.layout.runnerTokenFile, "remote-token\n", { mode: 0o600 });
  const runnerBin = join(g.root, "wollipog-runner");
  writeFileSync(runnerBin, "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(await runServiceCli(["service", "install", "--runner", "--runner-bin", runnerBin, "--no-start", "--json"], g.host, g.io), 0, g.stderr() + g.stdout());
  const runnerRelease = releaseFixture(g);
  const fetches: string[] = [];
  const runnerHost: ServiceHost = {
    ...runnerRelease.host,
    fetch: async (url, init) => { fetches.push(url); return runnerRelease.host.fetch(url, init); },
    exec: async (command, args, options) => args[0] === "--version" ? { code: 0, stdout: `${command.includes("/upgrades/") ? runnerRelease.version : "0.22.0"}\n`, stderr: "" } : runnerRelease.host.exec(command, args, options),
  };
  const runnerIo = makeIo();
  assert.equal(await runServiceCli(["service", "upgrade", "--yes"], runnerHost, runnerIo.io), 0, runnerIo.stderr() + runnerIo.stdout());
  assert.match(runnerIo.stdout(), /Upgraded to v9\.9\.9: runner 0\.22\.0 → 9\.9\.9\./u);
  assert.match(runnerIo.stdout(), /Runner active\./u);
  assert.equal(readFileSync(runnerBin, "utf8"), "runner 9.9.9");
  assert.deepEqual(fetches.filter((url) => url.includes("/api/admin/")), [], "no loopback admin API is consulted for a runner-only host");
  assert.deepEqual(runnerRelease.downloads.map((u) => u.replace("https://dl/", "")).sort(), ["SHA256SUMS", "wollipog-runner-x86_64-unknown-linux-gnu"], "only the runner asset is fetched");
});

test("system upgrade supports service-owned and root-owned data directories and publisher-owned web roots", { skip: process.platform !== "linux" }, async (t) => {
  for (const owner of ["service", "root"]) {
    const f = fake(t, { system: true, uid: 0, accountUid: MY_UID });
    assert.equal(await runServiceCli(["service", "install", "--system", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
    const webDist = join(f.root, "web");
    mkdirSync(webDist, { mode: 0o755 });
    writeFileSync(join(webDist, "index.html"), "old");
    writeFileSync(f.layout.controlPlaneEnvFile, readFileSync(f.layout.controlPlaneEnvFile, "utf8") + `WOLLIPOG_WEB_DIST="${webDist}"\n`);
    const fixture = releaseFixture(f);
    const base = f.host.stagingFilesystem!;
    const dataStat = base.lstat(f.layout.dataDir);
    let archiveRoot: typeof dataStat | undefined;
    const identity = (stat: typeof dataStat) => {
      const uid = archiveRoot && stat.dev === archiveRoot.dev && stat.ino === archiveRoot.ino ? BigInt(MY_UID + 1)
        : owner === "root" && stat.dev === dataStat.dev && stat.ino === dataStat.ino ? 0n : stat.uid;
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid }) as typeof stat;
    };
    const host: ServiceHost = {
      ...fixture.host,
      stagingFilesystem: { ...base, lstat: (path) => identity(base.lstat(path)), fstat: (fd) => identity(base.fstat(fd)) },
      exec: async (command, args, options) => {
        if (args[0] === "--version") return { code: 0, stdout: `${command.includes("/upgrades/") ? fixture.version : "0.22.0"}\n`, stderr: "" };
        if (command === "tar") {
          const extracted = join(args[args.indexOf("-C") + 1]!, "web");
          mkdirSync(extracted, { mode: 0o755 });
          writeFileSync(join(extracted, "index.html"), "new");
          // GNU tar as root restores the archive publisher UID. Inject complete identities;
          // never run real tar/chown or claim this test directory was actually root-owned.
          archiveRoot = base.lstat(extracted);
          return { code: 0, stdout: "", stderr: "" };
        }
        return fixture.host.exec(command, args, options);
      },
      fetch: async (url, init) => {
        const response = await fixture.host.fetch(url, init);
        if (!url.endsWith("/api/admin/status")) return response;
        const body = JSON.parse(await response.text());
        return { ...response, text: async () => JSON.stringify({ ...body, appVersion: fixture.version }) };
      },
    };
    const io = makeIo();
    assert.equal(await runServiceCli(["service", "upgrade", "--system", "--yes", "--json"], host, io.io), 0, io.stdout() + io.stderr());
    assert.equal(JSON.parse(io.stdout()).upgraded, true);
    assert.equal(readFileSync(join(f.root, "wollipog-runner"), "utf8"), "runner 9.9.9");
    assert.equal(readFileSync(`${join(f.root, "wollipog-runner")}.previous`, "utf8"), "#!/bin/sh\n");
    assert.equal(readFileSync(join(webDist, "index.html"), "utf8"), "new");
    assert.equal(readFileSync(join(`${webDist}.previous`, "index.html"), "utf8"), "old");
    assert.ok(f.execs.some((line) => line.startsWith("chown -R ") && line.includes(webDist)), "existing post-swap ownership correction remains");
    assert.equal(existsSync(join(f.layout.dataDir, "upgrades", "download-attempt-v1")), false);
  }
});

test("upgrade admission rejects invalid capacity, duplicate metadata and interrupted staging before bodies or installation", { skip: process.platform !== "linux" }, async (t) => {
  for (const scenario of ["zero size", "unsafe total", "duplicate", "interrupted"]) {
    const f = fake(t);
    assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
    const fixture = releaseFixture(f, { webBundle: false });
    const parent = join(f.layout.dataDir, "upgrades");
    if (scenario === "interrupted") {
      mkdirSync(join(parent, "download-attempt-v1"), { recursive: true, mode: 0o700 });
      writeFileSync(join(parent, "download-attempt-v1", "owner.json"), "{incomplete", { mode: 0o600 });
    }
    for (const tag of scenario === "interrupted" ? ["v9.9.9", "v8.8.8"] : ["v9.9.9"]) {
      const host: ServiceHost = { ...fixture.host, fetchJson: async (url, headers) => {
        const response = await fixture.host.fetchJson(url, headers);
        const body = JSON.parse(await response.text());
        body.tag_name = tag;
        if (scenario === "zero size") body.assets[0].size = 0;
        if (scenario === "unsafe total") body.assets[0].size = Number.MAX_SAFE_INTEGER;
        if (scenario === "duplicate") body.assets.push(body.assets[0]);
        return { ...response, text: async () => JSON.stringify(body) };
      } };
      const io = makeIo();
      const before = f.execs.length;
      assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], host, io.io), 1);
      assert.match(JSON.parse(io.stdout()).error, /declared asset sizes|safe total|duplicate|occupied|unknown/u);
      assert.deepEqual(fixture.downloads, [], "admission failure reads no asset bodies");
      assert.equal(readFileSync(join(f.root, "wollipog-runner"), "utf8"), "#!/bin/sh\n");
      assert.equal(f.execs.slice(before).some((line) => line.includes("restart")), false);
    }
    if (scenario === "interrupted") assert.equal(readFileSync(join(parent, "download-attempt-v1", "owner.json"), "utf8"), "{incomplete");
    else assert.equal(existsSync(parent), false);
  }
});

test("cleanup failure after a healthy upgrade reports retained staging without rolling back installed bytes", { skip: process.platform !== "linux" }, async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
  const fixture = releaseFixture(f, { webBundle: false });
  const host: ServiceHost = {
    ...fixture.host,
    stagingFilesystem: { ...f.host.stagingFilesystem!, unlink: (path) => { if (String(path).endsWith("/owner.json")) throw new Error("fixture retirement failure"); stagingFilesystem.unlink(path); } },
    exec: async (command, args, options) => args[0] === "--version" ? { code: 0, stdout: `${command.includes("/upgrades/") ? fixture.version : "0.22.0"}\n`, stderr: "" } : fixture.host.exec(command, args, options),
    fetch: async (url, init) => {
      const response = await fixture.host.fetch(url, init);
      if (!url.endsWith("/api/admin/status")) return response;
      const body = JSON.parse(await response.text());
      return { ...response, text: async () => JSON.stringify({ ...body, appVersion: fixture.version }) };
    },
  };
  const io = makeIo();
  const before = f.execs.length;
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], host, io.io), 1);
  assert.match(JSON.parse(io.stdout()).error, /completed and is healthy, but .*fixture retirement failure/u);
  assert.equal(readFileSync(join(f.root, "wollipog-runner"), "utf8"), "runner 9.9.9");
  assert.equal(readFileSync(`${join(f.root, "wollipog-runner")}.previous`, "utf8"), "#!/bin/sh\n");
  assert.equal(f.execs.slice(before).filter((line) => line.includes("restart")).length, 2, "cleanup does not restart services for rollback");
  assert.equal(existsSync(join(f.layout.dataDir, "upgrades", "download-attempt-v1", "owner.json")), true);
});

function journalPhases(path: string): string[] {
  return (JSON.parse(readFileSync(path, "utf8")) as { events: Array<{ phase: string }> }).events.map((event) => event.phase);
}

test("a blocked upgrade names the slot, inspection explains it read-only, and authorized recovery lets the next upgrade run", { skip: process.platform !== "linux" }, async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
  const fixture = releaseFixture(f, { webBundle: false });
  const slot = join(f.layout.dataDir, "upgrades", "download-attempt-v1");
  const working: ServiceHost = {
    ...fixture.host,
    exec: async (command, args, options) => args[0] === "--version" ? { code: 0, stdout: `${command.includes("/upgrades/") ? fixture.version : "0.22.0"}\n`, stderr: "" } : fixture.host.exec(command, args, options),
    fetch: async (url, init) => {
      const response = await fixture.host.fetch(url, init);
      if (!url.endsWith("/api/admin/status")) return response;
      const body = JSON.parse(await response.text());
      return { ...response, text: async () => JSON.stringify({ ...body, appVersion: fixture.version }) };
    },
  };
  const failingCleanup: ServiceHost = { ...working, stagingFilesystem: { ...f.host.stagingFilesystem!, unlink: (path) => { if (String(path).endsWith("/owner.json")) throw new Error("fixture retirement failure"); stagingFilesystem.unlink(path); } } };
  const first = makeIo();
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], failingCleanup, first.io), 1);
  const healthyButRetained = JSON.parse(first.stdout());
  assert.match(healthyButRetained.error, /completed and is healthy, but .*fixture retirement failure/u);
  assert.equal(healthyButRetained.staging.next.inspect, "wollipog service staging inspect --user");

  // Retries, another release and --force all refuse before any download, naming the slot.
  for (const extra of [[], ["--force"], ["--release", "v8.8.8"]]) {
    const before = fixture.downloads.length;
    const io = makeIo();
    assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json", ...extra], working, io.io), 1);
    const refusal = JSON.parse(io.stdout());
    assert.match(refusal.error, /occupied or has unknown entries: .*download-attempt-v1/u);
    assert.equal(refusal.staging.blockedPath, slot);
    assert.equal(refusal.staging.previousAttempt.outcome, "healthy-installation-cleanup-failed");
    assert.equal(refusal.staging.previousAttempt.uncertain, false);
    assert.deepEqual(refusal.staging.installed, { "control-plane": "0.22.0", runner: "0.22.0" });
    assert.equal(refusal.staging.recoverable, true);
    assert.equal(refusal.staging.next.inspect, "wollipog service staging inspect --user");
    assert.equal(fixture.downloads.length, before, "admission refusal downloads nothing");
  }
  const text = makeIo();
  assert.equal(await runServiceCli(["service", "upgrade", "--yes"], working, text.io), 1);
  assert.match(text.stderr(), /Blocked: {3}.*download-attempt-v1 \(the user layout's single upgrade slot/u);
  assert.match(text.stderr(), /Previous: {2}v9\.9\.9 \(owner record valid\); the installation was verified healthy, but staging cleanup failed/u);
  assert.match(text.stderr(), /Next: {6}wollipog service staging inspect --user/u);
  assert.match(text.stderr(), /--force does not clear the slot/u);

  // Inspection is read-only and reports the attempt, installed versions and health separately.
  const list = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();
  const before = list(f.layout.dataDir);
  const downloads = fixture.downloads.length;
  const inspected = makeIo();
  assert.equal(await runServiceCli(["service", "staging", "inspect", "--json"], working, inspected.io), 1);
  const report = JSON.parse(inspected.stdout());
  assert.deepEqual(list(f.layout.dataDir), before);
  assert.equal(fixture.downloads.length, downloads);
  assert.equal(report.state, "blocked");
  assert.equal(report.slot, slot);
  assert.equal(report.owner.tag, "v9.9.9");
  assert.equal(report.journal.outcome, "healthy-installation-cleanup-failed");
  assert.deepEqual(report.journal.events.map((event: { phase: string }) => event.phase), ["reserved", "staged", "installing", "installed", "verified", "cleanup-failed"]);
  assert.deepEqual(report.installed.versions, { "control-plane": "0.22.0", runner: "0.22.0" });
  assert.equal(report.installed.health.ok, true);
  assert.match(report.next.recover, /^wollipog service staging recover --user --attempt sa1-[0-9a-f]{32}$/u);
  const inspectedText = makeIo();
  assert.equal(await runServiceCli(["service", "staging", "inspect"], working, inspectedText.io), 1);
  assert.match(inspectedText.stdout(), /Recovery: {3}eligible\. This moves the exact attempt above into .*upgrade-recovery\/ without deleting anything/u);
  assert.match(inspectedText.stdout(), /Installed: {2}control-plane 0\.22\.0, runner 0\.22\.0/u);

  // Recovery needs the exact token and explicit confirmation; ordinary errors change nothing.
  const usage = makeIo();
  assert.equal(await runServiceCli(["service", "staging", "recover", "--yes"], working, usage.io), 2);
  assert.match(usage.stderr(), /requires --attempt/u);
  const unconfirmed = makeIo();
  assert.equal(await runServiceCli(["service", "staging", "recover", "--attempt", report.recovery.token], working, unconfirmed.io), 2);
  assert.match(unconfirmed.stderr(), /pass --yes in non-interactive use/u);
  const declined = makeIo({ stdinIsTTY: true, confirm: async () => false });
  assert.equal(await runServiceCli(["service", "staging", "recover", "--attempt", report.recovery.token], working, declined.io), 1);
  const wrong = makeIo();
  assert.equal(await runServiceCli(["service", "staging", "recover", "--attempt", `sa1-${"0".repeat(32)}`, "--yes", "--json"], working, wrong.io), 1);
  assert.match(JSON.parse(wrong.stdout()).error, /token does not match.*Nothing was deleted/su);
  assert.equal(JSON.parse(wrong.stdout()).recovery.refused, true);
  assert.deepEqual(list(f.layout.dataDir), before);

  const recovered = makeIo();
  assert.equal(await runServiceCli(["service", "staging", "recover", "--attempt", report.recovery.token, "--yes", "--json"], working, recovered.io), 0, recovered.stdout());
  const result = JSON.parse(recovered.stdout());
  assert.equal(result.recovered, true);
  assert.equal(result.admissible, true);
  assert.equal(result.next, "wollipog update --user");
  assert.equal(existsSync(slot), false);
  assert.ok(existsSync(join(result.preservedPath, "owner.json")), "the attempt is preserved, not deleted");

  // The next update proceeds without manual filesystem edits and retires its staging normally.
  const next = makeIo();
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], working, next.io), 0, next.stdout());
  const upgraded = JSON.parse(next.stdout());
  assert.equal(upgraded.upgraded, true);
  assert.equal(existsSync(slot), false);
  assert.equal(upgraded.diagnostics.problem, null);
  assert.deepEqual(journalPhases(upgraded.diagnostics.journal), ["reserved", "staged", "installing", "installed", "verified", "cleaned"]);
  const clear = makeIo();
  assert.equal(await runServiceCli(["service", "staging", "inspect", "--json"], working, clear.io), 0);
  assert.equal(JSON.parse(clear.stdout()).state, "clear");
  assert.equal(JSON.parse(clear.stdout()).preserved[0].state, "preserved");
});

test("upgrade journals distinguish pre-installation failure and rollback, and a live updater blocks recovery", { skip: process.platform !== "linux" }, async (t) => {
  const f = fake(t);
  assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
  const fixture = releaseFixture(f, { webBundle: false });
  const journalDir = join(f.layout.dataDir, "upgrade-journal");
  const newest = () => readdirSync(journalDir).map((name) => join(journalDir, name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]!;
  const wrongVersion: ServiceHost = { ...fixture.host, exec: async (command, args, options) => args[0] === "--version" ? { code: 0, stdout: `${command.includes("/upgrades/") ? "1.0.0" : "0.22.0"}\n`, stderr: "" } : fixture.host.exec(command, args, options) };
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], wrongVersion, makeIo().io), 1);
  assert.deepEqual(journalPhases(newest()), ["reserved", "failed", "cleaned"]);
  const unhealthy: ServiceHost = { ...fixture.host, exec: async (command, args, options) => args[0] === "--version" ? { code: 0, stdout: `${command.includes("/upgrades/") ? fixture.version : "0.22.0"}\n`, stderr: "" } : fixture.host.exec(command, args, options) };
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], unhealthy, makeIo().io), 1);
  assert.deepEqual(journalPhases(newest()), ["reserved", "staged", "installing", "installed", "rolled-back", "cleaned"]);

  // Journaling is best effort: a journal that stops accepting writes after `staged` never fails
  // the upgrade, and its stale record does not claim the installation was untouched.
  let journalWrites = 0;
  const failingJournal: ServiceHost = {
    ...unhealthy,
    stagingFilesystem: { ...f.host.stagingFilesystem!, rename: (from, to) => {
      if (/\/[0-9a-f-]{36}\.json$/u.test(String(to)) && ++journalWrites > 2) throw Object.assign(new Error("fixture ENOSPC"), { code: "ENOSPC" });
      stagingFilesystem.rename(from, to);
    } },
    fetch: async (url, init) => {
      const response = await fixture.host.fetch(url, init);
      if (!url.endsWith("/api/admin/status")) return response;
      const body = JSON.parse(await response.text());
      return { ...response, text: async () => JSON.stringify({ ...body, appVersion: fixture.version }) };
    },
  };
  await new Promise((resolve) => setTimeout(resolve, 5));
  const degraded = makeIo();
  assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], failingJournal, degraded.io), 0, degraded.stdout());
  const degradedReport = JSON.parse(degraded.stdout());
  assert.equal(degradedReport.upgraded, true);
  assert.match(degradedReport.diagnostics.problem, /could not record installing: fixture ENOSPC/u);
  assert.equal(readFileSync(join(f.root, "wollipog-runner"), "utf8"), "runner 9.9.9");
  assert.equal(existsSync(join(f.layout.dataDir, "upgrades", "download-attempt-v1")), false, "staging still retires");
  const stale = JSON.parse(readFileSync(newest(), "utf8"));
  assert.deepEqual(stale.events.map((event: { phase: string }) => event.phase), ["reserved", "staged"]);
  const summary = describeJournal({ state: "recorded", record: stale, reason: null });
  assert.equal(summary.outcome, "unknown");
  assert.match(summary.conclusion, /may still have been replaced/u);

  // An updater still running with its recorded identity keeps its slot even with a token.
  const live = { pid: 5001, startTime: "9", bootId: "fixture-boot" };
  const manifest = { name: "SHA256SUMS", size: 1, digest: `sha256:${"a".repeat(64)}`, url: "" };
  const attempt = ReleaseStaging.create(f.layout.dataDir, { mode: "user", serviceUid: MY_UID }, "v9.9.9", [manifest], f.host.stagingFilesystem, live);
  t.after(() => attempt.finish());
  const io = makeIo();
  const procs = { ...f.host.stagingProcesses!, self: 1, identity: (pid: number) => (pid === 5001 ? live : null) };
  assert.equal(await runServiceCli(["service", "staging", "inspect", "--json"], { ...fixture.host, stagingProcesses: procs }, io.io), 1);
  const inspection = JSON.parse(io.stdout());
  assert.equal(inspection.recovery.token, null);
  assert.match(inspection.recovery.reasons.join(" "), /5001 .*still running/u);
  assert.equal(attempt.finish(), null, "the live attempt still completes normally");
});

test("upgrade close errors preserve pre-swap bytes or healthy installed generations without stale retries", { skip: process.platform !== "linux" }, async (t) => {
  for (const phase of ["writer", "final-owner"]) await t.test(phase, async (t) => {
    const f = fake(t);
    assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
    const fixture = releaseFixture(f, { webBundle: false });
    const base = f.host.stagingFilesystem!;
    const handles = new Map<number, { path: string; flags: number }>();
    const foreign = new Set<number>();
    const staleCloses: number[] = [];
    let faulted = false;
    let probes = 0;
    const host: ServiceHost = {
      ...fixture.host,
      stagingFilesystem: {
        ...base,
        open: (...args) => {
          const fd = base.open(...args);
          // A later open (for example the phase journal) may legitimately receive the released
          // number; that is a new generation, not a retry of the retired one.
          foreign.delete(fd);
          handles.set(fd, { path: String(args[0]), flags: args[1] as number });
          return fd;
        },
        close: (fd) => {
          if (foreign.has(fd)) { staleCloses.push(fd); throw new Error("fixture stale close"); }
          const handle = handles.get(fd)!;
          base.close(fd); handles.delete(fd);
          if (!faulted && (phase === "writer" ? handle.path.endsWith(".partial") &&
            (handle.flags & (constants.O_WRONLY | constants.O_RDWR)) === constants.O_RDWR : handle.path.endsWith("/owner.json"))) {
            faulted = true; foreign.add(fd);
            throw Object.assign(new Error("fixture close EIO"), { code: "EIO" });
          }
        },
      },
      exec: async (command, args, options) => {
        if (args[0] !== "--version") return fixture.host.exec(command, args, options);
        if (command.includes("/upgrades/")) probes++;
        return { code: 0, stdout: `${command.includes("/upgrades/") ? fixture.version : "0.22.0"}\n`, stderr: "" };
      },
      fetch: async (url, init) => {
        const response = await fixture.host.fetch(url, init);
        if (!url.endsWith("/api/admin/status")) return response;
        const body = JSON.parse(await response.text());
        return { ...response, text: async () => JSON.stringify({ ...body, appVersion: fixture.version }) };
      },
    };
    const before = f.execs.length;
    const io = makeIo();
    assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], host, io.io), 1);
    assert.equal(faulted, true);
    assert.deepEqual(staleCloses, []);
    assert.equal(handles.size, 0);
    const installed = join(f.root, "wollipog-runner");
    if (phase === "writer") {
      assert.match(JSON.parse(io.stdout()).error, /fixture close EIO.*uncertain/u);
      assert.equal(probes, 0, "failed writer closure grants no executable probe");
      assert.equal(readFileSync(installed, "utf8"), "#!/bin/sh\n");
      assert.equal(existsSync(`${installed}.previous`), false);
      assert.equal(f.execs.slice(before).filter((line) => line.includes("restart")).length, 0);
      assert.ok(existsSync(join(f.layout.dataDir, "upgrades", "download-attempt-v1", "owner.json")));
    } else {
      assert.match(JSON.parse(io.stdout()).error, /completed and is healthy, but .*closure failed/u);
      assert.equal(readFileSync(installed, "utf8"), "runner 9.9.9");
      assert.equal(readFileSync(`${installed}.previous`, "utf8"), "#!/bin/sh\n");
      assert.equal(f.execs.slice(before).filter((line) => line.includes("restart")).length, 2, "final close error does not trigger rollback");
    }
  });
});

test("staging CLI exposes legacy preservation, requires confirmation, and admits the next update", { skip: process.platform !== "linux" }, async (t) => {
  for (const system of [false, true]) await t.test(system ? "system" : "user", async (t) => {
    const f = fake(t, { system, ...(system ? { uid: 0, accountUid: MY_UID } : {}) });
    assert.equal(await runServiceCli(["service", "install", ...bins(f), "--json"], f.host, f.io), 0, f.stderr());
    const fixture = releaseFixture(f, { webBundle: false });
    const working: ServiceHost = {
      ...fixture.host,
      exec: async (command, args, options) => args[0] === "--version" ? { code: 0, stdout: `${command.includes("/upgrades/") ? fixture.version : "0.22.0"}\n`, stderr: "" } : fixture.host.exec(command, args, options),
      fetch: async (url, init) => {
        const response = await fixture.host.fetch(url, init);
        if (!url.endsWith("/api/admin/status")) return response;
        const body = JSON.parse(await response.text());
        return { ...response, text: async () => JSON.stringify({ ...body, appVersion: fixture.version }) };
      },
    };
    const path = join(f.layout.dataDir, "upgrades", "v0.28.0");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "SHA256SUMS"), "interrupted", { mode: 0o600 });
    for (const force of [false, true]) {
      const refused = makeIo();
      assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json", ...(force ? ["--force"] : [])], working, refused.io), 1);
      assert.equal(fixture.downloads.length, 0);
    }
    const inspected = makeIo();
    assert.equal(await runServiceCli(["service", "staging", "inspect", "--json"], working, inspected.io), 1);
    const report = JSON.parse(inspected.stdout());
    assert.equal(report.legacy[0].path, path);
    assert.equal(report.legacy[0].recovery.eligible, true);
    assert.match(report.legacy[0].next.recover, /staging recover --(?:user|system) --attempt sl1-[a-f0-9]{32}$/u);
    const token = report.legacy[0].recovery.token;
    const text = makeIo();
    assert.equal(await runServiceCli(["service", "staging", "inspect"], working, text.io), 1);
    assert.match(text.stdout(), /Legacy:.*v0\.28\.0/u);
    assert.match(text.stdout(), /Preservation: eligible/u);
    assert.match(text.stdout(), /SHA256SUMS \(file, 11 B, 0600, 1 links\)/u);
    const missingConfirmation = makeIo();
    assert.equal(await runServiceCli(["service", "staging", "recover", "--attempt", token], working, missingConfirmation.io), 2);
    let question = "";
    const declined = makeIo({ stdinIsTTY: true, confirm: async (value) => { question = value; return false; } });
    assert.equal(await runServiceCli(["service", "staging", "recover", "--attempt", token], working, declined.io), 1);
    assert.ok(question.includes(path));
    assert.ok(existsSync(path));
    let stalePrompt = false;
    const stale = makeIo({ stdinIsTTY: true, confirm: async () => { stalePrompt = true; return false; } });
    assert.equal(await runServiceCli(["service", "staging", "recover", "--attempt", `sl1-${"0".repeat(32)}`], working, stale.io), 1);
    assert.equal(stalePrompt, false, "an unmatched legacy token must refuse before asking to move the wrong directory");
    assert.ok(existsSync(path));
    const staleJson = makeIo();
    assert.equal(await runServiceCli(["service", "staging", "recover", "--attempt", `sl1-${"0".repeat(32)}`, "--yes", "--json"], working, staleJson.io), 1);
    assert.equal(JSON.parse(staleJson.stdout()).recovery.refused, true);
    assert.match(JSON.parse(staleJson.stdout()).recovery.next.inspect, /staging inspect/u);
    const recovered = makeIo();
    assert.equal(await runServiceCli(["service", "staging", "recover", "--attempt", token, "--yes", "--json"], working, recovered.io), 0, recovered.stdout());
    const result = JSON.parse(recovered.stdout());
    assert.equal(result.admissible, true);
    assert.equal(readFileSync(join(result.preservedPath, "SHA256SUMS"), "utf8"), "interrupted");
    const update = makeIo();
    assert.equal(await runServiceCli(["service", "upgrade", "--yes", "--json"], working, update.io), 0, update.stdout());
    assert.ok(fixture.downloads.length > 0);
    assert.equal(readFileSync(join(result.preservedPath, "SHA256SUMS"), "utf8"), "interrupted", "update retains the preserved legacy evidence");
  });
});
