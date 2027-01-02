import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionStartFence } from "./session-start-fence.js";

function deferred() {
  let resolve!: (value: boolean) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<boolean>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("maintenance waits for every start until it settles, whatever its outcome", async () => {
  const fence = new SessionStartFence();
  assert.equal(fence.busy, false);
  const ready = deferred(), refused = deferred(), failed = deferred();
  fence.track("ready", ready.promise);
  fence.track("refused", refused.promise);
  fence.track("failed", failed.promise);
  ready.resolve(true);
  refused.resolve(false);
  await ready.promise;
  assert.equal(fence.busy, true, "one start is still materializing");
  failed.reject(new Error("launch failed"));
  await assert.rejects(failed.promise);
  assert.equal(fence.busy, false);
});

test("the start a replacement superseded does not settle the replacement", async () => {
  const fence = new SessionStartFence();
  const first = deferred(), second = deferred();
  fence.track("same", first.promise);
  fence.track("same", second.promise);
  first.resolve(true);
  await first.promise;
  assert.equal(fence.busy, true);
  second.resolve(true);
  await second.promise;
  assert.equal(fence.busy, false);
});

test("cancelling a start that never settles releases maintenance", () => {
  const fence = new SessionStartFence();
  fence.track("deleted", new Promise<boolean>(() => {}));
  fence.cancel("deleted");
  assert.equal(fence.busy, false);
});
