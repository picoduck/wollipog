import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RefDeletionLockJournal } from "./worktree-ref-deletion.js";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("checkout idle wakes once after parallel Git steps, again after another refusal, never for deletion or shutdown", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-checkout-idle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wakes: string[] = [];
  const journal = new RefDeletionLockJournal(join(root, "journal"), "runner", (key) => wakes.push(key));
  const start = async () => {
    const entered = barrier();
    const release = barrier();
    const done = journal.runGitStep(root, async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    return { release: release.resolve, done };
  };
  const first = await start();
  const second = await start(); // Must enter without waiting for the first checkout.
  await assert.rejects(journal.run(async () => assert.fail("replay entered during checkout"), root, "replay"), /checkout is in progress/);
  first.release();
  await first.done;
  assert.deepEqual(wakes, [], "one of two checkouts finishing is not idle");
  second.release();
  await second.done;
  assert.equal(wakes.length, 1);

  const third = await start();
  await assert.rejects(journal.run(async () => assert.fail("second replay entered"), root, "replay"), /checkout is in progress/);
  third.release();
  await third.done;
  assert.deepEqual(wakes, [wakes[0], wakes[0]], "every new idle transition wakes a refused retry");
  await journal.run(async () => {}, root, "replay");
  assert.equal(wakes.length, 2, "cleanup cannot trigger itself");
  await assert.rejects(journal.runGitStep(root, async () => { throw new Error("Git failed"); }), /Git failed/);
  assert.equal(wakes.length, 3, "failed Git also stops blocking cleanup");

  const last = await start();
  await journal.drain(1000);
  last.release();
  await last.done;
  assert.equal(wakes.length, 3, "shutdown suppresses the last idle notification");
});
