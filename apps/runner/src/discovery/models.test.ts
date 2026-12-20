import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
  attachModelProbeLifecycle,
  claudeModelProbeOptions,
  claudeModels,
  CODEX_DISCOVERY_CLIENT_INFO,
  collectClaudeModelsFromProcess,
  collectCodexAppServerModels,
  createAgentModelDiscoverer,
  parseClaudeModels,
  parseCodexAppServerModels,
  parseCodexConfigModel,
  parseCodexModels,
  queryClaudeModels,
  claudeBaseModelId,
  claudeContextWindow,
} from "./models.js";
import type { AgentProcess } from "../spawn.js";
import type { AgentDefinition } from "@wollipog/protocol";

const CACHE = JSON.stringify({
  models: [
    {
      slug: "gpt-5.5",
      display_name: "GPT-5.5",
      description: "Frontier model",
      visibility: "list",
      context_window: 272000,
      input_modalities: ["text", "image"],
      default_reasoning_level: "medium",
      supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }],
    },
    {
      slug: "gpt-5.4",
      display_name: "GPT-5.4",
      visibility: "list",
      default_reasoning_level: "medium",
      supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
    },
    { slug: "internal-x", display_name: "Internal", visibility: "hide" },
  ],
});

test("parseCodexModels: list-visible models with per-model effort; marks the configured default", () => {
  const models = parseCodexModels(CACHE, "gpt-5.4");
  assert.deepEqual(
    models.map((m) => m.id),
    ["gpt-5.5", "gpt-5.4"], // the "hide" model is excluded
  );
  const g55 = models.find((m) => m.id === "gpt-5.5")!;
  assert.equal(g55.displayName, "GPT-5.5");
  assert.equal(g55.description, "Frontier model");
  assert.deepEqual(g55.efforts, ["low", "medium", "high", "xhigh"]);
  assert.equal(g55.defaultEffort, "medium");
  assert.equal(g55.contextWindow, 272000); // read straight from the codex cache
  assert.deepEqual(g55.inputModalities, ["text", "image"]);
  assert.equal(models.find((m) => m.id === "gpt-5.4")!.contextWindow, undefined); // absent in cache → undefined
  assert.equal(g55.default, false);
  assert.equal(models.find((m) => m.id === "gpt-5.4")!.default, true); // matches configured
});

test("parseCodexModels: falls back to the first model when configured is absent; bad json → []", () => {
  const models = parseCodexModels(CACHE, "does-not-exist");
  assert.equal(models[0]!.id, "gpt-5.5");
  assert.equal(models[0]!.default, true);
  assert.deepEqual(parseCodexModels("not json at all"), []);
});

test("parseCodexConfigModel: top-level model only, ignores [table].model", () => {
  assert.equal(parseCodexConfigModel('model = "gpt-5.5"\nmodel_reasoning_effort = "xhigh"\n[foo]\nmodel = "x"'), "gpt-5.5");
  assert.equal(parseCodexConfigModel('[foo]\nmodel = "x"'), null);
  assert.equal(parseCodexConfigModel("no model here"), null);
});

const LIVE_PAGE = {
  data: [
    {
      id: "gpt-live",
      model: "gpt-live",
      displayName: "GPT Live",
      description: "Live model",
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast" },
        { reasoningEffort: "high", description: "Deep" },
      ],
      serviceTiers: [
        { id: "fast", name: "Fast", description: "Faster responses that use more credits." },
        { id: "flex", name: "Flex", description: "Lower-priority processing." },
      ],
      defaultServiceTier: "fast",
      inputModalities: ["text", "image"],
    },
    {
      id: "internal-review",
      model: "internal-review",
      displayName: "Internal",
      description: "Hidden model",
      hidden: true,
      isDefault: false,
      defaultReasoningEffort: "low",
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Fast" }],
      inputModalities: ["text"],
    },
  ],
};

test("Codex app-server discovery identifies itself as Wollipog discovery", () => {
  assert.deepEqual(CODEX_DISCOVERY_CLIENT_INFO, {
    name: "wollipog-discovery",
    version: "0.8.0",
  });
});

test("parseCodexAppServerModels: preserves defaults, hidden state, efforts, and modalities", () => {
  const models = parseCodexAppServerModels(LIVE_PAGE);
  assert.deepEqual(models.map((model) => model.id), ["gpt-live", "internal-review"]);
  assert.deepEqual(models[0], {
    id: "gpt-live",
    displayName: "GPT Live",
    description: "Live model",
    default: true,
    hidden: false,
    efforts: ["low", "high"],
    defaultEffort: "medium",
    serviceTiers: [
      { id: "fast", name: "Fast", description: "Faster responses that use more credits." },
      { id: "flex", name: "Flex", description: "Lower-priority processing." },
    ],
    defaultServiceTier: "fast",
    inputModalities: ["text", "image"],
  });
  assert.equal(models[1]!.hidden, true);
  assert.deepEqual(models[1]!.inputModalities, ["text"]);
});

test("parseCodexAppServerModels: uses legacy additionalSpeedTiers only when structured tiers are absent", () => {
  const [legacy, current] = parseCodexAppServerModels({ data: [
    { ...LIVE_PAGE.data[0], id: "legacy", serviceTiers: [], additionalSpeedTiers: ["fast", "batch_mode", "fast"] },
    { ...LIVE_PAGE.data[0], id: "current", additionalSpeedTiers: ["legacy-fast"] },
  ] });
  assert.deepEqual(legacy?.serviceTiers, [
    { id: "fast", name: "Fast" },
    { id: "batch_mode", name: "Batch Mode" },
  ]);
  assert.deepEqual(current?.serviceTiers, LIVE_PAGE.data[0]!.serviceTiers);
});

test("collectCodexAppServerModels follows pagination, dedupes ids, and rejects cursor loops", async () => {
  const calls: Array<{ cursor?: string }> = [];
  const models = await collectCodexAppServerModels(async (params) => {
    calls.push(params);
    return params.cursor
      ? { data: [{ ...LIVE_PAGE.data[0], id: "page-two", model: "page-two", isDefault: false }], nextCursor: null }
      : { ...LIVE_PAGE, nextCursor: "next" };
  });
  assert.deepEqual(calls.map((call) => call.cursor), [undefined, "next"]);
  assert.deepEqual(models.map((model) => model.id), ["gpt-live", "internal-review", "page-two"]);
  await assert.rejects(
    () => collectCodexAppServerModels(async () => ({ data: [], nextCursor: "same" })),
    /repeated pagination cursor/,
  );
  let page = 0;
  await assert.rejects(
    () => collectCodexAppServerModels(async () => ({ data: [], nextCursor: `page-${++page}` })),
    /exceeded 20 pages/,
  );
});

test("model probe lifecycle turns a child spawn error into a disposed RPC transport", () => {
  const child = new EventEmitter();
  const reasons: string[] = [];
  attachModelProbeLifecycle(child as AgentProcess, { dispose: (reason) => void reasons.push(reason) });
  assert.doesNotThrow(() => child.emit("error", new Error("spawn codex ENOENT")));
  assert.deepEqual(reasons, ["codex app-server model probe spawn failed: spawn codex ENOENT"]);
});

test("model probe lifecycle preserves final stdout between exit and close", () => {
  const child = new EventEmitter();
  const reasons: string[] = [];
  attachModelProbeLifecycle(child as AgentProcess, { dispose: (reason) => void reasons.push(reason) });
  child.emit("exit", 0, null);
  assert.deepEqual(reasons, [], "exit can precede buffered JSON-RPC stdout");
  child.emit("close", 0, null);
  assert.deepEqual(reasons, ["codex app-server model probe exited (0)"]);
});

test("app-server discovery caches per version/context, refreshes, and only falls back for method-not-found", async () => {
  const agent = {
    id: "codex-app",
    name: "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: "codex-app-server" as const,
    available: true,
    context: { kind: "native" as const },
    version: "0.147.0",
  };
  let queries = 0;
  let fallbacks = 0;
  const discover = createAgentModelDiscoverer({
    queryAppServer: async () => {
      queries += 1;
      return parseCodexAppServerModels(LIVE_PAGE);
    },
    fallback: async () => {
      fallbacks += 1;
      return [{ id: "cached" }];
    },
  });
  assert.deepEqual(await discover({ ...agent, available: false }), { models: [] });
  assert.equal(queries, 0, "an unavailable compatibility row never spawns app-server");
  assert.equal((await discover(agent)).source, "live");
  await discover(agent);
  assert.equal(queries, 1, "same resolved version/context is cached");
  await discover(agent, { refresh: true });
  assert.equal(queries, 2, "Rediscover bypasses the cache");
  assert.equal(fallbacks, 0);

  const unavailable = createAgentModelDiscoverer({
    queryAppServer: async () => Promise.reject({ code: -32601, message: "method not found" }),
    fallback: async () => [{ id: "cached" }],
  });
  assert.deepEqual(await unavailable(agent), { models: [{ id: "cached" }], source: "cached" });

  let invalidFallbacks = 0;
  const broken = createAgentModelDiscoverer({
    queryAppServer: async () => Promise.reject(new Error("transport timeout")),
    fallback: async () => {
      invalidFallbacks += 1;
      return [{ id: "must-not-use" }];
    },
  });
  assert.deepEqual(await broken(agent), { models: [] });
  assert.equal(invalidFallbacks, 0, "working-method failures never masquerade as cached metadata");

  let flakyQueries = 0;
  const flaky = createAgentModelDiscoverer({
    queryAppServer: async () => {
      flakyQueries += 1;
      if (flakyQueries === 1) throw new Error("cold start timeout");
      return [{ id: "fresh", default: true }];
    },
    fallback: async () => [{ id: "must-not-use" }],
  });
  assert.deepEqual(await flaky(agent), { models: [] });
  assert.deepEqual(await flaky(agent), { models: [{ id: "fresh", default: true }], source: "live" });

  let refreshQueries = 0;
  const refresh = createAgentModelDiscoverer({
    queryAppServer: async () => {
      refreshQueries += 1;
      if (refreshQueries === 2) throw new Error("refresh timeout");
      return [{ id: "stable", default: true }];
    },
    fallback: async () => [],
  });
  const stable = await refresh(agent);
  assert.deepEqual(await refresh(agent, { refresh: true }), { models: [] }, "failed refresh withdraws the last good metadata");
  assert.deepEqual(await refresh(agent), stable, "periodic discovery retries and restores the verified list");
  assert.equal(refreshQueries, 3);
});

test("parseClaudeModels: live metadata drives versioned labels, effort, context, and defaults", () => {
  const models = parseClaudeModels({
    models: [
      {
        value: "default",
        resolvedModel: "claude-opus-5[1m]",
        displayName: "Default (recommended)",
        description: "Opus 5 with 1M context · Best for everyday, complex tasks",
        supportedEffortLevels: ["low", "high", "max"],
      },
      {
        value: "opus[1m]",
        resolvedModel: "claude-opus-5[1m]",
        displayName: "Opus (1M context)",
        description: "Opus 5 with 1M context",
      },
      {
        value: "haiku",
        resolvedModel: "claude-haiku-4-5-20251001",
        displayName: "Haiku",
        description: "Haiku 4.5 · Fastest for quick answers",
      },
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-5",
        displayName: "Sonnet 5",
        description: "Sonnet 5 - Efficient for routine tasks",
      },
      { value: "", displayName: "invalid" },
    ],
  });
  assert.deepEqual(
    models.filter((model) => !model.hidden).map((model) => model.id),
    ["default", "opus[1m]", "haiku", "sonnet", "claude-opus-5[1m]", "claude-haiku-4-5-20251001", "claude-sonnet-5"],
  );
  assert.equal(models[0]!.displayName, "Default (Opus 5)");
  assert.equal(models[0]!.default, true);
  assert.deepEqual(models[0]!.efforts, ["low", "high", "max"]);
  assert.equal(models[0]!.contextWindow, 1_000_000);
  assert.equal(models[1]!.displayName, "Opus 5 (1M Context)");
  assert.equal(models[1]!.contextWindow, 1_000_000);
  assert.equal(models[1]!.baseModelId, "opus", "a [1m] launch option is a variant of its base alias");
  assert.equal(models[2]!.displayName, "Haiku 4.5");
  // A family name is not evidence of a window (Sonnet 5 serves 1M); unknown stays unknown until the
  // live session reports what the provider served.
  assert.equal(models[2]!.contextWindow, undefined);
  assert.equal(models[3]!.contextWindow, undefined);
  assert.equal(Object.hasOwn(models[0]!, "baseModelId"), false, "the default alias is its own base");
  assert.equal(Object.hasOwn(models[3]!, "baseModelId"), false);
  assert.equal(models.find((model) => model.id === "opus")?.hidden, true);
  assert.equal(models.find((model) => model.id === "fable")?.hidden, true);
  assert.deepEqual(parseClaudeModels({ models: "invalid" }), []);

  const datedAndDistinct = parseClaudeModels({
    models: [
      { value: "dated-opus", resolvedModel: "claude-opus-4-20250514", displayName: "Opus" },
      { value: "future-opus", resolvedModel: "claude-opus-5-20260701", displayName: "Opus" },
      { value: "opus-plan", resolvedModel: "claude-opus-5", displayName: "Opus Plan" },
      { value: "opus-fast", resolvedModel: "claude-opus-5", displayName: "Opus Fast" },
    ],
  });
  assert.equal(datedAndDistinct.find((model) => model.id === "dated-opus")?.displayName, "Opus 4");
  assert.equal(datedAndDistinct.find((model) => model.id === "future-opus")?.displayName, "Opus 5");
  assert.equal(datedAndDistinct.find((model) => model.id === "opus-plan")?.displayName, "Opus Plan");
  assert.equal(datedAndDistinct.find((model) => model.id === "opus-fast")?.displayName, "Opus Fast");
});

test("parseClaudeModels: retain provider-resolved concrete pins for protected campaigns", () => {
  const models = parseClaudeModels({ models: [
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default",
      description: "Opus 5.5 with 1M context",
      supportedEffortLevels: ["low", "high"] },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus",
      supportedEffortLevels: ["low", "high"] },
    { value: "opus[1m]", resolvedModel: "claude-opus-5-5[1m]", displayName: "Opus (1M context)",
      supportedEffortLevels: ["high"] },
    { value: "sonnet", displayName: "Sonnet 5.5" },
    { value: "haiku", resolvedModel: "haiku", displayName: "Haiku" },
  ] });
  const pin = models.find(model => model.id === "claude-opus-5-5");
  assert.ok(pin, "the concrete provider ID must pass the same catalog validation as its alias");
  assert.equal(pin.displayName, "Opus 5.5");
  assert.equal(pin.description, "Pinned provider model: claude-opus-5-5");
  assert.deepEqual(pin.efforts, ["low", "high"]);
  assert.equal(pin.hidden, undefined, "concrete pins must be selectable by campaign and reviewer settings");
  assert.equal(pin.default, false);
  assert.equal(pin.baseModelId, undefined);
  assert.equal(pin.providerResolvedModelId, undefined, "a pin is already an exact launch ID");
  assert.equal(models.find(model => model.id === "opus")?.providerResolvedModelId, pin.id);
  assert.equal(models[0]?.contextWindow, 1_000_000);
  assert.equal(pin.contextWindow, undefined, "an alias's description does not prove the pin's context window");
  assert.equal(models.filter(model => model.id === pin.id).length, 1);
  const variant = models.find(model => model.id === "claude-opus-5-5[1m]");
  assert.equal(variant?.contextWindow, 1_000_000);
  assert.equal(variant?.baseModelId, pin.id);
  assert.equal(models.find(model => model.id === "opus[1m]")?.providerResolvedModelId, variant?.id);
  assert.equal(models.find(model => model.id === "sonnet")?.providerResolvedModelId, undefined);
  assert.equal(models.find(model => model.id === "haiku")?.providerResolvedModelId, undefined);
  assert.equal(models.some(model => model.id === "claude-sonnet-5-5"), false,
    "a display label cannot prove a concrete launch ID");
  assert.deepEqual(models.filter(model => !model.hidden).map(model => model.id),
    ["default", "opus", "opus[1m]", "sonnet", "haiku", "claude-opus-5-5", "claude-opus-5-5[1m]"]);

  const explicit = parseClaudeModels({ models: [
    { value: "opus", resolvedModel: "claude-opus-5-5", supportedEffortLevels: ["high"] },
    { value: "claude-opus-5-5", displayName: "Pinned Opus", supportedEffortLevels: ["low"] },
  ] });
  assert.deepEqual(explicit.find(model => model.id === pin.id)?.efforts, ["low"]);
  assert.equal(explicit.find(model => model.id === pin.id)?.hidden, undefined,
    "an explicit catalog entry retains its own visibility and capabilities");
});

test("claudeModels: fallback aliases are version-neutral and mark the configured default", () => {
  const m = claudeModels("opus");
  assert.deepEqual(
    m.map((x) => x.id),
    ["default", "opus", "fable", "sonnet", "haiku"],
  );
  assert.equal(m.find((x) => x.id === "opus")!.default, true);
  assert.equal(m.find((x) => x.id === "default")!.default, false);
  assert.equal(m.find((x) => x.id === "opus")!.displayName, "Opus");
  assert.ok(m.every((model) => model.contextWindow === undefined));
  assert.doesNotMatch(m.map((x) => x.displayName).join(" "), /\d/);

  // no configured model → "default" alias is the default
  assert.equal(claudeModels().find((x) => x.id === "default")!.default, true);
});

test("claudeModelProbeOptions matches real-turn auth and no-prompt launch boundaries", () => {
  const native = claudeModelProbeOptions({
    id: "claude",
    name: "Claude",
    command: "claude",
    args: ["--debug"],
    env: {
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
      ANTHROPIC_API_KEY: "api-secret",
      WOLLIPOG_CLAUDE_PERSISTENT: "0",
      WOLLIPOG_CLAUDE_PERSISTENT_IDLE_MS: "2000",
      WOLLIPOG_CLAUDE_PENDING_MAX_MS: "3000",
      MAM_CLAUDE_PERSISTENT: "1",
      MAM_CLAUDE_PERSISTENT_IDLE_MS: "1000",
      MAM_CLAUDE_PENDING_MAX_MS: "4000",
    },
    driver: "claude-code",
    available: true,
    context: { kind: "native" },
  });
  assert.deepEqual(native.scrubInheritedEnv, [
    "ANTHROPIC_API_KEY",
    "WOLLIPOG_CLAUDE_PERSISTENT",
    "WOLLIPOG_CLAUDE_PERSISTENT_IDLE_MS",
    "WOLLIPOG_CLAUDE_PENDING_MAX_MS",
    "MAM_CLAUDE_PERSISTENT",
    "MAM_CLAUDE_PERSISTENT_IDLE_MS",
    "MAM_CLAUDE_PENDING_MAX_MS",
  ]);
  assert.deepEqual(native.args, [
    "--debug", "-p", "--input-format", "stream-json", "--output-format", "stream-json",
    "--verbose", "--permission-mode", "plan", "--no-session-persistence",
  ]);
  assert.deepEqual(native.env, { CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret" });

  const wsl = claudeModelProbeOptions({
    id: "claude-wsl",
    name: "Claude WSL",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code",
    context: { kind: "wsl", distro: "Ubuntu" },
  });
  assert.equal(wsl.cwd, "/");
});

function fakeAgentProcess(): AgentProcess {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 12345,
  }) as unknown as AgentProcess;
}

test("Claude model response collector flushes a split final line and ignores foreign request ids", async () => {
  const child = fakeAgentProcess();
  const requestId = "wanted";
  const result = collectClaudeModelsFromProcess(child, requestId);
  child.stdout.write(`${JSON.stringify({ response: { request_id: "foreign", subtype: "success", response: {} } })}\n`);
  const response = JSON.stringify({
    response: {
      request_id: requestId,
      subtype: "success",
      response: { models: [{ value: "default", displayName: "Default" }] },
    },
  });
  child.stdout.write(response.slice(0, 17));
  child.stdout.write(response.slice(17));
  child.emit("close", 0, null);
  assert.equal((await result)[0]?.id, "default");
});

test("Claude model query rejects close-before-response and kills on close and timeout", async () => {
  const agent = {
    id: "claude-query",
    name: "Claude",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code",
    context: { kind: "native" },
  } as AgentDefinition;
  const closed = fakeAgentProcess();
  let kills = 0;
  const proofs: Promise<boolean>[] = [];
  const closedQuery = queryClaudeModels(agent, {
    spawn: () => closed,
    kill: () => { kills += 1; },
    requestId: "closed",
    timeoutMs: 100,
    onProcess: (proof) => proofs.push(proof),
  });
  closed.emit("close", 1, null);
  await assert.rejects(closedQuery, /exited before initialization/);
  assert.equal(kills, 1);
  assert.deepEqual(await Promise.all(proofs), [false], "an injected boundary-less model probe cannot authorize HOME release");

  const timedOut = fakeAgentProcess();
  await assert.rejects(queryClaudeModels(agent, {
    spawn: () => timedOut,
    kill: () => { kills += 1; },
    requestId: "timeout",
    timeoutMs: 5,
  }), /timed out/);
  assert.equal(kills, 2);
});

const PROBE_CAPABLE_CLAUDE = {
  status: "ready" as const,
  installedVersion: "2.1.220",
  effortLevels: ["low"],
  permissionModes: ["acceptEdits", "plan"],
  streamJsonInput: true,
  streamJsonImages: true,
  controlProtocol: true,
  forkSession: true,
  replayUserMessages: true,
  auth: { status: "authenticated" as const, billingSource: "subscription" as const },
};

test("claude discovery caches live metadata and retains it when refresh fails", async () => {
  const agent = {
    id: "claude",
    name: "Claude",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code" as const,
    available: true,
    context: { kind: "native" as const },
    version: "2.1.220",
    claudeCode: PROBE_CAPABLE_CLAUDE,
  };
  let queries = 0;
  const discover = createAgentModelDiscoverer({
    queryAppServer: async () => [],
    queryClaude: async () => {
      queries += 1;
      if (queries === 2) throw new Error("refresh failed");
      return [{ id: "default", displayName: "Default (Opus 5)", default: true }];
    },
    fallback: async () => claudeModels(),
  });
  const live = await discover(agent);
  assert.equal(live.source, "live");
  assert.equal(live.models[0]!.displayName, "Default (Opus 5)");
  assert.deepEqual(await discover(agent), live);
  assert.equal(queries, 1, "same resolved launch uses the cache");
  assert.deepEqual(await discover(agent, { refresh: true }), live);
  assert.equal(queries, 2);
});

test("claude discovery retries an uncached transient first-probe failure", async () => {
  const agent = {
    id: "claude-retry",
    name: "Claude",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code" as const,
    available: true,
    context: { kind: "native" as const },
    version: "2.1.220",
    claudeCode: PROBE_CAPABLE_CLAUDE,
  };
  let queries = 0;
  const discover = createAgentModelDiscoverer({
    queryAppServer: async () => [],
    queryClaude: async () => {
      queries += 1;
      if (queries === 1) throw new Error("cold start timeout");
      return [{ id: "default", displayName: "Default (Opus 5)", default: true }];
    },
    fallback: async () => claudeModels(),
  });
  assert.equal((await discover(agent)).source, undefined);
  assert.equal((await discover(agent)).source, "live");
  assert.equal(queries, 2);
});

test("claude discovery skips a probe whose required control flags are known unavailable", async () => {
  const agent = {
    id: "claude-legacy",
    name: "Claude",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code",
    available: true,
    context: { kind: "native" },
    version: "1.0.0",
    claudeCode: {
      status: "ready",
      installedVersion: "1.0.0",
      effortLevels: [],
      permissionModes: ["acceptEdits", "dontAsk", "plan"],
      streamJsonInput: true,
      streamJsonImages: false,
      controlProtocol: false,
      forkSession: false,
      replayUserMessages: false,
      auth: { status: "unknown", billingSource: "unknown" },
    },
  } as AgentDefinition;
  let queries = 0;
  const discover = createAgentModelDiscoverer({
    queryAppServer: async () => [],
    queryClaude: async () => { queries += 1; return []; },
    fallback: async () => claudeModels(),
  });
  assert.equal((await discover(agent)).source, undefined);
  assert.equal((await discover(agent, { refresh: true })).source, undefined);
  assert.equal(queries, 0);
});

test("claude discovery negatively caches three cold probe failures until explicit refresh", async () => {
  const agent = {
    id: "claude-broken",
    name: "Claude",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code" as const,
    available: true,
    context: { kind: "native" as const },
    version: "2.1.220",
    claudeCode: PROBE_CAPABLE_CLAUDE,
  };
  let queries = 0;
  const discover = createAgentModelDiscoverer({
    queryAppServer: async () => [],
    queryClaude: async () => { queries += 1; throw new Error("broken control response"); },
    fallback: async () => claudeModels(),
  });
  await discover(agent);
  await discover(agent);
  await discover(agent);
  await discover(agent);
  assert.equal(queries, 3);
  await discover(agent, { refresh: true });
  assert.equal(queries, 4);
});

test("parseClaudeModels: a [1m] picker alias whose resolved model lacks it proves no window", () => {
  const [fable] = parseClaudeModels({
    models: [{
      value: "claude-fable-5-1[1m]",
      resolvedModel: "claude-fable-5-1",
      displayName: "Fable",
      description: "Fable 5.1 · Most capable for your hardest and longest-running tasks",
    }],
  });
  assert.equal(fable!.id, "claude-fable-5-1[1m]");
  assert.equal(fable!.contextWindow, undefined, "never synthesize 1M from the alias name alone");
  assert.equal(fable!.baseModelId, "claude-fable-5-1");
  assert.equal(claudeContextWindow({ description: "Sonnet 4 with 200K context", resolvedModel: "claude-sonnet-4" }), 200_000);
  assert.equal(claudeContextWindow({ description: "Opus", resolvedModel: "claude-opus-5[1m]" }), 1_000_000);
  assert.equal(claudeContextWindow({ description: undefined, resolvedModel: "claude-opus-5" }), undefined);
  assert.equal(claudeBaseModelId("opus[1m]"), "opus");
  assert.equal(claudeBaseModelId("opus"), undefined);
  assert.equal(claudeBaseModelId("[1m]"), undefined);
});
