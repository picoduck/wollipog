/**
 * Prompt suggestions in the SessionManager (#5536): which turn a provider's suggested next message
 * belongs to, when the runner offers it, and every edge that withdraws it.
 */

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as macrotask } from "node:timers/promises";
import { PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, type PendingApproval, type PromptSuggestion, type RunnerToControlPlane } from "@wollipog/protocol";
import { ControlPlaneDb } from "../../control-plane/src/db.js";
import { Hub } from "../../control-plane/src/hub.js";
import { SessionsService } from "../../control-plane/src/sessions.js";
import type { Driver, DriverCallbacks, DriverOptions, PromptSuggestionAnswer, PromptSuggestionRequest, StopReason } from "./drivers/driver.js";
import { PROMPT_SUGGESTION_PROMPT, PROMPT_SUGGESTION_TIMEOUT_MS } from "./prompt-suggestion-request.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";

const ID = "s_suggest";
const TEXT = "Run the tests";

interface Turn { text: string; settle: (stop: StopReason) => void; fail: (error: Error) => void }
interface Launch { callbacks: DriverCallbacks; turns: Turn[]; client: Driver }
interface Internals {
  controlPlaneProtocolVersion: () => number | null;
  captureDiff: (id: string) => Promise<unknown>;
  active: Map<string, { running: boolean; queue: unknown[]; client: Driver; activeTurnId?: string; projectMemoryKey?: string;
    holdQueuedPromptsAfterInterrupt?: boolean; lastNormallyCompletedTurnId?: string }>;
}

function harness(overrides: Partial<SessionMeta> = {}, driver: Partial<Driver> = {}) {
  const root = mkdtempSync(join(tmpdir(), "wollipog-sm-suggestion-"));
  const store = new SessionStore(root);
  store.create({
    sessionId: ID, agentId: "codex-native", workspaceId: "workspace", repoPath: root, worktreePath: null, driver: "codex-app-server",
    command: "codex", args: [], env: {}, context: { kind: "native" }, agentSessionId: "thread", status: "idle", title: "suggest", config: {},
    tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
    promptSuggestions: true, ...overrides,
  } as SessionMeta);
  const sent: RunnerToControlPlane[] = [];
  const logs: string[] = [];
  const launches: Launch[] = [];
  const factory = (_kind: unknown, _options: DriverOptions, callbacks: DriverCallbacks): Driver => {
    const turns: Turn[] = [];
    const client = {
      get pid() { return undefined; },
      initialize: async () => {}, newSession: async () => "thread", agentSessionId: () => "thread",
      prompt: (text: string) => new Promise<StopReason>((settle, fail) => { turns.push({ text, settle, fail }); }),
      setConfig: () => {}, cancel: () => {}, dispose: () => {}, resolvePermission: () => false,
      ...driver,
    } as unknown as Driver;
    launches.push({ callbacks, turns, client });
    return client;
  };
  const manager = new SessionManager((message) => sent.push(message), (message) => logs.push(message), store, "runner", undefined, factory as never);
  const internals = manager as unknown as Internals;
  const until = async (predicate: () => boolean, message: string) => {
    for (let i = 0; i < 500 && !predicate(); i++) await macrotask();
    assert.ok(predicate(), message);
  };
  const idle = () => internals.active.get(ID)?.running === false && store.readMeta(ID)?.status === "idle";
  const launch = () => launches.at(-1)!;
  /** Sends a prompt and waits until the provider has it. */
  const begin = async (text: string) => {
    const before = launches.reduce((count, one) => count + one.turns.length, 0);
    manager.prompt(ID, text);
    await until(() => launches.reduce((count, one) => count + one.turns.length, 0) > before, `the provider gets ${text}`);
    return launch().turns.at(-1)!;
  };
  /** Holds the next turn's diff recording open. */
  const holdRecording = () => {
    const original = internals.captureDiff.bind(manager);
    let release!: () => void;
    let entered = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    internals.captureDiff = async (id) => { entered = true; await gate; internals.captureDiff = original; return original(id); };
    return { entered: () => until(() => entered, "the turn is being recorded"), release };
  };
  return {
    root, store, sent, logs, launches, manager, internals, until, idle, launch, begin, holdRecording,
    /** The id a driver keeps when it reads a turn's result. */
    turn: () => launch().callbacks.promptSuggestionTurn!()!,
    suggest: (text = TEXT, turnId = launch().callbacks.promptSuggestionTurn!()!) => launch().callbacks.onPromptSuggestion!(text, turnId),
    offers: () => sent.filter((message) => message.type === "session_prompt_suggestion")
      .map((message) => (message as { suggestion: PromptSuggestion | null }).suggestion),
    /** One finished turn with its suggestion offered. */
    offered: async () => {
      const turn = await begin("first");
      const id = internals.active.get(ID)!.activeTurnId!;
      turn.settle("end_turn");
      await until(idle, "the first turn finishes");
      assert.equal(launch().callbacks.promptSuggestionTurn!(), id, "still the turn that finished last");
      launch().callbacks.onPromptSuggestion!(TEXT, id);
      return { id, text: TEXT };
    },
    cleanup: () => { manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); },
  };
}

type Harness = ReturnType<typeof harness>;
const scenario = (name: string, run: (h: Harness) => Promise<void>, overrides?: Partial<SessionMeta>) =>
  test(name, async () => {
    const h = harness(overrides);
    try { await run(h); } finally { h.cleanup(); }
  });

scenario("a suggestion after a finished turn is offered once, for that turn, and normalized", async (h) => {
  const turn = await h.begin("first");
  const id = h.internals.active.get(ID)!.activeTurnId!;
  assert.equal(h.launch().callbacks.promptSuggestionsEnabled!(), true);
  turn.settle("end_turn");
  await h.until(h.idle, "the turn finishes");
  for (const bad of ["", "   ", "two\nlines", "x".repeat(241), "bell\u0007"]) h.suggest(bad);
  assert.deepEqual(h.offers(), [], "a malformed suggestion is no suggestion");
  h.suggest(`  ${TEXT} `); h.suggest();
  assert.deepEqual(h.offers(), [{ id, text: TEXT }]);
  h.suggest("Commit it");
  assert.deepEqual(h.offers().at(-1), { id, text: "Commit it" }, "a later one for the same turn replaces it");
});

scenario("a provider asks the host about its own launch each time, and gets no without an answer", async (h) => {
  await h.begin("first");
  const supported = h.launch().callbacks.promptSuggestionsSupported!;
  assert.equal(supported(), false, "no host answer");
  const asked: string[] = [];
  let answer = true;
  h.manager.launchSupportsPromptSuggestions = (launch) => { asked.push(`${launch.agentId} ${launch.command}`); return answer; };
  assert.equal(supported(), true);
  answer = false;
  assert.equal(supported(), false, "a later process gets the later answer");
  assert.deepEqual(asked, ["codex-native codex", "codex-native codex"]);
});

scenario("a suggestion that arrives while its turn is still being recorded appears once the session is idle", async (h) => {
  const recording = h.holdRecording();
  const turn = await h.begin("first");
  const id = h.internals.active.get(ID)!.activeTurnId!;
  turn.settle("end_turn");
  await recording.entered();
  h.suggest();
  await macrotask();
  assert.deepEqual(h.offers(), [], "not before the turn is recorded");
  recording.release();
  await h.until(h.idle, "the turn finishes");
  await h.until(() => h.offers().length > 0, "the suggestion appears");
  assert.deepEqual(h.offers(), [{ id, text: TEXT }]);
  const order = h.sent.map((message) => message.type === "session_status" ? message.status : message.type);
  assert.ok(order.indexOf("session_prompt_suggestion") > order.lastIndexOf("idle"), "after the idle status it depends on");
});

scenario("a result and its suggestion read from the provider together are matched up", async (h) => {
  const turn = await h.begin("first");
  const id = h.internals.active.get(ID)!.activeTurnId!;
  turn.settle("end_turn"); h.suggest(); // before any continuation of the settled prompt runs
  await h.until(h.idle, "the turn finishes");
  await h.until(() => h.offers().length > 0, "the suggestion appears");
  assert.deepEqual(h.offers(), [{ id, text: TEXT }]);
  const next = await h.begin("second");
  const nextId = h.internals.active.get(ID)!.activeTurnId!;
  next.settle("end_turn"); h.suggest("Commit it");
  await h.until(h.idle, "the second turn finishes");
  await h.until(() => h.offers().length > 2, "its own suggestion appears");
  assert.deepEqual(h.offers().slice(1), [null, { id: nextId, text: "Commit it" }], "the first turn no longer claims it");
});

scenario("a suggestion that outlives its turn is dropped, whenever it arrives during or after the next one", async (h) => {
  const first = await h.offered();
  const turn = await h.begin("second");
  h.suggest("During the second turn", first.id);
  await macrotask();
  h.suggest("Read together with the second turn's result", first.id);
  turn.settle("end_turn");
  h.suggest("Just after it", first.id);
  await h.until(h.idle, "the second turn finishes");
  h.suggest("Once the session is idle again", first.id);
  h.suggest("For no turn", "");
  h.launch().callbacks.onPromptSuggestion!("For no turn", undefined as never);
  await macrotask();
  assert.deepEqual(h.offers().slice(1), [null], "the first turn's was withdrawn and no stale one ever shown");
  h.suggest("Commit it");
  assert.equal(h.offers().at(-1)?.text, "Commit it", "the second turn still gets its own");
});

scenario("a suggestion between the next message's dequeue and its submission is dropped, not attached to it", async (h) => {
  const recording = h.holdRecording();
  const first = await h.begin("first");
  const firstId = h.turn();
  h.manager.prompt(ID, "second");
  first.settle("end_turn");
  await recording.entered();
  h.suggest("For the first turn", firstId);
  // The next message is dequeued but has not reached the provider: hold it at its own configuration.
  let dequeued = false;
  let submitted = false;
  let submit!: () => void;
  const gate = new Promise<void>((resolve) => { submit = resolve; });
  const internals = h.manager as unknown as { runPrompt: (id: string, queued: unknown) => Promise<void> };
  const runPrompt = internals.runPrompt.bind(h.manager);
  internals.runPrompt = async (id, queued) => { dequeued = true; await gate; return runPrompt(id, queued); };
  recording.release();
  await h.until(() => dequeued, "the second message is dequeued");
  assert.equal(h.launch().turns.length, 1, "it has not reached the provider");
  // Even a second turn that settles as soon as it is submitted must not claim it.
  h.launch().client.prompt = async () => { submitted = true; return "end_turn"; };
  h.suggest("Late, for the first turn", firstId);
  submit();
  await h.until(() => submitted && h.idle(), "the second turn finishes");
  await macrotask();
  assert.deepEqual(h.offers(), [], "neither became the second turn's suggestion");
});

for (const [name, finish] of [
  ["refused", (turn: Turn) => turn.settle("refusal")],
  ["cancelled", (turn: Turn) => turn.settle("cancelled")],
  ["truncated", (turn: Turn) => turn.settle("max_tokens" as StopReason)],
  ["failed", (turn: Turn) => turn.fail(new Error("provider crashed"))],
] as const) {
  scenario(`a ${name} turn offers no suggestion`, async (h) => {
    const turn = await h.begin("first");
    finish(turn);
    h.suggest();
    await h.until(() => h.internals.active.get(ID)?.running !== true, "the turn ends");
    if (h.internals.active.has(ID)) h.suggest();
    await macrotask();
    assert.deepEqual(h.offers(), []);
  });
}

scenario("an interrupted turn offers no suggestion", async (h) => {
  const turn = await h.begin("first");
  assert.equal(h.manager.interruptTurn(ID), "applied");
  turn.settle("cancelled");
  await h.until(h.idle, "the interrupted turn ends");
  h.suggest();
  assert.deepEqual(h.offers(), []);
});

const approval = (async: boolean) => ({ requestId: "ask", kind: "question", title: "Which?", options: [], ...(async ? { async: true } : {}) }) as unknown as PendingApproval;
const withdrawals: Array<[string, (h: Harness) => void | Promise<void>]> = [
  ["a new message", async (h) => { await h.begin("second"); }],
  ["a queued message", (h) => { h.internals.active.get(ID)!.holdQueuedPromptsAfterInterrupt = true; h.manager.prompt(ID, "held"); }],
  ["a new turn the provider starts", (h) => h.launch().callbacks.onProviderInitiatedTurn!("started", "provider:1")],
  ["a pending request", (h) => { h.store.patchMeta(ID, { pendingApproval: approval(false) }); }],
  ["a pending asynchronous question", (h) => { h.store.patchMeta(ID, { pendingApproval: approval(true) }); }],
  ["stopping the session", (h) => { h.manager.stop(ID); }],
  ["a cancel", (h) => { h.manager.cancel(ID); }],
  ["the setting turned off", (h) => { h.manager.applySyncedPreferences(ID, { promptSuggestions: false }); }],
  ["the provider exiting", (h) => { h.launch().callbacks.onExit(1); }],
  ["a restart", async (h) => {
    assert.equal(await h.manager.start({ sessionId: ID, agentId: "codex-native", workspaceId: "workspace", workspacePath: h.root,
      driver: "codex-app-server", command: "codex", args: [], env: {}, context: { kind: "native" }, useWorktree: false }), true);
    assert.equal(h.launches.length, 2);
  }],
  ["a provider account switch", (h) => {
    (h.internals.active.get(ID) as { pendingProviderAccountSwitch?: unknown }).pendingProviderAccountSwitch = {};
    (h.manager as unknown as { emitQueue: (id: string) => void }).emitQueue(ID);
  }],
];
for (const [name, act] of withdrawals) {
  scenario(`${name} withdraws the suggestion once`, async (h) => {
    const suggestion = await h.offered();
    assert.deepEqual(h.offers(), [suggestion]);
    await act(h);
    await h.until(() => h.offers().length > 1, "it is withdrawn");
    for (let i = 0; i < 5; i++) await macrotask();
    assert.deepEqual(h.offers(), [suggestion, null]);
    assert.equal(h.manager.republishPromptSuggestion(ID), null);
  });
}

scenario("a suggestion follows a turn the provider started, and only when that turn finished normally", async (h) => {
  const older = await h.offered();
  const provider = h.launch().callbacks.onProviderInitiatedTurn!;
  provider("started", "provider:1");
  assert.equal(h.turn(), "provider:1");
  h.suggest("For the older turn", older.id);
  await macrotask();
  provider("settled", "provider:1");
  await h.until(h.idle, "the provider's turn ends");
  assert.deepEqual(h.offers().slice(1), [null]);
  h.suggest("Review the result");
  assert.deepEqual(h.offers().at(-1), { id: "provider:1", text: "Review the result" });
  provider("started", "provider:2");
  assert.equal(h.manager.interruptTurn(ID, "provider:2"), "applied");
  provider("settled", "provider:2");
  h.suggest("Never");
  await macrotask();
  assert.equal(h.offers().at(-1), null);
});

scenario("a provider turn that starts while the older turn is recorded leaves no suggestion on the older one", async (h) => {
  const recording = h.holdRecording();
  const turn = await h.begin("first");
  turn.settle("end_turn");
  await recording.entered();
  const older = h.turn();
  h.suggest();
  h.launch().callbacks.onProviderInitiatedTurn!("started", "provider:1");
  h.launch().callbacks.onProviderInitiatedTurn!("settled", "provider:1");
  h.suggest("From the provider's turn", "provider:1");
  h.suggest("From the older turn, again", older);
  await macrotask();
  recording.release();
  await h.until(h.idle, "the older turn finishes");
  assert.deepEqual(h.offers(), []);
});

scenario("a provider turn that outlasts the turn it superseded gets its own suggestion, even one read just before it settles", async (h) => {
  const turn = await h.begin("first");
  const provider = h.launch().callbacks.onProviderInitiatedTurn!;
  provider("started", "provider:1");
  turn.settle("end_turn");
  await h.until(() => h.internals.active.get(ID)?.running === false, "the superseded turn finishes");
  h.suggest("Review the result");
  provider("settled", "provider:1");
  await h.until(() => h.offers().length > 0, "the suggestion appears");
  assert.deepEqual(h.offers(), [{ id: "provider:1", text: "Review the result" }]);
});

for (const promptSuggestions of [false, undefined]) {
  scenario(`with the value ${promptSuggestions}, nothing is asked for or offered`, async (h) => {
    await h.offered();
    assert.equal(h.launch().callbacks.promptSuggestionsEnabled!(), false);
    assert.deepEqual(h.offers(), []);
    assert.equal(h.manager.republishPromptSuggestion(ID), null);
    h.manager.applySyncedPreferences(ID, { promptSuggestions: true });
    assert.equal(h.launch().callbacks.promptSuggestionsEnabled!(), true, "the running provider sees the change");
  }, { promptSuggestions });
}

scenario("an older control plane is sent nothing and the provider is not asked", async (h) => {
  h.internals.controlPlaneProtocolVersion = () => RUNNER_CAPABILITY_MIN_PROTOCOL.promptSuggestions - 1;
  await h.offered();
  assert.equal(h.launch().callbacks.promptSuggestionsEnabled!(), false);
  await h.begin("second");
  assert.deepEqual(h.offers(), []);
});

scenario("a replaced provider's late suggestion is ignored", async (h) => {
  await h.offered();
  const old = h.launch();
  const oldTurn = h.turn();
  h.manager.stop(ID);
  const turn = await h.begin("second");
  assert.equal(h.launches.length, 2);
  turn.settle("end_turn");
  await h.until(h.idle, "the second turn finishes");
  const before = h.offers().length;
  assert.equal(old.callbacks.promptSuggestionTurn!(), undefined);
  old.callbacks.onPromptSuggestion!("From the old provider", oldTurn);
  old.callbacks.onPromptSuggestion!("From the old provider", h.turn());
  await macrotask();
  assert.equal(h.offers().length, before);
});

scenario("detached background work does not hold a suggestion back", async (h) => {
  const turn = await h.begin("first");
  h.launch().callbacks.onProviderActivity?.(true);
  turn.settle("end_turn");
  await h.until(h.idle, "the turn finishes");
  h.suggest();
  assert.equal(h.offers().at(-1)?.text, TEXT);
});

scenario("a turn whose end replaces the provider for a new project memory policy offers nothing", async (h) => {
  const recording = h.holdRecording();
  const turn = await h.begin("first");
  turn.settle("end_turn");
  await recording.entered();
  h.suggest();
  let replaced = false;
  (h.manager as unknown as { rebindProjectMemory: () => Promise<void> }).rebindProjectMemory = async () => { replaced = true; };
  // Only Claude Code binds project memory at launch. Read as one, this provider's binding is now stale.
  const read = h.store.readMeta.bind(h.store);
  h.store.readMeta = (id) => { const meta = read(id); return meta && { ...meta, driver: "claude-code" }; };
  h.internals.active.get(ID)!.projectMemoryKey = "an older policy";
  recording.release();
  await h.until(() => replaced, "the provider is replaced");
  assert.deepEqual(h.offers(), [], "nothing is offered just before the replacement");
});

scenario("a turn whose end drops a retired worktree from the provider offers nothing", async (h) => {
  await h.begin("first").then((turn) => turn.settle("end_turn"));
  await h.until(h.idle, "the turn finishes");
  const internals = h.manager as unknown as { boundWorktreeRetired: () => boolean };
  internals.boundWorktreeRetired = () => true;
  h.suggest();
  assert.deepEqual(h.offers(), []);
  internals.boundWorktreeRetired = () => false;
  h.suggest();
  assert.equal(h.offers().at(-1)?.text, TEXT);
});

scenario("a reconnect offers again only what still holds", async (h) => {
  const suggestion = await h.offered();
  assert.deepEqual(h.manager.republishPromptSuggestion(ID), { type: "session_prompt_suggestion", sessionId: ID, suggestion });
  assert.deepEqual(h.offers(), [suggestion], "reading reconnect state publishes nothing itself");
  assert.equal(h.manager.republishPromptSuggestion("missing"), null);
  await h.begin("second");
  assert.equal(h.manager.republishPromptSuggestion(ID), null);
});

scenario("a request that is answered brings the still-current suggestion back", async (h) => {
  const suggestion = await h.offered();
  h.store.patchMeta(ID, { pendingApproval: approval(true) });
  h.store.patchMeta(ID, { pendingApproval: null });
  assert.deepEqual(h.offers(), [suggestion, null, suggestion]);
});

scenario("the suggestion is never written to the session store or the log", async (h) => {
  const turn = await h.begin("first");
  turn.settle("end_turn");
  await h.until(h.idle, "the turn finishes");
  h.suggest("Zebra crossing suggestion marker");
  assert.equal(h.offers().at(-1)?.text, "Zebra crossing suggestion marker");
  h.store.flushAll();
  const files = readdirSync(h.root, { recursive: true }).map((name) => join(h.root, String(name))).filter((path) => statSync(path).isFile());
  assert.ok(files.length > 0);
  for (const file of files) assert.equal(readFileSync(file).includes("Zebra crossing"), false, file);
  assert.doesNotMatch(h.logs.join("\n"), /Zebra crossing/);
  assert.ok(PROTOCOL_VERSION >= RUNNER_CAPABILITY_MIN_PROTOCOL.promptSuggestions);
});

/* ---------------- Suggestions Wollipog asks a provider for (#5539) ---------------- */

type Asked = PromptSuggestionRequest & { answer: (answer: PromptSuggestionAnswer) => void; fail: (error: unknown) => void };
const USAGE = { inputTokens: 1_000, cachedInputTokens: 900, outputTokens: 20, model: "gpt" };
const answered = (text: string | null = `{"suggestion":"${TEXT}"}`): PromptSuggestionAnswer => ({ text, usage: USAGE });

/** A provider Wollipog asks for suggestions, on a control plane that answers when told to. */
function asking(overrides?: Partial<SessionMeta>) {
  const asked: Asked[] = [];
  const provider: { supported: boolean; working: boolean | Promise<boolean> } = { supported: true, working: false };
  const h = harness(overrides, {
    canRequestPromptSuggestion: () => provider.supported,
    requestPromptSuggestion: (request) => new Promise<PromptSuggestionAnswer>((answer, fail) => { asked.push({ ...request, answer, fail }); }),
    providerActivitySettled: async () => provider.working,
  });
  const ready = () => h.sent.filter((message) => message.type === "prompt_suggestion_ready");
  const settled = async () => { for (let i = 0; i < 10; i++) await macrotask(); };
  /** A person's message, sent and answered. */
  const finish = async (text = "first", person = true) => {
    const before = h.launches.reduce((count, one) => count + one.turns.length, 0);
    if (person) h.manager.promptFromControlPlane({ type: "prompt_session", sessionId: ID, text, personMessage: true });
    else h.manager.prompt(ID, text);
    await h.until(() => h.launches.reduce((count, one) => count + one.turns.length, 0) > before, "the provider gets it");
    const id = h.internals.active.get(ID)!.activeTurnId!;
    h.launch().turns.at(-1)!.settle("end_turn");
    await h.until(h.idle, "the turn finishes");
    await settled();
    return id;
  };
  return { ...h, asked, provider, ready, settled, finish,
    /** Suggestions' usage, as reported. */
    usage: () => h.sent.flatMap((message) => message.type === "session_event" && message.payload.kind === "token_usage" && message.payload.promptSuggestion
      ? [message.payload] : []),
    /** The running turn's own usage. */
    spend: (extra = {}) => h.launch().callbacks.onEvent({ kind: "token_usage", inputTokens: 5, outputTokens: 1, ...extra }),
    allow: async (turnId = ready().at(-1)!.turnId) => { h.manager.requestPromptSuggestion(ID, turnId); await settled(); } };
}
const asks = (name: string, run: (h: ReturnType<typeof asking>, t: TestContext) => Promise<void>, overrides?: Partial<SessionMeta>) =>
  test(name, async (t) => {
    const h = asking(overrides);
    try { await run(h, t); } finally { h.cleanup(); }
  });

asks("a person's finished turn offers one request, made only once the control plane allows it, and its answer is offered", async (h) => {
  const id = await h.finish();
  assert.deepEqual(h.ready(), [{ type: "prompt_suggestion_ready", sessionId: ID, turnId: id, automatic: false }]);
  const order = h.sent.map((message) => message.type === "session_status" ? message.status : message.type);
  assert.ok(order.indexOf("prompt_suggestion_ready") > order.lastIndexOf("idle"), "after the idle status it depends on");
  assert.equal(h.asked.length, 0, "not before every budget was checked");
  await h.allow("another turn");
  assert.equal(h.asked.length, 0);
  await h.allow(); await h.allow();
  assert.equal(h.asked.length, 1, "asked once for a turn");
  assert.equal(h.asked[0]!.prompt, PROMPT_SUGGESTION_PROMPT);
  h.asked[0]!.answer(answered());
  await h.settled();
  assert.deepEqual(h.offers(), [{ id, text: TEXT }]);
  await h.allow();
  assert.deepEqual([h.asked.length, h.ready().length], [1, 1]);
  assert.ok(h.logs.every((line) => !line.includes(TEXT)));
});

asks("a new message cancels the request at once, starts without waiting for it, and drops a late answer", async (h) => {
  await h.finish(); await h.allow();
  const request = h.asked[0]!;
  let abortedBeforeTheTurn = false;
  request.signal.addEventListener("abort", () => { abortedBeforeTheTurn = h.launch().turns.length === 1; });
  const turn = await h.begin("second"); // the provider has it while the request is still unanswered
  assert.equal(abortedBeforeTheTurn, true);
  request.answer(answered());
  await h.settled();
  h.spend();
  turn.settle("end_turn");
  await h.until(h.idle, "the second turn finishes");
  await h.settled();
  assert.deepEqual(h.offers(), [], "never for the turn it did not follow");
  assert.equal(h.ready().length, 2, "the new turn has its own");
});

for (const [name, withdraw] of Object.entries<(h: ReturnType<typeof asking>) => unknown>({
  "the setting turned off": (h) => h.manager.applySyncedPreferences(ID, { promptSuggestions: false }),
  "a pending question": (h) => h.store.patchMeta(ID, { pendingApproval: { requestId: "q", title: "?", options: [], kind: "question" } as PendingApproval }),
  "a budget card's hold": (h) => h.manager.rearmGovernance(ID, {}, "control_plane"),
  "a cancel": (h) => h.manager.cancel(ID),
  "stopping the session": (h) => h.manager.stop(ID),
})) {
  asks(`${name} cancels a request in progress, and an unanswered offer`, async (h) => {
    await h.finish(); await h.allow();
    await withdraw(h);
    assert.equal(h.asked[0]!.signal.aborted, true);
    h.asked[0]!.answer(answered());
    await h.settled();
    assert.deepEqual(h.offers(), []);
  });
}

asks("a turn that started by itself waits until no background work remains, then gets its one request", async (h) => {
  h.provider.working = true;
  await h.finish("automatic", false);
  h.launch().callbacks.onProviderActivity!(true);
  await h.settled();
  assert.deepEqual(h.ready(), [], "background work remains");
  h.provider.working = false;
  h.launch().callbacks.onProviderActivity!(false);
  await h.settled();
  assert.deepEqual(h.ready().map((message) => message.automatic), [true]);
  await h.allow();
  assert.equal(h.asked.length, 1);
  h.launch().callbacks.onProviderActivity!(true);
  assert.equal(h.asked[0]!.signal.aborted, true, "work that starts later withdraws it");
});

asks("a job left running holds back an automatic turn and not a person's", async (h) => {
  h.store.patchMeta(ID, { backgroundWorkState: "running", pendingBackgroundTaskIds: ["job"] });
  await h.finish("automatic", false);
  assert.deepEqual(h.ready(), []);
  await h.finish("typed");
  assert.deepEqual(h.ready().map((message) => message.automatic), [false]);
});

asks("a turn the provider starts is automatic, even after a person's", async (h) => {
  await h.finish();
  const { callbacks } = h.launch();
  callbacks.onProviderInitiatedTurn!("started", "wake"); callbacks.onProviderInitiatedTurn!("settled", "wake");
  await h.settled();
  assert.deepEqual(h.ready().map((message) => [message.turnId, message.automatic]).at(-1), ["wake", true]);
  const order = h.sent.map((message) => message.type === "session_status" ? message.status : message.type);
  assert.ok(order.lastIndexOf("prompt_suggestion_ready") > order.lastIndexOf("idle"), "after the idle status");
});

for (const [name, end] of Object.entries<(request: Asked) => void>({
  "an error": (request) => request.fail({ code: -32603, message: `overloaded: ${TEXT}` }),
  "null text, as after a tool call": (request) => request.answer(answered(null)),
  "a null suggestion": (request) => request.answer(answered('{"suggestion":null}')),
  "text that is not the JSON": (request) => request.answer(answered(TEXT)),
  "a suggestion of two lines": (request) => request.answer(answered('{"suggestion":"one\\ntwo"}')),
})) {
  asks(`${name} is no suggestion, shows nothing and is not retried`, async (h) => {
    await h.finish(); await h.allow();
    const before = h.sent.length;
    end(h.asked[0]!);
    await h.settled(); await h.allow();
    assert.deepEqual(h.sent.slice(before), []);
    assert.equal(h.asked.length, 1);
    assert.ok(h.logs.every((line) => !line.includes(TEXT)), "a failure is logged without the provider's words");
  });
}

asks("a request is cancelled after 30 seconds and is not retried", async (h, t) => {
  await h.finish();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await h.allow();
  t.mock.timers.tick(PROMPT_SUGGESTION_TIMEOUT_MS - 1);
  assert.equal(h.asked[0]!.signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(h.asked[0]!.signal.aborted, true);
  h.asked[0]!.answer(answered());
  await h.settled(); await h.allow();
  assert.deepEqual([h.offers(), h.asked.length], [[], 1]);
});

asks("usage waits for the next turn's own, marked, and changes totals only", async (h) => {
  await h.finish(); await h.allow();
  h.asked[0]!.answer(answered());
  await h.settled();
  assert.deepEqual(h.usage(), [], "nothing reaches an idle session's budgets");
  assert.equal(h.store.readMeta(ID)!.tokensIn, 0);
  const [kept] = h.store.readMeta(ID)!.promptSuggestionUsage!;
  assert.deepEqual(kept, { ...USAGE, id: kept!.id, at: kept!.at }, "kept durably until then");
  const at = Date.now() - 86_400_000; // the next turn starts a day later
  h.store.patchMeta(ID, { promptSuggestionUsage: [{ ...USAGE, id: "a", at }] });
  const second = await h.begin("second");
  assert.equal(h.manager.interruptTurn(ID), "applied");
  second.settle("cancelled");
  await h.until(h.idle, "the second turn is interrupted before it used anything");
  assert.deepEqual(h.usage(), [], "a budget is checked when a turn ends, and only the suggestion could have passed it");
  await h.begin("third");
  h.spend(); h.spend();
  assert.deepEqual(h.store.readEvents(ID).flatMap(({ payload }) => payload.kind === "token_usage" ? [payload] : []), [
    { kind: "token_usage", inputTokens: 5, outputTokens: 1 }, { kind: "token_usage", ...USAGE, promptSuggestion: { id: "a", at } },
    { kind: "token_usage", inputTokens: 5, outputTokens: 1 }], "after the turn's own, so no crash in between leaves it alone");
  const meta = h.store.readMeta(ID)!;
  assert.deepEqual([meta.tokensIn, meta.tokensOut, meta.promptSuggestionUsage], [10, 2, undefined], "the control plane adds it to the totals");
  assert.deepEqual([meta.contextTokensUsed, meta.contextWindow, meta.turnCount], [5, 10, 3]);
}, { contextTokensUsed: 5, contextWindow: 10, turnCount: 3 });

asks("a canceled request that answers in the same instant as the next one is counted beside it", async (h, t) => {
  await h.finish(); await h.allow();
  await h.finish("second"); await h.allow();
  assert.deepEqual(h.asked.map(({ signal }) => signal.aborted), [true, false]);
  t.mock.method(Date, "now", () => 1_000);
  h.asked[1]!.answer(answered());
  h.asked[0]!.answer({ ...answered(), usage: { ...USAGE, inputTokens: 7 } });
  await h.settled();
  assert.equal(h.offers().filter(Boolean).length, 1, "only the current one is offered");
  await h.begin("third");
  h.spend();
  const usage = h.usage() as Array<{ inputTokens: number; promptSuggestion: { id: string; at: number } }>;
  assert.deepEqual(usage.map(({ inputTokens, promptSuggestion }) => [inputTokens, promptSuggestion.at]), [[USAGE.inputTokens, 1_000], [7, 1_000]]);
  assert.equal(new Set(usage.map(({ promptSuggestion }) => promptSuggestion.id)).size, 2);
});

asks("usage of the last suggestion is reported when the session ends, once", async (h) => {
  await h.finish(); await h.allow();
  h.asked[0]!.answer(answered());
  await h.settled();
  await h.manager.stop(ID);
  await h.until(() => h.store.readMeta(ID)!.status === "stopped", "the session stops");
  assert.equal(h.usage().length, 1);
  const order = h.sent.map((message) => message.type === "session_status" ? message.status : message.type);
  assert.ok(order.lastIndexOf("session_event") < order.lastIndexOf("stopped"), "before the final status");
});

asks("no further request is made while the last one's usage is unreported", async (h) => {
  await h.finish(); await h.allow();
  h.asked[0]!.answer(answered());
  await h.settled();
  assert.equal(h.offers().filter(Boolean).length, 1);
  await h.finish("second"); // a turn that used nothing
  assert.equal(h.ready().length, 1, "the control plane could not check its budgets against it");
  const turn = await h.begin("third");
  h.spend();
  turn.settle("end_turn");
  await h.until(h.idle, "the third turn finishes");
  await h.settled();
  assert.equal(h.ready().length, 2);
});

asks("a canceled request that answers before the next one is allowed holds that one back", async (h) => {
  await h.finish(); await h.allow();
  await h.finish("second");
  assert.equal(h.ready().length, 2);
  h.asked[0]!.answer(answered());
  await h.settled();
  await h.allow();
  assert.equal(h.asked.length, 1, "its usage may have reached a budget the control plane checked without it");
});

asks("a failure to report usage at startup stays with its session", async (h) => {
  h.store.patchMeta(ID, { status: "stopped", promptSuggestionUsage: [{ ...USAGE, id: "a", at: 7 }] });
  h.store.create({ ...h.store.readMeta(ID)!, sessionId: "s_other", status: "running", promptSuggestionUsage: undefined, seq: 0 });
  h.store.flush(ID); h.store.flush("s_other");
  const reported = (store: SessionStore) => store.readEvents(ID).flatMap(({ payload }) =>
    payload.kind === "token_usage" ? [payload.promptSuggestion?.id] : []);
  for (const [fails, expected] of [["append", []], ["clear", ["a"]], [null, ["a", "a"]]] as const) {
    const reopened = new SessionStore(h.root);
    const patch = reopened.patchMeta.bind(reopened);
    if (fails) reopened.patchMeta = (id, change) => {
      if (id === ID && (fails === "append" || "promptSuggestionUsage" in change)) throw new Error("disk full");
      return patch(id, change);
    };
    if (fails === "append") reopened.appendEvent = () => { throw new Error("disk full"); };
    const next = new SessionManager(() => {}, () => {}, reopened, "runner", undefined, (() => { throw new Error("no provider"); }) as never);
    try {
      next.reconcileStore();
      assert.deepEqual([reopened.readMeta(ID)!.status, reopened.readMeta("s_other")!.status], ["stopped", "idle"], "the next session is still recovered");
      assert.deepEqual([reported(reopened), reopened.readMeta(ID)!.promptSuggestionUsage?.length], [expected, fails ? 1 : undefined], "repeated under the same id");
    } finally { next.shutdownAll(); }
  }
});

asks("usage left by a crash while the session was ending is reported at the next start, once", async (h) => {
  h.store.patchMeta(ID, { status: "stopped", promptSuggestionUsage: [{ ...USAGE, id: "a", at: 7 }] });
  h.store.flush(ID);
  for (let start = 0; start < 2; start++) {
    const reopened = new SessionStore(h.root);
    const next = new SessionManager(() => {}, () => {}, reopened, "runner", undefined, (() => { throw new Error("no provider"); }) as never);
    try {
      next.reconcileStore();
      assert.deepEqual([reopened.readMeta(ID)!.status, reopened.readMeta(ID)!.promptSuggestionUsage], ["stopped", undefined]);
      assert.deepEqual(reopened.readEvents(ID).map(({ payload }) => payload), [{ kind: "token_usage", ...USAGE, promptSuggestion: { id: "a", at: 7 } }]);
    } finally { next.shutdownAll(); }
  }
});

asks("a provider's usage past the budget does not trip an idle session", async (h) => {
  await h.finish(); await h.allow();
  h.asked[0]!.answer({ ...answered(), usage: { ...USAGE, costUsd: 5 } });
  await h.settled();
  assert.equal(h.store.readMeta(ID)!.status, "idle");
  await h.begin("second");
  const tripped = () => h.sent.some((message) => message.type === "governance_tripped");
  h.spend();
  assert.equal(tripped(), false, "nor the next turn by itself");
  h.manager.syncPricedSessionCost(ID, 5.1, undefined, undefined, { type: "priced_session_cost", sessionId: ID, costUsd: 5.1, promptSuggestionCostUsd: 5 });
  assert.equal(tripped(), true, "that turn's own usage does, on the whole cost");
}, { config: { costBudgetUsd: 1 } });

asks("a provider that can't, an older control plane, and the setting off are never asked", async (h) => {
  h.provider.supported = false;
  await h.finish();
  h.provider.supported = true;
  h.internals.controlPlaneProtocolVersion = () => RUNNER_CAPABILITY_MIN_PROTOCOL.promptSuggestionRequests - 1;
  await h.finish("second");
  h.internals.controlPlaneProtocolVersion = () => PROTOCOL_VERSION;
  h.manager.applySyncedPreferences(ID, { promptSuggestions: false });
  await h.finish("third");
  assert.deepEqual([h.ready(), h.asked], [[], []]);
});

asks("a provider that turns out not to support it is not asked after later turns", async (h) => {
  await h.finish(); await h.allow();
  h.provider.supported = false;
  h.asked[0]!.fail({ code: -32600, message: "unknown variant" });
  await h.finish("second");
  assert.equal(h.ready().length, 1);
});

asks("a reconnect repeats an offer nobody answered, and never one already made", async (h) => {
  const id = await h.finish();
  assert.deepEqual(h.manager.republishPromptSuggestion(ID), { type: "prompt_suggestion_ready", sessionId: ID, turnId: id, automatic: false });
  await h.allow();
  assert.equal(h.manager.republishPromptSuggestion(ID), null);
});

asks("a reconnect repeats no offer while the provider's background check is still open", async (h) => {
  let checked!: (working: boolean) => void;
  h.provider.working = new Promise((resolve) => { checked = resolve; });
  const id = await h.finish("automatic", false);
  assert.equal(h.manager.republishPromptSuggestion(ID), null);
  await h.allow(id);
  assert.deepEqual([h.ready(), h.asked], [[], []], "nor is an early yes acted on");
  checked(true);
  await h.settled();
  assert.deepEqual([h.manager.republishPromptSuggestion(ID), h.ready()], [null, []], "the work it found holds the turn back");
});

for (const ratePricedUsage of [[], undefined, null]) {
  asks(`a suggestion's usage reaches a control plane through its event alone, and an older one never (${JSON.stringify(ratePricedUsage)})`, async (h) => {
    await h.finish(); await h.allow();
    h.asked[0]!.answer(answered());
    await h.settled();
    // The control plane's price of the whole session, of which suggestions cost a third.
    h.manager.syncPricedSessionCost(ID, 3, undefined, undefined, { type: "priced_session_cost", sessionId: ID, costUsd: 3, promptSuggestionCostUsd: 1 });
    h.internals.controlPlaneProtocolVersion = () => null;
    await h.manager.stop(ID);
    await h.until(() => h.store.readMeta(ID)!.status === "stopped", "the session stops");
    assert.deepEqual([h.store.readMeta(ID)!.costUsd, h.store.readMeta(ID)!.promptSuggestionUsage], [3, undefined], "a budget here sees the whole price");
    const seen = (version: number) => {
      const events = h.store.readEventsForProtocol(ID, 0, version);
      const page = h.store.readEventPageForProtocol(ID, { afterSeq: 0, limit: 200 }, version);
      assert.deepEqual(page.ok && page.events, events, "paged and whole history agree");
      assert.deepEqual(h.store.projectEventsForProtocol(ID, h.store.readEvents(ID), version), events, "and so does live delivery");
      return { events: events.flatMap(({ seq, payload }) => payload.kind === "token_usage" ? [{ seq, tokens: payload.inputTokens, child: payload.parentToolUseId !== undefined }] : []),
        snapshots: [h.store.sessionSnapshot(ID, version)!, h.store.projectSnapshotForProtocol(h.store.sessionSnapshot(ID)!, version)]
          .map(({ tokensIn, tokensOut, costUsd, ratePricedUsage: ordinary, acknowledgedCostUsd }) => [tokensIn, tokensOut, costUsd, ordinary, acknowledgedCostUsd]) };
    };
    const ordinary = ratePricedUsage ?? undefined;
    const snapshots = Array(2).fill([0, 0, 2, ordinary, ordinary && 2]);
    const now = seen(PROTOCOL_VERSION);
    const [{ seq } = { seq: 0 }] = now.events;
    assert.deepEqual(now, { events: [{ seq, tokens: 1_000, child: false }], snapshots });
    assert.deepEqual(seen(RUNNER_CAPABILITY_MIN_PROTOCOL.promptSuggestionRequests - 1), { events: [{ seq, tokens: 0, child: true }], snapshots });
    // Rolled back, a control plane still has the cost and no longer says so; upgraded again, it does.
    for (const [version, expected] of [[RUNNER_CAPABILITY_MIN_PROTOCOL.promptSuggestionRequests - 1, 3], [PROTOCOL_VERSION, 4]] as const) {
      h.internals.controlPlaneProtocolVersion = () => version;
      h.manager.syncPricedSessionCost(ID, 4, undefined, undefined, { type: "priced_session_cost", sessionId: ID, costUsd: 4 });
      assert.equal(h.store.sessionSnapshot(ID)!.costUsd, expected);
    }
  }, { ratePricedUsage });
}

asks("usage that could not be written to the history is kept and reported later, once, and never fails the turn", async (h) => {
  const kept = [{ ...USAGE, id: "a", at: 7 }, { ...USAGE, id: "b", at: 7 }];
  h.store.patchMeta(ID, { promptSuggestionUsage: kept });
  const append = h.store.appendEvent.bind(h.store);
  h.store.appendEvent = (id, payload, ts) => {
    if (payload.kind === "token_usage" && payload.promptSuggestion?.id === "b") throw new Error("disk full");
    return append(id, payload, ts);
  };
  const reported = () => h.store.readEvents(ID).flatMap(({ payload }) => payload.kind === "token_usage" ? [payload.promptSuggestion?.id ?? "turn"] : []);
  const second = await h.begin("second");
  h.spend();
  second.settle("end_turn");
  await h.until(h.idle, "the turn finishes as usual");
  assert.deepEqual([reported(), h.store.readMeta(ID)!.promptSuggestionUsage], [["turn", "a"], [kept[1]]], "only what history holds is taken off");
  h.store.appendEvent = append;
  await h.begin("third");
  h.spend();
  assert.deepEqual([reported(), h.store.readMeta(ID)!.promptSuggestionUsage], [["turn", "a", "turn", "b"], undefined]);
});

asks("a turn's only usage is checked against the whole total, before a queued message starts", async (h) => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner({ runnerId: "runner", hostname: "h", os: "linux", version: "1", workspaces: [], agents: [] }, 1, PROTOCOL_VERSION);
    db.createSession({ id: ID, runnerId: "runner", workspaceId: null, agentId: "codex", title: ID, useWorktree: false, driver: "codex-app-server", config: { costBudgetUsd: 1 }, now: 1 });
    db.updateSessionCostBudget(ID, 1, 1);
    db.updateSessionStatus(ID, "idle", 1);
    const hub = new Hub(db);
    hub.isRunnerOnline = () => true; hub.sessionChangedById = () => {};
    hub.sendToRunner = (_runner, message) => {
      setImmediate(() => {
        if (message.type === "priced_session_cost") h.manager.syncPricedSessionCost(ID, message.costUsd, undefined, undefined, message);
        else if (message.type === "rearm_governance") h.manager.rearmGovernance(ID, message.config, message.holdFor);
      });
      return true;
    };
    const service = new SessionsService(db, hub, { info() {}, warn() {}, error() {} });
    const keep = h.sent.push.bind(h.sent);
    h.sent.push = (message) => { // as the runner's socket delivers it
      if (message.type === "session_status") service.onSessionStatus(ID, message.status, message.detail, message.worktreePath, "runner");
      else if (message.type === "session_event") service.onSessionEvent(ID, message.payload, message.seq, message.ts, "runner");
      else if (message.type === "session_runtime_updated") service.applySessionRuntimeUpdate("runner", message.snapshot);
      else if (message.type === "governance_tripped") service.onGovernanceTripped("runner", message);
      return keep(message);
    };
    await h.finish(); await h.allow();
    h.asked[0]!.answer({ ...answered(), usage: { ...USAGE, costUsd: 0.6 } });
    await h.settled();
    const second = await h.begin("second");
    h.manager.prompt(ID, "third");
    await h.settled();
    assert.deepEqual([db.getSession(ID)!.costUsd, db.getSession(ID)!.pendingApproval], [0, null], "nothing before the turn used anything");
    h.spend({ costUsd: 0.5 });
    await h.settled();
    second.settle("end_turn");
    await h.settled();
    assert.equal(db.getSession(ID)!.costUsd, 1.1);
    assert.equal(db.getSession(ID)!.pendingApproval?.kind, "cost_budget");
    assert.deepEqual(h.launch().turns.map(({ text }) => text), ["first", "second"], "the queued message waits for the card");
  } finally { db.close(); }
}, { config: { costBudgetUsd: 1 } });
