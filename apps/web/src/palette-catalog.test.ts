import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionView } from "@wollipog/protocol";
import { storeDeviceToken } from "./device-token.js";
import {
  cachedPaletteCatalog, keepArchivedPaletteSession, keptPaletteSessions, PALETTE_CATALOG_MAX_AGE_MS, refreshPaletteCatalog,
  releaseKeptPaletteSessions, supersedePaletteSessions,
} from "./palette-catalog.js";

const session = (id: string) => ({ id, title: id, archived: true }) as unknown as SessionView;

function client(responses: Array<() => Promise<{ sessions: SessionView[] }>>) {
  let reads = 0;
  return {
    get reads() { return reads; },
    listAllSessions: () => responses[Math.min(reads++, responses.length - 1)]!(),
  };
}
const ids = (api: ReturnType<typeof client>, now?: number) => {
  const catalog = cachedPaletteCatalog(api, now);
  return catalog && [...catalog.sessions.keys()];
};

test("the palette catalog is read once per maximum age and shared by concurrent opens", async () => {
  const api = client([async () => ({ sessions: [session("a")] }), async () => ({ sessions: [session("a"), session("b")] })]);
  assert.equal(ids(api), null);

  const start = Date.now();
  const first = refreshPaletteCatalog(api, start);
  assert.ok(first);
  assert.equal(refreshPaletteCatalog(api, start), first, "a second open joins the read in flight");
  await first;
  assert.equal(api.reads, 1);

  const last = start + PALETTE_CATALOG_MAX_AGE_MS - 1;
  assert.equal(refreshPaletteCatalog(api, last), null, "a fresh catalog is reused without a read");
  assert.deepEqual(ids(api, last), ["a"]);
  assert.equal(ids(api, last + 1), null, "an expired catalog is not shown while its replacement loads");

  await refreshPaletteCatalog(api, last + 1);
  assert.deepEqual(ids(api, last + 1), ["a", "b"]);
  assert.equal(api.reads, 2);
});

test("a failed read shows no expired catalog and lets the next open retry", async () => {
  const api = client([
    async () => ({ sessions: [session("deleted-since")] }),
    async () => { throw new Error("offline"); },
    async () => ({ sessions: [session("c")] }),
  ]);
  const start = Date.now();
  await refreshPaletteCatalog(api, start);
  const later = start + PALETTE_CATALOG_MAX_AGE_MS;
  await assert.rejects(refreshPaletteCatalog(api, later)!);
  assert.equal(ids(api, later), null);
  await refreshPaletteCatalog(api, later);
  assert.deepEqual(ids(api, later), ["c"]);
});

test("each API client keeps its own catalog", async () => {
  const one = client([async () => ({ sessions: [session("one")] })]);
  const two = client([async () => ({ sessions: [session("two")] })]);
  await refreshPaletteCatalog(one);
  assert.equal(ids(two), null);
});

test("a catalog read with a replaced credential is never returned, even when it arrives late", async () => {
  storeDeviceToken("first-person-token-0001");
  let finishLate!: (value: { sessions: SessionView[] }) => void;
  const api = client([
    async () => ({ sessions: [session("first")] }),
    () => new Promise((resolve) => { finishLate = resolve; }),
    async () => ({ sessions: [session("second")] }),
  ]);
  const start = Date.now();
  await refreshPaletteCatalog(api, start);
  assert.deepEqual(ids(api, start), ["first"]);
  const later = start + PALETTE_CATALOG_MAX_AGE_MS;
  const late = refreshPaletteCatalog(api, later)!;

  storeDeviceToken("second-person-token-002");
  assert.equal(ids(api, start), null);
  const fresh = refreshPaletteCatalog(api, later);
  assert.ok(fresh && fresh !== late, "the previous credential's read is not joined");
  await fresh;
  finishLate({ sessions: [session("first-late")] });
  await late;
  assert.deepEqual(ids(api, later), ["second"]);
});

test("sessions the store speaks for leave the catalog, including during a read", async () => {
  let finish!: (value: { sessions: SessionView[] }) => void;
  const api = client([() => new Promise((resolve) => { finish = resolve; })]);
  const read = refreshPaletteCatalog(api);
  supersedePaletteSessions(["a"]);
  finish({ sessions: [session("a"), session("b"), session("c")] });
  await read;
  assert.deepEqual(ids(api), ["b", "c"]);
  const before = cachedPaletteCatalog(api);
  supersedePaletteSessions(["unknown"]);
  assert.equal(cachedPaletteCatalog(api), before, "an unrelated session changes nothing");
  supersedePaletteSessions(["c"]);
  assert.deepEqual(ids(api), ["b"]);
  assert.notEqual(cachedPaletteCatalog(api), before, "a dropped session is a new catalog to render");
  assert.equal(cachedPaletteCatalog(api)?.sessions, before?.sessions, "without copying the list");
});

test("a session an open palette keeps outlasts older reads and failed ones, until a later read or the store settles it (#5362)", async () => {
  const answers: Array<{ finish: (value: { sessions: SessionView[] }) => void; fail: (error: Error) => void }> = [];
  const api = client([() => new Promise((finish, fail) => { answers.push({ finish, fail }); })]);
  const shown = () => [...keptPaletteSessions(api).values()].filter((kept) => !kept.settled).map((kept) => kept.session.id);
  const start = Date.now();
  const first = refreshPaletteCatalog(api, start)!;
  const gone = session("gone");
  for (const kept of [session("kept"), gone, session("unarchived"), session("deleted")]) keepArchivedPaletteSession(api, kept);
  const before = keptPaletteSessions(api);
  keepArchivedPaletteSession(api, gone);
  assert.equal(keptPaletteSessions(api), before, "the same record changes nothing");
  supersedePaletteSessions(["deleted"]);
  assert.deepEqual(shown(), ["kept", "gone", "unarchived"]);
  answers[0]!.finish({ sessions: [] });
  await first;
  assert.deepEqual(shown(), ["kept", "gone", "unarchived"], "that read may be older than the archiving");
  assert.deepEqual(ids(api, start), [], "the catalog itself never takes one");

  const second = refreshPaletteCatalog(api, start + PALETTE_CATALOG_MAX_AGE_MS)!;
  answers[1]!.fail(new Error("offline"));
  await assert.rejects(second);
  assert.deepEqual(shown(), ["kept", "gone", "unarchived"]);

  const third = refreshPaletteCatalog(api, start + PALETTE_CATALOG_MAX_AGE_MS)!;
  answers[2]!.finish({ sessions: [session("kept"), { ...session("unarchived"), archived: false }] });
  await third;
  assert.deepEqual(shown(), ["kept"]);
  keepArchivedPaletteSession(api, gone);
  assert.deepEqual(shown(), ["kept"], "a store that still holds the old record does not bring it back");
  releaseKeptPaletteSessions(api);
  assert.deepEqual(shown(), []);
});

test("a complete inventory settles every live session, including during a read", async () => {
  const live = { ...session("live"), archived: false };
  let finish!: (value: { sessions: SessionView[] }) => void;
  const during = client([() => new Promise((resolve) => { finish = resolve; })]);
  const after = client([async () => ({ sessions: [live, session("old")] })]);
  await refreshPaletteCatalog(after);
  assert.deepEqual(ids(after), ["live", "old"]);
  const read = refreshPaletteCatalog(during);
  supersedePaletteSessions([], true);
  finish({ sessions: [live, session("old")] });
  await read;
  assert.deepEqual(ids(during), ["old"]);
  assert.deepEqual(ids(after), ["old"]);
});
