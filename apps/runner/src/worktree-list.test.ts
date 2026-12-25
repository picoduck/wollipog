import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readWorktreeList } from "./worktree-list.js";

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
      assert.equal(calls, state === "initializing" || state === "completed" ? 21 : 1);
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
