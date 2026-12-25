import assert from "node:assert/strict";
import { execFile as callbackExecFile } from "node:child_process";
import { chmodSync, closeSync, constants, mkdtempSync, mkdirSync, openSync, rmSync, writeFileSync, readFileSync, readdirSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { WorktreePool } from "./worktree-pool.js";
import { createWorktree } from "./worktree.js";

const execFile = promisify(callbackExecFile);
function releaseGate(path: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
  try { writeSync(fd, "1"); }
  finally { closeSync(fd); }
}

/** Linux-only gated fixture: bind cleanup to process start time, group and session identity. */
function processIdentity(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return `${fields[2]}:${fields[3]}:${fields[19]}`;
  } catch { return ""; }
}

test("a release whose Git reader has gone fails without blocking", { skip: process.platform !== "linux" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-gone-gate-"));
  try {
    const path = join(root, "release");
    await execFile("mkfifo", [path]);
    await execFile(process.execPath, ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import {openSync, closeSync, constants, writeSync} from 'node:fs';
      const release = ${releaseGate.toString()};
      assert.throws(() => release(${JSON.stringify(path)}), {code:'ENXIO'});
    `], { timeout: 2_000 });
    assert.match(processIdentity(process.pid), /^\d+:\d+:\d+$/u);
    assert.equal(processIdentity(-1), "", "missing identities cannot authorize cleanup signals");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
async function git(repo: string, ...args: string[]): Promise<string> {
  return (await execFile("git", ["-C", repo, ...args])).stdout;
}
async function init(root: string): Promise<string> {
  const repo = join(root, "repo");
  await execFile("git", ["init", "-q", "--initial-branch=main", repo]);
  await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial");
  return repo;
}

test("createWorktree survives an actual pool registration held with empty commondir", { skip: process.platform !== "linux", timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-régistration-"));
  const pool = new WorktreePool({ dataDir: join(root, "data"), warmDebounceMs: 0, minFreeBytes: 0 });
  const previousPath = process.env.PATH;
  let warming: Promise<void> | undefined;
  const reads = new AbortController();
  let held = false;
  let checkoutHeld = false;
  try {
    const repo = await init(root);
    const realGit = (await execFile("which", ["git"])).stdout.trim();
    const library = join(root, "gate.so");
    await execFile("cc", ["-shared", "-fPIC", "-o", library,
      fileURLToPath(new URL("./fixtures/empty-commondir.c", import.meta.url)), "-ldl"]);
    for (const name of ["ready", "release", "retry", "checkout-ready", "checkout-release"]) await execFile("mkfifo", [join(root, name)]);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const wrapper = join(bin, "git");
    writeFileSync(wrapper, `#!${process.execPath}
const {spawn} = require('node:child_process');
const {writeFileSync, readFileSync, existsSync, rmSync} = require('node:fs');
const record = ${JSON.stringify(root)} + '/git-process-' + process.pid;
const identity = ${processIdentity.toString()};
const owner = {wrapperIdentity:identity(process.pid)};
writeFileSync(record, JSON.stringify(owner));
const args = process.argv.slice(2);
if (args.includes('list')) {
  writeFileSync(${JSON.stringify(join(root, "list-env"))}, JSON.stringify({LC_ALL:process.env.LC_ALL, LANGUAGE:process.env.LANGUAGE}));
  const counter = ${JSON.stringify(join(root, "attempts"))};
  const count = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1;
  writeFileSync(counter, String(count));
  if (count === 2) writeFileSync(${JSON.stringify(join(root, "retry"))}, '1');
}
const poolAdd = args.includes('add') && args.includes('--detach');
if (args.includes('list') && (process.env.LC_ALL !== 'C' || process.env.LANGUAGE !== 'C')) {
  process.stderr.write('fatal: Lesen von commondir fehlgeschlagen: Erfolg\\n');
  rmSync(record, {force:true});
  process.exit(128);
}
const child = spawn(${JSON.stringify(realGit)}, args, {stdio:'inherit', detached:true, env: {...process.env,
  ...(poolAdd ? {LD_PRELOAD:${JSON.stringify(library)}, WOLLIPOG_TEST_COMMONDIR_GATE:${JSON.stringify(root)}} : {})}});
if (child.pid) writeFileSync(record, JSON.stringify({...owner, childPid:child.pid, childIdentity:identity(child.pid)}));
const killGroup = () => { if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } };
const timeout = setTimeout(killGroup, 10000);
process.on('SIGTERM', killGroup);
process.on('SIGINT', killGroup);
child.on('error', () => { process.exitCode = 1; });
child.on('close', code => {
  clearTimeout(timeout);
  rmSync(record, {force:true});
  process.exitCode = code ?? 1;
});
`);
    chmodSync(wrapper, 0o755);
    process.env.PATH = `${bin}:${previousPath}`;
    const ready = execFile("cat", [join(root, "ready")], { signal: reads.signal, timeout: 5_000 });
    const checkoutReady = execFile("cat", [join(root, "checkout-ready")], { signal: reads.signal, timeout: 5_000 })
      .then(() => { checkoutHeld = true; });
    void checkoutReady.catch(() => {});
    warming = pool.warmNow(repo, (await git(repo, "rev-parse", "HEAD")).trim());
    await ready;
    held = true;
    const slot = readdirSync(join(repo, ".git", "worktrees"))[0]!;
    assert.equal(readFileSync(join(repo, ".git", "worktrees", slot, "commondir"), "utf8"), "");
    // Simulate a registering process in another locale without installing that locale.
    writeFileSync(join(repo, ".git", "worktrees", slot, "locked"), "wird initialisiert\n");
    const retry = execFile("cat", [join(root, "retry")], { signal: reads.signal, timeout: 5_000 });
    // If production fails rather than retries (the pre-fix behavior), cleanup still reaps cat.
    void retry.catch(() => {});
    const creating = createWorktree(repo, "s_registration", { dataDir: join(root, "data"), poolAutoWarm: false });
    const outcome = creating.then(value => ({ value }), error => ({ error }));
    await Promise.race([outcome, retry]);
    releaseGate(join(root, "release"));
    held = false;
    await checkoutReady;
    const result = await outcome;
    if ("error" in result) throw result.error;
    await retry;
    assert.equal(result.value.created, true);
    assert.equal(pool.readyCount(repo), 0, "session creation finishes while pool checkout is still blocked");
    releaseGate(join(root, "checkout-release"));
    checkoutHeld = false;
    await warming;
    assert.equal(pool.readyCount(repo), 1);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "list-env"), "utf8")), { LC_ALL: "C", LANGUAGE: "C" });
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith("git-process-")), [], "all Git wrappers and children have settled");
  } finally {
    // A failed/timed-out Git may already be gone: teardown must not wait for a FIFO reader.
    for (const name of [...(held ? ["release"] : []), ...(checkoutHeld ? ["checkout-release"] : [])]) {
      try { releaseGate(join(root, name)); }
      catch { /* no reader remains; process-group cleanup below still runs */ }
    }
    reads.abort();
    process.env.PATH = previousPath;
    // A production timeout can SIGKILL a wrapper before its cleanup runs. Reap any recorded
    // Git process group and the wrapper itself, including a wrapper still blocked on a FIFO.
    for (const record of readdirSync(root).filter(name => name.startsWith("git-process-"))) {
      let owner: { wrapperIdentity: string; childPid?: number; childIdentity?: string };
      try { owner = JSON.parse(readFileSync(join(root, record), "utf8")) as typeof owner; }
      catch { continue; /* the wrapper completed and removed its record */ }
      if (owner.childPid && owner.childIdentity && processIdentity(owner.childPid) === owner.childIdentity) {
        try { process.kill(-owner.childPid, "SIGKILL"); } catch {}
      }
      const wrapperPid = Number(record.slice("git-process-".length));
      if (owner.wrapperIdentity && processIdentity(wrapperPid) === owner.wrapperIdentity) {
        try { process.kill(wrapperPid, "SIGKILL"); } catch {}
      }
    }
    await warming;
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("createWorktree reports Git's original corrupt commondir error", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-corrupt-registration-"));
  try {
    const repo = await init(root);
    const tree = join(root, "linked");
    await git(repo, "worktree", "add", "--detach", tree);
    writeFileSync(join(repo, ".git", "worktrees", "linked", "commondir"), "");
    const error = await execFile("git", ["-C", repo, "worktree", "list", "--porcelain"], {
      env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" },
    }).then(
      () => { throw new Error("expected corrupt listing to fail"); }, error => error as { stderr: string },
    );
    await assert.rejects(createWorktree(repo, "s_corrupt", { dataDir: join(root, "data") }),
      (failure: unknown) => (failure as { stderr?: string }).stderr === error.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
