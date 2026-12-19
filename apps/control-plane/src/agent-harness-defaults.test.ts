import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import Fastify from "fastify";
import { PROTOCOL_VERSION, type RunnerMetadata } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import type { AuthPrincipal, HumanPrincipal } from "./identity.js";
import {
  AgentHarnessDefaultsSettings,
  agentHarnessIdentityKey,
  parseAgentHarnessDefaultConfig,
  parseAgentHarnessIdentity,
} from "./agent-harness-defaults.js";
import { registerAgentHarnessDefaultsRoutes } from "./agent-harness-defaults-route.js";

function runner(runnerId: string, models: string[], permissionModes: string[]): RunnerMetadata {
  return {
    runnerId,
    hostname: runnerId === "runner-a" ? "Laptop" : "Desktop",
    os: "linux",
    version: "1.0.0",
    workspaces: [{ id: "workspace", name: "Workspace", path: "/workspace" }],
    agents: [{
      id: "codex",
      name: "Codex App Server",
      command: "/secret/path/codex",
      args: ["app-server"],
      env: { SECRET: "must-not-project" },
      driver: "codex-app-server",
      available: true,
      context: { kind: "native" },
      capabilities: {
        models: models.map((id, index) => ({
          id,
          displayName: id[0]!.toUpperCase() + id.slice(1),
          default: index === 0,
          efforts: id === "luna" ? ["low", "high"] : ["high"],
        })),
        effortLevels: ["low", "high"],
        permissionModes,
        slashCommands: [],
        supportsImages: true,
        supportsApprovals: true,
      },
    }],
  };
}

function localHuman(db: ControlPlaneDb, role: HumanPrincipal["role"] = "viewer"): HumanPrincipal {
  const local = db.localIdentityContext();
  return {
    kind: "human",
    actorId: local.userId,
    userId: local.userId,
    userName: local.userName,
    organizationId: local.organizationId,
    organizationName: local.organizationName,
    role,
    deviceId: "device",
    localBootstrap: false,
  };
}

test("Antigravity Full Permissions Mode is saved and reports machine compatibility from discovery", () => {
  const path = mkdtempSync(join(tmpdir(), "agy-defaults-"));
  const dbPath = join(path, "control-plane.sqlite");
  let db = ControlPlaneDb.open(dbPath);
  try {
    const metadata = runner("runner-a", ["qwen-code"], ["auto", "antigravity-full-permissions"]);
    metadata.agents[0] = { ...metadata.agents[0]!, id: "google-antigravity", name: "Google Antigravity", driver: "acp" };
    db.registerRunner(metadata, 1, PROTOCOL_VERSION);
    const settings = new AgentHarnessDefaultsSettings(db);
    const principal = localHuman(db);
    assert.deepEqual(settings.view(principal).defaults[0]?.installations[0]?.permissionModes,
      ["auto", "antigravity-full-permissions"]);
    const request = {
      agentId: "google-antigravity", driver: "acp", context: { kind: "native" },
      config: { permissionMode: "antigravity-full-permissions" },
    };
    assert.equal(settings.update(principal, request).defaults[0]?.compatibleInstallations, 1);
    db.close();
    db = ControlPlaneDb.open(dbPath);
    const reloaded = new AgentHarnessDefaultsSettings(db);
    assert.deepEqual(reloaded.view(principal).defaults[0]?.preference, request.config);

    metadata.agents[0]!.capabilities!.permissionModes = ["auto"];
    db.updateRunnerAgents("runner-a", metadata.agents, Date.now());
    const drifted = reloaded.view(principal).defaults[0];
    assert.deepEqual(drifted?.preference, request.config);
    assert.equal(drifted?.compatibleInstallations, 0);
    assert.throws(() => reloaded.update(principal, request), /not supported/u);
  } finally {
    db.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("Agent Harness defaults aggregate installations, preserve drift, and remain per user", () => {
  const db = ControlPlaneDb.open(":memory:");
  const firstRunner = runner("runner-a", ["sol", "luna"], ["auto-review", "full-access"]);
  db.registerRunner(firstRunner, 1, PROTOCOL_VERSION);
  db.registerRunner(runner("runner-b", ["sol"], ["auto-review"]), 2, PROTOCOL_VERSION);
  const settings = new AgentHarnessDefaultsSettings(db);
  const principal = localHuman(db);
  const initial = settings.view(principal);
  assert.equal(initial.defaults.length, 1);
  assert.equal(initial.defaults[0]?.agentId, "codex-app-server", "a built-in harness is named by its driver, not a Machine's row id");
  assert.equal(initial.defaults[0]?.name, "Codex App Server");
  assert.equal(initial.defaults[0]?.installations.length, 2);
  assert.equal(JSON.stringify(initial).includes("must-not-project"), false);
  assert.equal(JSON.stringify(initial).includes("/secret/path"), false);

  db.setMachineDisplayName("runner-a", "Primary Development Machine");
  const renamed = settings.view(principal).defaults[0]?.installations
    .find((installation) => installation.runnerId === "runner-a");
  assert.equal(renamed?.machineName, "Primary Development Machine");
  db.setMachineDisplayName("runner-b", "Primary Development Machine");
  assert.deepEqual(settings.view(principal).defaults[0]?.installations.map((installation) => installation.runnerId),
    ["runner-a", "runner-b"], "equal display labels must retain a deterministic runner-id tie-breaker");
  db.setMachineDisplayName("runner-b", "");
  db.setMachineDisplayName("runner-a", "");
  assert.equal(settings.view(principal).defaults[0]?.installations
    .find((installation) => installation.runnerId === "runner-a")?.machineName, "Laptop");
  db.raw().prepare("UPDATE runners SET hostname='' WHERE runner_id=?").run("runner-a");
  assert.equal(settings.view(principal).defaults[0]?.installations
    .find((installation) => installation.runnerId === "runner-a")?.machineName, "runner-a");

  const updated = settings.update(principal, {
    agentId: "codex",
    driver: "codex-app-server",
    context: { kind: "native" },
    config: { model: "luna", effort: "low", permissionMode: "full-access" },
  }, 10);
  assert.deepEqual(updated.defaults[0]?.preference, {
    model: "luna", effort: "low", permissionMode: "full-access",
  });
  assert.equal(updated.defaults[0]?.compatibleInstallations, 1);

  db.raw().prepare("INSERT INTO identity_users (user_id, display_name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)")
    .run("other-user", "Other User", 3, 3);
  db.raw().prepare("INSERT INTO identity_memberships VALUES (?, ?, 'viewer', ?, ?)")
    .run(principal.organizationId, "other-user", 3, 3);
  const other: HumanPrincipal = { ...principal, actorId: "other-user", userId: "other-user", userName: "Other User" };
  assert.equal(settings.view(other).defaults[0]?.preference, undefined,
    "one user's preference must never project into another user's view");
  settings.update(other, {
    agentId: "codex", driver: "codex-app-server", context: { kind: "native" },
    config: { model: "sol", effort: "high", permissionMode: "auto-review" },
  }, 9);
  assert.deepEqual(db.getAgentHarnessDefault("other-user", {
    agentId: "codex", driver: "codex-app-server", context: { kind: "native" },
  })?.config, { model: "sol", effort: "high", permissionMode: "auto-review" });
  assert.deepEqual(db.getAgentHarnessDefault(principal.userId, {
    agentId: "codex", driver: "codex-app-server", context: { kind: "native" },
  })?.config, { model: "luna", effort: "low", permissionMode: "full-access" });

  db.updateRunnerAgents("runner-a", runner("runner-a", ["sol"], ["auto-review"]).agents, 11);
  const drifted = settings.view(principal);
  assert.equal(drifted.defaults[0]?.compatibleInstallations, 0);
  assert.deepEqual(drifted.defaults[0]?.preference, {
    model: "luna", effort: "low", permissionMode: "full-access",
  }, "discovery drift must not silently rewrite the saved preference");

  assert.throws(() => settings.update(principal, {
    agentId: "codex",
    driver: "codex-app-server",
    context: { kind: "native" },
    config: { model: "luna", effort: "low", permissionMode: "full-access" },
  }), /not supported/);
  assert.equal(settings.delete(principal, {
    agentId: "codex", driver: "codex-app-server", context: { kind: "native" },
  }).defaults[0]?.preference, undefined);
});

test("Agent Harness default parsing rejects ambiguous identities and free-form empty config", () => {
  assert.equal(parseAgentHarnessIdentity({ agentId: "codex", driver: "unknown", context: { kind: "native" } }), null);
  assert.equal(parseAgentHarnessIdentity({ agentId: "codex", driver: "codex", context: { kind: "wsl", distro: "" } }), null);
  assert.equal(parseAgentHarnessDefaultConfig({}), null);
  assert.equal(parseAgentHarnessDefaultConfig({ model: " luna " }), null);
  const identity = parseAgentHarnessIdentity({
    agentId: "codex", driver: "codex-app-server", context: { kind: "wsl", distro: "Ubuntu" },
  });
  assert.ok(identity);
  assert.equal(agentHarnessIdentityKey(identity), '["codex-app-server","codex-app-server","wsl","Ubuntu"]',
    "a built-in harness key ignores the Machine-local agent id");
  assert.equal(agentHarnessIdentityKey({ agentId: "claude", driver: "acp", context: { kind: "native" } }),
    '["claude","acp","native",""]', "an ACP key keeps its agent id");
  assert.deepEqual(parseAgentHarnessIdentity({
    agentId: "pi", driver: "pi", context: { kind: "native" },
  }), { agentId: "pi", driver: "pi", context: { kind: "native" } });
});

test("Agent Harness defaults persist Pi selections", () => {
  const db = ControlPlaneDb.open(":memory:");
  const userId = db.localIdentityContext().userId;
  const identity = { agentId: "pi", driver: "pi" as const, context: { kind: "native" as const } };
  db.setAgentHarnessDefault(userId, identity, { model: "anthropic/sonnet", effort: "high" }, 10);
  assert.deepEqual(db.getAgentHarnessDefault(userId, identity)?.config, {
    model: "anthropic/sonnet",
    effort: "high",
  });
});

test("Agent Harness defaults migration preserves legacy rows and admits Pi", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-harness-defaults-v155-"));
  const path = join(root, "control-plane.sqlite");
  try {
    const initial = ControlPlaneDb.open(path);
    const userId = initial.localIdentityContext().userId;
    initial.setAgentHarnessDefault(userId, {
      agentId: "codex",
      driver: "codex",
      context: { kind: "native" },
    }, { model: "gpt-5" }, 7);
    initial.close();

    const legacy = new DatabaseSync(path);
    legacy.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN IMMEDIATE;
      CREATE TABLE agent_harness_defaults_legacy (
        user_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        driver TEXT NOT NULL CHECK (driver IN ('acp','codex','codex-app-server','claude-code')),
        context_kind TEXT NOT NULL CHECK (context_kind IN ('native','wsl')),
        context_distro TEXT NOT NULL DEFAULT '',
        model TEXT,
        effort TEXT,
        permission_mode TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, agent_id, driver, context_kind, context_distro),
        CHECK (context_kind='wsl' OR context_distro=''),
        CHECK (model IS NOT NULL OR effort IS NOT NULL OR permission_mode IS NOT NULL),
        FOREIGN KEY (user_id) REFERENCES identity_users(user_id) ON DELETE CASCADE
      );
      INSERT INTO agent_harness_defaults_legacy SELECT * FROM agent_harness_defaults;
      DROP TABLE agent_harness_defaults;
      ALTER TABLE agent_harness_defaults_legacy RENAME TO agent_harness_defaults;
      COMMIT;
      PRAGMA foreign_keys = ON;
    `);
    legacy.close();

    const migrated = ControlPlaneDb.open(path);
    assert.equal(migrated.getAgentHarnessDefault(userId, {
      agentId: "codex", driver: "codex", context: { kind: "native" },
    })?.config.model, "gpt-5");
    migrated.setAgentHarnessDefault(userId, {
      agentId: "pi", driver: "pi", context: { kind: "native" },
    }, { model: "anthropic/sonnet" }, 8);
    assert.equal(migrated.getAgentHarnessDefault(userId, {
      agentId: "pi", driver: "pi", context: { kind: "native" },
    })?.config.model, "anthropic/sonnet");
    migrated.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function claudeRunner(runnerId: string, agents: Array<{ id: string; driver: "claude-code" | "acp" }>): RunnerMetadata {
  return {
    runnerId,
    hostname: runnerId,
    os: "linux",
    version: "1.0.0",
    workspaces: [{ id: "workspace", name: "Workspace", path: "/workspace" }],
    agents: agents.map(({ id, driver }) => ({
      id,
      name: driver === "acp" ? "Claude Code (ACP)" : `Claude ${id}`,
      command: "claude",
      args: [],
      env: {},
      driver,
      available: true,
      context: { kind: "native" as const },
      capabilities: {
        models: [{ id: "opus", displayName: "Opus", default: true, efforts: ["high"] }],
        effortLevels: ["high"],
        permissionModes: ["default"],
        slashCommands: [],
        supportsImages: true,
        supportsApprovals: true,
      },
    })),
  };
}

test("one saved Claude Code default applies on every Machine whatever each names its row (#3247)", () => {
  const db = ControlPlaneDb.open(":memory:");
  // Machine A calls its native Claude Code row `claude-code`; Machine B calls it `claude-native`
  // and uses `claude-code` for an ACP wrapper.
  db.registerRunner(claudeRunner("machine-a", [{ id: "claude-code", driver: "claude-code" }]), 1, PROTOCOL_VERSION);
  db.registerRunner(claudeRunner("machine-b", [
    { id: "claude-native", driver: "claude-code" },
    { id: "claude-code", driver: "acp" },
  ]), 2, PROTOCOL_VERSION);
  const settings = new AgentHarnessDefaultsSettings(db);
  const principal = localHuman(db);
  const view = settings.view(principal);
  const native = view.defaults.filter((option) => option.driver === "claude-code");
  assert.equal(native.length, 1, "both native rows are one harness");
  assert.equal(native[0]?.name, "Claude Code");
  assert.deepEqual(native[0]?.installations.map((installation) => installation.runnerId), ["machine-a", "machine-b"]);
  assert.deepEqual(view.defaults.filter((option) => option.driver === "acp").map((option) => option.agentId), ["claude-code"],
    "the ACP row stays its own harness");

  settings.update(principal, {
    agentId: "claude-code", driver: "claude-code", context: { kind: "native" }, config: { model: "opus" },
  }, 10);
  for (const agentId of ["claude-code", "claude-native"]) {
    assert.equal(db.getAgentHarnessDefault(principal.userId, {
      agentId, driver: "claude-code", context: { kind: "native" },
    })?.config.model, "opus", `${agentId} on its Machine receives the saved default`);
  }
  assert.equal(db.getAgentHarnessDefault(principal.userId, {
    agentId: "claude-code", driver: "acp", context: { kind: "native" },
  }), null, "a native default never applies to an ACP row that shares its id");
});

test("migration collapses per-row built-in defaults onto one harness and keeps the newest (#3247)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-harness-defaults-3247-"));
  const path = join(root, "control-plane.sqlite");
  try {
    const initial = ControlPlaneDb.open(path);
    const userId = initial.localIdentityContext().userId;
    initial.close();
    const legacy = new DatabaseSync(path);
    const insert = legacy.prepare(`INSERT INTO agent_harness_defaults
      (user_id, agent_id, driver, context_kind, context_distro, model, effort, permission_mode, updated_at)
      VALUES (?, ?, ?, 'native', '', ?, NULL, NULL, ?)`);
    insert.run(userId, "claude-code", "claude-code", "sonnet", 5);
    insert.run(userId, "claude-native", "claude-code", "opus", 9);
    insert.run(userId, "codex", "codex-app-server", "sol", 3);
    insert.run(userId, "claude-code", "acp", "haiku", 4);
    legacy.close();

    const migrated = ControlPlaneDb.open(path);
    assert.deepEqual(migrated.listAgentHarnessDefaults(userId).map((record) =>
      [record.agentId, record.driver, record.config.model]).sort(), [
      ["claude-code", "acp", "haiku"],
      ["claude-code", "claude-code", "opus"],
      ["codex-app-server", "codex-app-server", "sol"],
    ], "the newest native Claude Code row survives under the canonical id; ACP is untouched");
    migrated.close();
    const reopened = ControlPlaneDb.open(path);
    assert.equal(reopened.listAgentHarnessDefaults(userId).length, 3, "the migration is idempotent");
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Agent Harness default routes require a human and let each authenticated user manage only their own rows", async () => {
  const db = ControlPlaneDb.open(":memory:");
  db.registerRunner(runner("runner-a", ["sol", "luna"], ["auto-review", "full-access"]), 1, PROTOCOL_VERSION);
  const human = localHuman(db, "viewer");
  const principals = new Map<string, AuthPrincipal>([
    ["human", human],
    ["agent", {
      kind: "agent",
      actorId: "agent",
      organizationId: human.organizationId,
      delegatedScope: { organizationId: human.organizationId, owner: { kind: "organization", organizationId: human.organizationId } },
    }],
  ]);
  const app = Fastify();
  registerAgentHarnessDefaultsRoutes(app, new AgentHarnessDefaultsSettings(db), (request) =>
    principals.get(request.headers.authorization?.replace(/^Bearer /, "") ?? "") ?? null);

  assert.equal((await app.inject({ method: "GET", url: "/api/agent-harness-defaults" })).statusCode, 403);
  assert.equal((await app.inject({
    method: "GET", url: "/api/agent-harness-defaults", headers: { authorization: "Bearer agent" },
  })).statusCode, 403);
  const saved = await app.inject({
    method: "PUT",
    url: "/api/agent-harness-defaults",
    headers: { authorization: "Bearer human" },
    payload: {
      agentId: "codex", driver: "codex-app-server", context: { kind: "native" },
      config: { model: "luna", effort: "low", permissionMode: "full-access" },
    },
  });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.headers["cache-control"], "private, no-store");
  assert.equal(saved.json().defaults[0].preference.permissionMode, "full-access");
  assert.equal((await app.inject({
    method: "PUT", url: "/api/agent-harness-defaults", headers: { authorization: "Bearer human" },
    payload: { agentId: "codex", driver: "codex-app-server", context: { kind: "native" }, config: {} },
  })).statusCode, 400);
  assert.equal((await app.inject({
    method: "DELETE", url: "/api/agent-harness-defaults", headers: { authorization: "Bearer human" },
    payload: { agentId: "codex", driver: "codex-app-server", context: { kind: "native" } },
  })).statusCode, 200);
  assert.equal(db.listAgentHarnessDefaults(human.userId).length, 0);
  await app.close();
});
