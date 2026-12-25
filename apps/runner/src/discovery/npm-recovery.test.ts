import assert from "node:assert/strict";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentDefinition } from "@wollipog/protocol";
import { NpmRecovery } from "./npm-recovery.js";
import { installationId, resolvedLaunchIdentity } from "./resolve.js";

const skip = !process.getuid?.() || !["linux", "darwin"].includes(process.platform)
  ? "Requires an unprivileged Linux or macOS owner" : false;
const from = "0.170.0", to = "0.171.0";
const platform = process.platform + "-" + process.arch;
const alias = "@openai/codex-" + platform;

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "codex interrupted ")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const key of ["WOLLIPOG_HARNESS_UPDATE_CHECKS", "WOLLIPOG_HARNESS_UPDATE_PINNED",
    ...Object.keys(process.env).filter(name => /^npm_config_(registry|userconfig|globalconfig)$/i.test(name))]) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }
  const messages: string[] = [];
  const machine = { runnerId: "runner", ownerHash: "endpoint", dataDir: home, log: (m: string) => messages.push(m) };
  const restart = (stop?: string) => new NpmRecovery(machine, home, point => {
    if (point === stop) throw new Error("injected interruption");
  });
  function write(file: string, data: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, data, { mode: 0o700 });
  }
  function pkg(dir: string, version: string) {
    const native = join(dir, "node_modules", alias);
    const triple = (process.arch === "arm64" ? "aarch64" : "x86_64") +
      (process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl");
    write(join(dir, "bin/codex.js"), version);
    write(join(dir, "package.json"), JSON.stringify({ name: "@openai/codex", version, bin: { codex: "bin/codex.js" },
      optionalDependencies: { [alias]: "npm:@openai/codex@" + version + "-" + platform } }));
    write(join(native, "package.json"), JSON.stringify({ name: "@openai/codex", version: version + "-" + platform }));
    write(join(native, "vendor", triple, "bin/codex"), "fixture");
  }
  function installation(fnm = false) {
    const prefix = join(home, fnm ? ".local/share/fnm/node-versions/v22.1.0/installation" : ".nvm/versions/node/v24.0.0");
    const path = join(prefix, "bin/codex");
    const id = installationId({ kind: "native" }, { path });
    const node = join(prefix, "bin/node");
    const npm = join(prefix, "lib/node_modules/npm/bin/npm-cli.js");
    const parent = join(prefix, "lib/node_modules/@openai");
    const root = join(parent, "codex");
    write(node, "node");
    write(npm, "npm");
    symlinkSync(npm, join(prefix, "bin/npm"));
    symlinkSync("../lib/node_modules/@openai/codex/bin/codex.js", path);
    pkg(root, from);
    const staged = join(mkdtempSync(join(parent, ".wollipog-release-")), "codex");
    pkg(staged, to);
    const agent = (version = from): AgentDefinition => {
      const launch = { command: node, args: [path] };
      return { ...launch, version, bin: "codex", id: "codex", name: "Codex", env: {}, context: { kind: "native" },
        source: "discovered", codexAppServer: { status: "supported" } as AgentDefinition["codexAppServer"],
        installation: { id, path, via: "version-manager", targetIdentity: resolvedLaunchIdentity({ path, launch, via: "version-manager" }) } };
    };
    const interrupt = async (at = "backed-up") =>
      assert.rejects(restart(at).activate(path, id, from, to, staged, () => true), /injected interruption/);
    const backup = () => join(parent, readdirSync(parent).find(name => name.startsWith(".codex-backup-"))!);
    const receipt = join(home, "codex-npm-recovery-v1", id + ".json");
    return { interrupt, backup, agent, path, root, parent, node, staged, receipt };
  }
  return { machine, home, messages, restart, installation };
}

for (const point of ["prepared", "backed-up", "activated"]) {
  test("restart after " + point + " verifies the exact live package and retires only its receipt", { skip }, async t => {
    const f = fixture(t);
    const a = f.installation();
    await a.interrupt(point);
    const current = point === "activated" ? to : from;
    assert.equal(existsSync(a.path), point !== "backed-up");
    const verify = await f.restart().beforeDiscovery(() => true);
    assert.equal(readFileSync(a.path, "utf8"), current);
    if (point === "activated") assert.equal(readFileSync(join(a.backup(), "bin/codex.js"), "utf8"), from);
    if (point === "activated") {
      verify([a.agent(current)]);
      assert.ok(!readdirSync(a.parent).some(name => name.startsWith(".codex-backup-")));
    } else {
      verify([]);
      assert.equal(f.restart().pending, true);
      (await f.restart().beforeDiscovery(() => true))([a.agent(current)]);
    }
    assert.ok(!existsSync(dirname(a.staged)));
    assert.equal(f.restart().pending, false);
    assert.match(f.messages.at(-1)!, /verified the installed package/);
    (await f.restart().beforeDiscovery(() => true))([]);
    assert.equal(f.messages.length, point === "activated" ? 1 : 2);
  });
}

test("restart during retirement finishes cleanup without moving any package twice", { skip }, async t => {
  const f = fixture(t);
  const a = f.installation();
  await a.interrupt();
  (await f.restart("unlocked").beforeDiscovery(() => true))([a.agent()]);
  const installed = lstatSync(a.root).ino;
  assert.ok(f.restart().pending);
  await f.restart().beforeDiscovery(() => true);
  assert.ok(!f.restart().pending);
  assert.equal(lstatSync(a.root).ino, installed);
});

test("a completed switch that fails rediscovery preserves the backup without blocking a later update", { skip }, async t => {
  const f = fixture(t);
  const a = f.installation();
  await a.interrupt("activated");
  (await f.restart().beforeDiscovery(() => true))([]);
  assert.ok(!f.restart().pending);
  assert.ok(existsSync(a.backup()));
  assert.equal(readFileSync(a.path, "utf8"), to);
  assert.match(f.messages.at(-1)!, /unverified/);
  assert.ok(f.messages.at(-1)!.includes(a.backup().slice(a.parent.length + 1)));
  assert.doesNotMatch(f.messages.at(-1)!, /Check Again/);
  (await f.restart().beforeDiscovery(() => true))([a.agent(to)]);
  assert.ok(existsSync(a.backup()), "a later discovery has no authority to delete the retained backup");
});

test("a second interruption after restoring is idempotent across two prefixes and failed probes", { skip }, async t => {
  const f = fixture(t);
  const a = f.installation(), b = f.installation(true);
  await a.interrupt();
  await f.restart("restored").beforeDiscovery(() => true);
  assert.equal(readFileSync(a.path, "utf8"), from);
  const restored = lstatSync(a.root).ino;
  await b.interrupt();
  (await f.restart().beforeDiscovery(() => true))([a.agent(to), b.agent()]);
  assert.ok(existsSync(a.receipt));
  assert.ok(!existsSync(b.receipt));
  (await f.restart().beforeDiscovery(() => true))([{ ...a.agent(), codexAppServer: undefined }]);
  assert.ok(existsSync(a.receipt));
  // A result kept from an earlier check proves nothing about the restored package.
  (await f.restart().beforeDiscovery(() => true))([{ ...a.agent(), codexAppServer: { status: "supported", appServerAvailable: true,
    revalidation: { verifiedAt: 1, failure: { code: "probe_timeout", message: "x" } } } }]);
  assert.ok(existsSync(a.receipt));
  (await f.restart().beforeDiscovery(() => true))([a.agent()]);
  assert.equal(f.restart().pending, false);
  assert.equal(lstatSync(a.root).ino, restored);
});

test("authority, pins, disabled checks and a session appearing during verification all defer recovery", { skip }, async t => {
  const f = fixture(t);
  const a = f.installation();
  await a.interrupt();
  for (const change of [{ ownerHash: "another endpoint" }, { runnerId: "another runner" }]) {
    await new NpmRecovery({ ...f.machine, ...change }, f.home).beforeDiscovery(() => true);
    assert.ok(!existsSync(a.path));
  }
  process.env.WOLLIPOG_HARNESS_UPDATE_PINNED = "claude, codex";
  await f.restart().beforeDiscovery(() => true);
  delete process.env.WOLLIPOG_HARNESS_UPDATE_PINNED;
  process.env.WOLLIPOG_HARNESS_UPDATE_CHECKS = "off";
  await f.restart().beforeDiscovery(() => true);
  delete process.env.WOLLIPOG_HARNESS_UPDATE_CHECKS;
  let idle = true;
  const recovery = f.restart();
  const pass = recovery.beforeDiscovery(() => idle);
  idle = false;
  assert.equal(recovery.running, true);
  await recovery.beforeDiscovery(() => true);
  await pass;
  assert.ok(!existsSync(a.path));
  (await recovery.beforeDiscovery(() => true))([a.agent()]);
  assert.equal(recovery.pending, false);
});

for (const conflict of ["copy", "edit", "shim", "node", "directory", "dangling link", "tampered receipt", "missing stage", "later uninstall"]) {
  test("preserves ambiguous npm recovery state with " + conflict, { skip }, async t => {
    const f = fixture(t);
    const a = f.installation();
    await a.interrupt(conflict === "later uninstall" ? "activated" : "backed-up");
    const backup = a.backup();
    switch (conflict) {
      case "copy":
        renameSync(backup, backup + ".saved");
        cpSync(backup + ".saved", backup, { recursive: true });
        break;
      case "edit": writeFileSync(join(backup, "bin/codex.js"), "tampered"); break;
      case "shim": unlinkSync(a.path); symlinkSync("different", a.path); break;
      case "node": writeFileSync(a.node, "changed"); break;
      case "directory": mkdirSync(a.root); break;
      case "dangling link": symlinkSync("missing", a.root); break;
      case "tampered receipt": writeFileSync(a.receipt, "{}"); break;
      case "missing stage": renameSync(a.staged, a.staged + ".moved"); break;
      case "later uninstall": renameSync(a.root, a.root + ".removed"); break;
    }
    const before = readdirSync(a.parent);
    (await f.restart().beforeDiscovery(() => true))([]);
    assert.deepEqual(readdirSync(a.parent), before);
    assert.ok(existsSync(backup));
    assert.ok(f.restart().pending);
    assert.match(f.messages.at(-1)!, /manual repair/);
  });
}

test("an empty destination created at the final idle check survives the actual rename", { skip }, async t => {
  const f = fixture(t);
  const a = f.installation();
  await a.interrupt();
  let checks = 0;
  await f.restart().beforeDiscovery(() => {
    if (++checks === 2) mkdirSync(a.root);
    return true;
  });
  assert.deepEqual(readdirSync(a.root), []);
  assert.equal(readFileSync(join(a.backup(), "bin/codex.js"), "utf8"), from);
  assert.ok(f.restart().pending);
});

test("legacy backup names alone never authorize restoration", { skip }, async t => {
  const f = fixture(t);
  const a = f.installation();
  renameSync(a.root, join(a.parent, ".codex-backup-legacy"));
  await f.restart().beforeDiscovery(() => true);
  assert.ok(!existsSync(a.path));
  assert.ok(existsSync(a.backup()));
});
