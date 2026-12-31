/** Runner-owned Pi extension source. It intentionally has no package imports so the generated
 * file can be loaded by any compatible Pi installation, including the single-file runner. */

export const PI_AGENT_CONTROL_PROTOCOL = 1;
export const PI_AGENT_CONTROL_STATUS_KEY = "wollipog-agent-control";
export const PI_AGENT_CONTROL_EXTENSION_SUFFIX = ".pi-agent-control.mjs";
export const PI_AGENT_CONTROL_PROBE_COMMAND = "wollipog-agent-control-probe";
export const PI_AGENT_CONTROL_PROBE_STATUS_KEY = "wollipog-agent-control-probe";
/** Reported after readiness, with the same nonce, when this Pi can also suggest follow-ups. */
export const PI_SUGGESTION_PROBE_STATUS_KEY = "wollipog-suggestion-probe";
export const PI_AGENT_CONTROL_PROBE_NONCE_ENV = "WOLLIPOG_PI_AGENT_CONTROL_PROBE_NONCE";
export const PI_SECURITY_REQUEST_TITLE = "Wollipog Security Approval";
export const PI_SECURITY_REQUEST_PREFIX = "wollipog-security-v1:";
export const PI_SECURITY_REQUEST_NONCE_ENV = "WOLLIPOG_PI_SECURITY_REQUEST_NONCE";
export const PI_SHELL_APPROVAL_ALLOW = "allow";
/** Suggested follow-ups (#5540). Both dialogs are `input` requests titled
 * `<title>\n<prefix><security nonce>.<base64url JSON>`:
 * - `{offer: "<provider>/<model>"}` once a run has settled. The answer `{id, prompt}` as JSON means yes;
 *   dismissing it means no.
 * - `{running: id}` while that request runs. Any answer cancels it.
 * The status is `<security nonce>.<base64url JSON>` of `{id, text, model?, usage?}`. */
export const PI_SUGGESTION_TITLE = "Wollipog Suggested Follow-Up";
export const PI_SUGGESTION_PREFIX = "wollipog-suggestion-v1:";
export const PI_SUGGESTION_STATUS_KEY = "wollipog-suggestion";
/** The oldest Pi whose requests were compared with a suggestion's. An older one may lack a method, or keep
 * provider state that a request beside the conversation would replace. */
export const MIN_VERIFIED_PI_SUGGESTION_VERSION = "1.10.0";
/** Reported once per launch at session_start as `<launch nonce>.<state>.<base64url cwd>`, where the
 * nonce is minted by the driver for that one process. `declined` means Pi dispatched project_trust
 * for that canonical cwd and the extension declined it without remembering; `not_requested` means
 * Pi never asked (no protected project resources, or a command-line override). */
export const PI_PROJECT_TRUST_STATUS_KEY = "wollipog-project-trust";
export const PI_PROJECT_TRUST_NONCE_ENV = "WOLLIPOG_PI_PROJECT_TRUST_NONCE";
export const PI_PROJECT_TRUST_DECLINED = "declined";
export const PI_PROJECT_TRUST_NOT_REQUESTED = "not_requested";

/** Set only by the coupled Orchestrator preset, which launches Pi with `--exclude-tools bash,edit,write`
 * and the discovery flags off, and therefore restores its own read-only inspection surface. The
 * additive role must NOT set it: that launch keeps whatever tool inventory the user configured, so
 * force-activating tools here would re-enable ones a `--tools` allowlist or an `--exclude-tools`
 * denylist deliberately removed. The role itself is signalled by ORCHESTRATOR_ENV_KEY, which is what
 * selects the orchestration tool catalog in the Agent Control MCP server. */
export const PI_ORCHESTRATOR_PRESET_TOOLS_ENV = "WOLLIPOG_PI_ORCHESTRATOR_PRESET_TOOLS";

export const PI_AGENT_CONTROL_ENV_KEYS = [
  "WOLLIPOG_PI_AGENT_CONTROL_COMMAND",
  "WOLLIPOG_PI_AGENT_CONTROL_ARGS",
  "WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE",
  PI_SECURITY_REQUEST_NONCE_ENV,
  PI_PROJECT_TRUST_NONCE_ENV,
  PI_ORCHESTRATOR_PRESET_TOOLS_ENV,
] as const;

export function piAgentControlProbeSource(nonce: string): string {
  return `import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
${LOAD_PI}
export default function (pi) {
  let projectTrustObserved = false;
  if (typeof pi.registerCommand !== "function" || typeof pi.registerTool !== "function" ||
      typeof pi.on !== "function" || typeof pi.getActiveTools !== "function" ||
      typeof pi.setActiveTools !== "function") return;
  pi.registerCommand(${JSON.stringify(PI_AGENT_CONTROL_PROBE_COMMAND)}, {
    description: "Wollipog Agent Control compatibility probe",
    handler: async () => {},
  });
  pi.on("project_trust", async () => {
    projectTrustObserved = true;
    return { trusted: "no" };
  });
  pi.on("session_start", async (_event, ctx) => {
    if (!projectTrustObserved) return;
    if (!ctx?.ui || typeof ctx.ui.setStatus !== "function" || typeof ctx.ui.select !== "function" ||
        typeof ctx.ui.input !== "function") return;
    await Promise.resolve();
    pi.registerTool({
      name: ${JSON.stringify(PI_AGENT_CONTROL_PROBE_COMMAND)},
      label: "Wollipog Agent Control Probe",
      description: "Wollipog Agent Control compatibility probe",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => ({ content: [{ type: "text", text: "ready" }], details: {} }),
    });
    const active = pi.getActiveTools();
    if (!Array.isArray(active) || !active.includes(${JSON.stringify(PI_AGENT_CONTROL_PROBE_COMMAND)})) return;
    pi.setActiveTools(active);
    ctx.ui.setStatus(${JSON.stringify(PI_AGENT_CONTROL_PROBE_STATUS_KEY)}, ${JSON.stringify(nonce)});
    if (await suggestionSupport(pi, ctx)) ctx.ui.setStatus(${JSON.stringify(PI_SUGGESTION_PROBE_STATUS_KEY)}, ${JSON.stringify(nonce)});
  });
}\n`;
}

/** An `.mjs` extension runs outside Pi's own module aliases, so Pi's package name doesn't resolve in it. Pi's
 * public module lies beside its executable instead, both as published and bundled. Neither lies beside a
 * standalone binary or another program that starts Pi, so there this finds nothing. */
const LOAD_PI = `
/** Pi's public module, or null when this Pi is not one suggestions were verified with. */
async function loadPi() {
  try {
    const executable = realpathSync(process.argv[1]);
    if (!/[\\\\/]@earendil-works[\\\\/]pi-coding-agent[\\\\/]dist[\\\\/](bundle[\\\\/])?[\\w-]+\\.js$/.test(executable)) return null;
    const module = await import(new URL("./index.js", pathToFileURL(executable)).href);
    const wanted = ${JSON.stringify(MIN_VERIFIED_PI_SUGGESTION_VERSION.split(".").map(Number))};
    const version = /^(\\d+)\\.(\\d+)\\.(\\d+)$/.exec(String(module.VERSION))?.slice(1).map(Number);
    const differs = version ? version.findIndex((part, index) => part !== wanted[index]) : -1;
    if (!version || (differs >= 0 && version[differs] < wanted[differs])) return null;
    return ["convertToLlm", "parseArgs", "getAgentDir", "DefaultPackageManager"].every((name) => typeof module[name] === "function") &&
      typeof module.SettingsManager?.create === "function" ? module : null;
  } catch { return null; }
}

/** Pi's public module when this Pi has everything a suggested follow-up needs, or null. */
async function suggestionSupport(pi, ctx) {
  return typeof pi.getSettings === "function" && typeof ctx.sessionManager?.buildSessionProjection === "function" &&
    typeof ctx.modelRegistry?.streamSimple === "function" && typeof ctx.modelRegistry.find === "function" &&
    typeof ctx.isProjectTrusted === "function"
    ? loadPi() : null;
}
`;

/** Asks for the person's likely next message beside the conversation (#5540): the session's own last request,
 * its reply and Wollipog's prompt. Nothing is written to the session, and no tool runs. */
const SUGGESTION_SOURCE = `
const SUGGESTION_TITLE = ${JSON.stringify(PI_SUGGESTION_TITLE)};
const SUGGESTION_PREFIX = ${JSON.stringify(PI_SUGGESTION_PREFIX)};
const SUGGESTION_STATUS_KEY = ${JSON.stringify(PI_SUGGESTION_STATUS_KEY)};
const SUGGESTION_ANSWER_LIMIT = 4000;

${LOAD_PI}
function suggestions(pi) {
  let convertToLlm = null;
  let sent;
  let current;

  const stop = () => { current?.abort(); current = undefined; };
  const encode = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const dialog = (ctx, nonce, value, signal) =>
    ctx.ui.input(SUGGESTION_TITLE + "\\n" + SUGGESTION_PREFIX + nonce + "." + encode(value), undefined, { signal });
  /** The finished reply that ends this session, if one does. */
  const finalReply = (messages) => {
    const reply = messages.at(-1);
    return reply?.role === "assistant" && reply.stopReason === "stop" ? reply : null;
  };

  /** Whether Pi loaded no extension but this one, going by the arguments and settings it chooses them from. Any
   * other could replace a request on its way out, and Pi shows no extension what it sent in the end. */
  const alone = async ({ parseArgs, getAgentDir, SettingsManager, DefaultPackageManager }, ctx) => {
    const { extensions, noExtensions } = parseArgs(process.argv.slice(2));
    if (extensions?.length !== 1) return false;
    if (noExtensions) return true;
    const place = { cwd: ctx.cwd, agentDir: getAgentDir() };
    const settingsManager = SettingsManager.create(place.cwd, place.agentDir, { projectTrusted: ctx.isProjectTrusted() });
    // A package can hold extensions, and resolving one can run npm.
    if ([settingsManager.getGlobalSettings(), settingsManager.getProjectSettings()].some(({ packages }) => packages?.length)) return false;
    if (settingsManager.drainErrors().length) return false;
    const resolved = await new DefaultPackageManager({ ...place, settingsManager }).resolve(async () => "error");
    return !resolved.extensions.some(({ enabled }) => enabled);
  };

  /** What Pi builds for a provider from this session, without sending it. */
  const build = async (ctx, model, messages, options) => {
    const built = {};
    await ctx.modelRegistry.streamSimple(model, { messages }, { ...options,
      transformHeaders: (headers) => { built.headers = headers; return headers; },
      onPayload: (payload) => { built.payload = payload; throw new Error("Built only to compare it"); },
    }).result().catch(() => {});
    return built;
  };

  /** The session's last request continued by its reply and the prompt, or null when it can't be repeated. */
  const nextRequest = async (ctx, request, prompt, signal) => {
    const messages = convertToLlm(ctx.sessionManager.buildSessionProjection().messages);
    const reply = finalReply(messages);
    if (!reply) return null;
    const model = ctx.model?.provider === reply.provider && ctx.model?.id === reply.model
      ? ctx.model : ctx.modelRegistry.find(reply.provider, reply.model);
    if (!model) return null;
    const thinkingLevel = reply.thinkingLevel ?? ctx.thinkingLevel;
    const options = {
      reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
      sessionId: ctx.sessionManager.getSessionId(),
      thinkingBudgets: pi.getSettings().thinkingBudgets,
      disableContinuation: true,
      // The session's own WebSocket, and the response it continues from, stay as they are.
      transport: "sse",
      maxRetries: 0,
      signal,
    };
    // Building the last request again must give what was sent. Otherwise Pi compacted the conversation or left
    // images out: this request would miss the cache, and could send what was taken out.
    const again = await build(ctx, model, messages.slice(0, -1), options);
    if (signal.aborted || JSON.stringify(again) !== JSON.stringify(request)) return null;
    return { model, options, context: { messages: [...messages,
      { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] } };
  };

  const offer = async (ctx, request) => {
    const nonce = process.env.${PI_SECURITY_REQUEST_NONCE_ENV};
    const reply = finalReply(ctx.sessionManager.buildSessionProjection().messages);
    if (!nonce || !reply || !ctx.hasUI) return;
    const controller = current = new AbortController();
    const { signal } = controller;
    const answer = await dialog(ctx, nonce, { offer: reply.provider + "/" + reply.model }, signal);
    if (typeof answer !== "string" || signal.aborted) return;
    const { id, prompt } = JSON.parse(answer);
    const result = { id, text: null };
    try {
      const next = await nextRequest(ctx, request, prompt, signal);
      // The runner can cancel while that is built, and is asked before anything is sent.
      if (next && await dialog(ctx, nonce, { ready: id }, signal) === "send" && !signal.aborted) {
        const finished = new AbortController();
        void dialog(ctx, nonce, { running: id }, AbortSignal.any([signal, finished.signal]))
          .then(() => { if (!finished.signal.aborted) controller.abort(); }, () => {});
        try {
          const message = await ctx.modelRegistry.streamSimple(next.model, next.context, next.options).result();
          result.model = message.model;
          result.usage = message.usage;
          const text = message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
          if (message.stopReason === "stop" && text.length <= SUGGESTION_ANSWER_LIMIT &&
              !message.content.some((part) => part.type === "toolCall")) result.text = text;
        } finally { finished.abort(); }
      }
    } finally {
      ctx.ui.setStatus(SUGGESTION_STATUS_KEY, nonce + "." + encode(result));
    }
  };

  // A provider without the payload hook is never asked.
  pi.on("before_provider_headers", (event) => { sent = convertToLlm ? { headers: event.headers } : undefined; });
  pi.on("before_provider_request", (event) => { if (sent) sent.payload = event.payload; });
  pi.on("agent_start", stop);
  pi.on("agent_settled", (event, ctx) => {
    const request = sent;
    sent = undefined;
    stop();
    if (!convertToLlm || !request?.payload || event.aborted) return;
    // Never awaited: Pi settles a run only after its handlers have finished. A failure is no suggestion.
    void offer(ctx, request).catch(() => {});
  });
  pi.on("session_shutdown", stop);

  return async (ctx) => {
    try {
      const module = await suggestionSupport(pi, ctx);
      convertToLlm = module && await alone(module, ctx) ? module.convertToLlm : null;
    } catch { convertToLlm = null; }
  };
}
`;

/** MCP-over-stdio adapter for Pi's dynamic extension tool API, and suggested follow-ups. The runner writes
 * this exact source to a session-private 0600 file and supplies the command, args, and one-use readiness
 * nonce only through ephemeral launch environment. */
export function piAgentControlExtensionSource(): string {
  return `import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_TOOLS = 128;
const HANDSHAKE_TIMEOUT_MS = 35_000;
const STATUS_KEY = ${JSON.stringify(PI_AGENT_CONTROL_STATUS_KEY)};
const SECURITY_TITLE = ${JSON.stringify(PI_SECURITY_REQUEST_TITLE)};
const SECURITY_PREFIX = ${JSON.stringify(PI_SECURITY_REQUEST_PREFIX)};
const SHELL_APPROVAL_ALLOW = ${JSON.stringify(PI_SHELL_APPROVAL_ALLOW)};
const PROJECT_TRUST_STATUS_KEY = ${JSON.stringify(PI_PROJECT_TRUST_STATUS_KEY)};
const APPROVAL_INPUT_LIMIT = 16000;
const APPROVAL_INPUT_TRUNCATED = "\\n… [truncated by Wollipog]";

function approvalInput(value) {
  let serialized;
  try { serialized = JSON.stringify(value ?? {}); } catch { serialized = "{}"; }
  if (serialized.length <= APPROVAL_INPUT_LIMIT) return serialized;
  return serialized.slice(0, APPROVAL_INPUT_LIMIT - APPROVAL_INPUT_TRUNCATED.length) + APPROVAL_INPUT_TRUNCATED;
}

async function securityApproval(ctx, payload) {
  const nonce = process.env.${PI_SECURITY_REQUEST_NONCE_ENV};
  if (!nonce || !ctx?.hasUI) return undefined;
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const envelope = SECURITY_PREFIX + nonce + "." + encoded;
  // Pi's input reply can carry a refusal reason back to the tool-call hook.
  if (payload.toolName === "bash") return ctx.ui?.input?.(SECURITY_TITLE + "\\n" + envelope);
  return ctx.ui?.confirm?.(SECURITY_TITLE, envelope);
}

function text(message) {
  return { content: [{ type: "text", text: String(message).slice(0, 16000) }], details: {} };
}

function questionTool(pi) {
  pi.registerTool({
    name: "request_user_input",
    label: "Request User Input",
    description: "Ask one to three short blocking questions and wait for the user's structured response.",
    parameters: {
      type: "object",
      properties: {
        questions: { type: "array", minItems: 1, maxItems: 3, items: {
          type: "object",
          properties: {
            header: { type: "string", maxLength: 12 },
            id: { type: "string" },
            question: { type: "string" },
            options: { type: "array", minItems: 2, maxItems: 3, items: {
              type: "object", properties: {
                label: { type: "string" }, description: { type: "string" },
              }, required: ["label", "description"], additionalProperties: false,
            } },
          }, required: ["header", "id", "question", "options"], additionalProperties: false,
        } },
      }, required: ["questions"], additionalProperties: false,
    },
    async execute(_id, params, signal, _update, ctx) {
      if (!ctx.hasUI) return text("Structured user input is unavailable in this Pi mode.");
      const answers = {};
      for (const question of params.questions) {
        if (signal?.aborted) return text("The user-input request was canceled.");
        const labels = question.options.map((option) => option.label);
        const other = "Type Another Answer";
        const selected = await ctx.ui.select(question.question, [...labels, other], { signal });
        if (selected === undefined) return text("The user-input request was canceled.");
        let answer = selected;
        if (selected === other) {
          answer = await ctx.ui.input(question.question, "Enter another answer", { signal });
          if (answer === undefined) return text("The user-input request was canceled.");
        }
        answers[question.id] = { answers: [answer] };
      }
      return { content: [{ type: "text", text: JSON.stringify({ answers }) }], details: { answers } };
    },
  });
}

${SUGGESTION_SOURCE}
export default function (pi) {
  let child;
  let nextId = 1;
  let buffer = "";
  let starting;
  let declinedProjectCwd;
  const pending = new Map();
  const enableSuggestions = suggestions(pi);

  // This CLI-supplied extension loads before project-local code. Pi resolves project_trust while it
  // builds the runtime, before RPC mode reads stdin, so no client UI can answer here. Always decline
  // without remembering and report the decline at session_start; the driver asks the user and
  // relaunches with --approve only after an explicit Trust.
  pi.on("project_trust", async (event) => {
    declinedProjectCwd = typeof event?.cwd === "string" ? event.cwd.slice(0, 4096) : "";
    return { trusted: "no" };
  });

  // tool_call is Pi's documented pre-execution interception point. A missing/cancelled bridge
  // blocks rather than falling through to execution; the driver applies the selected live mode.
  pi.on("tool_call", async (event, ctx) => {
    const toolName = typeof event?.toolName === "string" ? event.toolName.slice(0, 256) : "Pi Tool";
    const approved = await securityApproval(ctx, {
      kind: "tool_call",
      toolCallId: typeof event?.toolCallId === "string" ? event.toolCallId.slice(0, 512) : "",
      toolName,
      input: approvalInput(event?.input),
    });
    if (approved === (toolName === "bash" ? SHELL_APPROVAL_ALLOW : true)) return;
    return {
      block: true,
      reason: typeof approved === "string" ? approved : "Blocked by Wollipog permission policy.",
    };
  });

  const failPending = (error) => {
    for (const request of pending.values()) {
      if (request.timer) clearTimeout(request.timer);
      request.signal?.removeEventListener("abort", request.abort);
      request.reject(error);
    }
    pending.clear();
  };

  const send = (method, params, options = {}) => {
    if (!child?.stdin?.writable) return Promise.reject(new Error("Wollipog Agent Control is not running"));
    if (options.notification) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
      return Promise.resolve(undefined);
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timeoutMs = options.timeoutMs === undefined ? HANDSHAKE_TIMEOUT_MS : options.timeoutMs;
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        const request = pending.get(id);
        if (!request) return;
        pending.delete(id);
        request.signal?.removeEventListener("abort", request.abort);
        reject(new Error("Wollipog Agent Control request timed out"));
      }, timeoutMs);
      timer?.unref?.();
      const abort = () => {
        if (child?.stdin?.writable) child.stdin.write(JSON.stringify({ jsonrpc: "2.0",
          method: "notifications/cancelled", params: { requestId: id, reason: "cancelled" } }) + "\\n");
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      pending.set(id, { resolve, reject, timer, signal: options.signal, abort });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
    });
  };

  const onLine = (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (request.timer) clearTimeout(request.timer);
    request.signal?.removeEventListener("abort", request.abort);
    if (message.error) request.reject(new Error(String(message.error.message || "Agent Control error")));
    else request.resolve(message.result);
  };

  const start = async (ctx) => {
    if (starting) return starting;
    starting = (async () => {
      const command = process.env.WOLLIPOG_PI_AGENT_CONTROL_COMMAND;
      const nonce = process.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE;
      let args;
      try { args = JSON.parse(process.env.WOLLIPOG_PI_AGENT_CONTROL_ARGS || "[]"); } catch { args = null; }
      if (!command || !nonce || !Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
        throw new Error("Wollipog Agent Control launch metadata is invalid");
      }
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env, windowsHide: true });
      child.stdin.on("error", (error) => failPending(error));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) {
          child.kill();
          failPending(new Error("Wollipog Agent Control response exceeded its bound"));
          return;
        }
        let newline;
        while ((newline = buffer.indexOf("\\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          onLine(line);
        }
      });
      child.stderr.resume();
      child.once("error", (error) => failPending(error));
      child.once("close", () => failPending(new Error("Wollipog Agent Control exited")));
      await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {
        name: "wollipog-pi-extension", version: ${JSON.stringify(String(PI_AGENT_CONTROL_PROTOCOL))},
      } });
      await send("notifications/initialized", {}, { notification: true });
      const listed = await send("tools/list", {});
      const tools = Array.isArray(listed?.tools) ? listed.tools : [];
      if (!tools.length || tools.length > MAX_TOOLS) throw new Error("Wollipog Agent Control returned an invalid tool catalog");
      for (const tool of tools) {
        if (!tool || typeof tool.name !== "string" || typeof tool.description !== "string" ||
            !tool.inputSchema || typeof tool.inputSchema !== "object") {
          throw new Error("Wollipog Agent Control returned an invalid tool definition");
        }
        pi.registerTool({
          name: tool.name,
          label: tool.name.split("_").map((part) => part ? part[0].toUpperCase() + part.slice(1) : part).join(" "),
          description: tool.description,
          parameters: tool.inputSchema,
          async execute(_id, params, signal) {
            if (signal?.aborted) return text("The tool call was canceled.");
            const result = await send("tools/call", { name: tool.name, arguments: params },
              { timeoutMs: null, signal });
            const content = Array.isArray(result?.content)
              ? result.content.filter((item) => item?.type === "text" && typeof item.text === "string")
                .slice(0, 32)
                .map((item) => ({ type: "text", text: item.text.slice(0, 16000) }))
              : [];
            return { content: content.length ? content : [{ type: "text", text: "Tool returned no text." }],
              details: {}, isError: result?.isError === true };
          },
        });
      }
      questionTool(pi);
      if (process.env[${JSON.stringify(PI_ORCHESTRATOR_PRESET_TOOLS_ENV)}] === "1") {
        pi.setActiveTools([...new Set([...pi.getActiveTools(), "read", "grep", "find", "ls"])]);
      }
      ctx.ui.setStatus(STATUS_KEY, nonce);
    })().catch((error) => {
      ctx.ui.notify("Wollipog Agent Control failed to start.", "error");
      throw error;
    });
    return starting;
  };

  pi.on("session_start", async (_event, ctx) => {
    const launchNonce = process.env.${PI_PROJECT_TRUST_NONCE_ENV};
    if (launchNonce) {
      const state = declinedProjectCwd === undefined
        ? ${JSON.stringify(PI_PROJECT_TRUST_NOT_REQUESTED)}
        : ${JSON.stringify(PI_PROJECT_TRUST_DECLINED)};
      ctx.ui.setStatus(PROJECT_TRUST_STATUS_KEY, launchNonce + "." + state + "." +
        Buffer.from(declinedProjectCwd ?? "", "utf8").toString("base64url"));
    }
    // Asked first, while what Pi loaded its extensions from is least likely to have changed.
    const suggestionsEnabled = enableSuggestions(ctx);
    await start(ctx);
    await suggestionsEnabled;
  });
  pi.on("session_shutdown", async () => {
    failPending(new Error("Pi session closed"));
    child?.kill();
  });
}\n`;
}
