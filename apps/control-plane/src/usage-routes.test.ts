import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import Fastify from "fastify";
import { ANTIGRAVITY_AGENT_ID, PROTOCOL_VERSION, type ControlPlaneToRunner } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import type { AuthPrincipal, HumanPrincipal } from "./identity.js";
import { registerUsageRoutes } from "./usage-routes.js";
import { UsageRateTableService } from "./usage-rate-table.js";

function human(role: HumanPrincipal["role"], organizationId = "org_personal"): HumanPrincipal {
  return {
    kind: "human",
    actorId: `${role}-user`,
    userId: `${role}-user`,
    userName: role,
    organizationId,
    organizationName: organizationId,
    role,
    deviceId: `${role}-device`,
    localBootstrap: false,
  };
}

test("usage routes enforce human scope, retention roles, strict inputs, and content-free output", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const principals = new Map<string, AuthPrincipal>([
    ["viewer", human("viewer")],
    ["operator", human("operator")],
    ["admin", human("admin")],
    ["owner", human("owner")],
    ["foreign-admin", human("admin", "org_foreign")],
    ["scoped-agent", {
      kind: "agent", actorId: "agent-1", organizationId: "org_personal",
      delegatedScope: { organizationId: "org_personal", owner: { kind: "user", userId: "viewer-user" } },
    }],
    ["org-agent", {
      kind: "agent", actorId: "agent-2", organizationId: "org_personal",
      delegatedScope: { organizationId: "org_personal", owner: { kind: "organization", organizationId: "org_personal" } },
    }],
  ]);
  const app = Fastify();
  registerUsageRoutes(app, db, (request) => {
    const header = request.headers.authorization;
    return typeof header === "string" ? principals.get(header.replace(/^Bearer /, "")) ?? null : null;
  });
  db.raw().prepare(
    `INSERT INTO usage_hourly
       (bucket_ts, organization_id, owner_kind, owner_id, runner_id, workspace_id, agent_id, driver, model,
        input_tokens, output_tokens, cost_microusd)
     VALUES (?, 'org_personal', 'organization', 'org_personal', 'safe-runner', '', 'safe-agent', 'acp', '', 2, 1, 3)`,
  ).run(Math.floor(Date.now() / 3_600_000) * 3_600_000);

  assert.equal((await app.inject({ method: "GET", url: "/api/usage" })).statusCode, 403);
  for (const token of ["scoped-agent", "org-agent"]) {
    assert.equal((await app.inject({ method: "GET", url: "/api/usage", headers: { authorization: `Bearer ${token}` } })).statusCode, 403);
  }
  for (const token of ["viewer", "operator", "admin", "owner"]) {
    assert.equal((await app.inject({ method: "GET", url: "/api/usage", headers: { authorization: `Bearer ${token}` } })).statusCode, 200);
  }
  for (const token of ["viewer", "operator", "scoped-agent", "org-agent"]) {
    assert.equal((await app.inject({
      method: "PUT", url: "/api/usage/retention", headers: { authorization: `Bearer ${token}` },
      payload: { hourlyDays: 7, dailyDays: 30 },
    })).statusCode, 403);
  }
  for (const token of ["admin", "owner"]) {
    assert.equal((await app.inject({
      method: "PUT", url: "/api/usage/retention", headers: { authorization: `Bearer ${token}` },
      payload: { hourlyDays: 7, dailyDays: 30 },
    })).statusCode, 200);
  }
  assert.equal((await app.inject({
    method: "PUT", url: "/api/usage/retention", headers: { authorization: "Bearer owner" },
    payload: { hourlyDays: "7", dailyDays: 30 },
  })).statusCode, 400);
  assert.equal((await app.inject({
    method: "PUT", url: "/api/usage/retention", headers: { authorization: "Bearer foreign-admin" },
    payload: { hourlyDays: 2, dailyDays: 30 },
  })).statusCode, 200);
  assert.equal(db.getUsageRetentionPolicy("org_personal").hourlyDays, 7);
  assert.equal(db.getUsageRetentionPolicy("org_foreign").hourlyDays, 2, "retention writes stay in the principal organization");

  for (const url of [
    "/api/usage?days=7.5",
    "/api/usage?days=7&days=8",
    `/api/usage?runnerId=${"x".repeat(257)}`,
    "/api/usage?granularity=month",
  ]) {
    assert.equal((await app.inject({ method: "GET", url, headers: { authorization: "Bearer owner" } })).statusCode, 400);
  }
  const weekly = await app.inject({
    method: "GET", url: "/api/usage?days=30&granularity=week", headers: { authorization: "Bearer owner" },
  });
  assert.equal(weekly.statusCode, 200);
  const weeklyBody = weekly.json<{ granularity: string; supportedGranularities: string[] }>();
  assert.equal(weeklyBody.granularity, "week");
  assert.deepEqual(weeklyBody.supportedGranularities, ["hour", "day", "week"]);
  db.raw().prepare(
    `INSERT INTO usage_daily
       (bucket_ts, organization_id, owner_kind, owner_id, runner_id, workspace_id, agent_id, driver, model,
        input_tokens, output_tokens, cost_microusd)
     VALUES (?, 'org_personal', 'organization', 'org_personal', 'rolled-runner', '', '', 'acp', '', 1, 0, 1)`,
  ).run(Math.floor(Date.now() / 86_400_000) * 86_400_000);
  const legacyDefault = await app.inject({
    method: "GET", url: "/api/usage?days=7", headers: { authorization: "Bearer owner" },
  });
  assert.equal(legacyDefault.statusCode, 200, "a legacy request without granularity keeps the complete-result fallback");
  assert.equal(legacyDefault.json<{ granularity: string }>().granularity, "day");
  const unavailableHour = await app.inject({
    method: "GET", url: "/api/usage?days=7&granularity=hour", headers: { authorization: "Bearer owner" },
  });
  assert.equal(unavailableHour.statusCode, 400);
  assert.equal(unavailableHour.json<{ code: string }>().code, "USAGE_HOURLY_DATA_UNAVAILABLE");
  const response = await app.inject({ method: "GET", url: "/api/usage?days=7", headers: { authorization: "Bearer owner" } });
  const body = response.json<Record<string, unknown>>();
  const forbiddenKeys = new Set(["sessionId", "prompt", "path", "toolInput", "eventBody", "environment", "auth"]);
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    for (const [key, nested] of Object.entries(value)) {
      assert.equal(forbiddenKeys.has(key), false, `forbidden response key: ${key}`);
      visit(nested);
    }
  };
  visit(body);
  assert.equal(JSON.stringify(body).includes("Bearer owner"), false);
  assert.equal(body.privacy, "content-free aggregates only; no session ids, prompts, paths, tool inputs, event bodies, environment values, or auth data");

  await app.close();
  db.close();
});

test("subscription usage routes are human-scoped and refresh only visible current online runners", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const agent = {
    id: "codex", name: "Codex", command: "codex", args: [], env: {},
    driver: "codex-app-server" as const, context: { kind: "native" as const },
    codexAppServer: { status: "supported" as const, appServerAvailable: true, transport: "stdio" as const,
      contractFingerprint: "test" },
  };
  const register = (runnerId: string, protocolVersion: number, userId: string) => db.registerRunner({
    runnerId, hostname: runnerId, os: "linux", version: "1", agents: [agent], workspaces: [],
    ...(runnerId === "current" ? {
      providerAccounts: [{ id: "work", label: "Work", provider: "codex" as const, authStatus: "authenticated" as const }],
    } : {}),
  }, Date.now(), protocolVersion, {
    organizationId: "org_personal", owner: { kind: "user", userId },
  });
  register("current", PROTOCOL_VERSION, "operator-user");
  register("old", 77, "operator-user");
  register("foreign-private", PROTOCOL_VERSION, "someone-else");
  const sent: Array<{ runnerId: string; message: ControlPlaneToRunner; timeoutMs: number }> = [];
  const sourceId = createHash("sha256").update(JSON.stringify({
    runnerId: "current", provider: "codex", providerAccountId: "work",
  })).digest("hex").slice(0, 32);
  const app = Fastify();
  registerUsageRoutes(app, db, (request) => {
    const token = request.headers.authorization?.replace(/^Bearer /, "");
    if (token === "operator") return human("operator");
    if (token === "agent") return {
      kind: "agent", actorId: "agent", organizationId: "org_personal",
      delegatedScope: { organizationId: "org_personal", owner: { kind: "user", userId: "operator-user" } },
    };
    return null;
  }, {
    requestFromRunner: async (runnerId, _requestId, message, timeoutMs) => {
      sent.push({ runnerId, message, timeoutMs });
      const snapshot = {
        sourceId, runnerId, agentId: "codex", provider: "codex" as const, state: "available" as const,
        providerAccountId: "work", accountLabel: "Work",
        fetchedAt: Date.now(), buckets: [{ id: "codex:primary", label: "Five-Hour Window", usedPercent: 20 }],
      };
      db.upsertSubscriptionUsageSnapshot(snapshot);
      return { type: "subscription_usage_refresh_result", requestId: message.requestId!, ok: true, snapshots: [snapshot] };
    },
  });

  for (const url of ["/api/usage/subscriptions", "/api/usage/subscriptions/refresh"]) {
    assert.equal((await app.inject({ method: url.endsWith("refresh") ? "POST" : "GET", url })).statusCode, 403);
    assert.equal((await app.inject({
      method: url.endsWith("refresh") ? "POST" : "GET", url, headers: { authorization: "Bearer agent" },
    })).statusCode, 403);
  }
  const response = await app.inject({
    method: "POST", url: "/api/usage/subscriptions/refresh", headers: { authorization: "Bearer operator" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.runnerId, "current", "old-protocol and inaccessible runners are not contacted");
  assert.equal(sent[0]?.message.type, "refresh_subscription_usage");
  assert.equal(sent[0]?.timeoutMs, 10_000);
  assert.equal(response.json().sources[0].state, "available");
  assert.deepEqual(response.json().refresh, { attempted: 1, failed: 0 });

  const targeted = await app.inject({
    method: "POST",
    url: "/api/usage/subscriptions/refresh",
    headers: { authorization: "Bearer operator" },
    payload: { runnerId: "current", providerAccountId: "work" },
  });
  assert.equal(targeted.statusCode, 200);
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.runnerId, "current");
  assert.equal(sent[1]?.message.type, "refresh_subscription_usage");
  assert.equal(sent[1]?.message.type === "refresh_subscription_usage"
    ? sent[1].message.providerAccountId : undefined, "work");
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/usage/subscriptions/refresh",
    headers: { authorization: "Bearer operator" },
    payload: { runnerId: "current", providerAccountId: "missing" },
  })).statusCode, 404);
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/usage/subscriptions/refresh",
    headers: { authorization: "Bearer operator" },
    payload: { runnerId: "current" },
  })).statusCode, 400);
  await app.close();
  db.close();
});

test("a partial Claude account config retains the legacy Codex refresh deadline", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const codexAgent = (id: string) => ({
    id, name: id, command: "codex", args: [], env: {},
    driver: "codex-app-server" as const, context: { kind: "native" as const },
    codexAppServer: { status: "supported" as const, appServerAvailable: true, transport: "stdio" as const,
      contractFingerprint: "test" },
  });
  db.registerRunner({
    runnerId: "partial", hostname: "partial", os: "linux", version: "1",
    agents: [codexAgent("codex-a"), codexAgent("codex-b")], workspaces: [],
    providerAccounts: [
      { id: "claude-work", label: "Claude Work", provider: "claude", authStatus: "authenticated" },
    ],
  }, Date.now(), PROTOCOL_VERSION, {
    organizationId: "org_personal", owner: { kind: "user", userId: "operator-user" },
  });
  let timeoutMs = 0;
  const app = Fastify();
  registerUsageRoutes(app, db, () => human("operator"), {
    requestFromRunner: async (_runnerId, requestId, _message, timeout) => {
      timeoutMs = timeout;
      return { type: "subscription_usage_refresh_result", requestId, ok: true, snapshots: [] };
    },
  });
  const response = await app.inject({ method: "POST", url: "/api/usage/subscriptions/refresh" });
  assert.equal(response.statusCode, 200);
  assert.equal(timeoutMs, 18_000, "two legacy Codex sources retain two sequential probe budgets");
  await app.close();
  db.close();
});

test("refresh deadlines include configured and unmapped legacy Codex sources", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const codexAgent = (id: string, context: { kind: "native" } | { kind: "wsl"; distro: string }) => ({
    id, name: id, command: "codex", args: [], env: {},
    driver: "codex-app-server" as const, context,
    codexAppServer: { status: "supported" as const, appServerAvailable: true, transport: "stdio" as const,
      contractFingerprint: "test" },
  });
  db.registerRunner({
    runnerId: "mixed", hostname: "mixed", os: "windows", version: "1",
    agents: [
      codexAgent("codex-native", { kind: "native" }),
      codexAgent("codex-wsl", { kind: "wsl", distro: "Ubuntu" }),
    ],
    workspaces: [],
    providerAccounts: [
      { id: "work", label: "Work", provider: "codex", authStatus: "authenticated" },
    ],
  }, Date.now(), PROTOCOL_VERSION, {
    organizationId: "org_personal", owner: { kind: "user", userId: "operator-user" },
  });
  let timeoutMs = 0;
  const app = Fastify();
  registerUsageRoutes(app, db, () => human("operator"), {
    requestFromRunner: async (_runnerId, requestId, _message, timeout) => {
      timeoutMs = timeout;
      return { type: "subscription_usage_refresh_result", requestId, ok: true, snapshots: [] };
    },
  });
  const response = await app.inject({ method: "POST", url: "/api/usage/subscriptions/refresh" });
  assert.equal(response.statusCode, 200);
  assert.equal(timeoutMs, 18_000, "one account plus one unmapped WSL source receive two probe budgets");
  await app.close();
  db.close();
});

test("refresh deadlines count Claude sources only for runners that read Claude usage on request", async () => {
  const claudeAgent = {
    id: "claude", name: "Claude Code", command: "claude", args: [], env: {},
    driver: "claude-code" as const, context: { kind: "native" as const }, available: true,
    claudeCode: {
      status: "ready" as const, effortLevels: [], permissionModes: [], streamJsonInput: true, streamJsonImages: true,
      controlProtocol: true, forkSession: true, replayUserMessages: true, sessionNaming: true,
      auth: { status: "authenticated" as const, billingSource: "subscription" as const },
    },
  };
  const deadline = async (protocolVersion: number, target?: { runnerId: string; providerAccountId: string }) => {
    const db = ControlPlaneDb.open(":memory:");
    db.registerRunner({
      runnerId: "claude-box", hostname: "claude-box", os: "linux", version: "1",
      agents: [claudeAgent], workspaces: [],
      providerAccounts: [
        { id: "personal", label: "Personal", provider: "claude", authStatus: "authenticated" },
        { id: "team", label: "Team", provider: "claude", authStatus: "authenticated" },
      ],
    }, Date.now(), protocolVersion, {
      organizationId: "org_personal", owner: { kind: "user", userId: "operator-user" },
    });
    let timeoutMs = 0;
    const app = Fastify();
    registerUsageRoutes(app, db, () => human("operator"), {
      requestFromRunner: async (_runnerId, requestId, _message, timeout) => {
        timeoutMs = timeout;
        return { type: "subscription_usage_refresh_result", requestId, ok: true, snapshots: [] };
      },
    });
    const response = await app.inject({ method: "POST", url: "/api/usage/subscriptions/refresh", ...(target ? { payload: target } : {}) });
    assert.equal(response.statusCode, 200);
    await app.close();
    db.close();
    return timeoutMs;
  };
  // Each Claude account reads its identity and then its usage, one probe budget each.
  assert.equal(await deadline(PROTOCOL_VERSION), 34_000, "two Claude accounts read in turn get four probe budgets");
  assert.equal(await deadline(PROTOCOL_VERSION, { runnerId: "claude-box", providerAccountId: "personal" }), 18_000,
    "one Claude account refreshed alone still gets two");
  assert.equal(await deadline(341), 10_000, "an older runner reads no Claude usage on request");
});

test("usage responses carry rate-table status and members can force a bounded pricing refresh", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const principals = new Map<string, AuthPrincipal>([["viewer", human("viewer")]]);
  let refreshes = 0;
  const pricing = {
    status: () => ({ status: "cached" as const, source: "https://rates.example/prices.json", fetchedAt: 123, knownModels: 2 }),
    ensure: async (force?: boolean) => {
      assert.equal(force, true);
      refreshes += 1;
      return { status: "fresh" as const, source: "https://rates.example/prices.json", fetchedAt: 456, knownModels: 3 };
    },
  };
  const app = Fastify();
  registerUsageRoutes(app, db, (request) => {
    const header = request.headers.authorization;
    return typeof header === "string" ? principals.get(header.replace(/^Bearer /, "")) ?? null : null;
  }, undefined, pricing);

  const usage = await app.inject({ method: "GET", url: "/api/usage", headers: { authorization: "Bearer viewer" } });
  assert.equal(usage.statusCode, 200);
  assert.deepEqual(usage.json().pricing, pricing.status());
  assert.deepEqual(usage.json().byModel, []);

  assert.equal((await app.inject({ method: "POST", url: "/api/usage/pricing/refresh" })).statusCode, 403);
  const refreshed = await app.inject({ method: "POST", url: "/api/usage/pricing/refresh", headers: { authorization: "Bearer viewer" } });
  assert.equal(refreshed.statusCode, 200);
  assert.equal(refreshed.json().pricing.knownModels, 3);
  assert.equal(refreshes, 1);

  const bare = Fastify();
  registerUsageRoutes(bare, db, () => human("viewer"));
  assert.equal((await bare.inject({ method: "GET", url: "/api/usage" })).json().pricing, undefined);
  assert.equal((await bare.inject({ method: "POST", url: "/api/usage/pricing/refresh" })).statusCode, 503);
});

test("a failed pricing refresh answers 200 with its reason, and a second one inside the floor says it was skipped (#4056)", async () => {
  const db = ControlPlaneDb.open(":memory:");
  let now = 2_000_000;
  let calls = 0;
  const service = new UsageRateTableService({
    sourceUrl: "https://rates.example/prices.json",
    cachePath: null,
    now: () => now,
    log: () => {},
    fetchDocument: async () => {
      calls += 1;
      return { sample_spec: {} };
    },
  });
  const app = Fastify();
  registerUsageRoutes(app, db, () => human("viewer"), undefined, service);

  const failed = await app.inject({ method: "POST", url: "/api/usage/pricing/refresh" });
  assert.equal(failed.statusCode, 200);
  assert.deepEqual(failed.json().pricing.lastRefreshError, { message: "rate table document contained no priced models", at: 2_000_000 });
  assert.equal(failed.json().pricing.refreshSkipped, undefined);

  now += 20_000;
  const skipped = (await app.inject({ method: "POST", url: "/api/usage/pricing/refresh" })).json().pricing;
  assert.equal(calls, 1);
  assert.deepEqual(skipped.refreshSkipped, { nextAttemptAt: 2_060_000, retryAfterMs: 40_000 });
  assert.equal(skipped.lastRefreshError.message, "rate table document contained no priced models");
  const usage = (await app.inject({ method: "GET", url: "/api/usage" })).json().pricing;
  assert.equal(usage.refreshSkipped, undefined, "the usage summary never claims a skipped refresh");
  assert.equal(usage.lastRefreshError.message, "rate table document contained no priced models");
  await app.close();
  db.close();
});

test("neither the usage response nor Refresh Rates repeats the configured source's URL credentials (#4173)", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const sourceUrl = "https://u:p@host.example/rates.json?key=v";
  const fetched: string[] = [];
  const service = new UsageRateTableService({
    sourceUrl,
    cachePath: null,
    log: () => {},
    fetchDocument: async (url) => {
      fetched.push(url);
      return { "gpt-5.5-codex": { input_cost_per_token: 0.00000125, output_cost_per_token: 0.00001 } };
    },
  });
  const app = Fastify();
  registerUsageRoutes(app, db, () => human("viewer"), undefined, service);

  const refreshed = await app.inject({ method: "POST", url: "/api/usage/pricing/refresh" });
  const usage = await app.inject({ method: "GET", url: "/api/usage" });
  assert.deepEqual(fetched, [sourceUrl]);
  for (const response of [refreshed, usage]) {
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().pricing.source, "https://host.example/rates.json");
    assert.doesNotMatch(response.body, /u:p@|key=v/);
  }
  await app.close();
  db.close();
});

test("the daily budget is readable by members, writable by admins, and per-user windows are scoped by role", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const principals = new Map<string, AuthPrincipal>([["viewer", human("viewer")], ["admin", human("admin")]]);
  const app = Fastify();
  registerUsageRoutes(app, db, (request) => {
    const header = request.headers.authorization;
    return typeof header === "string" ? principals.get(header.replace(/^Bearer /, "")) ?? null : null;
  });
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  assert.equal((await app.inject({ method: "GET", url: "/api/usage/daily-budget" })).statusCode, 403);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/usage/daily-budget", headers: auth("viewer") })).json(), {
    dailyBudget: { perUserUsd: null, updatedAt: null },
  });
  assert.equal((await app.inject({ method: "PUT", url: "/api/usage/daily-budget", headers: auth("viewer"), payload: { perUserUsd: 20 } })).statusCode, 403);
  assert.equal((await app.inject({ method: "PUT", url: "/api/usage/daily-budget", headers: auth("admin"), payload: { perUserUsd: -1 } })).statusCode, 400);
  assert.equal((await app.inject({ method: "PUT", url: "/api/usage/daily-budget", headers: auth("admin"), payload: { perUserUsd: "20" } })).statusCode, 400);
  const saved = await app.inject({ method: "PUT", url: "/api/usage/daily-budget", headers: auth("admin"), payload: { perUserUsd: 20.004 } });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().dailyBudget.perUserUsd, 20);
  assert.equal((await app.inject({ method: "PUT", url: "/api/usage/daily-budget", headers: auth("admin"), payload: { perUserUsd: null } })).json().dailyBudget.perUserUsd, null);

  const bucket = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  for (const user of ["viewer-user", "admin-user"]) {
    db.raw().prepare(
      `INSERT INTO usage_hourly
         (bucket_ts, organization_id, owner_kind, owner_id, runner_id, workspace_id, agent_id, driver, model, input_tokens, output_tokens, cost_microusd)
       VALUES (?, 'org_personal', 'user', ?, 'r', '', 'a', 'claude-code', '', 1, 1, 2500000)`,
    ).run(bucket, user);
  }
  const mine = (await app.inject({ method: "GET", url: "/api/usage/users", headers: auth("viewer") })).json().users;
  assert.deepEqual(mine.map((row: { userId: string; todayUsd: number }) => [row.userId, row.todayUsd]), [["viewer-user", 2.5]], "a member sees only their own row");
  const everyone = (await app.inject({ method: "GET", url: "/api/usage/users", headers: auth("admin") })).json().users;
  assert.deepEqual(everyone.map((row: { userId: string }) => row.userId).sort(), ["admin-user", "viewer-user"]);
});

test("daily budgets cannot be armed over an active user-owned Agent TUI", async () => {
  let persisted = false;
  const db = {
    hasUserOwnedActiveAgentTui: () => true,
    setUsageDailyBudget: () => { persisted = true; },
  } as unknown as ControlPlaneDb;
  const app = Fastify();
  registerUsageRoutes(app, db, () => human("admin"));
  const response = await app.inject({
    method: "PUT",
    url: "/api/usage/daily-budget",
    payload: { perUserUsd: 20 },
  });
  assert.equal(response.statusCode, 409);
  assert.match(response.json().error, /Close every Agent TUI/);
  assert.equal(persisted, false);
});

test("subscription refresh supports Google Antigravity in Refresh All and sourceId-targeted refreshes with v413 gating", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const now = Date.now();
  const agyAgent = {
    id: ANTIGRAVITY_AGENT_ID,
    name: "Google Antigravity",
    command: "/usr/local/bin/agy",
    args: ["acp"],
    env: {},
    driver: "acp" as const,
    context: { kind: "native" as const },
    version: "1.5.14",
    available: true,
    authStatus: "authenticated" as const,
  };
  const owner = { organizationId: "org_personal", owner: { kind: "user" as const, userId: "operator-user" } };
  db.registerRunner({ runnerId: "agy-current", hostname: "agy-current", os: "linux", version: "1", agents: [agyAgent], workspaces: [] }, now, PROTOCOL_VERSION, owner);
  db.registerRunner({ runnerId: "agy-old", hostname: "agy-old", os: "linux", version: "1", agents: [agyAgent], workspaces: [] }, now, 412, owner);

  const expectedSourceId = createHash("sha256")
    .update(JSON.stringify({ runnerId: "agy-current", agentId: ANTIGRAVITY_AGENT_ID, provider: "antigravity", context: "native" }))
    .digest("hex")
    .slice(0, 32);

  const sent: Array<{ runnerId: string; message: ControlPlaneToRunner; timeoutMs: number }> = [];
  const app = Fastify();
  registerUsageRoutes(app, db, () => human("operator"), {
    requestFromRunner: async (runnerId, requestId, message, timeoutMs) => {
      sent.push({ runnerId, message, timeoutMs });
      return { type: "subscription_usage_refresh_result", requestId, ok: true, snapshots: [] };
    },
  });

  // Refresh All contacts only the v413+ Antigravity runner with 2 probe budgets (18_000 ms).
  const all = await app.inject({ method: "POST", url: "/api/usage/subscriptions/refresh" });
  assert.equal(all.statusCode, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.runnerId, "agy-current");
  assert.equal(sent[0]?.timeoutMs, 18_000);

  // Source-targeted refresh sends sourceId and budgets 2 probes.
  const targeted = await app.inject({
    method: "POST",
    url: "/api/usage/subscriptions/refresh",
    payload: { runnerId: "agy-current", sourceId: expectedSourceId },
  });
  assert.equal(targeted.statusCode, 200);
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.message.type, "refresh_subscription_usage");
  assert.equal(sent[1]?.message.type === "refresh_subscription_usage" ? sent[1].message.sourceId : undefined, expectedSourceId);
  assert.equal(sent[1]?.timeoutMs, 18_000);

  // Validation errors and unknown sourceId.
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/usage/subscriptions/refresh",
    payload: { runnerId: "agy-current", providerAccountId: "work", sourceId: expectedSourceId },
  })).statusCode, 400);
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/usage/subscriptions/refresh",
    payload: { runnerId: "agy-current", sourceId: "not-hex" },
  })).statusCode, 400);
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/usage/subscriptions/refresh",
    payload: { runnerId: "agy-current", sourceId: "f".repeat(32) },
  })).statusCode, 404);

  await app.close();
  db.close();
});

test("staleOnly subscription refresh skips fresh runners, coalesces concurrent requests, and falls back on pre-v418 runners (#4984)", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const now = Date.now();
  const codexAgent = {
    id: "codex",
    name: "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: "codex-app-server" as const,
    context: { kind: "native" as const },
    available: true,
    codexAppServer: { status: "supported" as const, appServerAvailable: true, transport: "stdio" as const, contractFingerprint: "test" },
  };
  const owner = { organizationId: "org_personal", owner: { kind: "user" as const, userId: "operator-user" } };
  db.registerRunner({
    runnerId: "fresh-runner", hostname: "fresh-runner", os: "linux", version: "1",
    agents: [codexAgent], workspaces: [],
    providerAccounts: [{ id: "work", label: "Work", provider: "codex", authStatus: "authenticated" }],
  }, now, PROTOCOL_VERSION, owner);
  db.registerRunner({
    runnerId: "stale-v418", hostname: "stale-v418", os: "linux", version: "1",
    agents: [codexAgent], workspaces: [],
    providerAccounts: [{ id: "work", label: "Work", provider: "codex", authStatus: "authenticated" }],
  }, now, PROTOCOL_VERSION, owner);
  db.registerRunner({
    runnerId: "stale-legacy", hostname: "stale-legacy", os: "linux", version: "1",
    agents: [codexAgent], workspaces: [],
    providerAccounts: [{ id: "work", label: "Work", provider: "codex", authStatus: "authenticated" }],
  }, now, 417, owner);

  const acctSourceId = (runnerId: string) => createHash("sha256")
    .update(JSON.stringify({ runnerId, provider: "codex", providerAccountId: "work" }))
    .digest("hex")
    .slice(0, 32);

  db.upsertSubscriptionUsageSnapshot({
    sourceId: acctSourceId("fresh-runner"), runnerId: "fresh-runner", agentId: "codex",
    provider: "codex", providerAccountId: "work", state: "available", fetchedAt: now,
    buckets: [{ id: "codex:primary", label: "Five-Hour Window", usedPercent: 10, remainingPercent: 90, resetsAt: now + 3_600_000, status: "available" }],
  }, now);
  db.upsertSubscriptionUsageSnapshot({
    sourceId: acctSourceId("stale-v418"), runnerId: "stale-v418", agentId: "codex",
    provider: "codex", providerAccountId: "work", state: "available", fetchedAt: now - 30_000,
    // Fresh fetchedAt, but bucket resetsAt has already elapsed!
    buckets: [{ id: "codex:primary", label: "Five-Hour Window", usedPercent: 100, remainingPercent: 0, resetsAt: now - 1_000, status: "exhausted" }],
  }, now);
  db.upsertSubscriptionUsageSnapshot({
    sourceId: acctSourceId("stale-legacy"), runnerId: "stale-legacy", agentId: "codex",
    provider: "codex", providerAccountId: "work", state: "available", fetchedAt: now - 20 * 60_000,
    buckets: [{ id: "codex:primary", label: "Five-Hour Window", usedPercent: 50, remainingPercent: 50, resetsAt: now + 3_600_000, status: "available" }],
  }, now);

  let releaseRpc!: () => void;
  const gate = new Promise<void>((resolve) => { releaseRpc = resolve; });
  const sent: Array<{ runnerId: string; message: ControlPlaneToRunner }> = [];
  const app = Fastify();
  registerUsageRoutes(app, db, () => human("operator"), {
    requestFromRunner: async (runnerId, requestId, message) => {
      sent.push({ runnerId, message });
      await gate;
      return { type: "subscription_usage_refresh_result", requestId, ok: true, snapshots: [] };
    },
  });

  // Invalid non-boolean staleOnly is rejected.
  assert.equal((await app.inject({
    method: "POST", url: "/api/usage/subscriptions/refresh", payload: { staleOnly: "yes" },
  })).statusCode, 400);

  // Two concurrent staleOnly requests coalesce per runner and skip fresh-runner entirely.
  const first = app.inject({ method: "POST", url: "/api/usage/subscriptions/refresh", payload: { staleOnly: true } });
  const second = app.inject({ method: "POST", url: "/api/usage/subscriptions/refresh", payload: { staleOnly: true } });
  await new Promise((resolve) => setTimeout(resolve, 15));
  releaseRpc();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.statusCode, 200);
  assert.equal(r2.statusCode, 200);

  assert.equal(sent.length, 2, "concurrent calls coalesce into one RPC per stale runner and skip fresh-runner");
  const v418Call = sent.find((item) => item.runnerId === "stale-v418");
  assert.ok(v418Call && v418Call.message.type === "refresh_subscription_usage");
  assert.equal(v418Call.message.staleOnly, true);
  assert.equal(typeof v418Call.message.maxAgeMs, "number");

  const legacyCall = sent.find((item) => item.runnerId === "stale-legacy");
  assert.ok(legacyCall && legacyCall.message.type === "refresh_subscription_usage");
  assert.equal(legacyCall.message.staleOnly, undefined, "pre-v418 runner falls back to targeted account refresh");
  assert.equal(legacyCall.message.providerAccountId, "work");

  await app.close();
  db.close();
});

test("staleOnly subscription refresh includes unmapped legacy Codex sources without a provider account (#4984)", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const now = Date.now();
  const codexAgent = {
    id: "codex",
    name: "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: "codex-app-server" as const,
    context: { kind: "native" as const },
    available: true,
    codexAppServer: { status: "supported" as const, appServerAvailable: true, transport: "stdio" as const, contractFingerprint: "test" },
  };
  const owner = { organizationId: "org_personal", owner: { kind: "user" as const, userId: "operator-user" } };
  db.registerRunner({
    runnerId: "legacy-codex-runner", hostname: "legacy-codex-runner", os: "linux", version: "1",
    agents: [codexAgent], workspaces: [],
  }, now, PROTOCOL_VERSION, owner);

  const sourceId = createHash("sha256")
    .update(JSON.stringify({ runnerId: "legacy-codex-runner", agentId: "codex", provider: "codex", context: "native" }))
    .digest("hex")
    .slice(0, 32);
  db.upsertSubscriptionUsageSnapshot({
    sourceId, runnerId: "legacy-codex-runner", agentId: "codex",
    provider: "codex", state: "available", fetchedAt: now - 20 * 60_000,
    buckets: [{ id: "codex:primary", label: "Five-Hour Window", usedPercent: 40, remainingPercent: 60, resetsAt: now + 3_600_000, status: "available" }],
  }, now);

  const sent: Array<{ runnerId: string; message: ControlPlaneToRunner }> = [];
  const app = Fastify();
  registerUsageRoutes(app, db, () => human("operator"), {
    requestFromRunner: async (runnerId, requestId, message) => {
      sent.push({ runnerId, message });
      return { type: "subscription_usage_refresh_result", requestId, ok: true, snapshots: [] };
    },
  });

  const res = await app.inject({ method: "POST", url: "/api/usage/subscriptions/refresh", payload: { staleOnly: true } });
  assert.equal(res.statusCode, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.runnerId, "legacy-codex-runner");
  assert.equal(sent[0]?.message.type, "refresh_subscription_usage");
  assert.equal(sent[0]?.message.type === "refresh_subscription_usage" ? sent[0].message.staleOnly : undefined, true);

  // Also cover an unmapped lockdown-capable Claude runner with no provider accounts.
  const claudeAgent = {
    id: "claude",
    name: "Claude Code",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code" as const,
    context: { kind: "native" as const },
    available: true,
    claudeCode: { streamJsonInput: true, controlProtocol: true, sessionNaming: true },
  };
  db.registerRunner({
    runnerId: "legacy-claude-runner", hostname: "legacy-claude-runner", os: "linux", version: "1",
    agents: [claudeAgent], workspaces: [],
  }, now, PROTOCOL_VERSION, owner);
  const claudeSourceId = createHash("sha256")
    .update(JSON.stringify({ runnerId: "legacy-claude-runner", agentId: "claude", provider: "claude", context: "native" }))
    .digest("hex")
    .slice(0, 32);
  db.upsertSubscriptionUsageSnapshot({
    sourceId: claudeSourceId, runnerId: "legacy-claude-runner", agentId: "claude",
    provider: "claude", state: "available", fetchedAt: now - 20 * 60_000,
    buckets: [{ id: "claude:five_hour", label: "Five-Hour Window", usedPercent: 30, remainingPercent: 70, resetsAt: now + 3_600_000, status: "available" }],
  }, now);

  const getRes = await app.inject({ method: "GET", url: "/api/usage/subscriptions" });
  assert.equal(getRes.statusCode, 200);
  const projectedClaude = (getRes.json() as { sources: Array<{ runnerId: string; refreshable?: boolean; autoRefreshable?: boolean }> })
    .sources.find((source) => source.runnerId === "legacy-claude-runner");
  assert.equal(projectedClaude?.refreshable, false, "unmapped Claude hides per-account Refresh Account");
  assert.equal(projectedClaude?.autoRefreshable, true, "unmapped lockdown-capable Claude is eligible for stale-only sweeps");

  sent.length = 0;
  const claudeSweep = await app.inject({ method: "POST", url: "/api/usage/subscriptions/refresh", payload: { staleOnly: true } });
  assert.equal(claudeSweep.statusCode, 200);
  const claudeCall = sent.find((item) => item.runnerId === "legacy-claude-runner");
  assert.ok(claudeCall && claudeCall.message.type === "refresh_subscription_usage");
  assert.equal(claudeCall.message.staleOnly, true);

  // Pre-v413 runner (v412) with unmapped Claude and Codex sources cannot receive sourceId or staleOnly probes:
  // GET must not advertise autoRefreshable, and POST staleOnly must report zero attempts.
  const dbOld = ControlPlaneDb.open(":memory:");
  dbOld.registerRunner({
    runnerId: "legacy-v412", hostname: "legacy-v412", os: "linux", version: "1",
    agents: [claudeAgent, codexAgent], workspaces: [],
  }, now, 412, owner);
  const oldClaudeSourceId = createHash("sha256")
    .update(JSON.stringify({ runnerId: "legacy-v412", agentId: "claude", provider: "claude", context: "native" }))
    .digest("hex")
    .slice(0, 32);
  const oldCodexSourceId = createHash("sha256")
    .update(JSON.stringify({ runnerId: "legacy-v412", agentId: "codex", provider: "codex", context: "native" }))
    .digest("hex")
    .slice(0, 32);
  dbOld.upsertSubscriptionUsageSnapshot({
    sourceId: oldClaudeSourceId, runnerId: "legacy-v412", agentId: "claude",
    provider: "claude", state: "available", fetchedAt: now - 20 * 60_000,
    buckets: [{ id: "claude:five_hour", label: "Five-Hour Window", usedPercent: 30, remainingPercent: 70, resetsAt: now + 3_600_000, status: "available" }],
  }, now);
  dbOld.upsertSubscriptionUsageSnapshot({
    sourceId: oldCodexSourceId, runnerId: "legacy-v412", agentId: "codex",
    provider: "codex", state: "available", fetchedAt: now - 20 * 60_000,
    buckets: [{ id: "codex:primary", label: "Five-Hour Window", usedPercent: 40, remainingPercent: 60, resetsAt: now + 3_600_000, status: "available" }],
  }, now);
  const oldSent: string[] = [];
  const oldApp = Fastify();
  registerUsageRoutes(oldApp, dbOld, () => human("operator"), {
    requestFromRunner: async (runnerId, requestId) => {
      oldSent.push(runnerId);
      return { type: "subscription_usage_refresh_result", requestId, ok: true, snapshots: [] };
    },
  });
  const oldGet = await oldApp.inject({ method: "GET", url: "/api/usage/subscriptions" });
  assert.equal(oldGet.statusCode, 200);
  const oldSources = (oldGet.json() as { sources: Array<{ provider: string; refreshable?: boolean; autoRefreshable?: boolean }> }).sources;
  assert.equal(oldSources.length, 2);
  for (const oldProjected of oldSources) {
    assert.equal(oldProjected.refreshable, false);
    assert.equal(oldProjected.autoRefreshable, undefined, `v412 unmapped ${oldProjected.provider} runner must not advertise autoRefreshable`);
  }

  const oldPost = await oldApp.inject({ method: "POST", url: "/api/usage/subscriptions/refresh", payload: { staleOnly: true } });
  assert.equal(oldPost.statusCode, 200);
  assert.deepEqual(oldSent, [], "v412 unmapped runner receives no incompatible RPC");
  assert.deepEqual((oldPost.json() as { refresh?: { attempted: number; failed: number } }).refresh, { attempted: 0, failed: 0 });
  await oldApp.close();
  dbOld.close();

  await app.close();
  db.close();
});

test("pre-v418 staleOnly fallback probes distinct stale provider accounts concurrently (#5346)", async () => {
  const db = ControlPlaneDb.open(":memory:");
  const now = Date.now();
  const owner = { organizationId: "org_personal", owner: { kind: "organization" as const, organizationId: "org_personal" } };
  const codexAgent = {
    id: "codex-app",
    name: "Codex",
    command: "codex",
    args: [],
    driver: "codex-app-server" as const,
    context: { kind: "native" as const },
    available: true,
    codexAppServer: { status: "supported" as const },
  };
  db.registerRunner({
    runnerId: "legacy-v417",
    hostname: "legacy-v417",
    os: "linux",
    version: "1",
    agents: [codexAgent],
    providerAccounts: [
      { id: "acct-a", label: "A", provider: "codex", authStatus: "authenticated" },
      { id: "acct-b", label: "B", provider: "codex", authStatus: "authenticated" },
    ],
    workspaces: [],
  }, now, 417, owner);

  for (const id of ["acct-a", "acct-b"]) {
    const sourceId = createHash("sha256")
      .update(JSON.stringify({ runnerId: "legacy-v417", provider: "codex", providerAccountId: id }))
      .digest("hex")
      .slice(0, 32);
    db.upsertSubscriptionUsageSnapshot({
      sourceId,
      runnerId: "legacy-v417",
      agentId: "codex-app",
      provider: "codex",
      providerAccountId: id,
      accountLabel: id,
      state: "available",
      fetchedAt: now - 20 * 60_000,
      buckets: [{ id: "codex:primary", label: "Five-Hour Window", usedPercent: 30, remainingPercent: 70, resetsAt: now + 3_600_000, status: "available" }],
    }, now);
  }

  let inFlight = 0;
  let maxInFlight = 0;
  const accountsRequested: string[] = [];
  const app = Fastify();
  registerUsageRoutes(app, db, () => human("operator"), {
    requestFromRunner: async (_runnerId, requestId, message) => {
      if (message.type === "refresh_subscription_usage" && message.providerAccountId) {
        accountsRequested.push(message.providerAccountId);
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 35));
      } finally {
        inFlight -= 1;
      }
      return { type: "subscription_usage_refresh_result", requestId, ok: true, snapshots: [] };
    },
  });

  const res = await app.inject({
    method: "POST",
    url: "/api/usage/subscriptions/refresh",
    payload: { staleOnly: true },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(accountsRequested.sort(), ["acct-a", "acct-b"]);
  assert.equal(maxInFlight, 2, "distinct stale targets on a pre-v418 runner are probed concurrently");

  await app.close();
  db.close();
});
