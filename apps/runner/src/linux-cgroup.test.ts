import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync, interceptSpawnSyncForTest, spawnSync } from "@wollipog/test-support/bounded-child-process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cgroupDelegationDirectory, currentCgroupDirectory, LinuxCgroupBoundary, prepareLinuxCgroupLaunch, providerContainmentEmpty, providerContainmentIdentity, providerContainmentStatus, spawnWithLinuxCgroup, systemdUserDelegationReply, type LinuxCgroupBoundaryIo } from "./linux-cgroup.js";
import { linuxCgroupHelper, linuxCgroupHelperPin, stageLinuxCgroupHelper } from "./linux-cgroup-helper.js";
import { PosixProcessBoundary, terminatePosixProcessBoundaries } from "./posix-process-tree.js";
import { provenProcessTreeExit, ProviderProcessLedger, spawnAgent, waitForPendingKills } from "./spawn.js";
import { ReviewWriterRegistry } from "./review-writers.js";
import { linuxLeaseProcessProbe } from "./provider-home-lease-evidence.js";
import { createProbeWorker, DiscoveryProbeError, DiscoveryProbeHost } from "./discovery/probe-worker-client.js";
import { run } from "./discovery/resolve.js";

const identity = Object.freeze({ kind: "linux-cgroup-v2" as const, bootId: "boot", mountRoot: "/", cgroupPath: "test/leaf", inode: "42" });


function controlledBoundary() {
  const state = { populated: true, terms: 0, kills: 0, closed: 0, removed: 0, reads: 0, now: 0, unreadable: false, killFails: false, stuck: false };
  const io: LinuxCgroupBoundaryIo = {
    populated() { state.reads++; if (state.unreadable) throw new Error("identity changed"); return state.populated; },
    async term() { state.terms++; },
    kill() { state.kills++; if (state.killFails) throw new Error("denied"); if (!state.stuck) state.populated = false; },
    remove() { state.removed++; },
    close() { state.closed++; },
    async sleep(milliseconds) { state.now += milliseconds; },
    now: () => state.now,
  };
  const boundary = new LinuxCgroupBoundary(identity, io);
  const pipe = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdio: [null, null, null, null, pipe], pid: 100 }) as unknown as ChildProcess;
  boundary.bind(child);
  return { boundary, state, pipe, child };
}

test("cgroup mount resolution uses the current delegation and decodes mount paths", () => {
  const mount = "30 20 0:30 /user.slice /sys/fs/cgroup\\040test rw - cgroup2 cgroup rw\n";
  assert.deepEqual(currentCgroupDirectory(mount, "0::/user.slice/user-1000/runner\n"), {
    mountRoot: "/user.slice", mountPoint: "/sys/fs/cgroup test", directory: "/sys/fs/cgroup test/user-1000/runner",
  });
  assert.equal(currentCgroupDirectory(mount, "0::/other/runner\n"), undefined);
  assert.equal(currentCgroupDirectory(mount, "0::/user.slice/../other\n"), undefined);
  assert.equal(currentCgroupDirectory("30 20 0:30 / /cgroup rw - cgroup cgroup rw", "0::/runner\n"), undefined);
});

test("delegation must belong to the nearest service/scope, never an ancestor user manager", () => {
  const mountPoint = "/sys/fs/cgroup";
  const scope = "/user.slice/user-1000.slice/user@1000.service/app.slice/runner.scope";
  assert.equal(cgroupDelegationDirectory({ directory: mountPoint + scope + "/worker", mountRoot: "/", mountPoint }), mountPoint + scope);
  assert.equal(cgroupDelegationDirectory({ directory: mountPoint + "/worker", mountRoot: scope, mountPoint }), mountPoint);
  assert.equal(cgroupDelegationDirectory({ directory: mountPoint, mountRoot: scope + "/worker", mountPoint }), undefined,
    "a hidden ancestor unit cannot be attested through a namespaced mount");
});

test("user-manager evidence requires a loaded delegated unit at the exact cgroup path", () => {
  const hierarchy = "/user.slice/user-1000.slice/user@1000.service/app.slice/runner.scope";
  const reply = `LoadState=loaded\nDelegate=yes\nControlGroup=${hierarchy}\n`;
  assert.equal(systemdUserDelegationReply(reply, hierarchy), true);
  for (const invalid of [reply.replace("yes", "no"), reply.replace("loaded", "not-found"),
    reply.replace(hierarchy, hierarchy + "/child"), reply.replace(hierarchy, "/user.slice"),
    reply.replace("Delegate=yes\n", ""), reply + "Delegate=yes\n", ""]) {
    assert.equal(systemdUserDelegationReply(invalid, hierarchy), false, invalid);
  }
});

test("an empty cgroup before admission is never an early-release proof", async () => {
  const { boundary, state, pipe } = controlledBoundary();
  state.populated = false;
  let settled = false;
  const proof = boundary.releaseIfEmpty().then((value) => { settled = true; return value; });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(state.reads, 0);
  state.populated = true;
  pipe.end("1");
  assert.equal(await proof, false);
  assert.equal(state.kills, 0, "non-killing release leaves retained background work alive");
  assert.equal(await boundary.terminate(), true);
  assert.equal(state.kills, 1);
  assert.equal(state.terms, 1, "retained descendants receive grace even after their root exits");
  assert.equal(state.closed, 1);
});

test("early release and shutdown use the same kernel proof without a process scan", async () => {
  const { boundary: kernel, state, pipe } = controlledBoundary();
  let released = 0;
  kernel.onReleased(() => {
    assert.equal(state.removed, 0, "journal release precedes removal of its kernel proof");
    released++;
  });
  pipe.end("1");
  const owner = {};
  const boundary = new PosixProcessBoundary(100, owner, "marker", {
    async listProcesses() { throw new Error("must not scan unrelated processes or environments"); },
  }, undefined, kernel);
  assert.equal(boundary.proofStandard, "linux-cgroup-v2");
  assert.strictEqual(boundary.containmentIdentity, identity);
  assert.equal(await boundary.releaseIfEmpty(), false);
  assert.equal(released, 0, "a populated boundary retains its ownership journal");
  assert.deepEqual(await Promise.all(terminatePosixProcessBoundaries(owner)), [true]);
  assert.equal(state.kills, 1);
  assert.equal(state.closed, 1);
  assert.equal(await boundary.terminate(), true);
  assert.equal(released, 1, "whole-boundary proof releases ownership exactly once");
  assert.equal(terminatePosixProcessBoundaries(owner).length, 0);
});

test("a failed journal unlink retains the empty kernel boundary until retry succeeds", async () => {
  const { boundary, state, pipe } = controlledBoundary();
  state.populated = false;
  pipe.end("1");
  let writable = false;
  boundary.onReleased(() => writable);
  assert.equal(await boundary.releaseIfEmpty(), false);
  assert.equal(state.removed, 0);
  assert.equal(state.closed, 0);
  writable = true;
  assert.equal(await boundary.releaseIfEmpty(), true);
  assert.equal(state.removed, 1);
});

test("failed admission releases ownership only after launcher close and recursive emptiness", async () => {
  const { boundary, state, pipe, child } = controlledBoundary();
  let released = false;
  boundary.onReleased(() => { released = true; });
  pipe.end();
  state.populated = false;
  assert.equal(await boundary.releaseIfEmpty(), false, "an unjoined live launcher could still enter");
  assert.equal(released, false);
  state.populated = true;
  child.emit("close");
  assert.equal(await boundary.releaseIfEmpty(), false, "a closed launcher does not excuse survivors");
  assert.equal(released, false);
  state.populated = false;
  assert.equal(await boundary.releaseIfEmpty(), true);
  assert.equal(released, true);
});

for (const failure of ["unreadable", "killFails", "stuck"] as const) {
  test(`cgroup ${failure} cannot produce an empty-tree proof`, async () => {
    const { boundary, state, pipe } = controlledBoundary();
    pipe.end("1");
    state[failure] = true;
    assert.equal(await boundary.terminate(), false);
    assert.equal(state.closed, 0);
    assert.equal(state.removed, 0);
    state[failure] = false;
    assert.equal(await boundary.terminate(), true, "a later real empty proof can settle cleanup");
  });
}

test("a failed admission cannot authorize release even if the unused cgroup is empty", async () => {
  const { boundary, state, pipe } = controlledBoundary();
  state.populated = false;
  pipe.end();
  assert.equal(await boundary.releaseIfEmpty(), false);
  assert.equal(await boundary.terminate(), false);
  assert.equal(state.kills, 1, "uncertain admission cannot disable cleanup of our own cgroup");
  boundary.cancelSpawn();
});

test("an admission timeout does not discard a late acknowledgement or disable kernel cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { boundary, state, pipe } = controlledBoundary();
  const first = boundary.terminate();
  t.mock.timers.tick(5_000);
  assert.equal(await first, false);
  assert.equal(state.kills, 1);
  assert.equal(state.closed, 0, "uncertain emptiness still retains the lease proof");
  pipe.end("1");
  assert.equal(await boundary.terminate(), true, "late admission can be consumed by the next proof");
  assert.equal(state.closed, 1);
});

for (const scenario of ["no-mount", "marked", "unmarked", "user-delegated", "user-namespaced", "user-not-delegated", "user-wrong-cgroup", "user-query-failed"] as const) {
test(`${scenario} retains the marker/parent-link API and reports fallback before unsafe writes`, { skip: process.platform !== "linux" }, () => {
  const delegated = scenario === "marked" || scenario === "user-delegated" || scenario === "user-namespaced";
  const reason = delegated || scenario === "no-mount" ? "cgroup-unavailable" : "cgroup-not-delegated";
  const module = new URL("./linux-cgroup.ts", import.meta.url).href;
  const helperModule = new URL("./linux-cgroup-helper.ts", import.meta.url).href;
  const spawnModule = new URL("./spawn.ts", import.meta.url).href;
  const code = `
    import fs from 'node:fs';
    import {interceptSpawnSyncForTest} from '@wollipog/test-support/bounded-child-process';
    import os from 'node:os';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import assert from 'node:assert/strict';
    const cgroup = await import(${JSON.stringify(module)});
    const {linuxCgroupHelper} = await import(${JSON.stringify(helperModule)});
    linuxCgroupHelper();
    const original = {mkdirSync:fs.mkdirSync,readFileSync:fs.readFileSync,statfsSync:fs.statfsSync};
    const mount = fs.mkdtempSync(path.join(os.tmpdir(),'wollipog-delegation-mock-'));
    fs.mkdirSync(path.join(mount,'runner.scope'));
    fs.mkdirSync(path.join(mount,'runner.scope','worker'));
    fs.mkdirSync(path.join(mount,'worker'));
    const userUnit = ${scenario.startsWith("user-")};
    const membership = userUnit ? '/runner.scope/worker' : '/';
    let queries = 0;
    const restoreSpawn = interceptSpawnSyncForTest((file,args,options) => {
      if (args[0] === '--delegation-probe') return {status:${scenario === "marked" ? 0 : 3}};
      if (file === '/usr/bin/systemctl') {
        queries++;
        assert.equal(args.at(-1),'runner.scope','query the nearest unit, not an ancestor');
        assert.equal(args[0],'--user');
        return {status:${scenario === "user-query-failed" ? 1 : 0},stdout:'LoadState=loaded\\nDelegate=${scenario === "user-not-delegated" ? "no" : "yes"}\\nControlGroup=${scenario === "user-wrong-cgroup" ? "/ancestor/runner.scope" : "/runner.scope"}\\n'};
      }
      return undefined;
    });
    fs.readFileSync = (file,...args) => {
      if (file === '/proc/self/mountinfo') return ${scenario === "no-mount" ? "''" : "'30 20 0:30 " + (scenario === "user-namespaced" ? "/runner.scope" : "/") + " ' + mount + ' rw - cgroup2 cgroup rw\\n'"};
      if (file === '/proc/self/cgroup') return '0::' + membership + '\\n';
      if (file === '/proc/sys/kernel/random/boot_id') return '00000000-0000-0000-0000-000000000001';
      return original.readFileSync(file,...args);
    };
    fs.statfsSync = (file,...args) => file.startsWith(mount) ? {type:0x63677270} : original.statfsSync(file,...args);
    let writes = 0;
    fs.mkdirSync = () => { writes++; throw Object.assign(new Error('unavailable delegation'), {code:'EROFS'}); };
    syncBuiltinESMExports();
    assert.equal(cgroup.providerContainmentIdentity(), undefined);
    Object.assign(fs,original);
    restoreSpawn();
    syncBuiltinESMExports();
    fs.rmSync(mount,{recursive:true,force:true});
    assert.equal(writes, ${delegated ? 1 : 0});
    assert.equal(queries, ${scenario.startsWith("user-") ? 1 : 0});
    assert.deepEqual(cgroup.providerContainmentStatus(), {proofStandard:'marker-parent-links',reason:${JSON.stringify(reason)}});
    const {spawnAgent,provenProcessTreeExit} = await import(${JSON.stringify(spawnModule)});
    const child = spawnAgent({command:process.execPath,args:['-e',''],cwd:process.cwd()});
    assert.equal(child.posixBoundary.proofStandard,'marker-parent-links');
    await new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});
    assert.equal(await provenProcessTreeExit(child),true);
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { timeout: 20_000, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stderr.includes('proofStandard=marker-parent-links reason=' + reason));
});
}

test("native launcher refuses a non-cgroup descriptor before executing provider code", { skip: process.platform !== "linux" }, () => {
  const result = spawnSync(linuxCgroupHelper(), ["--exec", "/bin/sh", "-c", "echo provider-was-executed"], {
    encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(result.status, 125);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /provider was not executed/u);
});

test("startup tree retirement refuses a non-cgroup descriptor without signal authority", { skip: process.platform !== "linux" }, () => {
  const result = spawnSync(linuxCgroupHelper(), ["--retire-boundary"], {
    encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(result.status, 125);
  assert.equal(result.stdout, "");
});

test("a removed temporary helper is safely restaged; an unexecutable root can fall back to data", { skip: process.platform !== "linux" }, (t) => {
  const initial = linuxCgroupHelper();
  rmSync(dirname(initial), { recursive: true, force: true });
  const replacement = linuxCgroupHelper();
  assert.notEqual(replacement, initial);
  assert.equal(spawnSync(replacement, [], { timeout: 5_000 }).status, 125);
  const directory = mkdtempSync(join(tmpdir(), "wollipog-cgroup-staging-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const temporary = join(directory, "temporary");
  const data = join(directory, "data");
  fs.mkdirSync(temporary); fs.mkdirSync(data);
  const staged = stageLinuxCgroupHelper([temporary, data], (path) => path.startsWith(data + "/"));
  assert.ok(staged.path.startsWith(data + "/"));
  staged.verify();
});

function requireContainment(t: { skip(message: string): void }): boolean {
  if (providerContainmentIdentity()) return true;
  assert.notEqual(process.env.WOLLIPOG_TEST_REQUIRE_CGROUP, "1", "real delegated cgroup containment was required");
  t.skip(`containment unavailable: ${providerContainmentStatus().reason}`);
  return false;
}

test("user-manager native validation exercises the real query even if a delegation marker exists", {
  skip: process.platform !== "linux" || process.env.WOLLIPOG_TEST_EXPECT_USER_MANAGER_QUERY !== "1",
}, (t) => {
  let queries = 0;
  const restoreSpawn = interceptSpawnSyncForTest((file, args) => {
    // Only the marker's absence is simulated. The actual systemctl query, manager reply,
    // directory identity, writes and all later contained launches remain real kernel I/O.
    if (args[0] === "--delegation-probe") {
      return { pid: 0, output: [null, "", ""], stdout: "", stderr: "", status: 3, signal: null };
    }
    if (file === "/usr/bin/systemctl") queries++;
    return undefined;
  });
  syncBuiltinESMExports();
  try {
    assert.ok(providerContainmentIdentity(), "the real user manager must attest delegated containment");
    assert.equal(queries, 1, "containment must be initialized through the real user-manager query");
    assert.equal(providerContainmentStatus().proofStandard, "linux-cgroup-v2");
  } finally {
    restoreSpawn();
    syncBuiltinESMExports();
  }
});

test("real writer parents contain async probes and retire on live exit and runner replacement without a host scan", { skip: process.platform !== "linux" }, async (t) => {
  if (!requireContainment(t)) return;
  const directory = mkdtempSync(join(tmpdir(), "wollipog-contained-writer-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const view = linuxLeaseProcessProbe()!;
  view.scan = () => { throw new Error("unrelated processes are unreadable"); };
  const registry = new ReviewWriterRegistry(directory, view);
  const token = registry.acquire("s_live", "provider"), group = registry.group(token)!;
  const ledger = new ProviderProcessLedger({ cgroup: group });
  const member = await ledger.observe(async ({ onProcess }) => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const child = spawnAgent({ command: process.execPath,
      args: ["-e", "process.stdout.write(require('node:fs').readFileSync('/proc/self/cgroup','utf8'))"],
      cwd: directory });
    const closed = new Promise<void>((resolve, reject) => { child.once("close", () => resolve()); child.once("error", reject); });
    onProcess(closed.then(() => provenProcessTreeExit(child)));
    let output = ""; child.stdout.on("data", (chunk) => { output += String(chunk); });
    await closed;
    return output;
  });
  assert.ok(member.includes(`/${group.identity.cgroupPath}/provider-`));
  assert.equal(registry.retire(token, await ledger.prove({ terminate: true })), true);
  assert.deepEqual(registry.sessions(), []);

  const writerModule = new URL("./review-writers.ts", import.meta.url).href;
  const spawnModule = new URL("./spawn.ts", import.meta.url).href;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { ReviewWriterRegistry } from ${JSON.stringify(writerModule)};
    import { ProviderProcessLedger, spawnAgent } from ${JSON.stringify(spawnModule)};
    const registry = new ReviewWriterRegistry(${JSON.stringify(directory)});
    const token = registry.acquire('s_recovered', 'provider');
    const ledger = new ProviderProcessLedger({cgroup: registry.group(token)});
    const child = ledger.launch(spawnAgent, {command: process.execPath, args:['-e',''], cwd:${JSON.stringify(directory)}, descendantOwner:ledger.owner});
    await new Promise((resolve, reject) => {child.once('close', resolve);child.once('error', reject);});
    if (!await ledger.prove({terminate:true})) throw new Error('fixture tree exit unproved');
  `], { timeout: 15_000 });
  const record = JSON.parse(readFileSync(join(directory, fs.readdirSync(directory)[0]!), "utf8"));
  assert.equal(record.process.containment.kind, "linux-cgroup-v2");
  assert.deepEqual(new ReviewWriterRegistry(directory, view).sessions(), []);
  // The read-only recovery retires the record; the enclosing test unit owns empty-directory cleanup.
});

for (const retireFirst of [false, true]) test(`writer callbacks do not lend ${retireFirst ? "retired" : "live"} cgroup context to unrelated sessions`, { skip: process.platform !== "linux" }, async (t) => {
  if (!requireContainment(t)) return;
  const directory = mkdtempSync(join(tmpdir(), "wollipog-writer-context-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const registry = new ReviewWriterRegistry(directory), token = registry.acquire("s_a", "provider");
  const group = registry.group(token)!, ledger = new ProviderProcessLedger({ cgroup: group });
  const child = ledger.launch(spawnAgent, { command: process.execPath, args: ["-e", ""], cwd: directory, descendantOwner: ledger.owner });
  const member = await new Promise<string>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", async () => {
      try {
        if (retireFirst) {
          assert.equal(await ledger.prove({ terminate: true }), true);
          assert.equal(registry.retire(token, true), true);
        }
        const unrelated = new ProviderProcessLedger();
        const other = unrelated.launch(spawnAgent, { command: process.execPath,
          args: ["-e", "process.stdout.write(require('node:fs').readFileSync('/proc/self/cgroup','utf8'))"], cwd: directory });
        let output = ""; other.stdout.on("data", (chunk) => { output += String(chunk); });
        other.once("error", reject);
        other.once("close", () => { void unrelated.prove({ terminate: true }).then(() => resolve(output), reject); });
      } catch (error) { reject(error); }
    });
  });
  assert.equal(await ledger.prove({ terminate: true }), true);
  assert.equal(registry.retire(token, true), true);
  assert.ok(!member.includes(`/${group.identity.cgroupPath}/`), member);
});

test("the discovery probe worker launches inside this runner's provider parent and proves a detached helper gone", { skip: process.platform !== "linux" }, async (t) => {
  if (!requireContainment(t)) return;
  const directory = mkdtempSync(join(tmpdir(), "wollipog-contained-probe-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const helper = join(directory, "helper");
  const result = await run(process.execPath, ["-e", `
    const { spawn } = require("node:child_process"), { readFileSync, writeFileSync } = require("node:fs");
    process.stdout.write(readFileSync("/proc/self/cgroup", "utf8"));
    // Without this runner's markers, only the kernel boundary can still find it.
    writeFileSync(process.env.HELPER, String(spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore", env: {} }).pid));
    setTimeout(() => {}, 60000);`], { timeoutMs: 1_500, trackDescendants: true, env: { HELPER: helper } });
  assert.equal(result.timedOut, true);
  assert.ok(result.stdout.includes(`/${providerContainmentIdentity()!.cgroupPath}/worker-`), result.stdout);
  assert.match(result.stdout, /\/worker-[^/]+\/provider-/u);
  assert.equal(result.provenProcessTreeExit, true);
  assert.throws(() => process.kill(Number(readFileSync(helper, "utf8")), 0), { code: "ESRCH" });
  assert.equal(providerContainmentEmpty(), true);
});

test("a helper without this runner's markers cannot outlive a discovery probe worker that died", { skip: process.platform !== "linux" }, async (t) => {
  if (!requireContainment(t)) return;
  const directory = mkdtempSync(join(tmpdir(), "wollipog-lost-probe-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const helper = join(directory, "helper");
  let worker: ReturnType<typeof createProbeWorker> | undefined;
  const host = new DiscoveryProbeHost((data) => worker = createProbeWorker(data), undefined, () => {});
  let proof: Promise<boolean> | undefined;
  const pending = host.run("exec", { command: process.execPath, tracked: true, args: ["-e", `
    // The shell exits at once, so neither a marker nor a parent link leads to the helper.
    require("node:child_process").spawn("/bin/sh", ["-c", '/bin/sleep 60 & echo $! > "$0.tmp"; mv "$0.tmp" "$0"', process.env.HELPER],
      { detached: true, stdio: "ignore", env: { PATH: process.env.PATH } });
    setTimeout(() => {}, 60000);`],
    options: { timeoutMs: 30_000, maxBuffer: 1_024, env: { ...process.env, HELPER: helper } },
  }, { timeoutMs: 30_000, owned: true, onProcess: (value) => { proof = value; } });
  const rejected = assert.rejects(pending, (error) => error instanceof DiscoveryProbeError && error.report.outcome === "worker_failed");
  await waitUntil(() => fs.existsSync(helper));
  assert.equal(providerContainmentEmpty(), false);
  await worker!.terminate();
  await rejected;
  assert.equal(await proof, false, "ending the lost processes does not prove any one probe's tree");
  assert.equal(await waitForPendingKills(15_000), true);
  assert.equal(providerContainmentEmpty(), true);
  const state = helperState(Number(readFileSync(helper, "utf8")))?.state;
  assert.ok(state === undefined || state === "Z" || state === "X", `the helper is still running (${state})`);
});

test("a live probe worker gets a new launch helper from the main thread after the staged one was cleaned away", { skip: process.platform !== "linux" }, async (t) => {
  if (!requireContainment(t)) return;
  // Another process, such as a runner started by a test file beside this one, stages in the shared
  // temporary directory too. Both threads of this process read TMPDIR, so only they stage here.
  const directory = mkdtempSync(join(tmpdir(), "wollipog-restaging-"));
  const previous = process.env.TMPDIR;
  const host = new DiscoveryProbeHost(undefined, undefined, () => {});
  t.after(async () => {
    await host.shutdown();
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(directory, { recursive: true, force: true });
    linuxCgroupHelper(); // The tests after this one get a helper outside the removed directory.
  });
  process.env.TMPDIR = directory;
  const helper = () => dirname(linuxCgroupHelperPin()!.path);
  const staged = () => fs.readdirSync(directory).filter((name) => name.startsWith("wollipog-cgroup-launch-")).map((name) => join(directory, name));
  const probe = async () => {
    const { value } = await host.run("exec", { command: process.execPath, tracked: true, args: ["-e", "console.log('ok')"],
      options: { timeoutMs: 20_000, maxBuffer: 1_024, env: { ...process.env } } }, { timeoutMs: 20_000, owned: true });
    assert.deepEqual([value.stdout.trim(), value.provenProcessTreeExit], ["ok", true]);
  };
  rmSync(dirname(linuxCgroupHelper()), { recursive: true, force: true });
  await probe();
  const first = helper();
  assert.deepEqual(staged(), [first], "the new worker uses the main thread's helper and stages none itself");
  rmSync(first, { recursive: true, force: true });
  await probe();
  await probe();
  assert.notEqual(helper(), first);
  assert.deepEqual(staged(), [helper()], "the main thread staged one replacement, and the worker used it");
});

test("successful preparation clears a transient boundary-creation failure", { skip: process.platform !== "linux" }, (t) => {
  if (!requireContainment(t)) return;
  const original = fs.mkdirSync;
  fs.mkdirSync = () => { throw Object.assign(new Error("transient descriptor failure"), { code: "EMFILE" }); };
  syncBuiltinESMExports();
  try { assert.throws(() => prepareLinuxCgroupLaunch(), /provider was not executed/u); }
  finally { fs.mkdirSync = original; syncBuiltinESMExports(); }
  assert.equal(providerContainmentStatus().reason, "boundary-creation-failed");
  const launch = prepareLinuxCgroupLaunch();
  assert.equal(providerContainmentStatus().reason, "available");
  launch!.boundary.cancelSpawn();
});

test("a missing provider executable still emits its ENOENT ChildProcess error", { skip: process.platform !== "linux" }, async () => {
  const child = spawnAgent({ command: "/nonexistent-wollipog-cgroup-test-provider", args: [], cwd: process.cwd() });
  let error: NodeJS.ErrnoException | undefined;
  const events: string[] = [];
  child.on("spawn", () => events.push("spawn"));
  child.on("exit", () => events.push("exit"));
  child.on("error", (value: NodeJS.ErrnoException) => { events.push("error"); error = value; });
  child.stderr.resume();
  await new Promise<void>((resolve) => child.once("close", () => { events.push("close"); resolve(); }));
  assert.equal(error?.code, "ENOENT");
  assert.equal((error as { path?: string })?.path, "/nonexistent-wollipog-cgroup-test-provider");
  assert.equal(events.filter((event) => event === "error").length, 1);
  assert.ok(events.indexOf("error") < events.indexOf("close"), events.join(","));
  if (child.posixBoundary?.proofStandard === "linux-cgroup-v2") {
    assert.equal(await provenProcessTreeExit(child), true, "wrapper exec failure still settles its tree proof");
  }
  // The containment launcher really spawned and must remain observable for root reaping.
  assert.deepEqual(events.filter((event) => event !== "error"),
    child.posixBoundary?.proofStandard === "linux-cgroup-v2" ? ["spawn", "exit", "close"] : ["close"]);
});

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("fixture did not reach expected state");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface HelperState { state: string; flags: bigint }

function helperState(pid: number): HelperState | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm can contain spaces and parentheses. Fields 3 and 9 are state and task flags.
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).trim().split(/\s+/u);
    return { state: fields[0]!, flags: BigInt(fields[6]!) };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

// exit_notify() publishes EXIT_ZOMBIE (Z), and reaping moves it to EXIT_DEAD (X) before procfs
// drops the entry. Neither state can return to user code.
function helperExited(snapshot: HelperState | undefined): boolean {
  return snapshot === undefined || snapshot.state === "Z" || snapshot.state === "X";
}

function alive(pid: number): boolean {
  return !helperExited(helperState(pid));
}

function describeHelper(snapshot: HelperState | undefined): string {
  if (snapshot === undefined) return "procfs entry gone";
  return `state=${snapshot.state} flags=0x${snapshot.flags.toString(16)} PF_EXITING=${(snapshot.flags & 0x4n) !== 0n}`;
}

function assertHelperExited(snapshot: HelperState | undefined): void {
  assert.ok(helperExited(snapshot), `proof cannot precede the helper's death (${describeHelper(snapshot)})`);
}

async function waitForHelperExit(readState: () => HelperState | undefined): Promise<void> {
  // cgroup_exit() drops populated before exit_notify() publishes EXIT_ZOMBIE. The task is
  // already inside noreturn do_exit(), with PF_EXITING set and its memory/files torn down.
  // Reject anything still able to execute immediately; only kernel teardown may be awaited.
  // See docs/linux-cgroup-exit-proof.md for source references and the observed X-state race.
  await waitUntil(() => {
    const snapshot = readState();
    if (snapshot === undefined || snapshot.state === "Z") return true;
    assert.notEqual(snapshot.flags & 0x4n /* PF_EXITING */, 0n, `proof cannot precede the helper's death (${describeHelper(snapshot)})`);
    return false;
  });
}

for (const state of ["R", "S", "D", "T"]) {
  test(`proof checks reject executable state ${state} before waiting for exit`, async () => {
    let reads = 0;
    await assert.rejects(waitForHelperExit(() => {
      reads++;
      return reads === 1 ? { state, flags: 0n } : undefined;
    }), new RegExp(`proof cannot precede the helper's death \\(state=${state} flags=0x0 PF_EXITING=false\\)`, "u"));
    assert.equal(reads, 1, "a task that could still execute must fail immediately, even if it later exits");
  });
}

for (const state of ["R", "X"]) for (const finalState of ["zombie", "disappeared"] as const) {
  test(`proof checks wait for irreversible kernel exit ${state} to become ${finalState}`, async () => {
    let reads = 0;
    await waitForHelperExit(() => {
      reads++;
      if (reads <= 2) return { state, flags: 0x4n };
      return finalState === "zombie" ? { state: "Z", flags: 0x4n } : undefined;
    });
    assert.ok(reads >= 3, "the pre-zombie exit window must reach an exit-complete observation");
  });
}

for (const finalState of ["dead", "disappeared"] as const) {
  test(`a helper the exit wait saw as a zombie stays exited once it is ${finalState}`, async () => {
    // Reaping can move the zombie to EXIT_DEAD (X) between the wait's read and the final check.
    const reads = [{ state: "Z", flags: 0x4n }, finalState === "dead" ? { state: "X", flags: 0x4n } : undefined];
    let index = 0;
    const readState = () => reads[index++];
    await waitForHelperExit(readState);
    assert.equal(index, 1, "the wait returns on its first zombie observation");
    assertHelperExited(readState());
    assert.equal(index, 2);
  });
}

// The final check follows a zombie or disappearance observation, and exit_state never reverts.
// Any other state, even with PF_EXITING, is not the helper that was proven exited.
for (const [state, flags] of [["R", 0x400100n], ["S", 0x400100n], ["D", 0x400100n], ["T", 0x400100n], ["R", 0x400104n]] as const) {
  test(`the final exit check rejects state ${state} with flags 0x${flags.toString(16)} and reports its procfs evidence`, () => {
    const exiting = (flags & 0x4n) !== 0n;
    assert.throws(() => assertHelperExited({ state, flags }),
      new RegExp(`proof cannot precede the helper's death \\(state=${state} flags=0x${flags.toString(16)} PF_EXITING=${exiting}\\)`, "u"));
  });
}

test("cgroup v2 rejects renaming an owned boundary, preserving removed-path proof", { skip: process.platform !== "linux" }, (t) => {
  if (!requireContainment(t)) return;
  const launch = prepareLinuxCgroupLaunch()!;
  const mount = currentCgroupDirectory(readFileSync("/proc/self/mountinfo", "utf8"), readFileSync("/proc/self/cgroup", "utf8"))!;
  const directory = join(mount.mountPoint, launch.boundary.identity.cgroupPath);
  let renamed = false;
  try {
    try { renameSync(directory, directory + "-renamed"); renamed = true; }
    catch (error) { assert.ok(["EPERM", "EOPNOTSUPP", "EINVAL", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? ""), String(error)); }
    finally { if (renamed) renameSync(directory + "-renamed", directory); }
    assert.equal(renamed, false, "the host kernel must enforce cgroup-v2 non-rename semantics");
  } finally { launch.boundary.cancelSpawn(); }
});

for (const mode of ["detached-controller", "user-owned-shell"] as const) {
  test(`a ${mode} preserves its lifetime and ${mode === "detached-controller" ? "blocks" : "does not block"} provider-HOME handoff`, { skip: process.platform !== "linux", timeout: 60_000 }, async (t) => {
    if (!requireContainment(t)) return;
    const directory = mkdtempSync(join(tmpdir(), "wollipog-passive-cgroup-"));
    const helper = join(directory, "descendant"), pidfile = join(directory, "helper.pid");
    const source = fileURLToPath(new URL("../native/fixtures/cgroup-descendant.c", import.meta.url));
    const compiled = spawnSync("/usr/bin/cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", source, "-o", helper], { encoding: "utf8", timeout: 30_000 });
    assert.equal(compiled.status, 0, compiled.stderr);
    let pid: number | undefined;
    let containment: LinuxCgroupBoundary | undefined;
    t.after(async () => {
      if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* exited */ } }
      await waitUntil(() => providerContainmentEmpty());
      if (containment) assert.equal(await containment.releaseIfEmpty(), true);
      rmSync(directory, { recursive: true, force: true });
    });
    const launch = mode === "detached-controller"
      ? spawnWithLinuxCgroup(helper, ["nondumpable", pidfile], { cwd: directory, detached: true, env: {} })
      : { child: spawnAgent({ command: helper, args: ["nondumpable", pidfile], cwd: directory, trackDescendants: false }) };
    const { child } = launch;
    containment = "containment" in launch ? launch.containment : undefined;
    await new Promise<void>((resolve, reject) => { child.once("close", () => resolve()); child.once("error", reject); });
    await waitUntil(() => { try { return readFileSync(pidfile, "utf8").length > 0; } catch { return false; } });
    pid = Number(readFileSync(pidfile, "utf8"));
    assert.equal(alive(pid), true);
    const identity = providerContainmentIdentity()!;
    const member = readFileSync(`/proc/${pid}/cgroup`, "utf8").includes(`/${identity.cgroupPath}/`);
    assert.equal(member, mode === "detached-controller", "detached provider processes are contained; ordinary user daemons are outside provider ownership");
    assert.equal(providerContainmentEmpty(), mode === "user-owned-shell", "only provider-HOME users participate in shutdown's boundary proof");
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    assert.equal(alive(pid), true, "root close must not turn a user-owned/detached lifetime into killing cleanup");
    process.kill(pid, "SIGKILL"); pid = undefined;
    await waitUntil(() => providerContainmentEmpty());
  });
}

test("ordinary user shells still open when provider leaf creation fails", { skip: process.platform !== "linux" }, async (t) => {
  if (!requireContainment(t)) return;
  const original = fs.mkdirSync;
  let failures = 0;
  fs.mkdirSync = ((directory, ...args) => {
    if (String(directory).includes("/provider-")) {
      failures++; throw Object.assign(new Error("test cgroup limit"), { code: "ENOSPC" });
    }
    return original(directory, ...args);
  }) as typeof fs.mkdirSync;
  syncBuiltinESMExports();
  try {
    assert.throws(() => spawnAgent({ command: process.execPath, args: ["-e", ""], cwd: process.cwd() }), /provider containment unavailable/u);
    assert.equal(failures, 1, "the provider admission failure is real");
    const shell = spawnAgent({ command: process.execPath, args: ["-e", "process.stdout.write('shell-open')"], cwd: process.cwd(), trackDescendants: false });
    let output = ""; shell.stdout.on("data", (chunk) => { output += String(chunk); });
    await new Promise<void>((resolve, reject) => { shell.once("close", () => resolve()); shell.once("error", reject); });
    assert.equal(output, "shell-open");
    assert.equal(shell.posixBoundary, undefined);
    assert.equal(failures, 1, "ordinary shells never request a provider leaf");
  } finally { fs.mkdirSync = original; syncBuiltinESMExports(); }
});

for (const mode of ["detached", "nondumpable", "term", "delayed-admission"]) {
  test(`Linux cgroup contains and reaps a ${mode} setsid helper before lease-release proof`, { skip: process.platform !== "linux" }, async (t) => {
    if (!requireContainment(t)) return;
    const parentIdentity = providerContainmentIdentity()!;
    const directory = mkdtempSync(join(tmpdir(), "wollipog-cgroup-test-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const helper = join(directory, "descendant");
    const source = fileURLToPath(new URL("../native/fixtures/cgroup-descendant.c", import.meta.url));
    const compiled = spawnSync("/usr/bin/cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", source, "-o", helper], { encoding: "utf8", timeout: 30_000 });
    assert.equal(compiled.status, 0, compiled.stderr);
    const unrelated = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    t.after(() => unrelated.kill("SIGKILL"));
    const ledger = new ProviderProcessLedger();
    const pidfile = join(directory, "helper.pid");
    const child = ledger.record(spawnAgent({ command: helper, args: [mode === "delayed-admission" ? "detached" : mode, pidfile], cwd: directory, descendantOwner: ledger.owner }));
    t.after(async () => { await child.posixBoundary?.terminate(); });
    if (mode === "delayed-admission") {
      const unblockAt = performance.now() + 6_000;
      while (performance.now() < unblockAt) { /* queue the admission ack behind an event-loop stall */ }
    }
    await new Promise<void>((resolve, reject) => { child.once("close", () => resolve()); child.once("error", reject); });
    await waitUntil(() => { try { return readFileSync(pidfile, "utf8").trim().length > 0; } catch { return false; } });
    const pid = Number(readFileSync(pidfile, "utf8").trim());
    assert.ok(alive(pid));
    assert.equal(child.posixBoundary?.proofStandard, "linux-cgroup-v2");
    const leaf = child.posixBoundary!.containmentIdentity!;
    assert.equal(leaf.bootId, parentIdentity.bootId);
    assert.ok(leaf.cgroupPath.startsWith(parentIdentity.cgroupPath + "/"));
    assert.notEqual(leaf.inode, parentIdentity.inode);
    assert.match(readFileSync(`/proc/${pid}/cgroup`, "utf8"), new RegExp(`/${leaf.cgroupPath}\\n`, "u"));
    if (mode !== "nondumpable") assert.equal(readFileSync(`/proc/${pid}/environ`).length, 0, "the escaped helper scrubbed all markers");
    else if (process.getuid?.() !== 0) assert.throws(() => readFileSync(`/proc/${pid}/environ`), { code: "EACCES" });
    assert.equal(await ledger.prove({ terminate: false }), false, "early non-killing proof retains the lease while the helper lives");
    if (mode === "detached") assert.equal(await provenProcessTreeExit(child), true, "early per-process proof reaps the same boundary");
    else assert.deepEqual(await Promise.all(terminatePosixProcessBoundaries(ledger.owner)), [true], "shutdown uses the same boundary proof");
    await waitForHelperExit(() => helperState(pid));
    assertHelperExited(helperState(pid));
    if (mode === "term") assert.equal(readFileSync(pidfile + ".term", "utf8"), "term", "a retained setsid descendant receives TERM before forced cleanup");
    assert.equal(await ledger.prove({ terminate: true }), true);
    assert.equal(unrelated.exitCode, null, "unrelated same-user processes are untouched");
    assert.equal(await waitForPendingKills(10_000), true);
  });
}
