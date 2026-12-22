import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionView } from "@wollipog/protocol";
import { storeDeviceToken } from "../device-token.js";
import { cachedPaletteCatalog, PALETTE_CATALOG_MAX_AGE_MS, refreshPaletteCatalog } from "./palette-catalog.js";

const session = (id: string) => ({ id, title: id }) as unknown as SessionView;

function client(responses: Array<() => Promise<{ sessions: SessionView[] }>>) {
  let reads = 0;
  return {
    get reads() { return reads; },
    listAllSessions: () => responses[Math.min(reads++, responses.length - 1)]!(),
  };
}

test("the palette catalog is read once per maximum age and shared by concurrent opens", async () => {
  const api = client([async () => ({ sessions: [session("a")] }), async () => ({ sessions: [session("a"), session("b")] })]);
  assert.equal(cachedPaletteCatalog(api), null);

  const first = refreshPaletteCatalog(api);
  assert.ok(first);
  assert.equal(refreshPaletteCatalog(api), first, "a second open joins the read in flight");
  assert.deepEqual([...(await first).keys()], ["a"]);
  assert.equal(api.reads, 1);

  assert.equal(refreshPaletteCatalog(api), null, "a fresh catalog is reused without a read");
  assert.deepEqual([...cachedPaletteCatalog(api)!.keys()], ["a"]);

  const later = refreshPaletteCatalog(api, Date.now() + PALETTE_CATALOG_MAX_AGE_MS);
  assert.ok(later, "an expired catalog is refreshed");
  assert.deepEqual([...(await later).keys()], ["a", "b"]);
  assert.equal(api.reads, 2);
});

test("a failed catalog read keeps the previous catalog and lets the next open retry", async () => {
  const api = client([
    async () => ({ sessions: [session("a")] }),
    async () => { throw new Error("offline"); },
    async () => ({ sessions: [session("c")] }),
  ]);
  await refreshPaletteCatalog(api);
  const stale = Date.now() + PALETTE_CATALOG_MAX_AGE_MS;
  await assert.rejects(refreshPaletteCatalog(api, stale)!);
  assert.deepEqual([...cachedPaletteCatalog(api)!.keys()], ["a"]);
  assert.deepEqual([...(await refreshPaletteCatalog(api, stale)!).keys()], ["c"]);
});

test("each API client keeps its own catalog", async () => {
  const one = client([async () => ({ sessions: [session("one")] })]);
  const two = client([async () => ({ sessions: [session("two")] })]);
  await refreshPaletteCatalog(one);
  assert.equal(cachedPaletteCatalog(two), null);
});

test("pairing with another credential never shows the previous person's catalog", async () => {
  storeDeviceToken("first-person-token-0001");
  let finishLate!: (value: { sessions: SessionView[] }) => void;
  const api = client([
    async () => ({ sessions: [session("first")] }),
    () => new Promise((resolve) => { finishLate = resolve; }),
    async () => ({ sessions: [session("second")] }),
  ]);
  await refreshPaletteCatalog(api);
  assert.deepEqual([...cachedPaletteCatalog(api)!.keys()], ["first"]);
  const late = refreshPaletteCatalog(api, Date.now() + PALETTE_CATALOG_MAX_AGE_MS)!;

  storeDeviceToken("second-person-token-002");
  assert.equal(cachedPaletteCatalog(api), null);
  const fresh = refreshPaletteCatalog(api);
  assert.ok(fresh, "a fresh catalog of the previous credential is not reused");
  assert.notEqual(fresh, late, "nor is its read in flight");
  await fresh;
  finishLate({ sessions: [session("first-late")] });
  await late;
  assert.deepEqual([...cachedPaletteCatalog(api)!.keys()], ["second"]);
});
