/** Suggested follow-ups in the generated Pi extension (#5540), against a stand-in for Pi. What a real Pi sends
 * its provider is compared by `pnpm probe:pi-assumptions`. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as macrotask } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import {
  PI_AGENT_CONTROL_PROBE_COMMAND,
  PI_AGENT_CONTROL_PROBE_STATUS_KEY,
  PI_SECURITY_REQUEST_NONCE_ENV,
  PI_SUGGESTION_PREFIX,
  PI_SUGGESTION_PROBE_STATUS_KEY,
  PI_SUGGESTION_STATUS_KEY,
  PI_SUGGESTION_TITLE,
  piAgentControlExtensionSource,
  piAgentControlProbeSource,
} from "./pi-agent-control-extension.js";

type Json = Record<string, any>;
interface Dialog { payload: Json; signal: AbortSignal; answer: (value?: string) => void }

const NONCE = "security-nonce";
const MCP_STUB = `process.stdin.on("data", (data) => { for (const line of String(data).split("\\n").filter(Boolean)) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "tools/list" ? { tools: [{ name: "noop", description: "x", inputSchema: {} }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
} });`;
const CONVERT = `export const convertToLlm = (messages) => messages.map(({ role, content, timestamp, ...rest }) =>
  role === "custom" ? { role: "user", content, timestamp } : { role, content, timestamp, ...rest });`;

/** What Pi finds when it chooses its extensions, besides the runner's own. */
interface Installed { args?: string[]; global?: Json; project?: Json; errors?: unknown[]; extensions?: Json[] }
/** The parts of Pi's public module that choose them. The probes run Pi's own. */
const choosing = ({ global = {}, project = {}, errors = [], extensions = [] }: Installed = {}) => `
export const parseArgs = (args) => ({ noExtensions: args.includes("-ne"), extensions: args.filter((arg, index) => args[index - 1] === "-e") });
export const getAgentDir = () => "/agent";
export const SettingsManager = { create: (cwd, agentDir, { projectTrusted }) => ({ drainErrors: () => ${JSON.stringify(errors)},
  getGlobalSettings: () => (${JSON.stringify(global)}), getProjectSettings: () => projectTrusted ? ${JSON.stringify(project)} : {} }) };
export class DefaultPackageManager { async resolve() { return { extensions: ${JSON.stringify(extensions)} }; } }`;

/** A file laid out as Pi's executable, with its public module beside it. */
function installPi(t: TestContext, { installed = {} as Installed, module = `${CONVERT}${choosing(installed)}\nexport const VERSION = "1.10.0";`,
  directory = "node_modules/@earendil-works/pi-coding-agent/dist/bundle" } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "wollipog-pi-install-"));
  const dist = join(root, directory);
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(root, "package.json"), `{"type":"module"}`);
  writeFileSync(join(dist, "cli.js"), "");
  writeFileSync(join(dist, "index.js"), module);
  const command = join(root, "pi");
  symlinkSync(join(dist, "cli.js"), command);
  const original = process.argv;
  process.argv = [original[0]!, command, "-e", "runner.mjs", ...installed.args ?? []];
  t.after(() => { process.argv = original; rmSync(root, { recursive: true, force: true }); });
  return root;
}

/** What the stand-in sends for these messages. Like Pi's providers, it leaves out when they were written. */
const build = (model: Json, { messages }: Json, options: Json): Json => ({
  headers: { "x-session": options.sessionId },
  payload: { model: model.id, effort: options.reasoning, messages: messages.map(({ role, content }: Json) => ({ role, content: structuredClone(content) })) },
});

const MODEL = { provider: "probe", id: "model" };
const REPLY = { role: "assistant", content: [{ type: "text", text: "Done" }], provider: "probe", model: "model", stopReason: "stop", thinkingLevel: "high", timestamp: 3 };
const CONVERSATION = [
  { role: "system", content: "System", toolsAdded: [{ name: "bash" }], timestamp: 1 },
  { role: "user", content: [{ type: "text", text: "Hello" }], timestamp: 2 },
];

async function extension(t: TestContext, { omit }: { omit?: "getSettings" | "buildSessionProjection" | "streamSimple" | "find" | "isProjectTrusted" } = {}) {
  const env: Record<string, string> = {
    [PI_SECURITY_REQUEST_NONCE_ENV]: NONCE,
    WOLLIPOG_PI_AGENT_CONTROL_COMMAND: process.execPath,
    WOLLIPOG_PI_AGENT_CONTROL_ARGS: JSON.stringify(["-e", MCP_STUB]),
    WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE: "ready",
  };
  const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const handlers = new Map<string, Array<(event: Json, ctx: Json) => unknown>>();
  const state = { settings: {} as Json, messages: [...CONVERSATION, REPLY] as Json[], model: MODEL as Json | undefined };
  const dialogs: Dialog[] = [];
  const statuses: Json[] = [];
  const requests: Array<{ model: Json; context: Json; options: Json; answer: (message: Json) => void; fail: (error: Error) => void }> = [];
  const pi: Json = {
    on: (name: string, handler: (event: Json, ctx: Json) => unknown) => handlers.set(name, [...handlers.get(name) ?? [], handler]),
    registerTool: () => {}, getActiveTools: () => [], setActiveTools: () => {}, getSettings: () => state.settings,
  };
  const ctx: Json = {
    hasUI: true,
    cwd: "/project",
    isProjectTrusted: () => true,
    thinkingLevel: "low",
    get model() { return state.model; },
    sessionManager: { buildSessionProjection: () => ({ messages: state.messages }), getSessionId: () => "pi-session" },
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id, found: true }),
      streamSimple: (model: Json, context: Json, options: Json) => ({ result: async () => {
        const { headers, payload } = build(model, context, options);
        await options.transformHeaders?.(headers);
        await options.onPayload?.(payload);
        return new Promise((answer, fail) => { requests.push({ model, context, options, answer, fail }); });
      } }),
    },
    ui: {
      notify: () => {},
      setStatus: (key: string, text: string) => {
        if (key !== PI_SUGGESTION_STATUS_KEY) return;
        assert.ok(text.startsWith(`${NONCE}.`));
        statuses.push(JSON.parse(Buffer.from(text.slice(NONCE.length + 1), "base64url").toString()));
      },
      input: (title: string, _placeholder: undefined, { signal }: { signal: AbortSignal }) => new Promise((answer) => {
        const marker = `${PI_SUGGESTION_TITLE}\n${PI_SUGGESTION_PREFIX}${NONCE}.`;
        assert.ok(title.startsWith(marker));
        dialogs.push({ payload: JSON.parse(Buffer.from(title.slice(marker.length), "base64url").toString()), signal, answer });
        signal.addEventListener("abort", () => answer(undefined), { once: true });
      }),
    },
  };
  for (const target of [pi, ctx, ctx.sessionManager, ctx.modelRegistry]) if (omit && omit in target) delete target[omit];
  const emit = async (name: string, event: Json = {}) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
  const source = Buffer.from(`${piAgentControlExtensionSource()}//${Math.random()}`).toString("base64");
  (await import(`data:text/javascript;base64,${source}`)).default(pi);
  t.after(async () => {
    await emit("session_shutdown");
    for (const [key, value] of Object.entries(original)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  await emit("session_start");
  const wait = async () => { for (let i = 0; i < 5; i++) await macrotask(); };
  /** One run whose last request held `sent`, changed by `edit` after Pi built it. */
  const run = async (sent: Json[] = CONVERSATION, settled: Json = { aborted: false }, edit: (request: Json) => void = () => {}) => {
    await emit("agent_start");
    const request = build(MODEL, { messages: sent }, { sessionId: "pi-session", reasoning: "high" });
    await emit("before_provider_headers", { headers: request.headers });
    await emit("before_provider_request", { payload: request.payload });
    edit(request);
    await emit("agent_settled", settled);
  };
  const accept = async (id = "one", send: string | undefined = "send") => {
    dialogs.at(-1)!.answer(JSON.stringify({ id, prompt: "Suggest" }));
    await wait();
    if (dialogs.at(-1)!.payload.ready !== id) return;
    dialogs.at(-1)!.answer(send);
    await wait();
  };
  return { state, dialogs, statuses, requests, emit, run, accept, wait };
}

const answered = (extra: Json = {}): Json => ({ content: [{ type: "thinking", thinking: "?" }, { type: "text", text: "{}" }], stopReason: "stop",
  model: "model", usage: { input: 3, output: 1, cacheRead: 9, cacheWrite: 0, cost: { total: 0.1 } }, ...extra });

test("a settled run is offered without waiting for an answer, and accepting it repeats the last request once", async (t) => {
  installPi(t);
  const pi = await extension(t);
  await pi.run(); // returns although nothing has answered the offer
  assert.deepEqual(pi.dialogs.map(({ payload }) => payload), [{ offer: "probe/model" }]);
  assert.equal(pi.requests.length, 0);
  await pi.accept();
  const [request] = pi.requests;
  assert.equal(request!.model, MODEL);
  const { messages } = request!.context;
  assert.deepEqual(messages.slice(0, -1), [...CONVERSATION, REPLY]);
  assert.deepEqual([messages.at(-1).role, messages.at(-1).content], ["user", [{ type: "text", text: "Suggest" }]]);
  const { signal, ...options } = request!.options;
  assert.deepEqual(options, { reasoning: "high", sessionId: "pi-session", thinkingBudgets: undefined,
    disableContinuation: true, transport: "sse", maxRetries: 0 }, "the level that reply used");
  assert.equal(signal.aborted, false);
  request!.answer(answered());
  await pi.wait();
  assert.deepEqual(pi.statuses, [{ id: "one", text: "{}", model: "model", usage: answered().usage }]);
  assert.deepEqual(pi.dialogs.slice(1).map(({ payload }) => payload), [{ ready: "one" }, { running: "one" }]);
  assert.equal(pi.dialogs[2]!.signal.aborted, true, "the dialog that could cancel it closes");
  assert.equal(pi.state.messages.length, 3, "nothing is written to the session");
});

test("dismissing the offer asks for nothing", async (t) => {
  installPi(t);
  const pi = await extension(t);
  await pi.run();
  pi.dialogs[0]!.answer(undefined);
  await pi.wait();
  assert.deepEqual([pi.requests.length, pi.statuses.length], [0, 0]);
});

test("a tool call, a cut-off answer and an over-long one give no text but keep their usage", async (t) => {
  installPi(t);
  const pi = await extension(t);
  for (const extra of [
    { content: [{ type: "text", text: "{}" }, { type: "toolCall", id: "1", name: "bash", arguments: {} }], stopReason: "toolUse" },
    { content: [{ type: "text", text: "{}" }, { type: "toolCall", id: "1", name: "bash", arguments: {} }] },
    { stopReason: "length" }, { stopReason: "error" },
    { content: [{ type: "text", text: "x".repeat(4_001) }] },
  ]) {
    await pi.run(); await pi.accept();
    pi.requests.at(-1)!.answer(answered(extra));
    await pi.wait();
    assert.deepEqual(pi.statuses.at(-1), { id: "one", text: null, model: "model", usage: answered().usage }, JSON.stringify(extra).slice(0, 80));
  }
  await pi.run(); await pi.accept();
  pi.requests.at(-1)!.fail(new Error("no credentials"));
  await pi.wait();
  assert.deepEqual(pi.statuses.at(-1), { id: "one", text: null });
});

test("the runner's cancel, a new run and the end of the session each stop the request", async (t) => {
  installPi(t);
  const pi = await extension(t);
  for (const stop of [async () => pi.dialogs.at(-1)!.answer(undefined), () => pi.emit("agent_start"), () => pi.emit("session_shutdown")]) {
    await pi.run(); await pi.accept();
    assert.deepEqual(pi.dialogs.at(-1)!.payload, { running: "one" });
    await stop();
    await pi.wait();
    assert.equal(pi.requests.at(-1)!.options.signal.aborted, true);
  }
  await pi.run();
  await pi.emit("agent_start");
  assert.equal(pi.dialogs.at(-1)!.signal.aborted, true, "an open offer closes too");
});

test("a request canceled while Pi was still building it is never sent", async (t) => {
  installPi(t);
  const pi = await extension(t);
  await pi.run();
  await pi.accept("late", "");
  assert.deepEqual([pi.requests.length, pi.statuses], [0, [{ id: "late", text: null }]]);
  await pi.run();
  pi.dialogs.at(-1)!.answer(JSON.stringify({ id: "newer", prompt: "Suggest" }));
  await pi.wait();
  await pi.emit("agent_start");
  await pi.wait();
  assert.equal(pi.requests.length, 0, "a new run ends the question too");
});

test("no request is made when it would not continue the last one", async (t) => {
  installPi(t);
  const pi = await extension(t);
  const rejected = async (name: string) => {
    const before = pi.requests.length;
    await pi.accept(name);
    assert.deepEqual([pi.requests.length, pi.statuses.at(-1)], [before, { id: name, text: null }]);
  };
  await pi.run([CONVERSATION[0]!, { ...CONVERSATION[1]!, content: [{ type: "text", text: "[redacted]" }] }]);
  await rejected("other text");
  await pi.run([CONVERSATION[0]!]);
  await rejected("a message less");
  await pi.run(CONVERSATION, undefined, ({ payload }) => { payload.messages[1].content[0].text = "[redacted]"; });
  await rejected("an edited payload");
  await pi.run(CONVERSATION, undefined, ({ payload }) => { payload.messages.pop(); });
  await rejected("a shortened payload");
  await pi.run(CONVERSATION, undefined, ({ headers }) => { headers["x-tenant"] = "a"; });
  await rejected("another header");
  await pi.run();
  pi.state.messages = [{ role: "user", content: "Summary" }, REPLY];
  await rejected("compaction");
  pi.state.messages = [...CONVERSATION, REPLY];
  await pi.run();
  pi.state.messages = [...CONVERSATION, { ...REPLY, stopReason: "aborted" }];
  await rejected("an unfinished reply");
  const offers = pi.dialogs.length;
  await pi.run();
  assert.equal(pi.dialogs.length, offers, "nor is it offered after one");
  pi.state.messages = [CONVERSATION[0]!, { ...CONVERSATION[1]!, content: [{ type: "image", data: "" }] }, REPLY];
  await pi.run([CONVERSATION[0]!, { ...CONVERSATION[1]!, content: [{ type: "text", text: "Image reading is disabled." }] }]);
  await rejected("blocked images");
});

test("a message an extension added counts as sent whatever time Pi stored it with", async (t) => {
  installPi(t);
  const pi = await extension(t);
  const custom = { role: "custom", customType: "note", content: [{ type: "text", text: "Note" }], timestamp: 5 };
  pi.state.messages = [...CONVERSATION, { ...custom, timestamp: 9 }, REPLY];
  await pi.run([...CONVERSATION, { ...custom, role: "user" }]);
  await pi.accept();
  assert.equal(pi.requests.length, 1);
});

test("after a router picked the model, or the person changed it, the request uses the one that replied", async (t) => {
  installPi(t);
  const pi = await extension(t);
  pi.state.model = { provider: "router", id: "auto" };
  await pi.run();
  assert.deepEqual(pi.dialogs.at(-1)!.payload, { offer: "probe/model" }, "the cutoff counts by this model");
  await pi.accept();
  assert.deepEqual(pi.requests[0]!.model, { provider: "probe", id: "model", found: true });
});

test("an aborted run, or one without a request of its own, gets no offer", async (t) => {
  installPi(t);
  const pi = await extension(t);
  await pi.run(CONVERSATION, { aborted: true });
  await pi.emit("agent_settled", { aborted: false });
  await pi.emit("before_provider_headers", { headers: {} });
  await pi.emit("agent_settled", { aborted: false });
  assert.deepEqual(pi.dialogs, [], "nor does one whose provider never showed its payload");
});

// Pi shows no extension what it sent in the end, so an extension that returns another payload can't be seen.
for (const [name, installed] of Object.entries<Installed>({
  "another extension in Pi's directories or settings": { extensions: [{ path: "/agent/extensions/redact.ts", enabled: true }] },
  "another extension among Pi's arguments": { args: ["-e", "redact.mjs"] },
  "another extension among Pi's arguments, without the installed ones": { args: ["-ne", "-e", "redact.mjs"] },
  "a package, which can hold extensions": { global: { packages: ["npm:redact"] } },
  "a package of the project": { project: { packages: ["npm:redact"] } },
  "settings Pi can't read": { errors: [{ scope: "global" }] },
})) {
  test(`with ${name}, nothing is offered and removed content is not sent`, async (t) => {
    installPi(t, { installed });
    const pi = await extension(t);
    await pi.run(); // The hooks show the payload Pi built; the other extension returned one without "Hello".
    await pi.wait();
    assert.deepEqual([pi.dialogs, pi.requests, pi.statuses], [[], [], []]);
  });
}

for (const [name, installed] of Object.entries<Installed>({
  "an extension that is turned off": { extensions: [{ path: "/agent/extensions/redact.ts", enabled: false }] },
  "extensions Pi was told not to load": { args: ["-ne"], global: { packages: ["npm:redact"] }, extensions: [{ path: "/agent/extensions/redact.ts", enabled: true }] },
})) {
  test(`${name} does not prevent suggestions`, async (t) => {
    installPi(t, { installed });
    const pi = await extension(t);
    await pi.run();
    assert.equal(pi.dialogs.length, 1);
  });
}

for (const [name, setup] of Object.entries<(t: TestContext) => Parameters<typeof extension>[1]>({
  "an older Pi": (t) => { installPi(t, { module: `${CONVERT}${choosing()}\nexport const VERSION = "1.9.12";` }); return {}; },
  "a Pi without its version": (t) => { installPi(t, { module: CONVERT + choosing() }); return {}; },
  "a Pi that doesn't say how it chooses extensions": (t) => { installPi(t, { module: `${CONVERT}\nexport const VERSION = "1.10.0";` }); return {}; },
  "a Pi without the message conversion": (t) => { installPi(t, { module: `${choosing()}\nexport const VERSION = "1.10.0";` }); return {}; },
  "a module that fails to load": (t) => { installPi(t, { module: `throw new Error("broken");` }); return {}; },
  "another program that starts Pi": (t) => { installPi(t, { directory: "tools", module: `throw new Error("must not be loaded");` }); return {}; },
  "no settings method": (t) => { installPi(t); return { omit: "getSettings" }; },
  "no projection method": (t) => { installPi(t); return { omit: "buildSessionProjection" }; },
  "no stream method": (t) => { installPi(t); return { omit: "streamSimple" }; },
  "no model lookup": (t) => { installPi(t); return { omit: "find" }; },
  "no trust method": (t) => { installPi(t); return { omit: "isProjectTrusted" }; },
})) {
  test(`${name} leaves turns as they were and offers nothing`, async (t) => {
    const pi = await extension(t, setup(t));
    await pi.run();
    await pi.wait();
    assert.deepEqual([pi.dialogs.length, pi.requests.length, pi.statuses.length], [0, 0, 0]);
  });
}

test("later releases qualify, and the discovery probe reports support only after readiness", async (t) => {
  for (const [version, supported] of [["1.10.0", true], ["1.10.1", true], ["1.11.0", true], ["2.0.0", true], ["1.9.99", false], ["1.10.0-beta.1", false]] as const) {
    await t.test(version, async (t) => {
      installPi(t, { module: `${CONVERT}${choosing()}\nexport const VERSION = ${JSON.stringify(version)};` });
      const source = Buffer.from(piAgentControlProbeSource("probe-nonce")).toString("base64");
      const handlers = new Map<string, (event: Json, ctx: Json) => unknown>();
      const statuses: string[][] = [];
      (await import(`data:text/javascript;base64,${source}#${version}`)).default({
        on: (name: string, handler: (event: Json, ctx: Json) => unknown) => handlers.set(name, handler),
        registerCommand: () => {}, registerTool: () => {}, setActiveTools: () => {}, getSettings: () => ({}),
        getActiveTools: () => [PI_AGENT_CONTROL_PROBE_COMMAND],
      });
      const ctx = {
        isProjectTrusted: () => false,
        ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), select: () => {}, input: () => {} },
        sessionManager: { buildSessionProjection: () => ({}) }, modelRegistry: { streamSimple: () => {}, find: () => {} },
      };
      await handlers.get("project_trust")!({}, ctx);
      await handlers.get("session_start")!({}, ctx);
      assert.deepEqual(statuses, [[PI_AGENT_CONTROL_PROBE_STATUS_KEY, "probe-nonce"],
        ...(supported ? [[PI_SUGGESTION_PROBE_STATUS_KEY, "probe-nonce"]] : [])]);
    });
  }
});
