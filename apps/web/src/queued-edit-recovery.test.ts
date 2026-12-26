import assert from "node:assert/strict";
import test from "node:test";
import type { QueuedPromptView } from "@wollipog/protocol";
import { instanceStorageKey, type KeyValueStorage } from "./instance-storage.js";
import {
  QUEUED_EDIT_RECOVERY_MAX_AGE_MS,
  QUEUED_EDIT_RECOVERY_MAX_BYTES,
  QUEUED_EDIT_RECOVERY_MAX_ENTRIES,
  clearAllDurableQueuedEditRecoveries,
  clearDurableQueuedEditRecoveriesForAccount,
  clearDurableQueuedEditRecovery,
  clearQueuedEditRecovery,
  clearRuntimeQueuedEditRecovery,
  loadDurableQueuedEditRecovery,
  loadRuntimeQueuedEditRecovery,
  ownQueuedEditRecovery,
  ownStoredQueuedEditRecovery,
  parseQueuedPromptEditRecovery,
  queuedEditRecoveryAccountKey,
  reconcileQueuedEditRecovery,
  saveDurableQueuedEditRecovery,
  storeRuntimeQueuedEditRecovery,
  storeOwnQueuedEditRecovery,
  storedQueuedEditRecovery,
  updateOwnQueuedEditRecovery,
  type QueuedEditRecoveryScope,
  type QueuedPromptEditRecovery,
} from "./queued-edit-recovery.js";

const unchanged: QueuedPromptView = {
  id: "queue-1",
  text: "Original",
  liveQueueObserved: true,
  editable: true,
  editRevision: "revision-1",
};

class MemoryStorage implements KeyValueStorage {
  readonly values = new Map<string, string>();
  setCalls = 0;
  beforeSet?: (key: string, value: string) => void;
  beforeRemove?: (key: string) => void;
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) {
    this.setCalls += 1;
    this.beforeSet?.(key, value);
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.beforeRemove?.(key);
    this.values.delete(key);
  }
}

const accountA = queuedEditRecoveryAccountKey("org-1", "user-a");
const accountB = queuedEditRecoveryAccountKey("org-1", "user-b");
const recovery: QueuedPromptEditRecovery = {
  edit: {
    promptId: "queue-1",
    text: "Original queued text",
    images: [{ mimeType: "image/png", data: "b3JpZ2luYWw=" }],
    editRevision: "revision-1",
    submissionId: "submission-1",
    submissionFingerprint: "fingerprint-1",
    displacedDraft: {
      text: "Ordinary draft",
      images: [{ mimeType: "image/jpeg", data: "ZHJhZnQ=" }],
    },
  },
  draft: {
    text: "Revised queued text",
    images: [{ mimeType: "image/webp", data: "cmV2aXNlZA==" }],
  },
  error: "Queued message edit was not confirmed.",
};

function scope(
  sessionId = "session-1",
  accountKey = accountA,
  instanceScope = "instance-1",
): QueuedEditRecoveryScope {
  return { sessionId, accountKey, instanceScope };
}

test("an unchanged live target keeps the recovered edit retryable", () => {
  assert.deepEqual(
    reconcileQueuedEditRecovery("queue-1", "revision-1", [unchanged], true),
    { status: "retryable" },
  );
});

test("a changed target revision cannot be overwritten by recovered content", () => {
  const result = reconcileQueuedEditRecovery(
    "queue-1",
    "revision-1",
    [{ ...unchanged, editRevision: "revision-2" }],
    true,
  );
  assert.equal(result.status, "stale");
  assert.match("reason" in result ? result.reason : "", /changed elsewhere/i);
});

test("promotion, cancellation, and consumption all retire the missing edit target", () => {
  for (const transition of ["promotion", "cancellation", "consumption"]) {
    const result = reconcileQueuedEditRecovery("queue-1", "revision-1", [], true);
    assert.equal(result.status, "stale", transition);
    assert.match("reason" in result ? result.reason : "", /no longer waiting/i, transition);
  }
});

test("an immutable projection cannot accept a recovered edit", () => {
  const result = reconcileQueuedEditRecovery(
    "queue-1",
    "revision-1",
    [{ ...unchanged, editable: false, editDisabledReason: "This turn is already starting." }],
    true,
  );
  assert.deepEqual(result, { status: "stale", reason: "This turn is already starting." });
});

test("an in-flight steering transition cannot race a recovered edit retry", () => {
  const result = reconcileQueuedEditRecovery(
    "queue-1",
    "revision-1",
    [{ ...unchanged, steeringState: "promoting" }],
    true,
  );
  assert.deepEqual(result, {
    status: "stale",
    reason: "Resolve steering before editing this queued message.",
  });
});

test("an explicit edit-disabled reason fails closed even if editable is true", () => {
  const result = reconcileQueuedEditRecovery(
    "queue-1",
    "revision-1",
    [{ ...unchanged, editDisabledReason: "This queued message is being consumed." }],
    true,
  );
  assert.deepEqual(result, {
    status: "stale",
    reason: "This queued message is being consumed.",
  });
});

test("offline and incomplete projections preserve recovery while authority is unavailable", () => {
  for (const queued of [undefined, [], [unchanged]]) {
    const result = reconcileQueuedEditRecovery("queue-1", "revision-1", queued, false);
    assert.equal(result.status, "checking");
    assert.match("reason" in result ? result.reason : "", /authoritative queue/i);
  }
});

test("a different entry cannot inherit recovery through matching content or position", () => {
  const result = reconcileQueuedEditRecovery(
    "queue-1",
    "revision-1",
    [{ ...unchanged, id: "queue-2" }],
    true,
  );
  assert.equal(result.status, "stale");
});

test("durable recovery round-trips exact retry, attachment, and displaced-draft state", () => {
  const storage = new MemoryStorage();
  assert.equal(saveDurableQueuedEditRecovery(scope(), recovery, storage, 1_000), true);
  const writesBeforeLoad = storage.setCalls;
  const restored = loadDurableQueuedEditRecovery(scope(), storage, 2_000);
  assert.deepEqual(restored, recovery);
  assert.notEqual(restored, recovery);
  assert.notEqual(restored?.draft.images, recovery.draft.images);
  assert.equal(storage.setCalls, writesBeforeLoad, "a clean recovery read must not rewrite storage");
});

test("durable recovery is isolated by account, instance, and Session", () => {
  const storage = new MemoryStorage();
  saveDurableQueuedEditRecovery(scope(), recovery, storage, 1_000);
  assert.equal(loadDurableQueuedEditRecovery(scope("session-1", accountB), storage, 2_000), undefined);
  assert.equal(loadDurableQueuedEditRecovery(scope("session-2"), storage, 2_000), undefined);
  assert.equal(loadDurableQueuedEditRecovery(scope("session-1", accountA, "instance-2"), storage, 2_000), undefined);
  assert.deepEqual(loadDurableQueuedEditRecovery(scope(), storage, 2_000), recovery);
});

test("interleaved tabs save different Sessions without replacing either recovery", () => {
  const storage = new MemoryStorage();
  let nested = false;
  storage.beforeSet = (_key, value) => {
    if (nested) return;
    let parsed: { kind?: string; sessionId?: string } = {};
    try { parsed = JSON.parse(value) as typeof parsed; } catch { return; }
    if (parsed.kind !== "recovery" || parsed.sessionId !== "session-a") return;
    nested = true;
    assert.equal(saveDurableQueuedEditRecovery(
      scope("session-b"),
      { ...recovery, draft: { text: "Tab B", images: [] } },
      storage,
      1_001,
    ), true);
  };
  assert.equal(saveDurableQueuedEditRecovery(
    scope("session-a"),
    { ...recovery, draft: { text: "Tab A", images: [] } },
    storage,
    1_000,
  ), true);
  assert.equal(loadDurableQueuedEditRecovery(scope("session-a"), storage, 2_000)?.draft.text, "Tab A");
  assert.equal(loadDurableQueuedEditRecovery(scope("session-b"), storage, 2_000)?.draft.text, "Tab B");
});

test("a clear that overtakes an older save prevents the stale write from resurrecting recovery", () => {
  const storage = new MemoryStorage();
  let cleared = false;
  storage.beforeSet = (_key, value) => {
    if (cleared) return;
    let parsed: { kind?: string; sessionId?: string } = {};
    try { parsed = JSON.parse(value) as typeof parsed; } catch { return; }
    if (parsed.kind !== "recovery" || parsed.sessionId !== "stale-save") return;
    cleared = true;
    assert.equal(clearDurableQueuedEditRecovery(scope("stale-save"), storage, 2_000), true);
  };
  assert.equal(saveDurableQueuedEditRecovery(scope("stale-save"), recovery, storage, 1_000), false);
  assert.equal(loadDurableQueuedEditRecovery(scope("stale-save"), storage, 3_000), undefined);
});

test("interleaved saves remain count bounded after both tabs scan the same prior entries", () => {
  const storage = new MemoryStorage();
  for (let index = 0; index < QUEUED_EDIT_RECOVERY_MAX_ENTRIES - 1; index += 1) {
    assert.equal(saveDurableQueuedEditRecovery(scope(`existing-${index}`), recovery, storage, 1_000 + index), true);
  }
  let nested = false;
  storage.beforeSet = (_key, value) => {
    if (nested) return;
    let parsed: { kind?: string; sessionId?: string } = {};
    try { parsed = JSON.parse(value) as typeof parsed; } catch { return; }
    if (parsed.kind !== "recovery" || parsed.sessionId !== "outer") return;
    nested = true;
    assert.equal(saveDurableQueuedEditRecovery(scope("inner"), recovery, storage, 3_001), true);
  };
  assert.equal(saveDurableQueuedEditRecovery(scope("outer"), recovery, storage, 3_000), true);
  const retained = [...Array(QUEUED_EDIT_RECOVERY_MAX_ENTRIES - 1).keys()]
    .filter((index) => loadDurableQueuedEditRecovery(scope(`existing-${index}`), storage, 4_000)).length;
  assert.equal(retained + Number(Boolean(loadDurableQueuedEditRecovery(scope("inner"), storage, 4_000))) +
    Number(Boolean(loadDurableQueuedEditRecovery(scope("outer"), storage, 4_000))), QUEUED_EDIT_RECOVERY_MAX_ENTRIES);
});

test("repeated saves for one Session supersede old operations without evicting another Session", () => {
  const storage = new MemoryStorage();
  assert.equal(saveDurableQueuedEditRecovery(
    scope("session-b"),
    { ...recovery, draft: { text: "Session B must survive", images: [] } },
    storage,
    1_000,
  ), true);
  for (let index = 0; index < QUEUED_EDIT_RECOVERY_MAX_ENTRIES + 5; index += 1) {
    assert.equal(saveDurableQueuedEditRecovery(
      scope("session-a"),
      { ...recovery, draft: { text: `Session A revision ${index}`, images: [] } },
      storage,
      2_000 + index,
    ), true);
  }
  assert.equal(loadDurableQueuedEditRecovery(scope("session-b"), storage, 3_000)?.draft.text,
    "Session B must survive");
  assert.equal(loadDurableQueuedEditRecovery(scope("session-a"), storage, 3_000)?.draft.text,
    `Session A revision ${QUEUED_EDIT_RECOVERY_MAX_ENTRIES + 4}`);
  const recoveryRecords = [...storage.values.values()].filter((value) => {
    try { return (JSON.parse(value) as { kind?: string }).kind === "recovery"; } catch { return false; }
  });
  assert.equal(recoveryRecords.length, 2);
});

test("pruning an old operation cannot erase a newer save for the same Session", () => {
  const storage = new MemoryStorage();
  for (let index = 0; index < QUEUED_EDIT_RECOVERY_MAX_ENTRIES; index += 1) {
    assert.equal(saveDurableQueuedEditRecovery(scope(`prune-${index}`), recovery, storage, 1_000 + index), true);
  }
  let nested = false;
  storage.beforeRemove = (key) => {
    if (nested) return;
    const value = storage.values.get(key);
    let record: { kind?: string; sessionId?: string } = {};
    try { record = JSON.parse(value ?? "") as typeof record; } catch { return; }
    if (record.kind !== "recovery" || record.sessionId !== "prune-0") return;
    nested = true;
    assert.equal(saveDurableQueuedEditRecovery(
      scope("prune-0"),
      { ...recovery, draft: { text: "Newer same-Session save", images: [] } },
      storage,
      5_000,
    ), true);
  };
  assert.equal(saveDurableQueuedEditRecovery(scope("forces-prune"), recovery, storage, 3_000), true);
  assert.equal(loadDurableQueuedEditRecovery(scope("prune-0"), storage, 6_000)?.draft.text,
    "Newer same-Session save");
});

/** Every edited message stored for a Session, oldest first. */
function storedTexts(storage: MemoryStorage): string[] {
  return [...storage.values.values()].map((value) => JSON.parse(value) as {
    kind?: string; startedAt: number; recovery: QueuedPromptEditRecovery;
  }).filter(({ kind }) => kind === "recovery").sort((left, right) => left.startedAt - right.startedAt)
    .map((record) => record.recovery.draft.text);
}
const edited = (text: string): QueuedPromptEditRecovery => ({ ...recovery, draft: { text, images: [] } });

test("tabs with the same recovered edit store their changes beside each other's (#5424)", () => {
  for (const write of [updateOwnQueuedEditRecovery, storeOwnQueuedEditRecovery]) {
    const storage = new MemoryStorage();
    saveDurableQueuedEditRecovery(scope(), edited("restored"), storage, 1_000);
    for (const tab of ["a", "b"]) ownStoredQueuedEditRecovery(tab, storedQueuedEditRecovery(scope(), storage, 1_001)!);
    // B's write lands while A's is on its way.
    storage.beforeSet = () => {
      storage.beforeSet = undefined;
      assert.equal(write("b", scope(), edited("b"), storage, 1_002), true);
    };
    assert.equal(write("a", scope(), edited("a"), storage, 1_002), true);
    assert.deepEqual(storedTexts(storage).sort(), ["a", "b"]);
    assert.equal(write("a", scope(), edited("a and more"), storage, 1_003), true);
    assert.deepEqual(storedTexts(storage), ["b", "a and more"], "a tab replaces only its own");
    assert.equal(clearQueuedEditRecovery("b", scope(), storage, 1_004), false, "A's stays");
    assert.deepEqual(storedTexts(storage), ["a and more"]);
    assert.equal(clearQueuedEditRecovery("a", scope(), storage, 1_005), true);
    assert.deepEqual(storedTexts(storage), []);
  }
});

test("what one tab ended does not return from another tab's unchanged copy (#5424)", () => {
  const displaced = { ...edited("restored"), edit: { ...recovery.edit, displacedDraft: { text: "Newer draft", images: [] } } };
  const copies: Record<string, (storage: MemoryStorage) => void> = {
    "only restored": () => {},
    "changed and changed back": (storage) => {
      updateOwnQueuedEditRecovery("a", scope(), edited("a"), storage, 1_010);
      updateOwnQueuedEditRecovery("a", scope(), edited("restored"), storage, 1_011);
    },
    "given a newer displaced draft": (storage) => { updateOwnQueuedEditRecovery("a", scope(), displaced, storage, 1_010); },
  };
  for (const [copy, prepare] of Object.entries(copies)) for (const end of ["dismissed", "saved", "changed and saved"]) for (const before of [true, false]) {
    const name = `${copy}, ${end}, ${before ? "copied first" : "ended first"}`;
    const storage = new MemoryStorage();
    saveDurableQueuedEditRecovery(scope(), edited("restored"), storage, 1_000);
    for (const tab of ["a", "b"]) {
      clearQueuedEditRecovery(tab, scope("elsewhere"), new MemoryStorage());
      ownStoredQueuedEditRecovery(tab, storedQueuedEditRecovery(scope(), storage, 1_001)!);
    }
    if (before) prepare(storage);
    if (end !== "dismissed") {
      storeOwnQueuedEditRecovery("b", scope(), edited(end === "saved" ? "restored" : "b"), storage, 1_020);
    }
    clearQueuedEditRecovery("b", scope(), storage, 1_021);
    if (!before) prepare(storage);
    assert.equal(updateOwnQueuedEditRecovery("a", scope(), edited("restored"), storage, 1_030), false, name);
    assert.equal(loadDurableQueuedEditRecovery(scope(), storage, 1_031), undefined, name);
    assert.deepEqual(storedTexts(storage), [], name);

    assert.equal(updateOwnQueuedEditRecovery("a", scope(), edited("a's own words"), storage, 1_040), true, name);
    assert.deepEqual(storedTexts(storage), ["a's own words"], name);
    assert.equal(clearQueuedEditRecovery("a", scope(), storage, 1_041), true, name);
  }
});

test("a Save stores its text again after another tab dismissed the same text (#5424)", () => {
  const storage = new MemoryStorage();
  storeOwnQueuedEditRecovery("saving", scope(), edited("saving"), storage, 1_000);
  ownStoredQueuedEditRecovery("other", storedQueuedEditRecovery(scope(), storage, 1_001)!);
  assert.equal(clearQueuedEditRecovery("other", scope(), storage, 1_002), true);
  assert.equal(storeOwnQueuedEditRecovery("saving", scope(), { ...edited("saving"), error: "Failed" }, storage, 1_003), true);
  assert.equal(loadDurableQueuedEditRecovery(scope(), storage, 1_004)?.error, "Failed");
  assert.equal(clearQueuedEditRecovery("saving", scope(), storage, 1_005), true);
});

test("dismissing an older recovery leaves a Save of the same text that is still pending (#5424)", () => {
  const storage = new MemoryStorage();
  const { error: _error, ...pending } = edited("restored");
  saveDurableQueuedEditRecovery(scope(), edited("restored"), storage, 1_000);
  const original = storedQueuedEditRecovery(scope(), storage, 1_001)!;
  for (const tab of ["older", "saving"]) ownStoredQueuedEditRecovery(tab, original);
  // The second Save is a retry after the first one failed.
  for (const attempt of ["first", "second"]) {
    assert.equal(storeOwnQueuedEditRecovery("saving", scope(), pending, storage, 1_010), true);
    const saving = storedQueuedEditRecovery(scope(), storage, 1_011);
    const seen = `saw the ${attempt} Save`;
    ownStoredQueuedEditRecovery(seen, saving!);
    assert.equal(clearQueuedEditRecovery(attempt === "first" ? "older" : "saw the first Save", scope(), storage, 1_012), false);
    assert.deepEqual(storedQueuedEditRecovery(scope(), storage, 1_013), saving, attempt);
  }
  // Once it succeeds, copies of any of its attempts end with it.
  ownStoredQueuedEditRecovery("copy", storedQueuedEditRecovery(scope(), storage, 1_014)!);
  const displaced = { ...pending, edit: { ...pending.edit, displacedDraft: { text: "Newer draft", images: [] } } };
  assert.equal(updateOwnQueuedEditRecovery("copy", scope(), displaced, storage, 1_015), true);
  assert.equal(storeOwnQueuedEditRecovery("saving", scope(), pending, storage, 1_016), true);
  assert.equal(clearQueuedEditRecovery("saving", scope(), storage, 1_017), true);
  assert.deepEqual(storedTexts(storage), []);
});

test("after a reload, what a failed Save replaced ends with it, and so do copies of it (#5424)", () => {
  const { error: _error, ...pending } = edited("restored");
  const failed = { ...pending, error: "Failed" };
  for (const end of ["retried", "dismissed", "changed and retried"]) for (const before of ["original", "changed"]) {
    const name = `${end}, copy of the ${before} message`;
    const storage = new MemoryStorage();
    saveDurableQueuedEditRecovery(scope(), edited("restored"), storage, 1_000);
    ownStoredQueuedEditRecovery("saving", storedQueuedEditRecovery(scope(), storage, 1_001)!);
    if (before === "changed") updateOwnQueuedEditRecovery("saving", scope(), edited("changed"), storage, 1_002);
    const copied = storedQueuedEditRecovery(scope(), storage, 1_003)!;
    ownStoredQueuedEditRecovery("copy", copied);
    const displaced = { ...copied.recovery, edit: { ...recovery.edit, displacedDraft: { text: "Newer draft", images: [] } } };
    assert.equal(updateOwnQueuedEditRecovery("copy", scope(), displaced, storage, 1_004), true, name);
    assert.equal(storeOwnQueuedEditRecovery("saving", scope(), pending, storage, 1_005), true, name);
    assert.equal(storeOwnQueuedEditRecovery("saving", scope(), failed, storage, 1_006), true, name);

    const reloaded = `reloaded: ${name}`;
    ownStoredQueuedEditRecovery(reloaded, storedQueuedEditRecovery(scope(), storage, 1_007)!);
    if (end === "changed and retried") updateOwnQueuedEditRecovery(reloaded, scope(), edited("more"), storage, 1_008);
    if (end !== "dismissed") storeOwnQueuedEditRecovery(reloaded, scope(), pending, storage, 1_009);
    assert.equal(clearQueuedEditRecovery(reloaded, scope(), storage, 1_010), true, name);
    assert.deepEqual(storedTexts(storage), [], name);
    assert.equal(updateOwnQueuedEditRecovery("copy", scope(), displaced, storage, 1_011), false, name);
    for (const tab of ["copy", "saving"]) clearQueuedEditRecovery(tab, scope(), storage, 1_012);
  }
});

test("a recovery and its copies end in storage too full to record it, and another tab's changes stay (#5424)", () => {
  const session = scope("session-1", accountA, "full instance");
  for (const room of [0, 1]) {
    const storage = new MemoryStorage();
    const ending = `ending with room for ${room}`;
    updateOwnQueuedEditRecovery(ending, session, edited("first"), storage, 1_000);
    for (const [index, text] of ["first", "second"].entries()) {
      if (index > 0) updateOwnQueuedEditRecovery(ending, session, edited(text), storage, 1_010);
      const stored = storedQueuedEditRecovery(session, storage, 1_011)!;
      for (const draft of [text, `${text}, changed elsewhere`]) {
        const tab = `${draft} with room for ${room}`;
        ownStoredQueuedEditRecovery(tab, stored);
        const displaced = { text: "Newer draft", images: [] };
        const copy = { ...edited(draft), edit: { ...recovery.edit, displacedDraft: displaced } };
        const record = [...storage.values];
        assert.equal(updateOwnQueuedEditRecovery(tab, session, copy, storage, 1_012), true);
        // The next tab restored the same record before this one replaced it.
        for (const [key, value] of record) storage.values.set(key, value);
      }
    }
    assert.equal(storeOwnQueuedEditRecovery(ending, session, edited("saved"), storage, 1_020), true);
    const limit = storage.length + room;
    storage.beforeSet = (key) => {
      if (!storage.values.has(key) && storage.length >= limit) throw new DOMException("Full", "QuotaExceededError");
    };
    clearQueuedEditRecovery(ending, session, storage, 1_021);
    assert.deepEqual(storedTexts(storage).sort(), ["first, changed elsewhere", "second, changed elsewhere"], `room for ${room}`);
  }
});

test("a Save ends its recovery however many others the page opens meanwhile (#5424)", () => {
  const storage = new MemoryStorage();
  assert.equal(storeOwnQueuedEditRecovery("pending Save", scope(), edited("saving"), storage, 1_000), true);
  for (let index = 0; index <= QUEUED_EDIT_RECOVERY_MAX_ENTRIES; index += 1) {
    const other = scope(`other-${index}`, accountA, "instance-2");
    assert.equal(updateOwnQueuedEditRecovery(`other ${index}`, other, edited("kept"), storage, 1_001 + index), true);
  }
  assert.equal(ownQueuedEditRecovery("pending Save", scope(), storage, 2_000)?.recovery.draft.text, "saving");
  assert.equal(clearQueuedEditRecovery("pending Save", scope(), storage, 2_001), true);
  assert.equal(loadDurableQueuedEditRecovery(scope(), storage, 2_002), undefined);
});

test("a page keeps only so many edited messages to compare with, until it restores one again (#5424)", () => {
  // Whether the page still knows that this text is an unchanged copy of what the other tab ended.
  const knowsCopy = (restoredAgain: boolean) => {
    const storage = new MemoryStorage();
    const key = `oldest, ${restoredAgain}`;
    saveDurableQueuedEditRecovery(scope(), edited("restored"), storage, 1_000);
    const stored = storedQueuedEditRecovery(scope(), storage, 1_001)!;
    for (const tab of [key, "ending"]) ownStoredQueuedEditRecovery(tab, stored);
    for (let index = 0; index < QUEUED_EDIT_RECOVERY_MAX_ENTRIES; index += 1) {
      clearQueuedEditRecovery(`newer ${index}`, scope(), new MemoryStorage());
      ownStoredQueuedEditRecovery(`newer ${index}`, stored);
    }
    if (restoredAgain) ownStoredQueuedEditRecovery(key, stored);
    clearQueuedEditRecovery("ending", scope(), storage, 1_002);
    return !updateOwnQueuedEditRecovery(key, scope(), edited("restored"), storage, 1_003);
  };
  assert.equal(knowsCopy(false), false);
  assert.equal(knowsCopy(true), true);
});

test("a tab changing a recovery from the older format ends it with its own (#5424)", () => {
  const storage = new MemoryStorage();
  storage.setItem(instanceStorageKey("wollipog.queued-edit-recoveries.v1", scope().instanceScope), JSON.stringify({
    version: 1,
    entries: [{ accountKey: accountA, sessionId: scope().sessionId, recovery, updatedAt: 500, expiresAt: 90_000 }],
  }));
  ownStoredQueuedEditRecovery("legacy tab", storedQueuedEditRecovery(scope(), storage, 900)!);
  assert.equal(updateOwnQueuedEditRecovery("legacy tab", scope(), edited("changed"), storage, 1_000), true);
  assert.equal(loadDurableQueuedEditRecovery(scope(), storage, 1_001)?.draft.text, "changed");
  assert.equal(clearQueuedEditRecovery("legacy tab", scope(), storage, 1_002), true);
  assert.equal(loadDurableQueuedEditRecovery(scope(), storage, 1_003), undefined);
});

test("a recovery whose write began before another was stored and ended is kept (#5423)", () => {
  const other = { ...recovery, edit: { ...recovery.edit, promptId: "queue-2" } };
  for (const write of [updateOwnQueuedEditRecovery, storeOwnQueuedEditRecovery]) for (const began of [999, 1_000]) {
    const storage = new MemoryStorage();
    storage.beforeSet = () => {
      storage.beforeSet = undefined;
      assert.equal(updateOwnQueuedEditRecovery("quick tab", scope(), recovery, storage, 1_000), true);
      assert.equal(clearQueuedEditRecovery("quick tab", scope(), storage, 1_001), true);
    };
    assert.equal(write("slow tab", scope(), other, storage, began), true);
    assert.deepEqual(loadDurableQueuedEditRecovery(scope(), storage, 1_002), other);
    assert.equal(clearQueuedEditRecovery("slow tab", scope(), storage, 1_003), true);
  }
});

test("page-lifetime recovery also requires the exact authenticated account", () => {
  storeRuntimeQueuedEditRecovery("instance-1\u0000session-1", accountA, recovery);
  assert.equal(loadRuntimeQueuedEditRecovery("instance-1\u0000session-1", accountB), undefined);
  assert.deepEqual(loadRuntimeQueuedEditRecovery("instance-1\u0000session-1", accountA), recovery);
  clearRuntimeQueuedEditRecovery("instance-1\u0000session-1");
});

test("success, explicit dismissal, account change, and instance removal clear durable recovery", () => {
  const storage = new MemoryStorage();
  saveDurableQueuedEditRecovery(scope(), recovery, storage, 1_000);
  assert.equal(clearDurableQueuedEditRecovery(scope(), storage, 2_000), true);
  assert.equal(loadDurableQueuedEditRecovery(scope(), storage, 2_000), undefined);

  saveDurableQueuedEditRecovery(scope(), recovery, storage, 3_000);
  saveDurableQueuedEditRecovery(scope("session-b", accountB), recovery, storage, 3_000);
  assert.equal(clearDurableQueuedEditRecoveriesForAccount("instance-1", accountA, storage, 4_000), true);
  assert.equal(loadDurableQueuedEditRecovery(scope(), storage, 4_000), undefined);
  assert.ok(loadDurableQueuedEditRecovery(scope("session-b", accountB), storage, 4_000));

  clearAllDurableQueuedEditRecoveries("instance-1", storage);
  assert.equal(loadDurableQueuedEditRecovery(scope("session-b", accountB), storage, 4_000), undefined);
});

test("durable recovery expires safely and remains count bounded", () => {
  const storage = new MemoryStorage();
  saveDurableQueuedEditRecovery(scope("expired"), recovery, storage, 1_000);
  assert.equal(
    loadDurableQueuedEditRecovery(scope("expired"), storage, 1_000 + QUEUED_EDIT_RECOVERY_MAX_AGE_MS),
    undefined,
  );

  for (let index = 0; index <= QUEUED_EDIT_RECOVERY_MAX_ENTRIES; index += 1) {
    assert.equal(saveDurableQueuedEditRecovery(scope(`session-${index}`), recovery, storage, 10_000 + index), true);
  }
  assert.equal(loadDurableQueuedEditRecovery(scope("session-0"), storage, 20_000), undefined);
  assert.ok(loadDurableQueuedEditRecovery(scope(`session-${QUEUED_EDIT_RECOVERY_MAX_ENTRIES}`), storage, 20_000));
});

test("count eviction always retains the entry being saved after the clock moves backward", () => {
  const storage = new MemoryStorage();
  for (let index = 0; index < QUEUED_EDIT_RECOVERY_MAX_ENTRIES; index += 1) {
    assert.equal(saveDurableQueuedEditRecovery(
      scope(`future-${index}`),
      recovery,
      storage,
      10_000 + index,
    ), true);
  }
  assert.equal(saveDurableQueuedEditRecovery(scope("current"), recovery, storage, 1_000), true);
  assert.deepEqual(loadDurableQueuedEditRecovery(scope("current"), storage, 2_000), recovery);
});

test("clock rollback cannot make recovery unclearable or block a later intentional save", () => {
  const storage = new MemoryStorage();
  assert.equal(saveDurableQueuedEditRecovery(scope("clock-rollback"), recovery, storage, 10_000), true);
  assert.equal(clearDurableQueuedEditRecovery(scope("clock-rollback"), storage, 1_000), true);
  assert.equal(loadDurableQueuedEditRecovery(scope("clock-rollback"), storage, 1_001), undefined);
  const later = { ...recovery, draft: { text: "Saved after the clear", images: [] } };
  assert.equal(saveDurableQueuedEditRecovery(scope("clock-rollback"), later, storage, 1_002), true);
  assert.equal(loadDurableQueuedEditRecovery(scope("clock-rollback"), storage, 1_003)?.draft.text,
    "Saved after the clear");
});

test("oversize and unavailable storage fail without touching an ordinary draft", () => {
  const storage = new MemoryStorage();
  storage.setItem("ordinary-draft", "keep me");
  assert.equal(saveDurableQueuedEditRecovery(scope(), recovery, storage, 500), true);
  const oversized = {
    ...recovery,
    draft: { ...recovery.draft, text: "x".repeat(QUEUED_EDIT_RECOVERY_MAX_BYTES) },
  };
  assert.equal(saveDurableQueuedEditRecovery(scope(), oversized, storage, 1_000), false);
  assert.deepEqual(loadDurableQueuedEditRecovery(scope(), storage, 2_000), recovery,
    "an oversized update must leave the last safely persisted recovery intact");
  assert.equal(storage.getItem("ordinary-draft"), "keep me");

  const blocked: KeyValueStorage = {
    getItem: (key) => storage.getItem(key),
    setItem: () => { throw new Error("quota denied"); },
    removeItem: () => { throw new Error("storage denied"); },
  };
  assert.equal(saveDurableQueuedEditRecovery(scope(), recovery, blocked, 3_000), false);
  assert.equal(storage.getItem("ordinary-draft"), "keep me");
});

test("failed definitive cleanup is suppressed immediately and retried when storage recovers", () => {
  const backing = new MemoryStorage();
  const target = scope("cleanup-failure", accountA, "cleanup-instance");
  assert.equal(saveDurableQueuedEditRecovery(target, recovery, backing, 1_000), true);
  let blocked = true;
  const flaky: KeyValueStorage = {
    get length() { return backing.length; },
    key: (index) => backing.key(index),
    getItem: (key) => backing.getItem(key),
    setItem: (key, value) => {
      if (blocked && value.includes('"kind":"tombstone"')) throw new Error("quota denied");
      backing.setItem(key, value);
    },
    removeItem: (key) => backing.removeItem(key),
  };
  assert.equal(clearDurableQueuedEditRecovery(target, flaky, 2_000), false);
  assert.equal(loadDurableQueuedEditRecovery(target, flaky, 2_001), undefined,
    "an accepted edit cannot become retryable while cleanup is pending");
  blocked = false;
  assert.equal(loadDurableQueuedEditRecovery(target, flaky, 2_002), undefined);
  assert.equal(loadDurableQueuedEditRecovery(target, backing, 2_003), undefined,
    "the next access retries and completes the durable cleanup");
});

test("malformed persisted recovery is rejected before it reaches the composer", () => {
  assert.equal(parseQueuedPromptEditRecovery({ ...recovery, draft: { text: "unsafe", images: [{}] } }), null);
  assert.equal(parseQueuedPromptEditRecovery({ ...recovery, edit: { ...recovery.edit, promptId: "" } }), null);
});
