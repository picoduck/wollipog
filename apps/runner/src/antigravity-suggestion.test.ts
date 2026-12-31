import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { antigravityCredentialContext } from "./antigravity-setup.js";
import { antigravitySuggestionsSupported, AntigravitySuggestions, type AntigravitySuggestionOptions } from "./antigravity-suggestion.js";
import { executableTargetIdentity } from "./discovery/resolve.js";
import { waitForPendingKills } from "./spawn.js";
import { parsePromptSuggestionAnswer, PROMPT_SUGGESTION_PROMPT } from "./prompt-suggestion-request.js";

// `agy` is the credential-free fixture fixtures/antigravity/fake-agy-suggestion.mjs, which models what
// real agy 1.6.7 did. Every test has its own state folder with conversations that must survive.
const FIXTURE = fileURLToPath(new URL("./fixtures/antigravity/fake-agy.mjs", import.meta.url));
const ANSWER = '{"suggestion":"Zebra run the tests"}';
const MESSAGES = [{ role: "user" as const, text: "Fix the parser" }, { role: "assistant" as const, text: "Fixed. The tests have not run." }];
const USAGE = { model: "gemini-4-hydrogen", inputTokens: 420, outputTokens: 68, cachedInputTokens: 0, reasoningOutputTokens: 60,
  pricingContext: { requestInputTokens: 420 } };

interface Call { method: string; args?: string[]; cwd?: string; folder?: string[]; agent?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }

function fixture(modes: string) {
  const root = mkdtempSync(join(tmpdir(), "agy-suggestion-"));
  const state = join(root, "state");
  const dataDir = join(root, "data");
  const own = join(dataDir, "antigravity-suggestions");
  mkdirSync(join(state, "sessions"), { recursive: true });
  mkdirSync(dataDir);
  const others = [randomUUID(), randomUUID(), "fixture-session-7"];
  for (const id of others) writeFileSync(join(state, "sessions", id), "someone's conversation");
  const agy = join(root, "agy");
  writeFileSync(agy, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FIXTURE)} "$@"\n`);
  chmodSync(agy, 0o755);
  const mode = { value: modes };
  const logs: string[] = [];
  const held = { now: 0 };
  const target = { version: "1.6.7" as string | undefined, runnable: true, signedIn: true, identity: executableTargetIdentity(agy) ?? undefined, changes: 0 };
  const started: AntigravitySuggestions[] = [];
  const acquire = () => {
    held.now++;
    return { command: agy, ...(target.version ? { version: target.version } : {}), ...(target.identity ? { targetIdentity: target.identity } : {}),
      release: () => { held.now--; },
      context: { ...antigravityCredentialContext({}), env: { FAKE_AGY_STATE: state, FAKE_AGY_MODE: mode.value } } };
  };
  const start = (extra: Partial<AntigravitySuggestionOptions> = {}) => {
    const suggestions = new AntigravitySuggestions({
      dataDir, available: () => true, log: (message) => logs.push(message), retryDelaysMs: [20, 40], cancelMs: 200,
      acquireLaunchTarget: () => target.runnable && target.signedIn ? acquire() : null,
      acquireCleanupTarget: () => target.runnable ? acquire() : null,
      onTargetChanged: () => { target.changes++; },
      ...extra,
    });
    started.push(suggestions);
    return suggestions;
  };
  const calls = (method?: string): Call[] => {
    const file = join(state, "suggestion-calls.jsonl");
    const all = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Call) : [];
    return method ? all.filter((call) => call.method === method) : all;
  };
  const until = async (predicate: () => boolean, message: string) => {
    for (let i = 0; i < 1_000 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(predicate(), message);
  };
  /** Saved conversations beyond those that were there before. */
  const made = () => {
    const saved = readdirSync(join(state, "sessions"));
    for (const id of others) assert.ok(saved.includes(id), "another conversation was deleted");
    return saved.filter((id) => !others.includes(id));
  };
  const records = () => readdirSync(join(own, "cleanup"));
  return {
    state, dataDir, agy, own, logs, held, mode, target, start, calls, until, made, records,
    /** Everything a request may leave behind is gone. */
    clean: () => {
      assert.deepEqual(made(), [], "its conversation is deleted");
      assert.deepEqual(records(), []);
      assert.deepEqual(readdirSync(own), ["cleanup"], "and its folder");
      assert.equal(held.now, 0, "the executable is released");
    },
    cleanup: async () => {
      for (const suggestions of started) { suggestions.shutdown(); await suggestions.settled().catch(() => {}); }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const ask = (suggestions: AntigravitySuggestions, signal = new AbortController().signal) =>
  suggestions.request({ prompt: PROMPT_SUGGESTION_PROMPT, signal, messages: MESSAGES });
const check = (name: string, modes: string, run: (f: ReturnType<typeof fixture>) => Promise<void>) =>
  test(name, { timeout: 30_000 }, async () => {
    const f = fixture(modes);
    try { await run(f); } finally { await f.cleanup(); }
  });

check("a suggestion comes from its own conversation, which is then deleted, and no other one is", "", async (f) => {
  const suggestions = f.start();
  assert.equal(suggestions.available(), true);
  const answer = await ask(suggestions);
  assert.deepEqual(answer, { text: ANSWER, usage: USAGE });
  assert.equal(parsePromptSuggestionAnswer(answer.text), "Zebra run the tests");
  await suggestions.settled();
  f.clean();
  const [start] = f.calls("start");
  assert.deepEqual(start!.args, ["acp", "--agent", "wollipog-suggestion"]);
  assert.deepEqual(start!.folder, [".agents"], "an empty folder of its own, not the project's");
  assert.match(start!.agent!, /inheritMcp: false\nexcludeDefaultComponents: true\ntools: \[\]/);
  assert.deepEqual(f.calls("initialize")[0]!.params!.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  const created = f.calls("session/new")[0]!.params as { cwd: string; mcpServers: unknown[] };
  assert.deepEqual(created.mcpServers, []);
  assert.ok(created.cwd.startsWith(join(f.own, "run-")));
  assert.deepEqual(f.calls("session/set_config_option").map(({ params }) => [params!.configId, params!.value]), [["model", "gemini-4-hydrogen-low"]]);
  const prompt = f.calls("session/prompt")[0]!.params!;
  const [{ text }] = prompt.prompt as [{ text: string }];
  assert.ok(text.includes('{"from":"agent","text":"Fixed. The tests have not run."}') && text.endsWith(PROMPT_SUGGESTION_PROMPT));
  assert.deepEqual(f.calls("clean").map(({ args }) => args), [["conversations", "clean", "--yes", prompt.sessionId]], "by its exact id");
  const order = f.calls().map(({ method }) => method);
  assert.ok(order.indexOf("session/close") < order.indexOf("clean"));
  assert.deepEqual(f.logs, []);
});

check("the answer does not wait for the deletion", "clean_hang", async (f) => {
  assert.equal((await ask(f.start())).text, ANSWER);
  assert.equal(f.records().length, 1, "still to be deleted");
});

for (const [name, modes] of [
  ["a tool call", "suggest_tool"], ["a permission request", "suggest_permission"], ["a file request", "suggest_file"],
  ["a refusal", "suggest_refusal"], ["an endless answer", "suggest_long"],
] as const) {
  check(`${name} gives no suggestion, counts what it used and still cleans up`, modes, async (f) => {
    const suggestions = f.start();
    assert.deepEqual(await ask(suggestions), { text: null, usage: USAGE });
    await suggestions.settled();
    f.clean();
    for (const { result } of f.calls("response")) if (result) assert.deepEqual(result, { outcome: { outcome: "cancelled" } }, "never allowed");
    assert.equal(f.calls("session/prompt").length, 1);
  });
}

for (const [name, modes] of [["a model the account lacks", "suggest_no_model"], ["a model agy replaced", "suggest_other_model"]] as const) {
  check(`${name} is not replaced with another: nothing is sent, and it is not asked again`, modes, async (f) => {
    const suggestions = f.start();
    assert.deepEqual(await ask(suggestions), { text: null });
    await suggestions.settled();
    f.clean();
    assert.deepEqual([f.calls("session/set_config_option").length, f.calls("session/prompt").length], [1, 0]);
    assert.equal(suggestions.available(), false);
    assert.deepEqual(await ask(suggestions), { text: null });
    assert.equal(f.calls("start").length, 1);
  });
}

for (const [name, modes] of [["an error", "suggest_error"], ["a crash", "suggest_exit"]] as const) {
  check(`${name} is no suggestion, and still cleans up`, modes, async (f) => {
    const suggestions = f.start();
    await assert.rejects(ask(suggestions));
    await suggestions.settled();
    f.clean();
    assert.deepEqual(f.logs, []);
  });
}

check("a missing sign-in creates nothing to delete", "suggest_no_session", async (f) => {
  const suggestions = f.start();
  await assert.rejects(ask(suggestions), { code: -32000 });
  await suggestions.settled();
  f.clean();
  assert.deepEqual(f.calls("clean"), []);
});

check("a cancelled request stops at once, reports its usage and cleans up", "suggest_wait", async (f) => {
  const suggestions = f.start();
  const abort = new AbortController();
  const answer = ask(suggestions, abort.signal);
  await f.until(() => f.calls("session/prompt").length === 1, "the request is running");
  abort.abort();
  assert.deepEqual(await answer, { text: null, usage: USAGE });
  assert.equal(f.calls("session/cancel").length, 1);
  await suggestions.settled();
  f.clean();
});

check("an agy that ignores the cancel is ended, and its conversation deleted", "suggest_stuck", async (f) => {
  const suggestions = f.start();
  const abort = new AbortController();
  const answer = ask(suggestions, abort.signal);
  await f.until(() => f.calls("session/prompt").length === 1, "the request is running");
  abort.abort();
  await assert.rejects(answer);
  await suggestions.settled();
  f.clean();
});

check("a request cancelled while its conversation opens sends nothing, and deletes that conversation", "suggest_slow_session", async (f) => {
  const suggestions = f.start();
  const abort = new AbortController();
  const answer = ask(suggestions, abort.signal);
  await f.until(() => f.calls("session/new").length === 1, "the conversation is opening");
  abort.abort();
  assert.deepEqual(await answer, { text: null });
  await suggestions.settled();
  f.clean();
  assert.equal(f.calls("session/prompt").length, 0);
});

check("nothing starts for a request already cancelled, an older agy, or one nothing may launch", "", async (f) => {
  const suggestions = f.start();
  assert.deepEqual(await ask(suggestions, AbortSignal.abort()), { text: null });
  for (const version of ["1.6.6", undefined]) {
    f.target.version = version;
    assert.deepEqual(await ask(suggestions), { text: null });
  }
  f.target.runnable = false;
  assert.deepEqual(await ask(suggestions), { text: null });
  assert.deepEqual([f.calls(), f.held.now], [[], 0]);
});

check("an id that isn't one conversation's is never passed to the deletion", "suggest_odd_id", async (f) => {
  const suggestions = f.start();
  await assert.rejects(ask(suggestions), /unknown way/);
  await suggestions.settled();
  assert.deepEqual([f.calls("clean"), f.calls("session/prompt"), f.records()], [[], [], []]);
  assert.equal(f.made().length, 1);
});

check("nothing is sent unless the id could be written down first", "", async (f) => {
  const suggestions = f.start();
  rmSync(join(f.own, "cleanup"), { recursive: true });
  writeFileSync(join(f.own, "cleanup"), "");
  await assert.rejects(ask(suggestions));
  await suggestions.settled();
  await f.until(() => !f.made().length, "the conversation is deleted all the same");
  assert.deepEqual(f.calls("session/prompt"), []);
});

check("nothing is sent until every folder that leads to the id is on disk too", "", async (f) => {
  const synced: string[] = [];
  const failing = f.start({ syncDirectory: async (path) => { synced.push(path); if (path === f.dataDir) throw new Error("disk"); } });
  await assert.rejects(ask(failing), /disk/);
  await failing.settled();
  assert.deepEqual(synced, [join(f.own, "cleanup"), f.own, f.dataDir]);
  assert.deepEqual(f.calls("session/prompt"), []);
  f.clean();
});

check("an executable that changed since its check is not launched, for a request or a deletion", "", async (f) => {
  const suggestions = f.start();
  assert.equal((await ask(suggestions)).text, ANSWER);
  await suggestions.settled();
  f.clean();
  const calls = f.calls().length;
  writeFileSync(f.agy, `${readFileSync(f.agy, "utf8")}# replaced\n`);
  assert.deepEqual(await ask(suggestions), { text: null });
  await suggestions.settled();
  assert.deepEqual([f.calls().length, f.target.changes], [calls, 1], "it is checked again instead");
  f.target.identity = undefined;
  assert.deepEqual(await ask(suggestions), { text: null });
  assert.deepEqual([f.calls().length, f.target.changes], [calls, 2], "as is one whose check saw no file");
  const id = randomUUID();
  writeFileSync(join(f.state, "sessions", id), "");
  writeFileSync(join(f.own, "cleanup", id), "");
  const next = f.start();
  await f.until(() => f.target.changes > 2, "the deletion waits for that check");
  assert.deepEqual([f.calls().length, f.records()], [calls, [id]]);
  f.target.identity = executableTargetIdentity(f.agy)!;
  await f.until(() => !f.records().length, "and then happens");
  await next.settled();
  f.clean();
});

check("a conversation is deleted while the account is signed out", "clean_fail", async (f) => {
  const first = f.start();
  assert.equal((await ask(first)).text, ANSWER);
  await f.until(() => f.calls("clean").length > 0, "the deletion fails");
  first.shutdown();
  await first.settled();
  const [id] = f.records();
  f.target.signedIn = false;
  f.mode.value = "";
  const second = f.start();
  await f.until(() => !f.records().length, "the next runner deletes it");
  await second.settled();
  assert.equal(f.calls("clean").at(-1)!.args!.at(-1), id);
  assert.deepEqual(await ask(second), { text: null });
  assert.equal(f.calls("session/prompt").length, 1, "but nothing new is asked");
  f.clean();
});

for (const mode of ["clean_fail", "clean_in_use"]) {
  check(`a deletion that did not happen is repeated for that conversation only (${mode})`, mode, async (f) => {
    const suggestions = f.start();
    assert.equal((await ask(suggestions)).text, ANSWER);
    await f.until(() => f.calls("clean").length >= 3, "it is tried again");
    const [id] = f.made();
    assert.deepEqual([f.made(), f.records()], [[id], [id]]);
    f.mode.value = "";
    await f.until(() => !f.records().length, "it succeeds in the end");
    await suggestions.settled();
    f.clean();
    assert.ok(f.calls("clean").every(({ args }) => args!.join(" ") === `conversations clean --yes ${id}`));
    assert.ok(f.logs.length > 0 && f.logs.every((line) => /could not be deleted yet/.test(line) && !/Zebra|fixture-user/.test(line)));
  });
}

check("a deletion cut short by a runner restart is finished by the next runner", "clean_hang", async (f) => {
  const first = f.start();
  assert.equal((await ask(first)).text, ANSWER);
  await f.until(() => f.calls("clean").length === 1, "the deletion is running");
  first.shutdown();
  await first.settled();
  const [id] = f.made();
  assert.deepEqual(f.records(), [id]);
  if (process.platform !== "win32") assert.equal(statSync(join(f.own, "cleanup", id!)).mode & 0o777, 0o600);
  // What a killed runner can leave besides: a folder, and files that are no record.
  mkdirSync(join(f.own, "run-old"));
  writeFileSync(join(f.own, "cleanup", "--all"), "");
  f.mode.value = "";
  const second = f.start();
  await f.until(() => !f.made().length, "the next runner deletes it");
  await second.settled();
  assert.deepEqual(f.records(), ["--all"], "a name that is no id is left alone");
  rmSync(join(f.own, "cleanup", "--all"));
  f.clean();
  assert.deepEqual(f.calls("clean").map(({ args }) => args!.at(-1)), [id, id]);
});

check("a runner that ends during a request leaves its id for the next one", "suggest_wait", async (f) => {
  const first = f.start();
  const answer = ask(first);
  await f.until(() => f.calls("session/prompt").length === 1, "the request is running");
  const [id] = f.records();
  assert.deepEqual(f.made(), [id], "written down before the excerpt is sent");
  first.shutdown();
  assert.equal(await waitForPendingKills(10_000), true);
  assert.deepEqual(await answer, { text: null, usage: USAGE }, "the runner's own wait is long enough for its usage");
  await first.settled();
  assert.equal(f.calls("session/cancel").length, 1);
  assert.deepEqual([f.made(), f.calls("clean")], [[id], []]);
  const second = f.start();
  await f.until(() => !f.records().length, "the next runner deletes it");
  await second.settled();
  f.clean();
});

check("a runner that ends while the conversation opens still learns its id, and never waits long", "suggest_slow_session", async (f) => {
  const first = f.start();
  const answer = ask(first);
  await f.until(() => f.calls("session/new").length === 1, "the conversation is opening");
  first.shutdown();
  assert.equal(await waitForPendingKills(10_000), true);
  assert.deepEqual(await answer, { text: null });
  assert.deepEqual([f.records(), f.calls("session/prompt")], [f.made(), []]);
  assert.equal(f.records().length, 1);

  f.mode.value = "clean_hang";
  const second = f.start();
  await f.until(() => f.calls("clean").length === 1, "a deletion hangs");
  const started = Date.now();
  second.shutdown();
  assert.equal(await waitForPendingKills(10_000), true);
  assert.ok(Date.now() - started < 6_000);
  assert.equal(f.records().length, 1);
});

check("a conversation that is already gone needs no more deleting", "", async (f) => {
  mkdirSync(join(f.own, "cleanup"), { recursive: true });
  writeFileSync(join(f.own, "cleanup", randomUUID()), "");
  const suggestions = f.start();
  await f.until(() => !f.records().length, "agy does not know it");
  await suggestions.settled();
  assert.deepEqual([f.calls("clean").length, f.made(), f.logs], [1, [], []]);
});

check("no more conversations are made while many wait to be deleted", "", async (f) => {
  mkdirSync(join(f.own, "cleanup"), { recursive: true });
  for (let i = 0; i < 20; i++) writeFileSync(join(f.own, "cleanup", randomUUID()), "");
  assert.equal(f.start({ retryDelaysMs: [60_000] }).available(), false);
});

test("an installation qualifies by its version and the exact model", () => {
  const offered = [{ id: "gemini-4-hydrogen", efforts: ["low", "high"] }];
  for (const [version, models, expected] of [
    ["1.6.7", offered, true], ["1.7.0", offered, true], ["1.6.6", offered, false], [undefined, offered, false],
    ["1.6.7", [{ id: "gemini-4-hydrogen" }], true], ["1.6.7", [{ id: "gemini-4-hydrogen-low" }], true],
    ["1.6.7", [{ id: "gemini-4-hydrogen", efforts: ["high"] }], false], ["1.6.7", [{ id: "gemini-4-neon", efforts: ["low"] }], false], ["1.6.7", [], false],
  ] as const) assert.equal(antigravitySuggestionsSupported(version, models), expected, `${version} ${JSON.stringify(models)}`);
});
