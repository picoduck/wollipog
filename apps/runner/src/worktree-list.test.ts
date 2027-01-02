import assert from "node:assert/strict";
import { execFile as callbackExecFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { readWorktreeList, WORKTREE_LIST_ENV } from "./worktree-list.js";

const execFile = promisify(callbackExecFile);

test("nonregular locked metadata returns the original error without blocking", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-list-fifo-"));
  try {
    const admin = join(root, "worktrees", "slot");
    mkdirSync(admin, { recursive: true });
    const commondir = join(admin, "commondir");
    writeFileSync(commondir, "");
    await execFile("mkfifo", [join(admin, "locked")]);
    // A process timeout catches a blocked event loop too; an in-process timer cannot.
    await execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import {readWorktreeList} from ${JSON.stringify(new URL("./worktree-list.ts", import.meta.url).href)};
      const error = Object.assign(new Error('original'), {stderr: ${JSON.stringify(`fatal: failed to read ${commondir}: Success\n`)}});
      let calls = 0;
      await assert.rejects(readWorktreeList(${JSON.stringify(root)}, async () => { calls++; throw error; }), e => e === error);
      assert.equal(calls, 1);
    `], { timeout: 2_000 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("translated registration marker and arbitrary errno suffix can recover", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-list-translated-"));
  try {
    const admin = join(root, "worktrees", "slot");
    mkdirSync(admin, { recursive: true });
    const commondir = join(admin, "commondir");
    writeFileSync(commondir, "");
    writeFileSync(join(admin, "locked"), "wird initialisiert\n");
    let calls = 0;
    const result = await readWorktreeList(root, async () => {
      if (++calls === 1) throw Object.assign(new Error("original"), { stderr: `fatal: failed to read ${commondir}: Undefined error: 0\n` });
      return "listed";
    });
    assert.equal(result, "listed");
    assert.equal(calls, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const target of ["locked", "commondir"]) {
  for (const unusual of ["oversized", "directory", "symlink"]) {
    test(`${target} ${unusual} is rejected without retry`, { skip: unusual === "symlink" && process.platform === "win32" }, async () => {
      const root = mkdtempSync(join(tmpdir(), "wollipog-list-unusual-"));
      try {
        const admin = join(root, "worktrees", "slot");
        mkdirSync(admin, { recursive: true });
        const commondir = join(admin, "commondir");
        writeFileSync(commondir, "");
        writeFileSync(join(admin, "locked"), "initializing\n");
        const path = join(admin, target);
        rmSync(path);
        if (unusual === "oversized") writeFileSync(path, "x".repeat(1025));
        if (unusual === "directory") mkdirSync(path);
        if (unusual === "symlink") {
          const alternate = join(root, "alternate");
          writeFileSync(alternate, target === "commondir" ? "" : "initializing\n");
          symlinkSync(alternate, path);
        }
        const error = Object.assign(new Error("original"), { stderr: `fatal: failed to read ${commondir}: Success\n` });
        let calls = 0;
        await assert.rejects(readWorktreeList(root, async () => { calls++; throw error; }), e => e === error);
        assert.equal(calls, 1);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
}

test("C message locale preserves non-ASCII porcelain -z path bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-list-é-"));
  try {
    await execFile("git", ["init", "-q", "--initial-branch=main", root]);
    await execFile("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
    const list = (env: NodeJS.ProcessEnv) => execFile("git", ["-C", root, "worktree", "list", "--porcelain", "-z"], { encoding: "buffer", env });
    const inherited = await list(process.env);
    const fixed = await list({ ...process.env, ...WORKTREE_LIST_ENV });
    assert.deepEqual(fixed.stdout, inherited.stdout);
    assert.ok(fixed.stdout.includes(Buffer.from(root)));
    assert.ok(fixed.stdout.includes(0));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const state of ["empty", "initializing", "completed", "invalid", "locked"]) {
  test(`listing handles ${state} commondir without hiding the original error`, async () => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-list-"));
    try {
      const admin = join(root, "worktrees", "slot");
      mkdirSync(admin, { recursive: true });
      const commondir = join(admin, "commondir");
      writeFileSync(commondir, state === "completed" ? "../..\n" : state === "invalid" ? "bad\n" : "");
      if (state === "initializing" || state === "locked") writeFileSync(join(admin, "locked"), state === "locked" ? "user lock\n" : "initializing\n");
      const error = Object.assign(new Error("original Git error"), { stderr: `fatal: failed to read ${commondir}: Success\n` });
      let calls = 0;
      const run = () => readWorktreeList(root, async () => { calls++; throw error; });
      await assert.rejects(run, e => e === error);
      assert.equal(calls, state === "empty" || state === "invalid" ? 1 : 21);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("unrelated Git failures are not retried", async () => {
  const error = Object.assign(new Error("unrelated"), { stderr: "fatal: not a git repository\n" });
  let calls = 0;
  await assert.rejects(readWorktreeList(".", async () => { calls++; throw error; }), e => e === error);
  assert.equal(calls, 1);
});

test("a registration that completes before error inspection can be listed", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-list-completed-"));
  try {
    const admin = join(root, "worktrees", "slot");
    mkdirSync(admin, { recursive: true });
    const commondir = join(admin, "commondir");
    let calls = 0;
    const result = await readWorktreeList(root, async () => {
      calls++;
      if (calls === 1) {
        writeFileSync(commondir, "../..\n");
        throw Object.assign(new Error("empty read completed"), { stderr: `fatal: failed to read ${commondir}: Success\n` });
      }
      return "listed";
    });
    assert.equal(result, "listed");
    assert.equal(calls, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const quoted of [false, true]) {
  test(`listing recovers when ${quoted ? "quoted relative" : "unquoted absolute"} locked metadata disappears`, async () => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-list-lock-race-"));
    try {
      const admin = join(root, ".git", "worktrees", "pool-slot");
      mkdirSync(admin, { recursive: true });
      writeFileSync(join(admin, "commondir"), "../..\n");
      const lock = join(admin, "locked");
      writeFileSync(lock, "initializing\n");
      let calls = 0;
      const listed = await readWorktreeList(root, async () => {
        if (++calls === 1) {
          // Git observed the marker, then registration removed it before Git's read.
          rmSync(lock);
          const diagnosticPath = quoted ? "'.git/worktrees/pool-slot/locked'" : lock;
          throw Object.assign(new Error("registration completed during read"), {
            stderr: `fatal: failed to read ${diagnosticPath}: No such file or directory\n`,
          });
        }
        return "healthy selected worktree";
      });
      assert.equal(listed, "healthy selected worktree");
      assert.equal(calls, 2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for (const state of ["absent", "file", "directory", "permission", "missing registration"]) {
  test(`locked failure with ${state} preserves the first error`, async () => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-list-lock-error-"));
    try {
      const admin = join(root, "worktrees", "slot");
      mkdirSync(admin, { recursive: true });
      if (state !== "missing registration") writeFileSync(join(admin, "commondir"), "../..\n");
      if (state === "file") writeFileSync(join(admin, "locked"), "user lock\n");
      if (state === "directory") mkdirSync(join(admin, "locked"));
      const error = Object.assign(new Error("first"), {
        stderr: `fatal: failed to read '${join(admin, "locked")}': ${state === "permission" ? "Permission denied" : "No such file or directory"}\n`,
      });
      let calls = 0;
      await assert.rejects(readWorktreeList(root, async () => {
        if (++calls === 1) throw error;
        throw Object.assign(new Error("later"), { stderr: error.stderr });
      }), e => e === error);
      assert.equal(calls, state === "absent" ? 21 : 1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("a successful first listing runs only once", async () => {
  let calls = 0;
  assert.equal(await readWorktreeList(".", async () => { calls++; return "listed"; }), "listed");
  assert.equal(calls, 1);
});

test("a missing selected checkout is not retried", async () => {
  const error = Object.assign(new Error("missing selected checkout"), { code: "ENOENT" });
  let calls = 0;
  await assert.rejects(readWorktreeList("/missing-selected-worktree", async () => { calls++; throw error; }), e => e === error);
  assert.equal(calls, 1);
});
