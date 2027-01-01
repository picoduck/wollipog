/**
 * A launch learns what every stored session can write, and which Codex homes to protect, from an
 * inventory the store keeps in step, not from a scan of every stored session (#5371). These tests hold
 * both answers to what a fresh scan would have said, and the launch to failing when that is unknown.
 */

import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { configuredCodexHomes, configuredSessionWritableGrants, configuredSessionWritablePaths, type WritableSession } from "./review-trust.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import { WorktreeGuardInventory } from "./worktree-guard-inventory.js";

function meta(sessionId: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId, agentId: "codex", workspaceId: "repo", repoPath: "/repo", worktreePath: null,
    driver: "codex-app-server", command: "codex", args: [], env: {}, context: { kind: "native" },
    agentSessionId: null, status: "stopped", title: sessionId, config: {}, tokensIn: 0, tokensOut: 0,
    costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1000, updatedAt: 1000,
    ...overrides,
  };
}

const answers = (sessions: Iterable<WritableSession>) => {
  const sources = { sessions: [...sessions],
    removedWorkspaces: [{ id: "removed", additionalDirectoryGrants: ["/granted"], sharedWritableDirectories: ["/shared"] }] };
  return { homes: configuredCodexHomes("/home/operator", sources), grants: configuredSessionWritableGrants(sources) };
};

function harness(t: TestContext, sessions: SessionMeta[]) {
  const root = mkdtempSync(join(tmpdir(), "wollipog-writable-sessions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storeRoot = join(root, "sessions");
  const writer = new SessionStore(storeRoot);
  for (const session of sessions) writer.create(session);
  const store = new SessionStore(storeRoot);
  const protectedHomes: Array<readonly string[] | undefined> = [];
  const manager = new SessionManager(() => {}, () => {}, store, "test-runner", undefined, undefined, root);
  t.after(() => manager.shutdownAll());
  Object.assign(manager, {
    resolveIsolationBoundary: async (_policy: unknown, _context: unknown, _deps: unknown, state: { codexHomes?: readonly string[] }) => {
      protectedHomes.push(state.codexHomes);
    },
  });
  manager.setCodexHomes(() => configuredCodexHomes("/home/operator", { sessions: manager.writableSessions() }));
  /** The step of every launch that decides its sandbox. */
  const launch = () => (manager as unknown as { resolveIsolation(...args: unknown[]): Promise<unknown> })
    .resolveIsolation({ mode: "provider" }, { kind: "native" }, {}, { env: {} });
  /** Count the listings of the store's directory during `work`, each failing while `fails` says so. */
  const countListings = async (work: () => unknown, fails: () => boolean = () => false) => {
    const list = fs.readdirSync as (...args: unknown[]) => unknown;
    let count = 0;
    const mock = t.mock.method(fs, "readdirSync", (...args: unknown[]) => {
      if (args[0] === storeRoot) {
        count++;
        if (fails()) throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      }
      return list(...args);
    });
    syncBuiltinESMExports();
    try {
      await work();
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    return count;
  };
  const assertFresh = (message: string) => assert.deepEqual(
    answers(manager.writableSessions()), answers(new SessionStore(storeRoot).listSessions()), message);
  return { storeRoot, store, manager, launch, protectedHomes, countListings, assertFresh };
}

test("a launch neither lists nor reads the stored sessions, and protects the homes a fresh scan names", async (t) => {
  const h = harness(t, Array.from({ length: 40 }, (_, i) =>
    meta(`s_${i}`, { createdAt: 1000 + i, providerCredentialHome: `/accounts/${i % 3}` })));
  await h.launch();
  const scans = t.mock.method(h.store, "listSessions");
  const reads = t.mock.method(h.store, "readMeta");
  assert.equal(await h.countListings(() => Promise.all([h.launch(), h.launch(), h.launch()])), 0);
  assert.equal(scans.mock.callCount(), 0);
  assert.equal(reads.mock.callCount(), 0);
  const expected = ["/home/operator/.codex", "/accounts/0", "/accounts/1", "/accounts/2"];
  assert.deepEqual(h.protectedHomes, [expected, expected, expected, expected]);
});

test("both answers follow every write that changes what a session can write, and its deletion", (t) => {
  const h = harness(t, [meta("s_a"), meta("s_b", { createdAt: 2000 })]);
  h.assertFresh("seeded");
  const steps: Array<[string, Partial<SessionMeta>]> = [
    ["credential home", { providerCredentialHome: "/accounts/a" }],
    ["pending home", { pendingProviderCredentialHome: "/accounts/next" }],
    ["account switch", { providerCredentialHome: "/accounts/next", pendingProviderCredentialHome: undefined, providerConversationHome: "/accounts/a" }],
    ["worktree", { worktreePath: "/wt/a", worktrees: [{ id: "a", path: "/wt/a", branch: "a", source: "created" }] }],
    ["second worktree", { worktrees: [{ id: "a", path: "/wt/a", branch: "a", source: "created" }, { id: "b", path: "/wt/b", branch: "b", source: "attached" }] }],
    ["adopted state", { adoptedProviderState: { driver: "pi", sessionDir: "/adopted" } }],
    ["repository", { repoPath: "/moved" }],
    ["removed workspace", { workspaceId: "removed" }],
    ["no worktree", { worktreePath: null, worktrees: [] }],
  ];
  for (const [step, patch] of steps) {
    const before = JSON.stringify(answers(h.manager.writableSessions()));
    h.store.patchMeta("s_a", patch);
    assert.notEqual(JSON.stringify(answers(h.manager.writableSessions())), before, `${step} changes an answer`);
    h.assertFresh(step);
  }
  h.store.create(meta("s_new", { createdAt: 500, providerCredentialHome: "/accounts/new" }));
  h.assertFresh("created");
  // Its files, and whatever it wrote, are still there.
  h.store.markDeleted("s_a");
  h.assertFresh("being deleted");
  assert.ok(answers(h.manager.writableSessions()).homes.includes("/accounts/next"));
  h.store.remove("s_a");
  h.assertFresh("deleted");
  assert.ok(!answers(h.manager.writableSessions()).homes.includes("/accounts/next"));
});

test("a launch protects the home another launch has just recorded", async (t) => {
  const h = harness(t, [meta("s_first"), meta("s_second")]);
  await h.launch();
  // Nothing awaits between one session's write and another's launch.
  h.store.patchMeta("s_first", { pendingProviderCredentialHome: "/accounts/switching" });
  await h.launch();
  assert.deepEqual(h.protectedHomes, [["/home/operator/.codex"], ["/home/operator/.codex", "/accounts/switching"]]);
});

test("a session that could not be read at first counts as soon as it can be", (t) => {
  const h = harness(t, [meta("s_ok"), meta("s_late", { createdAt: 2000, providerCredentialHome: "/accounts/late" })]);
  const file = join(h.storeRoot, "s_late", "meta.json");
  const stored = JSON.stringify(new SessionStore(h.storeRoot).readMeta("s_late"));
  writeFileSync(file, "{");
  assert.deepEqual(h.manager.writableSessions().map((session) => session.sessionId), ["s_ok"]);
  writeFileSync(file, stored);
  assert.ok(answers(h.manager.writableSessions()).homes.includes("/accounts/late"));
  h.assertFresh("read again");
  const reads = t.mock.method(h.store, "readMeta");
  h.manager.writableSessions();
  assert.equal(reads.mock.callCount(), 0, "and is not read for it again");
});

test("a session that could not be read when startup filled the inventory again still comes back", (t) => {
  const h = harness(t, [meta("s_ok"), meta("s_late", { createdAt: 2000, providerCredentialHome: "/accounts/late" })]);
  const file = join(h.storeRoot, "s_late", "meta.json");
  const stored = JSON.stringify(new SessionStore(h.storeRoot).readMeta("s_late"));
  assert.equal(h.manager.writableSessions().length, 2);
  writeFileSync(file, "{");
  h.manager.reconcileStore();
  assert.deepEqual(h.manager.writableSessions().map((session) => session.sessionId), ["s_ok"]);
  writeFileSync(file, stored);
  assert.ok(answers(h.manager.writableSessions()).homes.includes("/accounts/late"));
  h.assertFresh("read again");
});

test("a launch fails until the store can be listed, and then counts every session", async (t) => {
  const h = harness(t, [meta("s_a", { providerCredentialHome: "/accounts/a" })]);
  let failing = true;
  await h.countListings(() => {
    assert.throws(() => h.launch(), /stored sessions could not be listed/u);
    // Knowing one session says nothing about the others.
    h.store.create(meta("s_b", { createdAt: 2000, providerCredentialHome: "/accounts/b" }));
    assert.throws(() => h.launch(), /stored sessions could not be listed/u);
    failing = false;
    assert.deepEqual(h.manager.writableSessions().map((session) => session.sessionId), ["s_a", "s_b"]);
  }, () => failing);
  h.assertFresh("listed");
});

test("a launch fails while a session's directories cannot be known", async (t) => {
  const h = harness(t, [meta("s_ok"), meta("s_damaged", { providerCredentialHome: "/accounts/damaged" })]);
  const file = join(h.storeRoot, "s_damaged", "meta.json");
  const reset = join(h.storeRoot, "s_damaged", "events.reset.json");
  const stored = JSON.stringify(new SessionStore(h.storeRoot).readMeta("s_damaged"));
  // Damaged when the inventory is first filled: nothing is known yet.
  writeFileSync(reset, "damaged");
  for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => h.launch(), /reset intent is malformed/u);
  rmSync(reset);
  // Unreadable then, damaged afterwards: known to be missing, so still not skipped.
  writeFileSync(file, "{");
  await h.launch();
  writeFileSync(file, stored);
  writeFileSync(reset, "damaged");
  for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => h.launch(), /reset intent is malformed/u);
  rmSync(reset);
  await h.launch();
  assert.deepEqual(h.protectedHomes, [["/home/operator/.codex"], ["/home/operator/.codex", "/accounts/damaged"]]);
});

test("the inventory keeps a session's home variables and no other environment value", () => {
  const inventory = new WorktreeGuardInventory(() => []);
  inventory.seed([meta("s_env", { env: { HOME: "/home/agent", CODEX_HOME: "/codex", CLAUDE_CONFIG_DIR: "/claude", API_KEY: "secret" } })]);
  assert.deepEqual(inventory.sessions()[0]!.env, { HOME: "/home/agent", CODEX_HOME: "/codex", CLAUDE_CONFIG_DIR: "/claude" });
});

test("the writable paths are exactly the distinct paths of the named grants, in order", () => {
  const sources = {
    hostEnv: { CODEX_HOME: "/host/codex", HOME: "/host" },
    workspaces: [{ name: "w", path: "/repo", additionalDirectoryGrants: ["/granted", "relative"], sharedWritableDirectories: ["/shared"] }],
    providerAccounts: [{ label: "a", directory: "/accounts/a" }],
    agents: [{ id: "codex", env: { HOME: "/host", CLAUDE_CONFIG_DIR: "/agent/claude" } }],
    removedWorkspaces: [{ id: "removed", additionalDirectoryGrants: ["/history"] }],
    sessions: [
      meta("s_1", { workspaceId: "removed", providerCredentialHome: "/accounts/a", env: { HOME: "/session", CODEX_HOME: "" } }),
      meta("s_2", { worktreePath: "/wt/2", adoptedProviderState: { driver: "pi", sessionDir: "/adopted" } }),
    ],
  };
  const grants = configuredSessionWritableGrants(sources);
  assert.deepEqual(configuredSessionWritablePaths(sources), [...new Set(grants.map((grant) => grant.path))]);
  assert.deepEqual(grants.filter((grant) => grant.path === "/accounts/a").map((grant) => grant.grant), [`provider account "a"`, "session s_1"]);
  assert.ok(grants.some((grant) => grant.path === "/session/.codex" && grant.grant === "HOME in session s_1" && grant.sessionId === "s_1"));
});
