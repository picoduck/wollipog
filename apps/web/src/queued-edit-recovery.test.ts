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
  ownStoredQueuedEditRecovery,
  parseQueuedPromptEditRecovery,
  queuedEditRecoveryAccountKey,
  reconcileQueuedEditRecovery,
  refreshDurableQueuedEditRecovery,
  replaceStoredQueuedEditRecovery,
  saveDurableQueuedEditRecovery,
  storeRuntimeQueuedEditRecovery,
  storedQueuedEditRecovery,
  updateStoredQueuedEditRecovery,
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

test("a page updates and clears only the stored recovery it wrote or restored, until it saves (#5423)", () => {
  const scope = { instanceScope: "local", accountKey: accountA, sessionId: "session-1" };
  const other = { ...recovery, edit: { ...recovery.edit, promptId: "queue-2" } };
  const typed = (text: string) => ({ ...recovery, draft: { text, images: [] } });
  for (const when of ["before the first write", "during the first write", "after the first write", "during a later write"]) {
    const storage = new MemoryStorage();
    const key = `tab ${when}`;
    const stored = () => loadDurableQueuedEditRecovery(scope, storage);
    const update = (text: string) => updateStoredQueuedEditRecovery(key, scope, typed(text), storage);
    const publish = () => assert.equal(saveDurableQueuedEditRecovery(scope, other, storage), true);
    const publishDuringNextWrite = () => { storage.beforeSet = () => { storage.beforeSet = undefined; publish(); }; };
    if (when === "before the first write") publish();
    if (when === "during the first write") publishDuringNextWrite();
    assert.equal(update("left"), when.includes("after") || when.includes("later"), when);
    if (when === "after the first write") publish();
    if (when === "during a later write") publishDuringNextWrite();
    assert.equal(update("left and more"), false, when);
    assert.deepEqual(stored(), other, when);
    assert.equal(storage.length, 1, "nothing of the withdrawn write stays");
    assert.equal(clearQueuedEditRecovery(key, scope, storage), false);
    assert.deepEqual(stored(), other, "ending this one leaves the other");

    // A page that restores it takes it over.
    ownStoredQueuedEditRecovery(key, storedQueuedEditRecovery(scope, storage)!);
    assert.equal(update("restored and more"), true);
    assert.equal(stored()?.draft.text, "restored and more");

    // Saving takes the stored place, and its end clears that.
    publish();
    assert.equal(replaceStoredQueuedEditRecovery(key, scope, typed("saving"), storage), true);
    assert.equal(stored()?.draft.text, "saving");
    assert.equal(clearQueuedEditRecovery(key, scope, storage), true);
    assert.equal(stored(), undefined);
  }
});

test("ending a recovery keeps one that another tab stores at that moment, and nothing older returns (#5423)", () => {
  const scope = { instanceScope: "local", accountKey: accountA, sessionId: "session-1" };
  const other = { ...recovery, edit: { ...recovery.edit, promptId: "queue-2" } };
  for (const now of [1_000, 2_000]) {
    const storage = new MemoryStorage();
    storage.setItem(instanceStorageKey("wollipog.queued-edit-recoveries.v1", scope.instanceScope), JSON.stringify({
      version: 1,
      entries: [{ accountKey: accountA, sessionId: scope.sessionId, recovery, updatedAt: 500, expiresAt: 90_000 }],
    }));
    ownStoredQueuedEditRecovery("tab", storedQueuedEditRecovery(scope, storage, 900)!);
    assert.equal(updateStoredQueuedEditRecovery("tab", scope, recovery, storage, 1_000), true);
    let published = false;
    storage.beforeSet = () => {
      storage.beforeSet = undefined;
      published = saveDurableQueuedEditRecovery(scope, other, storage, now);
    };
    assert.equal(clearQueuedEditRecovery("tab", scope, storage, now), false, "the other tab's is stored now");
    assert.equal(published, true);
    assert.deepEqual(loadDurableQueuedEditRecovery(scope, storage, now + 1), other);
    // The other tab ending its own does not bring back the older one either.
    ownStoredQueuedEditRecovery("other", storedQueuedEditRecovery(scope, storage, now + 1)!);
    assert.equal(clearQueuedEditRecovery("other", scope, storage, now + 1), true);
    assert.equal(loadDurableQueuedEditRecovery(scope, storage, now + 2), undefined);
  }
});

test("a recovery whose write began before another was stored and ended is kept (#5423)", () => {
  const scope = { instanceScope: "local", accountKey: accountA, sessionId: "session-1" };
  const other = { ...recovery, edit: { ...recovery.edit, promptId: "queue-2" } };
  for (const write of [updateStoredQueuedEditRecovery, replaceStoredQueuedEditRecovery]) for (const began of [999, 1_000]) {
    const storage = new MemoryStorage();
    storage.beforeSet = () => {
      storage.beforeSet = undefined;
      assert.equal(updateStoredQueuedEditRecovery("quick tab", scope, recovery, storage, 1_000), true);
      assert.equal(clearQueuedEditRecovery("quick tab", scope, storage, 1_001), true);
    };
    assert.equal(write("slow tab", scope, other, storage, began), true);
    assert.deepEqual(loadDurableQueuedEditRecovery(scope, storage, 1_002), other);
  }
});

test("a late refresh does not bring back a recovery whose replacement was stored and ended meanwhile (#5423)", () => {
  const scope = { instanceScope: "local", accountKey: accountA, sessionId: "session-1" };
  const newer = { ...recovery, edit: { ...recovery.edit, promptId: "queue-2" } };
  for (const write of [updateStoredQueuedEditRecovery, replaceStoredQueuedEditRecovery]) {
    const storage = new MemoryStorage();
    saveDurableQueuedEditRecovery(scope, recovery, storage, 1_000);
    const read = storedQueuedEditRecovery(scope, storage, 1_400)!;
    storage.beforeSet = () => {
      storage.beforeSet = undefined;
      ownStoredQueuedEditRecovery("other tab", read);
      assert.equal(write("other tab", scope, newer, storage, 1_450), true);
      assert.equal(clearQueuedEditRecovery("other tab", scope, storage, 1_451), true);
    };
    assert.equal(refreshDurableQueuedEditRecovery(scope, read, { ...recovery, error: "Late" }, storage, 1_500), "stale");
    assert.equal(loadDurableQueuedEditRecovery(scope, storage, 1_501), undefined);
  }
});

test("a refresh does not write to a replacement with the same content (#5423)", () => {
  const storage = new MemoryStorage();
  const scope = { instanceScope: "local", accountKey: accountA, sessionId: "session-1" };
  saveDurableQueuedEditRecovery(scope, recovery, storage, 1_000);
  const read = storedQueuedEditRecovery(scope, storage, 1_001)!;
  saveDurableQueuedEditRecovery(scope, recovery, storage, 1_002);
  const replacement = storedQueuedEditRecovery(scope, storage, 1_003)!;
  assert.equal(refreshDurableQueuedEditRecovery(scope, read, { ...recovery, error: "Late" }, storage, 1_004), "conflict");
  assert.deepEqual(storedQueuedEditRecovery(scope, storage, 1_005), replacement);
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

test("a delayed recovery refresh cannot outrank a clear that lands during its write", () => {
  const storage = new MemoryStorage();
  const target = scope("refresh-versus-clear");
  assert.equal(saveDurableQueuedEditRecovery(target, recovery, storage, 1_000), true);
  const refreshed = {
    ...recovery,
    edit: {
      ...recovery.edit,
      displacedDraft: { text: "Hydrated ordinary draft", images: [] },
    },
  };
  let clearing = false;
  storage.beforeSet = (_key, value) => {
    if (clearing) return;
    const parsed = JSON.parse(value) as { kind?: string; recovery?: QueuedPromptEditRecovery };
    if (parsed.kind !== "recovery" || parsed.recovery?.edit.displacedDraft.text !== "Hydrated ordinary draft") return;
    clearing = true;
    assert.equal(clearDurableQueuedEditRecovery(target, storage, 2_000), true);
  };

  assert.equal(refreshDurableQueuedEditRecovery(target, storedQueuedEditRecovery(target, storage, 1_400)!, refreshed, storage, 1_500), "stale");
  assert.equal(loadDurableQueuedEditRecovery(target, storage, 2_001), undefined);
});

test("a recovery refresh retains logical ordering while updating derived content", () => {
  const storage = new MemoryStorage();
  const target = scope("refresh");
  assert.equal(saveDurableQueuedEditRecovery(target, recovery, storage, 1_000), true);
  const refreshed = {
    ...recovery,
    edit: {
      ...recovery.edit,
      displacedDraft: { text: "Hydrated ordinary draft", images: [] },
    },
  };
  assert.equal(refreshDurableQueuedEditRecovery(target, storedQueuedEditRecovery(target, storage, 1_400)!, refreshed, storage, 1_500), "updated");
  assert.deepEqual(loadDurableQueuedEditRecovery(target, storage, 1_501), refreshed);
  assert.equal(loadDurableQueuedEditRecovery(
    target,
    storage,
    1_000 + QUEUED_EDIT_RECOVERY_MAX_AGE_MS + 1,
  ), undefined, "derived hydration must not renew the original recovery lease");
});

test("refreshing a legacy recovery migrates it without renewing its lease", () => {
  const storage = new MemoryStorage();
  const target = scope("legacy-refresh");
  const legacyRecovery = {
    ...recovery,
    edit: {
      ...recovery.edit,
      displacedDraft: { text: "Compact ordinary draft", images: [] },
      displacedDraftStoredSeparately: true as const,
    },
  };
  const expiresAt = 1_000 + QUEUED_EDIT_RECOVERY_MAX_AGE_MS;
  storage.setItem(instanceStorageKey("wollipog.queued-edit-recoveries.v1", target.instanceScope), JSON.stringify({
    version: 1,
    entries: [{
      accountKey: target.accountKey,
      sessionId: target.sessionId,
      recovery: legacyRecovery,
      updatedAt: 1_000,
      expiresAt,
    }],
  }));
  const { displacedDraftStoredSeparately: _storedSeparately, ...legacyEdit } = legacyRecovery.edit;
  const refreshed = {
    ...legacyRecovery,
    edit: {
      ...legacyEdit,
      displacedDraft: { text: "Hydrated ordinary draft", images: recovery.edit.displacedDraft.images },
    },
  };

  assert.equal(refreshDurableQueuedEditRecovery(
    target,
    storedQueuedEditRecovery(target, storage, 1_400)!,
    refreshed,
    storage,
    1_500,
  ), "updated");
  assert.deepEqual(loadDurableQueuedEditRecovery(target, storage, 1_501), refreshed);
  assert.equal(loadDurableQueuedEditRecovery(target, storage, expiresAt), undefined,
    "legacy migration must retain the original expiry");
});

test("a delayed recovery refresh cannot replace a newer save", () => {
  const storage = new MemoryStorage();
  const target = scope("refresh-versus-save");
  assert.equal(saveDurableQueuedEditRecovery(target, recovery, storage, 1_000), true);
  const refreshed = {
    ...recovery,
    edit: {
      ...recovery.edit,
      displacedDraft: { text: "Hydrated ordinary draft", images: [] },
    },
  };
  const newer = {
    ...recovery,
    draft: { text: "Newer recovery from another tab", images: [] },
  };
  let saving = false;
  storage.beforeSet = (_key, value) => {
    if (saving) return;
    const parsed = JSON.parse(value) as { kind?: string; recovery?: QueuedPromptEditRecovery };
    if (parsed.kind !== "recovery" || parsed.recovery?.edit.displacedDraft.text !== "Hydrated ordinary draft") return;
    saving = true;
    assert.equal(saveDurableQueuedEditRecovery(target, newer, storage, 2_000), true);
  };

  assert.equal(refreshDurableQueuedEditRecovery(target, storedQueuedEditRecovery(target, storage, 1_400)!, refreshed, storage, 1_500), "stale");
  assert.deepEqual(loadDurableQueuedEditRecovery(target, storage, 2_001), newer);
  // The late write put the older one back for a moment. It does not return once the newer one ends (#5423).
  ownStoredQueuedEditRecovery("tab", storedQueuedEditRecovery(target, storage, 2_001)!);
  assert.equal(clearQueuedEditRecovery("tab", target, storage, 2_002), true);
  assert.equal(loadDurableQueuedEditRecovery(target, storage, 2_003), undefined);
});

test("malformed persisted recovery is rejected before it reaches the composer", () => {
  assert.equal(parseQueuedPromptEditRecovery({ ...recovery, draft: { text: "unsafe", images: [{}] } }), null);
  assert.equal(parseQueuedPromptEditRecovery({ ...recovery, edit: { ...recovery.edit, promptId: "" } }), null);
});
