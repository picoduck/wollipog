/** Suggested follow-ups for a Google Antigravity session, from its finished turn to the offer (#5541):
 * the real ACP driver and suggestion requests, against the credential-free `agy` fixture. */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PROMPT_SUGGESTION_USAGE_PARENT, PROTOCOL_VERSION, type RunnerToControlPlane } from "@wollipog/protocol";
import { ANTIGRAVITY_AGENT_ID, antigravitySessionLaunch } from "./antigravity-session.js";
import { antigravityCredentialContext } from "./antigravity-setup.js";
import { AntigravitySuggestions } from "./antigravity-suggestion.js";
import { executableTargetIdentity } from "./discovery/resolve.js";
import { AcpDriver } from "./drivers/acp-driver.js";
import type { DriverCallbacks, DriverOptions } from "./drivers/driver.js";
import { waitForPendingKills } from "./spawn.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/antigravity/fake-agy.mjs", import.meta.url));
const ID = "s_antigravity";
const USED = { model: "gemini-4-hydrogen", inputTokens: 420, outputTokens: 68, cachedInputTokens: 0, reasoningOutputTokens: 60,
  pricingContext: { requestInputTokens: 420 } };

function harness() {
  const root = mkdtempSync(join(tmpdir(), "sm-agy-suggestion-"));
  const [state, project, dataDir] = ["state", "project", "data"].map((name) => {
    mkdirSync(join(root, name));
    return join(root, name);
  }) as [string, string, string];
  writeFileSync(join(state, "signed-in"), "fixture");
  const agy = join(root, "agy");
  writeFileSync(agy, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FIXTURE)} "$@"\n`);
  chmodSync(agy, 0o755);
  const sent: RunnerToControlPlane[] = [];
  const logs: string[] = [];
  const log = (message: string) => { logs.push(message); };
  const mode = { value: "" };
  const env = (modes = "") => ({ FAKE_AGY_STATE: state, FAKE_AGY_MODE: modes });
  const targetIdentity = executableTargetIdentity(agy)!;
  const target = () => ({ command: agy, version: "1.6.7", targetIdentity, release: () => {}, context: { ...antigravityCredentialContext({}), env: env(mode.value) } });
  const suggestions = new AntigravitySuggestions({ dataDir, available: () => true, log, retryDelaysMs: [20],
    acquireLaunchTarget: target, acquireCleanupTarget: target, onTargetChanged: () => {} });
  const context = { ...antigravityCredentialContext({}), env: env() };
  const launch = antigravitySessionLaunch({ status: "ready", checkedAt: 1, executable: { path: agy } } as never, context, { mode: "provider" });
  const store = new SessionStore(join(dataDir, "sessions"));
  store.create({
    sessionId: ID, agentId: ANTIGRAVITY_AGENT_ID, workspaceId: "workspace", repoPath: project, worktreePath: null, driver: "acp",
    command: agy, args: [...launch.args], env: env(), context: { kind: "native" }, agentSessionId: null, status: "idle", title: "suggest", config: {},
    tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1, promptSuggestions: true,
  } as unknown as SessionMeta);
  const manage = () => new SessionManager((message) => sent.push(message), log, store, "runner", undefined,
    ((_kind: unknown, options: DriverOptions, callbacks: DriverCallbacks) =>
      new AcpDriver({ ...options, isolation: undefined }, callbacks)) as never,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    () => ({ scrubInheritedEnv: launch.scrubInheritedEnv, acpCompatibility: launch.acpCompatibility, promptSuggestions: suggestions }),
    undefined, undefined, undefined, () => PROTOCOL_VERSION);
  const manager = manage();
  const until = async (predicate: () => boolean, message: string) => {
    for (let i = 0; i < 1_000 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(predicate(), `${message}\n${logs.join("\n")}`);
  };
  const calls = (file: string): Array<{ method: string; promptTexts?: string[]; params?: { prompt?: Array<{ text: string }> } }> =>
    existsSync(join(state, file)) ? readFileSync(join(state, file), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const ready = () => sent.filter((message) => message.type === "prompt_suggestion_ready");
  return {
    root, dataDir, state, store, manager, manage, suggestions, sent, logs, mode, until, ready,
    ask: (text: string) => manager.promptFromControlPlane({ type: "prompt_session", sessionId: ID, text, personMessage: true }),
    allow: () => manager.requestPromptSuggestion(ID, ready().at(-1)!.turnId),
    offers: () => sent.flatMap((message) => message.type === "session_prompt_suggestion" && message.suggestion ? [message.suggestion] : []),
    /** What the session's own agy was sent. */
    prompts: () => calls("calls.jsonl").filter(({ method }) => method === "session/prompt").map(({ promptTexts }) => promptTexts!.join("\n")),
    requested: () => calls("suggestion-calls.jsonl").filter(({ method }) => method === "session/prompt").map(({ params }) => params!.prompt![0]!.text),
    suggestionUsage: () => store.readEvents(ID).flatMap(({ payload }) => payload.kind === "token_usage" ? [payload] : []),
    cleanup: async () => {
      await manager.shutdownAll();
      suggestions.shutdown();
      await suggestions.settled();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const scenario = (name: string, run: (h: ReturnType<typeof harness>) => Promise<void>) => test(name, { timeout: 60_000 }, async () => {
  const h = harness();
  try { await run(h); } finally { await h.cleanup(); }
});

scenario("every turn of an Antigravity session can get a suggestion, and its own conversation never sees one", async (h) => {
  for (const [index, text] of ["Explain the parser", "Explain the lexer"].entries()) {
    h.ask(text);
    await h.until(() => h.ready().length === index + 1, "a finished turn is offered for a suggestion");
    h.allow();
    await h.until(() => h.offers().length === index + 1, "the suggestion is offered");
    assert.deepEqual(h.offers().at(-1), { id: h.ready().at(-1)!.turnId, text: "Zebra run the tests" });
  }
  await h.suggestions.settled();
  assert.deepEqual(h.prompts().map((text) => [/Explain the \w+/.exec(text)?.[0], /suggestion|conversation_excerpt/.test(text)]),
    [["Explain the parser", false], ["Explain the lexer", false]], "its own conversation got the person's messages alone");
  const [first, second] = h.requested();
  assert.ok(first!.includes('[{"from":"person","text":"Explain the parser"},{"from":"agent","text":"Fixture reply."}]'), first);
  assert.ok(second!.includes('{"from":"person","text":"Explain the lexer"},{"from":"agent","text":"Fixture reply."}]'), second);
  assert.doesNotMatch(first! + second!, /Reading the request/, "no thoughts");
  const own = h.store.readMeta(ID)!.agentSessionId!;
  assert.deepEqual(readdirSync(join(h.state, "sessions")), [own], "only the suggestions' conversations are deleted");
  // agy's turns report no usage, so nothing else would ever carry a suggestion's.
  const usage = h.suggestionUsage();
  assert.equal(usage.length, 2);
  for (const { parentToolUseId, promptSuggestions, ...rest } of usage) {
    assert.equal(parentToolUseId, PROMPT_SUGGESTION_USAGE_PARENT, "a record that gates nothing");
    assert.deepEqual(rest, { kind: "token_usage" });
    const [{ id, at, ...used }] = promptSuggestions as [NonNullable<typeof promptSuggestions>[number]];
    assert.ok(id && at);
    assert.deepEqual(used, USED);
  }
  assert.equal(new Set(usage.map(({ promptSuggestions }) => promptSuggestions![0]!.id)).size, 2, "each counted once");
  const meta = h.store.readMeta(ID)!;
  assert.deepEqual([meta.tokensIn, meta.tokensOut, meta.costUsd, meta.contextTokensUsed, meta.promptSuggestionUsage], [0, 0, 0, 8_764, undefined]);
  h.store.flushAll();
  for (const name of readdirSync(h.dataDir, { recursive: true })) {
    const file = join(h.dataDir, String(name));
    if (statSync(file).isFile()) assert.equal(readFileSync(file).includes("Zebra"), false, file);
  }
  assert.doesNotMatch(h.logs.join("\n"), /Zebra|Fixture reply|fixture-user/);
});

scenario("a new message starts while a suggestion is still being made, and that one is cancelled", async (h) => {
  h.ask("Explain the parser");
  await h.until(() => h.ready().length === 1, "the turn finishes");
  h.mode.value = "suggest_stuck"; // It ignores the cancel for two seconds.
  h.allow();
  await h.until(() => h.requested().length === 1, "the request is running");
  const started = Date.now();
  h.ask("Explain the lexer");
  await h.until(() => h.prompts().length === 2, "the new message reaches agy");
  assert.ok(Date.now() - started < 1_500, "without waiting for the request to end");
  await h.until(() => h.ready().length === 2, "and its turn finishes");
  await h.suggestions.settled();
  assert.deepEqual(h.offers(), []);
  assert.deepEqual(readdirSync(join(h.state, "sessions")), [h.store.readMeta(ID)!.agentSessionId]);
});

for (const backend of ["container", "cloud"]) {
  scenario(`a session on a ${backend} target never asks the host's agy`, async (h) => {
    (h.manager as unknown as { resolveLaunchIsolation: unknown }).resolveLaunchIsolation = async () => ({ backend, env: {} });
    h.ask("Explain the parser");
    await h.until(() => h.prompts().length === 1 && h.store.readMeta(ID)!.status === "idle", "its turn finishes on the target");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual([h.ready(), existsSync(join(h.state, "suggestion-calls.jsonl"))], [[], false]);
  });
}

scenario("a runner that stops during a request still counts it, once", async (h) => {
  h.ask("Explain the parser");
  await h.until(() => h.ready().length === 1, "the turn finishes");
  h.mode.value = "suggest_wait";
  h.allow();
  await h.until(() => h.requested().length === 1, "the request is running");
  // The runner's own order.
  h.suggestions.shutdown();
  h.manager.shutdownAll();
  assert.equal(await waitForPendingKills(10_000), true);
  const [usage, ...more] = h.suggestionUsage();
  assert.deepEqual([usage!.promptSuggestions!.map(({ id: _id, at: _at, ...used }) => used), more], [[USED], []]);
  assert.equal(h.store.readMeta(ID)!.promptSuggestionUsage, undefined);
  assert.deepEqual(h.offers(), []);
});

scenario("usage a crash kept from being reported is reported by the next runner, under its own id", async (h) => {
  const pending = { ...USED, id: "usage-1", at: 5 };
  // Once as recorded, and once as if the crash came after the report but before the record was cleared.
  for (const reported of [1, 2]) {
    h.store.patchMeta(ID, { promptSuggestionUsage: [pending] });
    const next = h.manage();
    next.reconcileStore();
    assert.equal(h.store.readMeta(ID)!.promptSuggestionUsage, undefined, "so the next turn can be offered again");
    const usage = h.suggestionUsage();
    assert.equal(usage.length, reported);
    for (const { parentToolUseId, promptSuggestions } of usage) {
      assert.deepEqual([parentToolUseId, promptSuggestions], [PROMPT_SUGGESTION_USAGE_PARENT, [pending]], "the id by which it counts once");
    }
    next.shutdownAll();
  }
});

for (const mode of ["suggest_no_model", "suggest_permission", "suggest_tool", "suggest_error"]) {
  scenario(`no suggestion, and nothing left behind, after ${mode}`, async (h) => {
    h.mode.value = mode;
    h.ask("Explain the parser");
    await h.until(() => h.ready().length === 1, "the turn finishes");
    h.allow();
    await h.until(() => existsSync(join(h.state, "suggestion-calls.jsonl")), "the request starts");
    await h.suggestions.settled();
    assert.deepEqual(h.offers(), []);
    assert.deepEqual(readdirSync(join(h.state, "sessions")), [h.store.readMeta(ID)!.agentSessionId]);
    assert.equal(h.store.readMeta(ID)!.status, "idle");
    assert.doesNotMatch(h.logs.join("\n") + JSON.stringify(h.sent), /Zebra|fixture-user/);
  });
}
