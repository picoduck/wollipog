import assert from "node:assert/strict";
import { test } from "node:test";
import type { IdentityAdministrationView } from "@wollipog/protocol";
import type { ApiClient } from "./api.js";
import { forgetViewerIdentity, readViewerIdentity } from "./viewer-identity-read.js";

// #5222: one identity request per connect or directory change serves every surface.

function fakeApi(results: Array<IdentityAdministrationView | Error>) {
  let calls = 0;
  const api = {
    getIdentity: async () => {
      const result = results[Math.min(calls++, results.length - 1)]!;
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as ApiClient;
  return { api, calls: () => calls };
}

const identity = (userId: string) => ({ context: { userId } } as IdentityAdministrationView);

test("concurrent and later readers share one identity read until it is forgotten", async () => {
  const { api, calls } = fakeApi([identity("u1"), identity("u2")]);
  const [first, second] = await Promise.all([readViewerIdentity(api), readViewerIdentity(api)]);
  assert.equal(first, second);
  assert.equal((await readViewerIdentity(api)).context.userId, "u1");
  assert.equal(calls(), 1);
  forgetViewerIdentity(api);
  assert.equal((await readViewerIdentity(api)).context.userId, "u2");
  assert.equal(calls(), 2);
});

test("a failed read is retried by the next reader and a fresh read replaces the shared one", async () => {
  const { api, calls } = fakeApi([new Error("unavailable"), identity("u1"), identity("u2")]);
  await assert.rejects(readViewerIdentity(api), /unavailable/);
  assert.equal((await readViewerIdentity(api)).context.userId, "u1");
  assert.equal((await readViewerIdentity(api, { fresh: true })).context.userId, "u2");
  assert.equal((await readViewerIdentity(api)).context.userId, "u2");
  assert.equal(calls(), 3);
});
