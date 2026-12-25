import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { discoverNodeTests, nodeTestInventory, planNodeTests, profile, schedulingProfile, shardNodeTests, NODE_TEST_GLOBS } from "./node-test-plan.mjs";
import { parseTiming } from "./ci-timing.mjs";

test("partition union equals independent root discovery with no overlap or lost new files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "node-test-inventory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const examples = [
    "apps/new/src/deep/new.test.ts", "apps/new/src/new.test.tsx", "apps/new/scripts/deep/new.test.mjs",
    "packages/new/src/deep/new.test.ts", "packages/new/src/new.test.tsx", "scripts/deep/new.test.mjs",
    profile.fastFiles[0],
  ];
  for (const file of [...examples, "apps/new/e2e/new.spec.ts", "scripts/fixture.mjs",
    "apps/new/node_modules/vendor/src/vendored.test.ts", "packages/new/node_modules/vendor/src/vendored.test.ts",
    "scripts/node_modules/vendor/nested.test.mjs"]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "");
  }
  assert.deepEqual(await discoverNodeTests(root), examples.sort());
  const files = await discoverNodeTests();
  const rootCommand = JSON.parse(readFileSync("package.json", "utf8")).scripts.test;
  assert.deepEqual([...rootCommand.matchAll(/"([^"]+\.test\.[^"]+)"/g)].map(m => m[1]), NODE_TEST_GLOBS);
  const fast = planNodeTests(files, "fast"), remaining = planNodeTests(files, "remaining");
  assert.deepEqual([...fast, ...remaining].sort(), files);
  assert.equal(new Set([...fast, ...remaining]).size, files.length);
  assert.deepEqual(planNodeTests([...files, ...files]).sort(), files);
  for (const file of examples.filter(file => !profile.fastFiles.includes(file))) {
    assert.ok(planNodeTests([file], "remaining").includes(file));
    assert.deepEqual(nodeTestInventory([file]), [{ file, full: true, partition: "remaining" }]);
  }
  assert.throws(() => planNodeTests(files, "typo"), /Unknown Node suite/);
});

test("the largest measured costs run first without changing membership or worker count", async () => {
  const files = await discoverNodeTests();
  const ordered = planNodeTests(files);
  assert.deepEqual(ordered.slice(0, schedulingProfile.slowestFiles.length), schedulingProfile.slowestFiles.map(row => row.file));
  assert.deepEqual(ordered.sort(), files);
  assert.equal(new Set(profile.fastFiles).size, profile.fastFiles.length);
  for (const file of profile.fastFiles) assert.ok(files.includes(file), `stale fast-file entry: ${file}`);
});

test("CI shards partition every planned suite exactly, including new unmeasured files", async () => {
  const files = await discoverNodeTests();
  for (const suite of ["full", "fast", "remaining"]) for (const total of [1, 2, 3, 4, 5]) {
    const planned = planNodeTests(files, suite);
    const shards = Array.from({ length: total }, (_, index) => shardNodeTests(planned, `${index + 1}/${total}`));
    // Coverage parity: every planned file runs in exactly one shard, in the plan's order.
    assert.deepEqual(shards.flat().sort(), [...planned].sort(), `${suite} ${total}: union must equal the plan`);
    assert.equal(new Set(shards.flat()).size, planned.length, `${suite} ${total}: shards must be disjoint`);
    for (const shard of shards) assert.deepEqual(shard, planned.filter((file) => shard.includes(file)));
    const measured = new Set(schedulingProfile.slowestFiles.map(row => row.file));
    const sizes = shards.map((shard) => shard.filter(file => !measured.has(file)).length);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `${suite} ${total}: unmeasured files must stay balanced`);
  }
  const measured = schedulingProfile.slowestFiles.map((row) => row.file);
  const newFiles = ["new-a.test.ts", "new-b.test.ts", "new-c.test.ts", "new-d.test.ts"];
  for (const total of [1, 2, 4, 6]) {
    const plan = planNodeTests([...measured, ...newFiles]);
    const shards = Array.from({ length: total }, (_, i) => shardNodeTests(plan, `${i + 1}/${total}`));
    assert.deepEqual(shards.flat().sort(), [...plan].sort());
    assert.deepEqual(shards, Array.from({ length: total }, (_, i) => shardNodeTests(plan, `${i + 1}/${total}`)), "deterministic allocation");
    assert.deepEqual(shards.map(shard => shard.filter(file => newFiles.includes(file))),
      Array.from({ length: total }, (_, i) => newFiles.filter((_, n) => n % total === i)));
  }
  for (const shard of [undefined, "", "0/3", "4/3", "1/0", "1", "-1/3", "1/3/3", "a/3", "01/3"])
    assert.throws(() => shardNodeTests(measured, shard), /Invalid Node test shard/, String(shard));
});

test("measured-load allocation removes the dominant-file imbalance across four shards", async () => {
  const files = await discoverNodeTests();
  const costs = new Map(schedulingProfile.slowestFiles.map(row => [row.file, row.durationMs]));
  assert.equal(costs.size, schedulingProfile.slowestFiles.length);
  for (const [file, cost] of costs) {
    assert.ok(files.includes(file), `stale scheduling entry: ${file}`);
    assert.ok(Number.isFinite(cost) && cost > 0, file);
  }
  const loads = (plan, total) => Array.from({ length: total }, (_, i) => shardNodeTests(plan, `${i + 1}/${total}`)
    .reduce((sum, file) => sum + (costs.get(file) ?? 0), 0));
  const oldProfile = JSON.parse(readFileSync("docs/ci-node-profile-shards-2026-11-10.json", "utf8"));
  const oldCosts = new Map(oldProfile.slowestFiles.map(row => [row.file, row.durationMs]));
  const previous = [...files].sort((a, b) => (oldCosts.get(b) ?? 0) - (oldCosts.get(a) ?? 0) || a.localeCompare(b, "en"));
  const snake = (plan, i) => plan.filter((_, n) => (n % 8 < 4 ? n % 8 : 7 - n % 8) === i);
  const before = Array.from({ length: 4 }, (_, i) => snake(previous, i).reduce((sum, file) => sum + (costs.get(file) ?? 0), 0));
  const after = loads(planNodeTests(files), 4);
  assert.ok(Math.max(...after) - Math.min(...after) < 20_000, `measured load imbalance: ${after}`);
  assert.ok(Math.max(...after) < Math.max(...before) * 0.85, `expected improvement over ${before}`);
  // Allocation is based on measured cost even if a caller supplies a different order; each
  // returned shard still preserves that caller's execution order.
  const reversed = [...planNodeTests(files)].reverse();
  for (let i = 1; i <= 4; i++) {
    const expected = shardNodeTests(planNodeTests(files), `${i}/4`).filter(file => costs.has(file)).sort();
    assert.deepEqual(shardNodeTests(reversed, `${i}/4`).filter(file => costs.has(file)).sort(), expected);
  }
});

const runner = pathToFileURL(resolve("scripts/test-node.mjs")).href;
function fixture(t, source) {
  const root = mkdtempSync(join(tmpdir(), "node-test-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "fixture.test.mjs");
  writeFileSync(file, source);
  return file;
}
function childArgs(files, options = {}) {
  const entry = join(dirname(files[0]), "entry.mjs");
  // An eval entry is inherited by Node's file workers and would recurse. Use a
  // real entry file, just as the public command does.
  writeFileSync(entry, `delete process.env.NODE_TEST_CONTEXT; const {runNodeTests}=await import(${JSON.stringify(runner)}); await runNodeTests(${JSON.stringify(files)},${JSON.stringify({ concurrency: 1, timeout: 2000, ci: true, ...options })});`);
  return [entry];
}

function nativeRun(file, timeout) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ["--test", `--test-timeout=${timeout}`, file], { env, encoding: "utf8", timeout: 10_000 });
}

test("the native runner preserves assertion failures, process isolation and a single safe summary", (t) => {
  const first = fixture(t, 'import {test} from "node:test"; test("first",()=>{ globalThis.privateFixture=true; });');
  const second = fixture(t, 'import {test} from "node:test"; import assert from "node:assert/strict"; test("isolated",()=>assert.equal(globalThis.privateFixture,undefined)); test("failure",()=>assert.fail("expected failure"));');
  const result = spawnSync(process.execPath, childArgs([first, second]), { encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 1, result.stderr);
  const summaries = result.stdout.split("\n").map(parseTiming).filter(Boolean);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].count, 3);
  assert.equal(summaries[0].failed, 1);
});

test("a hung async test fails with the native engine's after-hook behavior", (t) => {
  const source = 'import {test} from "node:test"; import {writeFileSync} from "node:fs"; test("hang",async(t)=>{ const handle=setInterval(()=>{},100); t.after(()=>{clearInterval(handle);writeFileSync(import.meta.filename+".after","cleaned")}); await new Promise(()=>{}); });';
  const file = fixture(t, source), nativeFile = fixture(t, source);
  const result = spawnSync(process.execPath, childArgs([file], { timeout: 200 }), { encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /timed out/);
  const native = nativeRun(nativeFile, 200);
  assert.equal(native.status, result.status, native.stdout + native.stderr);
  assert.equal(existsSync(file + ".after"), existsSync(nativeFile + ".after"));
  if (existsSync(file + ".after")) assert.equal(readFileSync(file + ".after", "utf8"), "cleaned");
});

test("a long file preserves the native engine's file versus per-test timeout scope", (t) => {
  const file = fixture(t, 'import {test} from "node:test"; for(let i=0;i<4;i++)test(String(i),()=>new Promise(resolve=>setTimeout(resolve,150)));');
  const result = spawnSync(process.execPath, childArgs([file], { timeout: 400 }), { encoding: "utf8", timeout: 10_000 });
  // Node 22.13 applies a file deadline here; Node 24 only bounds each test.
  // Compare against the actual CLI on the running engine instead of assuming
  // one engine's semantics or silently broadening the older engine's bound.
  const native = nativeRun(file, 400);
  assert.equal(result.status, native.status, result.stdout + result.stderr + native.stdout + native.stderr);
});

test("failing TODO tests preserve the native CLI's successful exit status", (t) => {
  const file = fixture(t, 'import {test} from "node:test"; import assert from "node:assert/strict"; test("expected failure",{todo:true},()=>assert.fail("expected"));');
  const result = spawnSync(process.execPath, childArgs([file]), { encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const native = nativeRun(file, 2000);
  assert.equal(native.status, result.status, native.stdout + native.stderr);
});

test("SIGTERM aborts native file workers and keeps an interrupted exit code", {
  timeout: 15_000,
  // Windows terminates abruptly for child.kill("SIGTERM"); it cannot deliver
  // the POSIX handler whose exit code and worker reaping this test exercises.
  skip: process.platform === "win32",
}, async (t) => {
  const file = fixture(t, 'import {test} from "node:test"; import {writeFileSync} from "node:fs"; test("running",async()=>{ writeFileSync(import.meta.filename+".pid",String(process.pid)); await new Promise(()=>setInterval(()=>{},100)); });');
  const child = spawn(process.execPath, childArgs([file], { timeout: 10_000 }), { stdio: "ignore" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  const deadline = Date.now() + 5000;
  let worker;
  while (!worker && Date.now() < deadline) {
    try { worker = Number(readFileSync(file + ".pid", "utf8")); } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  assert.ok(worker, "worker must start before interrupting");
  child.kill("SIGTERM");
  assert.equal((await exited)[0], 143);
  // Abort requests the native worker's termination; its exit can follow the
  // launcher's exit event. Allow scheduling/reaping to finish within a bound.
  const reapDeadline = Date.now() + 5000;
  for (;;) {
    try { process.kill(worker, 0); }
    catch (error) { if (error.code === "ESRCH") break; throw error; }
    assert.ok(Date.now() < reapDeadline, "interrupted worker must exit within five seconds");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.throws(() => process.kill(worker, 0), { code: "ESRCH" });
});
