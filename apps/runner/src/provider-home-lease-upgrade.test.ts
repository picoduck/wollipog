import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  helperFailure: "deadline-exceeded" | "spawn-error" | "missing-before-start" | null;
};
type HelperStart = (operation: string, file: string, options: { timeout?: number | undefined }) => void;
const helperReport = (): HelperReport => ({ calls: [], helperFailure: null });
const helperOperations = ["snapshot", "checkpoint", "successor", "mirror"];

/** `run()` reports a helper killed at its deadline and a missing helper with the same public remedy,
 * so record what each fixed-helper call did and which of the two ended `action` (#4189). The
 * operation is the byte after the request's five-byte protocol magic. Only scalar results are
 * printed: never commands, paths, stdout or stderr. */
function withHelperReport(t: TestContext, action: () => void, report = helperReport(), beforeStart?: HelperStart): void {
  let operation = "unknown", outcome = "failed";
  const restore = interceptSpawnSyncForTest((file, _args, options) => {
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
    else if (error instanceof LeaseIoError && error.kind === "unavailable") report.helperFailure = "missing-before-start";
    throw error;
  } finally {
    observeLeaseIoRunsForTest(); restore();
    // One line: `snapshot 81ms` for an ordinary call, and the reason beside any call that did not finish.
    t.diagnostic(JSON.stringify({ platform: process.platform, outcome, helperFailure: report.helperFailure, helperCalls: report.calls.length,
      helperMs: Math.round(report.calls.reduce((total, run) => total + run.durationMs, 0)), timeoutMs: report.calls[0]?.timeoutMs ?? null,
      deadlinesExceeded: report.calls.filter(run => run.deadlineExceeded).length,
      calls: report.calls.map(run => [`${run.operation} ${Math.round(run.durationMs)}ms`, run.deadlineExceeded && "deadline exceeded", run.error, run.signal,
        run.status ? `status ${run.status}` : null].filter(Boolean).join(" ")) }));
  }
}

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
  assert.equal(report.helperFailure, early ? "missing-before-start" : "spawn-error");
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

/** The real Windows helper source, changed in memory to append one line per checkpoint selection:
 * `+`/`-` alias present or absent at the start; `w`/`n` a record opened for a rename with or without
 * write-through; `S` a checkpoint selected; `R` a record renamed onto the alias; `a`/`f` a flush of
 * the alias or of another file. */
function tracedWindowsHelper(...defect: HelperEdit[]): string {
  const trace: HelperEdit[] = [
    ["  static void Need(bool value,", `  static string trace="";
  static SafeFileHandle TracedOpen(string path,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template){if((access&WRITE)!=0&&(access&DELETE)!=0)trace+=(flags&WRITE_THROUGH)!=0?"w":"n";return CreateFileW(path,access,share,security,creation,flags,template);}
  static void Need(bool value,`],
    ["handle=CreateFileW(path,access,", "handle=TracedOpen(path,access,"],
    ["static void Flush(SafeFileHandle handle){Alive();", 'static void Flush(SafeFileHandle handle){Alive();trace+=Path.GetFileName(Final(handle))==ALIAS?"a":"f";'],
    ["int result=NtSetInformationFile(", 'trace+=target==ALIAS?"R":"S";int result=NtSetInformationFile('],
    ["bool copiedOwner=false;Owned(", 'bool copiedOwner=false;trace+=Exists(0,ALIAS)?"+":"-";Owned('],
    ["    finally{if(anchorHandle!=null)anchorHandle.Dispose();if(guardHandle", `    finally{if(trace.IndexOf('S')>=0)File.AppendAllText(Environment.GetEnvironmentVariable("WOLLIPOG_TEST_LEASE_TRACE"),trace+"\\n");if(anchorHandle!=null)anchorHandle.Dispose();if(guardHandle`],
  ];
  return [...defect, ...trace].reduce((source, [from, to]) => {
    assert.equal(source.split(from).length, 2, `the Windows helper no longer contains exactly one: ${from}`);
    return source.replace(from, () => to);
  }, WINDOWS_LEASE_IO_TYPES);
}

const retirementDefects: Record<string, HelperEdit[]> = {
  "flushes grow with the number of records": [['Barrier("retirement-moved");', 'Barrier("retirement-moved");Flush(source);']],
  "a rename is not write-through": [["(write?WRITE_THROUGH:0)", "0"]],
  "the last rename is not followed by a flush of the alias": [['if(FlushAlias())Barrier("retirement-flushed");', ""]],
  "an earlier alias is not flushed before a selection": [["    FlushAlias();\n", ""]],
};

test("the retirement trace still matches the Windows helper source", () => {
  assert.notEqual(tracedWindowsHelper(), WINDOWS_LEASE_IO_TYPES);
  for (const edits of Object.values(retirementDefects)) tracedWindowsHelper(...edits);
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

test("Windows retirement flushes once per job and keeps every rename write-through", { skip: process.platform !== "win32", timeout: 180_000 }, async t => {
  // The helper is compiled once per process, so every source runs in its own child.
  async function defectsOf(source: string): Promise<string[]> {
    const small = legacyFixture(t, 8), large = legacyFixture(t, 40);
    const helper = join(small.home, "helper.cs"), script = join(small.home, "trace.mts"), log = join(small.home, "trace.log");
    writeFileSync(helper, source);
    const from = (name: string) => JSON.stringify(import.meta.resolve(name));
    async function selections(homes: string[]): Promise<string[]> {
      writeFileSync(log, "");
      writeFileSync(script, `import{readFileSync}from"node:fs";import{interceptSpawnSyncForTest}from${from("@wollipog/test-support/bounded-child-process")};import{WINDOWS_LEASE_IO_TYPES}from${from("./provider-home-lease-windows-io.ts")};import{ProviderHomeLeaseRegistry}from${from("./provider-home-lease.ts")};
interceptSpawnSyncForTest((_file,_args,options)=>{if(options.input===WINDOWS_LEASE_IO_TYPES)options.input=readFileSync(${JSON.stringify(helper)},"utf8");return undefined;});
for(const home of ${JSON.stringify(homes)}){const registry=new ProviderHomeLeaseRegistry(${JSON.stringify(owner)},{onCheckpointFailureForTest:error=>{throw error;}});if(!registry.acquireHome(home)||!registry.releaseHome(home))throw new Error("lease cycle refused");}`);
      const child = spawn(process.execPath, ["--import", "tsx", script], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WOLLIPOG_TEST_LEASE_TRACE: log } });
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
      let output = ""; child.stdout.on("data", b => { output += b; }); child.stderr.on("data", b => { output += b; });
      assert.equal(await new Promise(resolve => child.once("close", resolve)), 0, output);
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    }
    const migrations = await selections([small.home, large.home]);
    appendTransitions(small.root, small.lock, 16);
    const later = await selections([small.home]), traces = [...migrations, ...later];
    assert.deepEqual([migrations.length, later.length], [2, 1], `one selection per cycle: ${traces.join(" ")}`);
    const [first, second] = migrations as [string, string], count = (trace: string, events: RegExp) => trace.match(events)?.length ?? 0;
    assert.ok(count(first, /R/gu) >= 8 && count(second, /R/gu) >= count(first, /R/gu) + 32, `renames grow with the journal: ${traces.join(" ")}`);
    assert.ok(later[0]!.startsWith("+"), `the later selection starts with an alias: ${later[0]}`);
    return [
      count(first, /[af]/gu) !== count(second, /[af]/gu) && "flushes grow with the number of records",
      traces.some(trace => trace.includes("n")) && "a rename is not write-through",
      traces.some(trace => !/a[^R]*$/u.test(trace)) && "the last rename is not followed by a flush of the alias",
      !/^\+[^S]*a[^S]*S/u.test(later[0]!) && "an earlier alias is not flushed before a selection",
    ].filter(defect => defect !== false);
  }
  const cases: Array<[string[], HelperEdit[]]> = [[[], []], ...Object.entries(retirementDefects).map(([defect, edits]): [string[], HelperEdit[]] => [[defect], edits])];
  const found = await Promise.all(cases.map(([, edits]) => defectsOf(tracedWindowsHelper(...edits))));
  assert.deepEqual(found, cases.map(([expected]) => expected), "the shipped helper has no defect, and each deliberate defect is detected alone");
});
