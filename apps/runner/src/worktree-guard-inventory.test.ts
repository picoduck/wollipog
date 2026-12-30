/**
 * The managed-worktree guards are refreshed from an inventory the store keeps in step, not from a
 * scan of every stored session (#5371). These tests hold it to what a fresh scan would have said.
 */

import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isOrchestratorLaunch } from "@wollipog/protocol";
import type { ManagedWorktreeProtection } from "./managed-worktree-protection.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import type { WorktreeGuardInventory } from "./worktree-guard-inventory.js";

type Worktree = NonNullable<SessionMeta["worktrees"]>[number];

const ORCHESTRATOR = { orchestrator: { strictProjectIsolation: true } };

function meta(sessionId: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId, agentId: "claude-native", workspaceId: "repo", repoPath: "/repo", worktreePath: null,
    driver: "claude-code", command: "claude", args: [], env: {}, context: { kind: "native" },
    agentSessionId: null, status: "stopped", title: sessionId, config: {}, tokensIn: 0, tokensOut: 0,
    costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1000, updatedAt: 1000,
    ...overrides,
  };
}

const created = (path: string, overrides: Partial<Worktree> = {}): Worktree =>
  ({ id: path, path, branch: `b-${path}`, source: "created", ...overrides });

function harness(t: TestContext, sessions: SessionMeta[]) {
  const root = mkdtempSync(join(tmpdir(), "wollipog-guard-inventory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storeRoot = join(root, "sessions");
  const store = new SessionStore(storeRoot);
  for (const session of sessions) store.create(session);
  const manager = new SessionManager(() => {}, () => {}, store, "test-runner", undefined, undefined, root);
  t.after(() => manager.shutdownAll());
  const lists = new Map<string, ManagedWorktreeProtection[]>();
  manager.setManagedWorktreeGuardRefresh((session, protections) => {
    lists.set(session.sessionId, structuredClone(protections));
    return { state: "refreshed" };
  });
  const invalidated: string[] = [];
  (manager as unknown as { applyManagedWorktreeGuardOutcome(id: string, outcome: { state: string }): void })
    .applyManagedWorktreeGuardOutcome = (id, outcome) => { if (outcome.state === "unprotected") invalidated.push(id); };
  /** What each Orchestrator's list must be, from an independent scan of the files on disk. */
  const scanned = () => {
    const stored = new SessionStore(storeRoot).listSessions();
    const unique = (entries: ManagedWorktreeProtection[]) => entries.filter((entry, index) => index ===
      entries.findIndex((other) => other.repoPath === entry.repoPath && other.worktreePath === entry.worktreePath));
    const all = stored.flatMap((session) => manager.managedWorktreeProtections(session));
    return new Map(stored.filter((session) => isOrchestratorLaunch(session)).map((session) =>
      [session.sessionId, unique([...manager.managedWorktreeProtections(session), ...all])]));
  };
  /** The sessions pull request reconciliation looks at, and which ones a fresh scan would have named. */
  const withWorktrees = () => (manager as unknown as { guardInventory(): WorktreeGuardInventory })
    .guardInventory().sessionsWithWorktrees().map((session) => session.sessionId);
  const scannedWithWorktrees = () => new SessionStore(storeRoot).listSessions()
    .filter((session) => session.worktreePath != null || (session.worktrees?.length ?? 0) > 0)
    .map((session) => session.sessionId);
  return { root, storeRoot, store, manager, lists, invalidated, scanned, withWorktrees, scannedWithWorktrees };
}

const paths = (list: ManagedWorktreeProtection[] | undefined) => list?.map((entry) => entry.worktreePath);

test("a protection change refreshes every Orchestrator without reading any other stored session", (t) => {
  const h = harness(t, [
    ...Array.from({ length: 40 }, (_, i) => meta(`s_${i}`, { createdAt: 1000 + i, worktrees: [created(`/wt/${i}`)] })),
    ...["o_1", "o_2", "o_3"].map((id) => meta(id, { createdAt: 5000, ...ORCHESTRATOR })),
  ]);
  h.manager.reconcileStore();
  const scans = t.mock.method(h.store, "listSessions");
  const reads = t.mock.method(h.store, "readMeta");
  h.store.patchMeta("s_7", { worktrees: [created("/wt/7"), created("/wt/new")] });
  assert.equal(scans.mock.callCount(), 0);
  assert.deepEqual([...new Set(reads.mock.calls.map((call) => call.arguments[0]))], ["s_7"]);
  assert.deepEqual([...h.lists.keys()].sort(), ["o_1", "o_2", "o_3", "s_7"]);
  for (const id of ["o_1", "o_2", "o_3"]) {
    assert.equal(h.lists.get(id)!.length, 41);
    assert.ok(paths(h.lists.get(id))!.includes("/wt/new"));
  }
});

test("refreshed lists and sessions with worktrees equal a fresh scan through creates, patches, re-creates, role changes and deletions", (t) => {
  let seed = 5371;
  const random = (below: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((seed / 2_147_483_648) * below);
  };
  const worktrees = () => Array.from({ length: random(3) }, () => created(`/wt/${random(12)}`, {
    source: random(4) === 0 ? "attached" : "created", ...(random(4) === 0 ? { reusedInPlace: true } : {}),
  }));
  const facts = (): Partial<SessionMeta> => ({
    worktrees: worktrees(),
    worktreePath: random(2) ? `/wt/${random(12)}` : null,
    worktreeBranch: `agent/${random(4)}`,
    repoPath: `/repo${random(2)}`,
  });
  const role = (): Partial<SessionMeta> => random(3) === 0 ? ORCHESTRATOR
    : random(3) === 0 ? { config: { permissionMode: "orchestrator" } } : {};
  let clock = 1000;
  const h = harness(t, [
    ...Array.from({ length: 12 }, () => meta(`s_${clock}`, { createdAt: clock++, ...facts(), ...role() })),
    meta("s_probe", { createdAt: clock++ }), meta("o_fixed", { createdAt: clock++, ...ORCHESTRATOR }),
  ]);
  h.manager.reconcileStore();
  const scans = t.mock.method(h.store, "listSessions");
  let ids = h.store.listSessions().map((session) => session.sessionId).filter((id) => id.startsWith("s_1"));
  const before = scans.mock.callCount();
  for (let step = 0; step < 300; step++) {
    const id = ids[random(ids.length)]!;
    const action = random(6);
    if (action === 0) {
      ids.push(`s_${clock}`);
      h.store.create(meta(`s_${clock}`, { createdAt: clock++, ...facts(), ...role() }));
    } else if (action === 1 && !h.store.isDeleted(id)) {
      h.store.create({ ...h.store.readMeta(id)!, ...facts() });
    } else if (action === 2) {
      h.store.markDeleted(id);
    } else if (action === 3 && ids.length > 4) {
      h.store.remove(id);
      ids = ids.filter((other) => other !== id);
    } else if (action === 4) {
      h.store.patchMeta(id, { orchestrator: undefined, config: {}, ...role() });
    } else {
      h.store.patchMeta(id, facts());
    }
    h.lists.clear();
    // A path of its own each time, so this always is a protection change.
    h.store.patchMeta("s_probe", { worktreePath: `/probe/${step}` });
    const refreshed = new Map([...h.lists].filter(([sessionId]) => sessionId !== "s_probe"));
    assert.deepEqual(refreshed, h.scanned(), `step ${step}`);
    assert.deepEqual(h.withWorktrees(), h.scannedWithWorktrees(), `step ${step}`);
  }
  assert.equal(scans.mock.callCount(), before);
  assert.deepEqual(h.invalidated, []);
});

test("a deleted session's worktrees stay protected until its files are gone, at launch and on refresh", (t) => {
  const h = harness(t, [
    meta("s_gone", { worktrees: [created("/wt/gone")] }), meta("s_other"), meta("s_orch", ORCHESTRATOR),
  ]);
  const launch = () => paths(h.manager.managedWorktreeGuardProtections(h.store.readMeta("s_orch")!));
  assert.deepEqual(launch(), ["/wt/gone"]);
  h.store.markDeleted("s_gone");
  assert.deepEqual(launch(), ["/wt/gone"]);
  h.store.patchMeta("s_other", { worktreePath: "/wt/a" });
  assert.deepEqual(paths(h.lists.get("s_orch"))!.sort(), ["/wt/a", "/wt/gone"]);
  h.store.remove("s_gone");
  assert.deepEqual(launch(), ["/wt/a"]);
  h.store.patchMeta("s_other", { worktreePath: "/wt/b" });
  assert.deepEqual(paths(h.lists.get("s_orch")), ["/wt/b"]);
});

test("a session stays protected while any of its files could not be removed", (t) => {
  const h = harness(t, [
    meta("s_stuck", { worktrees: [created("/wt/stuck")] }), meta("s_other"), meta("s_orch", ORCHESTRATOR),
  ]);
  h.manager.managedWorktreeGuardProtections(h.store.readMeta("s_orch")!);
  const directory = join(h.storeRoot, "s_stuck");
  const remove = fs.rmSync;
  const partial = t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    if (path !== directory) return remove(path, options);
    remove(join(directory, "meta.json"));
    throw new Error("directory not empty");
  });
  // An unreadable parent directory makes an existing path look absent.
  const lookup = t.mock.method(fs, "existsSync", () => false);
  syncBuiltinESMExports();
  try {
    h.store.remove("s_stuck");
  } finally {
    partial.mock.restore();
    lookup.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(join(directory, "meta.json")), false);
  assert.equal(existsSync(directory), true);
  h.store.patchMeta("s_other", { worktreePath: "/wt/a" });
  assert.deepEqual(paths(h.lists.get("s_orch"))!.sort(), ["/wt/a", "/wt/stuck"]);
  h.store.remove("s_stuck");
  h.store.patchMeta("s_other", { worktreePath: "/wt/b" });
  assert.deepEqual(paths(h.lists.get("s_orch")), ["/wt/b"]);
});

test("a worktree written before its directory sync failed is protected by the next refresh", (t) => {
  const h = harness(t, [meta("s_child"), meta("s_other"), meta("s_orch", ORCHESTRATOR)]);
  h.manager.managedWorktreeGuardProtections(h.store.readMeta("s_orch")!);
  const sync = t.mock.method(h.store as unknown as { fsyncDirectory(path: string): void }, "fsyncDirectory",
    () => { throw new Error("sync failed"); });
  assert.throws(() => h.store.patchMeta("s_child", { worktrees: [created("/wt/new")] }), /sync failed/u);
  sync.mock.restore();
  h.store.patchMeta("s_other", { worktreePath: "/wt/a" });
  assert.deepEqual(new Map([["s_orch", h.lists.get("s_orch")]]), h.scanned());
  assert.deepEqual(paths(h.lists.get("s_orch"))!.sort(), ["/wt/a", "/wt/new"]);
});

test("the oldest session naming a worktree decides its pin, and a pin wins a tie", (t) => {
  // The pinning session sorts before the other one, then after it.
  for (const pinnedId of ["s_a", "s_z"]) {
    const pinned = meta(pinnedId, { worktreePath: "/wt/shared", worktreeBranch: "pinned" });
    const unpinned = meta("s_unpinned", { worktrees: [created("/wt/shared")] });
    const h = harness(t, [meta("s_orch", ORCHESTRATOR)]);
    h.manager.managedWorktreeGuardProtections(h.store.readMeta("s_orch")!);
    for (const session of [pinned, unpinned]) h.store.create(session);
    const pin = () => h.manager.managedWorktreeGuardProtections(h.store.readMeta("s_orch")!)
      .map((entry) => entry.pinnedBranch);
    assert.deepEqual(pin(), ["pinned"]);
    h.store.patchMeta("s_unpinned", { createdAt: 999 });
    assert.deepEqual(pin(), [undefined]);
  }
});

test("sessions created in the same millisecond are listed the same way however they were recorded", (t) => {
  const tied = ["s_c", "s_a", "s_b"].map((id) => meta(id, { worktrees: [created(`/wt/${id}`)] }));
  const live = harness(t, [meta("s_orch", ORCHESTRATOR)]);
  const launch = (h: ReturnType<typeof harness>) =>
    paths(h.manager.managedWorktreeGuardProtections(h.store.readMeta("s_orch")!));
  assert.deepEqual(launch(live), []);
  for (const session of tied) live.store.create(session);
  const restarted = harness(t, [meta("s_orch", ORCHESTRATOR), ...tied]);
  assert.deepEqual(launch(live), ["/wt/s_a", "/wt/s_b", "/wt/s_c"]);
  assert.deepEqual(launch(restarted), launch(live));
});

test("a session whose worktrees cannot be read fails every Orchestrator's refresh until it can be", (t) => {
  const h = harness(t, [meta("s_bad"), meta("s_other"), meta("o_1", ORCHESTRATOR), meta("o_2", ORCHESTRATOR)]);
  h.manager.managedWorktreeGuardProtections(h.store.readMeta("o_1")!);
  h.store.patchMeta("s_bad", { worktrees: [null] as never });
  // The damaged change itself reaches every Orchestrator, not only later ones.
  assert.deepEqual(h.invalidated.sort(), ["o_1", "o_2", "s_bad"]);
  assert.deepEqual([...h.lists], []);
  h.invalidated.length = 0;
  h.store.patchMeta("s_other", { worktreePath: "/wt/a" });
  assert.deepEqual(h.invalidated.sort(), ["o_1", "o_2"]);
  h.invalidated.length = 0;
  h.store.patchMeta("s_bad", { worktrees: [created("/wt/fixed")] });
  assert.deepEqual(h.invalidated, []);
  assert.deepEqual(paths(h.lists.get("o_1"))!.sort(), ["/wt/a", "/wt/fixed"]);
});

test("a legacy path that stops resolving to a recorded worktree is protected without a metadata write", {
  skip: process.platform === "win32" ? "POSIX symlinks" : false,
}, (t) => {
  const h = harness(t, [meta("s_other"), meta("s_orch", ORCHESTRATOR)]);
  const [recorded, elsewhere, alias] = ["recorded", "elsewhere", "alias"].map((name) => join(h.root, name)) as
    [string, string, string];
  mkdirSync(recorded);
  mkdirSync(elsewhere);
  symlinkSync(recorded, alias);
  h.store.create(meta("s_legacy", { worktreePath: alias, worktrees: [created(recorded)] }));
  h.store.patchMeta("s_other", { worktreePath: "/wt/a" });
  assert.deepEqual(paths(h.lists.get("s_orch"))!.sort(), [recorded, "/wt/a"].sort());
  rmSync(alias);
  symlinkSync(elsewhere, alias);
  h.store.patchMeta("s_other", { worktreePath: "/wt/b" });
  assert.deepEqual(paths(h.lists.get("s_orch"))!.sort(), [alias, recorded, "/wt/b"].sort());
});
