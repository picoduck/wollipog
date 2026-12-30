/**
 * Prompt suggestions in the SessionManager (#5536): which turn a provider's suggested next message
 * belongs to, when the runner offers it, and every edge that withdraws it.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as macrotask } from "node:timers/promises";
import { PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, type PendingApproval, type PromptSuggestion, type RunnerToControlPlane } from "@wollipog/protocol";
import type { Driver, DriverCallbacks, DriverOptions, StopReason } from "./drivers/driver.js";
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

function harness(overrides: Partial<SessionMeta> = {}) {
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
