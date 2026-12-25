import assert from "node:assert/strict";
import { execFile as callbackExecFile } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { WorktreePool } from "./worktree-pool.js";
import { createWorktree } from "./worktree.js";

const execFile = promisify(callbackExecFile);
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
const {spawnSync} = require('node:child_process');
const {writeFileSync, readFileSync, existsSync} = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('list')) {
  writeFileSync(${JSON.stringify(join(root, "list-env"))}, JSON.stringify({LC_ALL:process.env.LC_ALL, LANGUAGE:process.env.LANGUAGE}));
  const counter = ${JSON.stringify(join(root, "attempts"))};
  const count = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1;
  writeFileSync(counter, String(count));
  if (count === 2) writeFileSync(${JSON.stringify(join(root, "retry"))}, '1');
}
const poolAdd = args.includes('add') && args.includes('--detach');
const result = spawnSync(${JSON.stringify(realGit)}, args, {encoding:'utf8', env: {...process.env,
  ...(poolAdd ? {LD_PRELOAD:${JSON.stringify(library)}, WOLLIPOG_TEST_COMMONDIR_GATE:${JSON.stringify(root)}} : {})}});
if (args.includes('list') && result.status !== 0 && (process.env.LC_ALL !== 'C' || process.env.LANGUAGE !== 'C')) {
  result.stderr = 'fatal: Lesen von commondir fehlgeschlagen: Erfolg\\n';
}
process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || ''); process.exit(result.status ?? 1);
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
    writeFileSync(join(root, "release"), "1");
    held = false;
    await checkoutReady;
    const result = await outcome;
    if ("error" in result) throw result.error;
    await retry;
    assert.equal(result.value.created, true);
    assert.equal(pool.readyCount(repo), 0, "session creation finishes while pool checkout is still blocked");
    writeFileSync(join(root, "checkout-release"), "1");
    checkoutHeld = false;
    await warming;
    assert.equal(pool.readyCount(repo), 1);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "list-env"), "utf8")), { LC_ALL: "C", LANGUAGE: "C" });
  } finally {
    if (held) writeFileSync(join(root, "release"), "1");
    if (checkoutHeld) writeFileSync(join(root, "checkout-release"), "1");
    reads.abort();
    process.env.PATH = previousPath;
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
