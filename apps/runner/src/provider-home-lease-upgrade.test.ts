import assert from "node:assert/strict";
import { spawn, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { interceptSpawnSyncForTest, spawnSync } from "@wollipog/test-support/bounded-child-process";
import { ProviderHomeLeaseRegistry } from "./provider-home-lease.js";
import { LeaseIoError, observeLeaseIoRunsForTest, readLeaseIoSnapshot, type LeaseIoRun } from "./provider-home-lease-io.js";
import { WINDOWS_LEASE_IO_TYPES } from "./provider-home-lease-windows-io.js";
import { WSL_SKILLS_HELPER } from "./wsl-skills-helper.js";

const owner = "a".repeat(64);
const missingPid = 2_147_483_647;

function helperHandoff(home: string) {
  const end = WSL_SKILLS_HELPER.lastIndexOf("\ntry:\n    main(bounded_json())");
  assert.ok(end > 0);
  const helper = spawnSync("python3", ["-c", `${WSL_SKILLS_HELPER.slice(0, end)}\nhome_fd,_=open_root(os.environ["HOME"])\nlease=acquire_lease(home_fd,"${owner}")\nrelease_lease(lease)\nos.close(home_fd)\n`],
    { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 30_000 });
  assert.equal(helper.status, 0, helper.stderr);
}

function legacyFixture(t: TestContext, transitions: number, holder = missingPid) {
  let parent = tmpdir();
  try { if (statfsSync("/dev/shm").bavail * statfsSync("/dev/shm").bsize > 64 * 1024 * 1024) parent = "/dev/shm"; } catch { /* portable fallback */ }
  const home = mkdtempSync(join(parent, "wollipog-legacy-upgrade-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, ".agent-manager", "provider-home-leases-v1");
  const lock = join(root, "mutable-home.lock");
  mkdirSync(lock, { recursive: true, mode: 0o700 });
  let record = { version: 2, state: "active", ownerHash: owner, leaseId: randomUUID(), previousLeaseId: null as string | null,
    previousRecordHash: null as string | null, pid: holder, hostname: hostname(), provider: "claude", createdAt: "2026-10-01T00:00:00.000Z" };
  let raw = `${JSON.stringify(record)}\n`;
  writeFileSync(join(lock, `lease-${record.leaseId}.json`), raw, { mode: 0o600 });
  for (let index = 0; index < transitions; index++) {
    const next = { ...record, state: index % 2 === 0 ? "released" : "active", leaseId: randomUUID(),
      previousLeaseId: record.leaseId, previousRecordHash: createHash("sha256").update(raw).digest("hex") };
    raw = `${JSON.stringify(next)}\n`;
    writeFileSync(join(lock, `next-${record.leaseId}.json`), raw, { mode: 0o600 });
    record = next;
  }
  return { home, root, lock };
}

type HelperReport = {
  calls: Array<LeaseIoRun & { operation: string; deadlineExceeded: boolean }>;
  startup: Array<{ step: HelperStartup; durationMs: number; error: string | undefined; status: number | null }>;
  helperFailure: "deadline-exceeded" | "spawn-error" | "unavailable-before-start" | null;
};
type HelperStartup = "compile" | "probe";
type HelperStart = (operation: string, file: string, options: { timeout?: number | undefined }) => void;
const helperReport = (): HelperReport => ({ calls: [], startup: [], helperFailure: null });
const helperOperations = ["snapshot", "checkpoint", "successor", "mirror"];

/** The two steps that prepare a helper once per process, before any lease request. */
function helperStartup(args: readonly string[], input: unknown): HelperStartup | undefined {
  if (input === WINDOWS_LEASE_IO_TYPES || args.some(arg => arg.endsWith("provider-home-lease-io.c"))) return "compile";
  return args[0] === "--probe" || args.at(-1)?.includes("GetMethod('Probe')") ? "probe" : undefined;
}
const timedOut = (error: unknown): SpawnSyncReturns<string> =>
  ({ pid: 0, output: [], stdout: "", stderr: "", status: null, signal: "SIGKILL", error: error as Error });

/** `run()` reports a helper killed at its deadline and a missing helper with the same public remedy,
 * so record what each fixed-helper call did and which of the two ended `action` (#4189). The
 * operation is the byte after the request's five-byte protocol magic. Only scalar results are
 * printed: never commands, paths, stdout or stderr. */
function withHelperReport(t: TestContext, action: () => void, report = helperReport(), beforeStart?: HelperStart, failStartup?: HelperStartup): void {
  let operation = "unknown", outcome = "failed", preparing = false;
  const restore = interceptSpawnSyncForTest((file, args, options) => {
    const step = preparing ? undefined : helperStartup(args, options.input);
    if (step) {
      // Run the real call here to see its result; the nested call is forwarded unchanged.
      preparing = true;
      const started = performance.now();
      let result: SpawnSyncReturns<string | Buffer>;
      try { result = failStartup === step ? timedOut(Object.assign(new Error("injected deadline"), { code: "ETIMEDOUT" })) : spawnSync(file, args, options); }
      catch (error) { result = timedOut(error); } // The bounded wrapper throws only for a deadline.
      finally { preparing = false; }
      report.startup.push({ step, durationMs: performance.now() - started, error: (result.error as NodeJS.ErrnoException | undefined)?.code, status: result.status });
      return result;
    }
    if (Buffer.isBuffer(options.input) && options.input.subarray(0, 5).equals(Buffer.from("WPLL4"))) {
      operation = helperOperations[options.input[5]!] ?? "unknown";
      beforeStart?.(operation, file, options);
    }
    return undefined;
  });
  observeLeaseIoRunsForTest(run => { report.calls.push({ ...run, operation, deadlineExceeded: run.error === "ETIMEDOUT" }); });
  try { action(); outcome = "passed"; }
  catch (error) {
    const failed = report.calls.filter(run => run.error).at(-1);
    if (failed) report.helperFailure = failed.deadlineExceeded ? "deadline-exceeded" : "spawn-error";
    else if (error instanceof LeaseIoError && error.kind === "unavailable") {
      const startup = report.startup.at(-1)?.error;
      report.helperFailure = startup === "ETIMEDOUT" ? "deadline-exceeded" : startup ? "spawn-error" : "unavailable-before-start";
    }
    throw error;
  } finally {
    observeLeaseIoRunsForTest(); restore();
    // One line: `snapshot 81ms` for an ordinary call, and the reason beside any call that did not finish.
    t.diagnostic(JSON.stringify({ platform: process.platform, outcome, helperFailure: report.helperFailure, helperCalls: report.calls.length,
      helperMs: Math.round(report.calls.reduce((total, run) => total + run.durationMs, 0)), timeoutMs: report.calls[0]?.timeoutMs ?? null,
      deadlinesExceeded: report.calls.filter(run => run.deadlineExceeded).length + report.startup.filter(run => run.error === "ETIMEDOUT").length,
      startup: report.startup.map(run => [`${run.step} ${Math.round(run.durationMs)}ms`, run.error, run.status ? `status ${run.status}` : null].filter(Boolean).join(" ")),
      calls: report.calls.map(run => [`${run.operation} ${Math.round(run.durationMs)}ms`, run.deadlineExceeded && "deadline exceeded", run.error, run.signal,
        run.status ? `status ${run.status}` : null].filter(Boolean).join(" ")) }));
  }
}

// These run first: a prepared helper is kept for the rest of the process.
for (const step of ["compile", "probe"] as const) test(`a deadline in the helper's ${step} step is not reported as a missing helper`, { timeout: 60_000 }, t => {
  const { home } = legacyFixture(t, 0), report = helperReport();
  assert.throws(() => withHelperReport(t, () => { new ProviderHomeLeaseRegistry(owner).acquireHome(home); }, report, undefined, step), /helper unavailable/);
  assert.equal(report.helperFailure, "deadline-exceeded");
  assert.deepEqual([report.startup.at(-1)?.step, report.startup.at(-1)?.error, report.calls.length], [step, "ETIMEDOUT", 0]);
});

for (const transitions of [8, 4096]) test(`an upgrade migrates an in-lock legacy journal with ${transitions} transitions before admitting HOME`, { timeout: 180_000 }, t => {
  const { home, root, lock } = legacyFixture(t, transitions);
  assert.equal(readdirSync(lock).length, transitions + 1);
  withHelperReport(t, () => {
    const registry = new ProviderHomeLeaseRegistry(owner, { onCheckpointFailureForTest: error => { throw error; } });
    assert.equal(registry.acquireHome(home), true);
    assert.equal(JSON.parse(readFileSync(join(root, "mutable-home.recovery.json"), "utf8")).version, 4, "old journals must enter bounded checkpoint storage on the first upgrade");
    assert.ok(readdirSync(root).length + readdirSync(lock).length < 16, "migration must retire only verified history after durable checkpoint selection");
    assert.equal(registry.releaseHome(home), true);
    if (process.platform === "linux") helperHandoff(home);
    const replacement = new ProviderHomeLeaseRegistry("b".repeat(64));
    assert.equal(replacement.acquireHome(home), true, "an orderly upgrade handoff preserves account usability");
    assert.equal(replacement.releaseHome(home), true);
  });
});

const nativeHelperOnly = { skip: process.platform === "win32" ? "PowerShell, not a helper file, is started on Windows" : false, timeout: 60_000 };

test("a helper killed at its deadline is reported as a deadline, not a missing helper", nativeHelperOnly, t => {
  const { home } = legacyFixture(t, 8);
  // Hold the first checkpoint call at its first boundary, and shorten only that call's deadline.
  const registry = new ProviderHomeLeaseRegistry(owner, { onCheckpointFailureForTest: error => { throw error; },
    nativeCheckpointBarrierForTest: { boundary: "before-guard", marker: join(home, "held") } });
  const report = helperReport();
  assert.throws(() => withHelperReport(t, () => { registry.acquireHome(home); }, report,
    (operation, _file, options) => { if (operation === "checkpoint") options.timeout = 1_000; }), /helper unavailable/);
  assert.equal(report.helperFailure, "deadline-exceeded");
  const killed = report.calls.at(-1)!;
  assert.deepEqual([killed.operation, killed.error, killed.signal, killed.status], ["checkpoint", "ETIMEDOUT", "SIGKILL", null]);
  assert.ok(killed.durationMs >= 990, `killed after ${killed.durationMs} ms`);
  assert.deepEqual(report.calls.slice(0, -1).filter(run => run.deadlineExceeded), []);
});

for (const missing of ["before its next use is verified", "between verification and start"] as const) test(`a helper missing ${missing} is not reported as a deadline`, nativeHelperOnly, t => {
  const { home } = legacyFixture(t, 8);
  let staged = "";
  const started = helperReport();
  withHelperReport(t, () => { readLeaseIoSnapshot(join(realpathSync(home), ".agent-manager", "provider-home-leases-v1")); }, started, (_operation, file) => { staged = file; });
  assert.equal(started.helperFailure, null);
  // Move the exact staged file aside and back: its inode and bytes stay valid for later tests.
  const aside = mkdtempSync(join(dirname(dirname(staged)), "wollipog-legacy-upgrade-helper-"));
  const hide = () => renameSync(staged, join(aside, "helper"));
  t.after(() => rmSync(aside, { recursive: true, force: true }));
  const report = helperReport(), early = missing === "before its next use is verified";
  if (early) hide();
  try {
    assert.throws(() => withHelperReport(t, () => { new ProviderHomeLeaseRegistry(owner, { onCheckpointFailureForTest: error => { throw error; } }).acquireHome(home); },
      report, early ? undefined : hide), /helper unavailable/);
  } finally { if (!existsSync(staged)) renameSync(join(aside, "helper"), staged); }
  assert.equal(report.helperFailure, early ? "unavailable-before-start" : "spawn-error");
  assert.deepEqual(report.calls.map(run => [run.error, run.deadlineExceeded]), early ? [] : [["ENOENT", false]]);
});

test("a maximal legacy journal held by a live owner remains untouched during upgrade", { timeout: 180_000 }, t => {
  const { home, lock } = legacyFixture(t, 4096, process.pid);
  const before = new Map(readdirSync(lock).map(name => [name, readFileSync(join(lock, name), "utf8")]));
  assert.throws(() => new ProviderHomeLeaseRegistry(owner).acquireHome(home), /already in use/);
  assert.deepEqual(new Map(readdirSync(lock).map(name => [name, readFileSync(join(lock, name), "utf8")])), before);
});

test("a version-1 lease migrates without discarding its retained ownership proof", t => {
  const { home, root, lock } = legacyFixture(t, 0);
  const genesis = readdirSync(lock)[0]!;
  const original = JSON.parse(readFileSync(join(lock, genesis), "utf8"));
  const raw = `${JSON.stringify({ version: 1, ownerHash: owner, leaseId: original.leaseId, pid: missingPid,
    hostname: hostname(), provider: "claude", createdAt: original.createdAt })}\n`;
  rmSync(join(lock, genesis)); writeFileSync(join(lock, "lease.json"), raw, { mode: 0o600 });
  const registry = new ProviderHomeLeaseRegistry(owner, { onCheckpointFailureForTest: error => { throw error; } });
  assert.equal(registry.acquireHome(home), true);
  assert.equal(readFileSync(join(lock, "lease.json"), "utf8"), raw);
  assert.equal(JSON.parse(readFileSync(join(root, "mutable-home.recovery.json"), "utf8")).version, 4);
  assert.equal(registry.releaseHome(home), true);
  if (process.platform === "linux") helperHandoff(home);
});

test("a guarded legacy canonical anchor can be mirrored without conflicting with its own pin", { timeout: 120_000 }, t => {
  const { home, root, lock } = legacyFixture(t, 0);
  const genesis = readdirSync(lock).find(name => name.startsWith("lease-"))!;
  let record = { ...JSON.parse(readFileSync(join(lock, genesis), "utf8")), recoveredEntriesHash: createHash("sha256").update("[]").digest("hex") };
  let raw = `${JSON.stringify(record)}\n`;
  writeFileSync(join(lock, genesis), raw, { mode: 0o600 });
  const anchor = join(root, "mutable-home.recovery.json");
  renameSync(join(lock, genesis), anchor);
  linkSync(anchor, join(lock, genesis)); linkSync(anchor, join(lock, "checkpoint.json"));
  writeFileSync(join(lock, "protocol-v4.json"), `${JSON.stringify({ ...record, version: 4, protocol: "bounded-canonical-checkpoint", fenceBackend: process.platform === "win32" ? "lockfileex" : "flock" })}\n`, { mode: 0o600 });
  for (let index = 0; index < 8; index++) {
    const name = `next-${record.leaseId}.json`;
    record = { ...record, recoveredEntriesHash: undefined, state: index % 2 === 0 ? "released" : "active", leaseId: randomUUID(), previousLeaseId: record.leaseId, previousRecordHash: createHash("sha256").update(raw).digest("hex") };
    raw = `${JSON.stringify(record)}\n`;
    writeFileSync(join(root, name), raw, { mode: 0o600 }); linkSync(join(root, name), join(lock, name));
  }
  const registry = new ProviderHomeLeaseRegistry(owner, { onCheckpointFailureForTest: error => { throw error; } });
  assert.equal(registry.acquireHome(home), true);
  assert.equal(registry.releaseHome(home), true);
});

test("an interrupted first migration recovers at every native publication boundary", { timeout: 600_000 }, async t => {
  const boundaries = ["before-guard", "guard-temp-written", "guard-file-durable", "guard-published", "guard-durable",
    "before-candidate", "candidate-written", "candidate-file-durable", "candidate-durable", "before-selection",
    "selection-published", "selection-durable", "before-retire", "after-retire", "retirement-durable",
    ...(process.platform === "win32" ? ["retirement-moved", "retirement-flushed"] : [])];
  for (const boundary of boundaries) {
    const { home, root } = legacyFixture(t, 8);
    const marker = join(home, "ready"), script = join(home, "writer.mts");
    writeFileSync(script, `import{ProviderHomeLeaseRegistry}from${JSON.stringify(new URL("./provider-home-lease.ts", import.meta.url).href)};new ProviderHomeLeaseRegistry(${JSON.stringify(owner)},{nativeCheckpointBarrierForTest:{boundary:${JSON.stringify(boundary)},marker:${JSON.stringify(marker)}}}).acquireHome(${JSON.stringify(home)});`);
    const child = spawn(process.execPath, ["--import", "tsx", script], { stdio: ["ignore", "pipe", "pipe"] });
    let output = ""; child.stdout.on("data", b => { output += b; }); child.stderr.on("data", b => { output += b; });
    const closed = new Promise(resolve => child.once("close", resolve));
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    const deadline = performance.now() + 60_000;
    while (!existsSync(marker)) {
      assert.equal(child.exitCode, null, `${boundary}: ${output}`);
      assert.ok(performance.now() < deadline, `${boundary}: ${output}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.throws(() => new ProviderHomeLeaseRegistry(owner).acquireHome(home), /already in use/, boundary);
    child.kill("SIGKILL"); await closed;
    const next = new ProviderHomeLeaseRegistry(owner, { onCheckpointFailureForTest: error => { throw error; } });
    const recoveryDeadline = performance.now() + 5_000;
    for (;;) {
      try { assert.equal(next.acquireHome(home), true, boundary); break; }
      catch (error) {
        if (!(error instanceof Error) || !error.message.includes("publication is in progress") || performance.now() >= recoveryDeadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    assert.equal(next.releaseHome(home), true, boundary);
    assert.equal(JSON.parse(readFileSync(join(root, "mutable-home.recovery.json"), "utf8")).version, 4, boundary);
    t.diagnostic(`${process.platform}: first migration recovered at ${boundary}`);
  }
});

test("an unselected migration fence stays busy instead of entering partial-journal recovery", { skip: process.platform === "win32", timeout: 30_000 }, async t => {
  const { home, lock } = legacyFixture(t, 8);
  const record = JSON.parse(readFileSync(join(lock, readdirSync(lock).find(name => name.startsWith("lease-"))!), "utf8"));
  const guard = join(lock, "protocol-v4.json"), marker = join(home, "fence-ready");
  writeFileSync(guard, `${JSON.stringify({ ...record, version: 4, protocol: "bounded-canonical-checkpoint", fenceBackend: "flock" })}\n`, { mode: 0o600 });
  const before = new Map(readdirSync(lock).map(name => [name, readFileSync(join(lock, name), "utf8")]));
  const holder = spawn("python3", ["-c", `import fcntl,time\nf=open(${JSON.stringify(guard)},'rb')\nfcntl.flock(f,fcntl.LOCK_EX)\nopen(${JSON.stringify(marker)},'w').write('ready')\ntime.sleep(25)\n`], { stdio: ["ignore", "pipe", "pipe"] });
  const closed = new Promise(resolve => holder.once("close", resolve));
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL"); });
  const deadline = performance.now() + 10_000;
  while (!existsSync(marker)) {
    assert.equal(holder.exitCode, null); assert.ok(performance.now() < deadline);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.throws(() => new ProviderHomeLeaseRegistry(owner).acquireHome(home), /publication is in progress/);
  assert.deepEqual(new Map(readdirSync(lock).map(name => [name, readFileSync(join(lock, name), "utf8")])), before);
  holder.kill("SIGKILL"); await closed;
  const registry = new ProviderHomeLeaseRegistry(owner);
  assert.equal(registry.acquireHome(home), true);
  assert.equal(registry.releaseHome(home), true);
});

/** Start a writer that stops at `boundary`; the result kills it there. */
async function pauseWriter(t: TestContext, home: string, boundary: string) {
  const marker = join(home, `ready-${randomUUID()}`), script = join(home, `writer-${randomUUID()}.mts`);
  writeFileSync(script, `import{ProviderHomeLeaseRegistry}from${JSON.stringify(new URL("./provider-home-lease.ts", import.meta.url).href)};const r=new ProviderHomeLeaseRegistry(${JSON.stringify(owner)},{nativeCheckpointBarrierForTest:{boundary:${JSON.stringify(boundary)},marker:${JSON.stringify(marker)}}});const until=performance.now()+5000;for(;;){try{r.acquireHome(${JSON.stringify(home)});break}catch(e){if(!String(e).includes('publication is in progress')||performance.now()>=until)throw e;await new Promise(r=>setTimeout(r,20))}}`);
  const child = spawn(process.execPath, ["--import", "tsx", script], { stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", b => { output += b; }); child.stderr.on("data", b => { output += b; });
  const closed = new Promise(resolve => child.once("close", resolve));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const deadline = performance.now() + 60_000;
  while (!existsSync(marker)) {
    assert.equal(child.exitCode, null, `${boundary}: ${output}`); assert.ok(performance.now() < deadline, `${boundary}: ${output}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return async () => { child.kill("SIGKILL"); await closed; };
}

/** A killed writer's helper leaves the fence only once it notices, so allow a short catch-up. */
async function acquireAfterInterruption(registry: ProviderHomeLeaseRegistry, home: string) {
  const deadline = performance.now() + 5_000;
  for (;;) {
    try { assert.equal(registry.acquireHome(home), true); break; }
    catch (error) {
      if (!(error instanceof Error) || !error.message.includes("publication is in progress") || performance.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
}

test("repeated first-migration interruptions preserve the original candidate until durable selection", { timeout: 300_000 }, async t => {
  const { home, root, lock } = legacyFixture(t, 8);
  const first = await pauseWriter(t, home, "candidate-durable");
  const candidate = join(root, ".mutable-home.checkpoint.pending");
  let candidateBytes: Buffer, identity: ReturnType<typeof statSync>, history: Map<string, Buffer>;
  try {
    candidateBytes = readFileSync(candidate); identity = statSync(candidate);
    history = new Map(readdirSync(lock).map(name => [name, readFileSync(join(lock, name))]));
  } finally { await first(); }
  for (let attempt = 0; attempt < 2; attempt++) {
    const stop = await pauseWriter(t, home, "before-selection");
    try {
      assert.deepEqual(readFileSync(candidate), candidateBytes, "a verified unselected candidate must survive catch-up unchanged");
      assert.equal(statSync(candidate).ino, identity.ino); assert.equal(statSync(candidate).dev, identity.dev);
      assert.equal(existsSync(join(root, ".mutable-home.retired")), false, "retirement cannot precede the first selected anchor");
      assert.equal(existsSync(join(root, "mutable-home.recovery.json")), false);
      for (const [name, bytes] of history) assert.deepEqual(readFileSync(join(lock, name)), bytes, name);
    } finally { await stop(); }
  }
  const registry = new ProviderHomeLeaseRegistry(owner, { onCheckpointFailureForTest: error => { throw error; } });
  await acquireAfterInterruption(registry, home);
  assert.equal(registry.releaseHome(home), true);
});

test("a selected manifest recovers from any subset of its retired records and one at the alias", { timeout: 60_000 }, async t => {
  // Retirement renames are not flushed one by one, so recovery must not depend on which of them,
  // or in what order, are found done (#4189).
  const { home, root, lock } = legacyFixture(t, 24);
  await (await pauseWriter(t, home, "before-retire"))();
  const alias = join(root, ".mutable-home.retired"), anchor = join(root, "mutable-home.recovery.json");
  const retired: Array<{ directory: string; name: string }> = JSON.parse(readFileSync(anchor, "utf8")).checkpoint.retired;
  const present = retired.map(entry => join(entry.directory === "root" ? root : lock, entry.name)).filter(path => existsSync(path));
  assert.ok(present.length >= 24, `${present.length} retired records remain`);
  for (const path of present.filter((_path, index) => index % 3 === 1)) rmSync(path);
  renameSync(present[5]!, alias);
  assert.ok(existsSync(present[0]!) && !existsSync(present[1]!) && existsSync(present[2]!), "the finished records are not a prefix");
  const registry = new ProviderHomeLeaseRegistry(owner, { onCheckpointFailureForTest: error => { throw error; } });
  await acquireAfterInterruption(registry, home);
  assert.equal(registry.releaseHome(home), true);
  assert.deepEqual(present.filter(path => existsSync(path)), [], "every listed record is retired");
  const replacement = new ProviderHomeLeaseRegistry("b".repeat(64));
  assert.equal(replacement.acquireHome(home), true);
  assert.equal(replacement.releaseHome(home), true);
});

type HelperEdit = [from: string, to: string];

/** The real Windows helper source, changed in memory to append one line per checkpoint call that
 * selects or retires anything: `+`/`-` alias present or absent at the start; `S` a checkpoint
 * selected; `R` a record renamed onto the alias, either followed by `n` if the renamed handle was not
 * write-through; `a`/`f` a flush of the alias or of another file; `h` the fence released while the
 * alias was still held. */
function tracedWindowsHelper(...defect: HelperEdit[]): string {
  const trace: HelperEdit[] = [
    ["  static void Need(bool value,", `  static string trace="";static readonly Dictionary<SafeFileHandle,bool> through=new Dictionary<SafeFileHandle,bool>();
  static SafeFileHandle TracedOpen(string path,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template){var opened=CreateFileW(path,access,share,security,creation,flags,template);lastError=Marshal.GetLastWin32Error();if((access&DELETE)!=0)through[opened]=(flags&WRITE_THROUGH)!=0;return opened;}
  static int lastError;
  static bool IsAlias(SafeFileHandle handle){if(!Exists(0,ALIAS))return false;using(var alias=Open(PathFor(0,ALIAS),false,false,false,true))return SameFile(Info(alias),Info(handle));}
  static void Need(bool value,`],
    ["handle=CreateFileW(path,access,", "handle=TracedOpen(path,access,"],
    ["if(!handle.IsInvalid)break;int error=Marshal.GetLastWin32Error();", "if(!handle.IsInvalid)break;int error=lastError;"],
    ["static void Flush(SafeFileHandle handle){Alive();", 'static void Flush(SafeFileHandle handle){Alive();trace+=IsAlias(handle)?"a":"f";'],
    ["int result=NtSetInformationFile(", 'trace+=(target==ALIAS?"R":"S")+(through[source]?"":"n");int result=NtSetInformationFile('],
    ["bool copiedOwner=false;Owned(", 'bool copiedOwner=false;trace="";if(operation==1)trace+=Exists(0,ALIAS)?"+":"-";Owned('],
    ["if(guardHandle!=null)guardHandle.Dispose();", `if(retired!=null)trace+="h";if(guardHandle!=null)guardHandle.Dispose();if(trace.IndexOf('S')>=0||trace.IndexOf('R')>=0)File.AppendAllText(Environment.GetEnvironmentVariable("WOLLIPOG_TEST_LEASE_TRACE"),trace+"\\n");`],
  ];
  return [...defect, ...trace].reduce((source, [from, to]) => {
    assert.equal(source.split(from).length, 2, `the Windows helper no longer contains exactly one: ${from}`);
    return source.replace(from, () => to);
  }, WINDOWS_LEASE_IO_TYPES);
}

const blockedByReader = "a reader that permits replacing the alias blocks a selection";
/** What to run after a first migration, which every source runs; `failure` expects that migration to fail. */
type RetirementScene = "growth" | "later" | "reader" | "mirror" | "failure";
const failingFlush: HelperEdit = ["if(unflushed)Flush(retired);", 'if(unflushed)throw new Refusal(1,"injected failure");'];
const heldPastFence = "a failed job holds the alias after releasing the fence";
const retirementDefects: Array<[defect: string, edits: HelperEdit[], scene?: RetirementScene]> = [
  ["a job flushes the alias more than once", [['Barrier("retirement-moved");', 'Barrier("retirement-moved");Flush(source);']]],
  ["a job flushes the alias more than once", [["if(unflushed)Flush(retired);", "if(unflushed){Flush(retired);Flush(retired);}"]]],
  ["a rename is not write-through", [["(write?WRITE_THROUGH:0)", "0"]]],
  ["the last rename is not followed by a flush of the alias", [["if(unflushed)Flush(retired);", ""]]],
  ["the last rename is not followed by a flush of the alias", [["{retired=source;return;}", "{unflushed=false;return;}"]], "mirror"],
  ["an earlier alias is not flushed first", [["    FlushLeftAlias();", "    "]], "later"],
  [blockedByReader, [["if(error==32)return;", ""]], "reader"],
  [heldPastFence, [failingFlush, ["finally{ReleaseRetired();", "finally{"]], "failure"],
];

/** What is wrong with one traced call. A correct one is, for example, `-ffSfRRRa` or `+aRa`. */
function traceDefects(trace: string): string[] {
  const events = trace.replaceAll("n", ""), retirement = events.slice(events.search(/R/u)), retires = events.includes("R");
  const found = [
    trace.includes("n") && "a rename is not write-through",
    events.startsWith("+") && events[1] !== "a" && "an earlier alias is not flushed first",
    retires && !/a[^R]*$/u.test(retirement) && "the last rename is not followed by a flush of the alias",
    (/^\+a{2}/u.test(events) || retires && (retirement.match(/a/gu)?.length ?? 0) > 1) && "a job flushes the alias more than once",
  ].filter(defect => defect !== false);
  if (found.length === 0 && !/^(?:-|\+a)(?:f{1,2}Sf)?(?:R+a)?$/u.test(events)) found.push(`an unexpected trace: ${trace}`);
  return found;
}

test("the retirement trace still matches the Windows helper source and names each defect", () => {
  assert.notEqual(tracedWindowsHelper(), WINDOWS_LEASE_IO_TYPES);
  for (const [, edits] of retirementDefects) tracedWindowsHelper(...edits);
  for (const trace of ["-ffSfRRRa", "+affSfRRRa", "+aRa", "-ffSf"]) assert.deepEqual(traceDefects(trace), [], trace);
  assert.notDeepEqual(traceDefects("-ffSfRRRah"), []);
  for (const [trace, defect] of [["-ffSfRaRaRaa", retirementDefects[0]![0]], ["-ffSfRRRaa", retirementDefects[1]![0]], ["-ffSnfRnRna", retirementDefects[2]![0]],
    ["+affSfRRR", retirementDefects[3]![0]], ["+ffSfRRRa", retirementDefects[5]![0]]] as const) assert.deepEqual(traceDefects(trace), [defect], trace);
});

/** Extend an anchored, released journal far enough that the next acquisition selects a checkpoint. */
function appendTransitions(root: string, lock: string, count: number) {
  let raw = readFileSync(join(root, "mutable-home.recovery.json"), "utf8");
  for (;;) {
    const next = join(root, `next-${JSON.parse(raw).leaseId}.json`);
    if (!existsSync(next)) break;
    raw = readFileSync(next, "utf8");
  }
  let record = JSON.parse(raw);
  assert.equal(record.state, "released");
  for (let index = 0; index < count; index++) {
    const name = `next-${record.leaseId}.json`;
    record = { ...record, recovery: undefined, state: index % 2 === 0 ? "active" : "released", leaseId: randomUUID(), previousLeaseId: record.leaseId, previousRecordHash: createHash("sha256").update(raw).digest("hex") };
    raw = `${JSON.stringify(record)}\n`;
    writeFileSync(join(root, name), raw, { mode: 0o600 }); linkSync(join(root, name), join(lock, name));
  }
}

test("Windows retirement flushes once per job, keeps renames write-through and tolerates a reader", { skip: process.platform !== "win32", timeout: 180_000 }, async t => {
  // The helper is compiled once per process, so every source runs in its own child.
  async function defectsOf(source: string, scenes: RetirementScene[]): Promise<string[]> {
    const small = legacyFixture(t, 8), large = legacyFixture(t, scenes.includes("growth") ? 40 : 0);
    const helper = join(small.home, "helper.cs"), script = join(small.home, "trace.mts"), log = join(small.home, "trace.log");
    writeFileSync(helper, source);
    const from = (name: string) => JSON.stringify(import.meta.resolve(name));
    async function cycle(homes: string[]) {
      writeFileSync(log, "");
      writeFileSync(script, `import{readFileSync}from"node:fs";import{interceptSpawnSyncForTest}from${from("@wollipog/test-support/bounded-child-process")};import{WINDOWS_LEASE_IO_TYPES}from${from("./provider-home-lease-windows-io.ts")};import{ProviderHomeLeaseRegistry}from${from("./provider-home-lease.ts")};
interceptSpawnSyncForTest((_file,_args,options)=>{if(options.input===WINDOWS_LEASE_IO_TYPES)options.input=readFileSync(${JSON.stringify(helper)},"utf8");return undefined;});
for(const home of ${JSON.stringify(homes)}){const registry=new ProviderHomeLeaseRegistry(${JSON.stringify(owner)},{onCheckpointFailureForTest:error=>{throw error;}});if(!registry.acquireHome(home)||!registry.releaseHome(home))throw new Error("lease cycle refused");}`);
      const child = spawn(process.execPath, ["--import", "tsx", script], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WOLLIPOG_TEST_LEASE_TRACE: log } });
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
      let output = ""; child.stdout.on("data", b => { output += b; }); child.stderr.on("data", b => { output += b; });
      const status = await new Promise(resolve => child.once("close", resolve));
      return { status, output, traces: readFileSync(log, "utf8").split("\n").filter(Boolean) };
    }
    if (scenes.includes("failure")) {
      const failed = await cycle([small.home]);
      assert.notEqual(failed.status, 0); assert.match(failed.output, /injected failure/u);
      assert.match(failed.traces.join(" "), /R/u, "records were renamed before the failure");
      return failed.traces.some(trace => trace.includes("h")) ? [heldPastFence] : [];
    }
    const migrated = await cycle(scenes.includes("growth") ? [small.home, large.home] : [small.home]);
    assert.equal(migrated.status, 0, migrated.output);
    const [first, second, ...more] = migrated.traces.filter(trace => trace.includes("S")), renames = (trace = "") => trace.match(/R/gu)?.length ?? 0;
    assert.ok(first && renames(first) >= 8 && Boolean(second) === scenes.includes("growth") && more.length === 0, `one selection per migration: ${migrated.traces.join(" ")}`);
    if (second) assert.ok(renames(second) >= renames(first) + 32, `renames grow with the journal: ${first} ${second}`);
    const found = new Set(migrated.traces.flatMap(traceDefects));
    if (scenes.includes("later")) {
      appendTransitions(small.root, small.lock, 16);
      const later = await cycle([small.home]);
      assert.equal(later.status, 0, later.output);
      assert.equal(later.traces.filter(trace => /^\+.*S/u.test(trace)).length, 1, `one selection with an alias present: ${later.traces.join(" ")}`);
      for (const defect of later.traces.flatMap(traceDefects)) found.add(defect);
    }
    if (scenes.includes("reader")) {
      appendTransitions(small.root, small.lock, 16);
      // Node always shares writing, so hold the alias the way a stricter backup or inspection tool does.
      const alias = join(small.root, ".mutable-home.retired"), held = join(small.home, "held"), quoted = (path: string) => `'${path.replaceAll("'", "''")}'`;
      assert.equal(statSync(alias).nlink, 1, "the alias is the held record's only name");
      const reader = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
        `$ErrorActionPreference='Stop';$f=[IO.File]::Open(${quoted(alias)},'Open','Read','Read,Delete');[IO.File]::WriteAllText(${quoted(held)},'held');Start-Sleep 120`], { stdio: "ignore" });
      const closed = new Promise(resolve => reader.once("close", resolve));
      try {
        const deadline = performance.now() + 30_000;
        while (!existsSync(held)) {
          assert.equal(reader.exitCode, null, "the reader holds the alias"); assert.ok(performance.now() < deadline, "the reader starts");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const blocked = await cycle([small.home]);
        assert.equal(reader.exitCode, null, "the reader held the alias throughout");
        if (blocked.status !== 0) { assert.match(blocked.output, /Windows code 32/u); found.add(blockedByReader); }
        else {
          assert.equal(blocked.traces.filter(trace => /^\+f+S/u.test(trace)).length, 1, `a selection passed the reader: ${blocked.traces.join(" ")}`);
          // Only the flush of the earlier alias may be missing; everything else must still hold.
          for (const defect of blocked.traces.flatMap(trace => traceDefects(trace.replace(/^\+/u, "+a")))) found.add(defect);
        }
      } finally { reader.kill("SIGKILL"); await closed; }
    }
    if (scenes.includes("mirror")) {
      // Leave one listed record under both of its names: after the first rename, the second name is
      // a link to the alias itself and stays, so the job ends without another rename.
      appendTransitions(small.root, small.lock, 16);
      await (await pauseWriter(t, small.home, "before-retire"))();
      const listed: Array<{ directory: string; name: string }> = JSON.parse(readFileSync(join(small.root, "mutable-home.recovery.json"), "utf8")).checkpoint.retired;
      const kept = listed.find(entry => entry.directory === "root" && entry.name.startsWith("next-") && existsSync(join(small.root, entry.name)) && existsSync(join(small.lock, entry.name)))!;
      for (const entry of listed) if (entry.name !== kept.name && entry.name !== ".mutable-home.retired") rmSync(join(entry.directory === "root" ? small.root : small.lock, entry.name), { force: true });
      // The killed writer's helper leaves the fence shortly after its parent.
      for (const deadline = performance.now() + 5_000; ;) {
        try { readLeaseIoSnapshot(realpathSync(small.root)); break; }
        catch (error) { if (performance.now() >= deadline) throw error; await new Promise(resolve => setTimeout(resolve, 20)); }
      }
      const mirrored = await cycle([small.home]);
      assert.equal(mirrored.status, 0, mirrored.output);
      assert.deepEqual([mirrored.traces.length, renames(mirrored.traces[0]), existsSync(join(small.lock, kept.name))], [1, 1, true], `one rename, one kept mirror: ${mirrored.traces.join(" ")}`);
      for (const defect of mirrored.traces.flatMap(traceDefects)) found.add(defect);
    }
    return [...found];
  }
  const cases: Array<[string[], HelperEdit[], RetirementScene[]]> = [[[], [], ["growth", "later", "reader", "mirror"]], [[], [failingFlush], ["failure"]],
    ...retirementDefects.map(([defect, edits, scene]): [string[], HelperEdit[], RetirementScene[]] => [[defect], edits, scene ? [scene] : []])];
  const found = await Promise.all(cases.map(([, edits, scenes]) => defectsOf(tracedWindowsHelper(...edits), scenes)));
  assert.deepEqual(found, cases.map(([expected]) => expected), "the shipped helper has no defect, and each deliberate defect is detected alone");
});
