/** Suggested follow-ups for Google Antigravity sessions (#5541).
 *
 * agy can't answer beside a conversation, and a copy of one is billed in full. So each request is a
 * conversation of its own: a short excerpt, a small model, an empty private folder, and an agent
 * definition without tools or MCP servers. It uses the installation and sign-in sessions use.
 *
 * agy saves every conversation as soon as it opens. This one's id is written down before the excerpt is
 * sent, and `agy conversations clean --yes <id>` deletes exactly that conversation once its process has
 * ended. The id is kept, also across a runner restart, until agy says that the conversation is gone. */

import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acpInitializeRequest, negotiateAcpInitialize } from "./acp-contract.js";
import { normalizeAcpConfigOptions, optionForCategory } from "./acp-session-state.js";
import { AGENT_CONTROL_RELAY_KEY_ENV } from "./agent-control-relay.js";
import type { AntigravityCredentialContext } from "./antigravity-setup.js";
import { excerptPrompt, type ConversationMessage } from "./conversation-excerpt.js";
import { versionAtLeast } from "./discovery/codex-app-server.js";
import { launchTargetStillMatches } from "./discovery/resolve.js";
import type { PromptSuggestionAnswer, PromptSuggestionRequest, PromptSuggestionUsage } from "./drivers/driver.js";
import { JsonRpcPeer } from "./jsonrpc.js";
import { killTreeAndWait, spawnAgent, trackPendingKill, type AgentProcess } from "./spawn.js";

/** The version this was tested with. Older ones may not honor the agent definition's limits. */
export const MIN_VERIFIED_ANTIGRAVITY_SUGGESTION_VERSION = "1.6.7";

/** The only model used. agy names it with its thinking level and then reports the two apart. */
const MODEL = "gemini-4-hydrogen";
const THOUGHT_LEVEL = "low";
const MODEL_ID = `${MODEL}-${THOUGHT_LEVEL}`;

/** Whether an installation can answer: a tested version, and an account that offers the model. */
export function antigravitySuggestionsSupported(
  version: string | undefined,
  models: readonly { id: string; efforts?: readonly string[] }[],
): boolean {
  return !!version && versionAtLeast(version, MIN_VERIFIED_ANTIGRAVITY_SUGGESTION_VERSION) &&
    models.some(({ id, efforts }) => id === MODEL_ID || id === MODEL && (!efforts?.length || efforts.includes(THOUGHT_LEVEL)));
}

const AGENT = "wollipog-suggestion";
/** agy runs its default agent, with tools, when it doesn't know the name. So a tool call or permission
 * request still ends the request, whatever this file says. */
const AGENT_DEFINITION = `---
name: ${AGENT}
description: Answers one request with text only.
mainAgent: true
subagent: false
hidden: true
inheritMcp: false
excludeDefaultComponents: true
tools: []
---

# Role

You answer one request with text only. You have no tools.
`;

const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const HANDSHAKE_MS = 20_000;
const SESSION_MS = 60_000;
/** Longer than a request may take. It only ends one that agy never answers. */
const PROMPT_MS = 45_000;
/** agy answers a cancel within milliseconds, with what the request used. */
const CANCEL_MS = 2_000;
const EXIT_MS = 2_000;
/** How long a runner that is ending waits for a cancelled request's usage, or a deletion under way. */
const SHUTDOWN_MS = 3_000;
const CLEAN_MS = 60_000;
const ANSWER_MAX_CHARS = 4_096;
const OUTPUT_MAX_CHARS = 16_384;
/** The last delay repeats until the conversation is gone. */
const RETRY_DELAYS_MS = [30_000, 5 * 60_000, 30 * 60_000, 60 * 60_000] as const;
/** With this many conversations left to delete, no more are made. */
const MAX_PENDING = 20;

export interface AntigravitySuggestionTarget {
  command: string;
  version?: string;
  /** The file whose version was checked. Nothing runs without it. */
  targetIdentity?: string;
  context: AntigravityCredentialContext;
  release: () => void;
}

export interface AntigravitySuggestionOptions {
  /** Runner data directory. */
  dataDir: string;
  /** Whether the current setup offers suggestions (`antigravitySuggestionsSupported`). */
  available: () => boolean;
  /** What a session would launch now, or null when nothing may run. */
  acquireLaunchTarget: () => AntigravitySuggestionTarget | null;
  /** What may delete a conversation, which needs no sign-in. */
  acquireCleanupTarget: () => AntigravitySuggestionTarget | null;
  /** The executable is no longer the file that was checked. */
  onTargetChanged: () => void;
  log: (message: string) => void;
  spawn?: typeof spawnAgent;
  kill?: typeof killTreeAndWait;
  retryDelaysMs?: readonly number[];
  cancelMs?: number;
  syncDirectory?: (path: string) => Promise<void>;
}

export interface AntigravitySuggestionRequest extends PromptSuggestionRequest {
  messages: readonly ConversationMessage[];
}

export class AntigravitySuggestions {
  private readonly root: string;
  private readonly recordsDir: string;
  /** Conversations made here and not known to be gone, each with a file named after it. */
  private readonly pending = new Set<string>();
  /** Those whose process may still run. */
  private readonly open = new Set<string>();
  private readonly children = new Set<AgentProcess>();
  private readonly work = new Set<Promise<void>>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  /** agy refused the model although the setup offered it. Not tried again before the runner restarts. */
  private modelRefused = false;
  private readonly stopping = new AbortController();

  constructor(private readonly options: AntigravitySuggestionOptions) {
    this.root = join(options.dataDir, "antigravity-suggestions");
    this.recordsDir = join(this.root, "cleanup");
    try {
      mkdirSync(this.recordsDir, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(this.root)) {
        if (name.startsWith("run-")) rmSync(join(this.root, name), { recursive: true, force: true });
      }
      for (const name of readdirSync(this.recordsDir)) if (CONVERSATION_ID.test(name)) this.pending.add(name);
    } catch (error) {
      options.log(`Google Antigravity: leftover suggestion requests could not be read: ${errorCode(error)}`);
    }
    this.scheduleRetry();
  }

  available(): boolean {
    return !this.stopped && !this.modelRefused && this.pending.size < MAX_PENDING && this.options.available();
  }

  /** Settles once agy has answered, failed or been cancelled. Closing and deleting go on after that. */
  request(request: AntigravitySuggestionRequest): Promise<PromptSuggestionAnswer> {
    return new Promise((resolve, reject) => {
      const work = this.run(request, resolve, reject).then(() => resolve({ text: null }), reject)
        .finally(() => { this.work.delete(work); });
      this.work.add(work);
    });
  }

  /** Everything started so far has ended, deletions included. */
  async settled(): Promise<void> {
    while (this.work.size) await Promise.all(this.work);
  }

  private get stopped(): boolean {
    return this.stopping.signal.aborted;
  }

  /** Cancels a running request and waits briefly for what it used. Conversations left to delete stay
   * written down for the next start. */
  shutdown(): void {
    if (this.stopped) return;
    this.stopping.abort();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (!this.work.size) return;
    trackPendingKill(Promise.race([this.settled(), delay(SHUTDOWN_MS)])
      .then(() => Promise.all([...this.children].map((child) => this.kill(child))))
      .then((killed) => killed.every(Boolean)));
  }

  private async run(request: AntigravitySuggestionRequest, answer: (answer: PromptSuggestionAnswer) => void,
    fail: (error: unknown) => void): Promise<void> {
    const signal = AbortSignal.any([request.signal, this.stopping.signal]);
    if (signal.aborted || !this.available()) return;
    const target = this.options.acquireLaunchTarget();
    if (!target) return;
    let folder: string | undefined;
    let child: AgentProcess | undefined;
    let id: string | undefined;
    try {
      if (!target.version || !versionAtLeast(target.version, MIN_VERIFIED_ANTIGRAVITY_SUGGESTION_VERSION)) return;
      folder = await this.makeFolder();
      if (signal.aborted || !this.unchanged(target)) return;
      child = this.launch(target, ["acp", "--agent", AGENT], folder);
      const exited = whenClosed(child);
      child.stderr.resume(); // It names the account.
      const peer = new JsonRpcPeer(child.stdin, child.stdout);
      child.once("error", () => peer.dispose("Antigravity could not be started"));
      child.once("close", () => peer.dispose("Antigravity exited"));
      try {
        answer(await this.converse(peer, folder, { ...request, signal }, (created) => { id = created; }));
      } catch (error) {
        fail(error);
      } finally {
        if (id) await peer.request("session/close", { sessionId: id }, { deadlineAt: Date.now() + EXIT_MS }).catch(() => {});
        child.stdin.end();
        await Promise.race([exited, delay(EXIT_MS)]);
        peer.dispose("Antigravity suggestion finished");
      }
    } finally {
      if (child) {
        await this.kill(child);
        this.children.delete(child);
      }
      target.release();
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {});
      if (id) {
        this.open.delete(id);
        if (!this.stopped && !await this.clean(id)) this.scheduleRetry();
      }
    }
  }

  /** The conversation up to its answer. `opened` gets its id as soon as there is one. */
  private async converse(peer: JsonRpcPeer, folder: string, request: AntigravitySuggestionRequest,
    opened: (id: string) => void): Promise<PromptSuggestionAnswer> {
    const { signal } = request;
    negotiateAcpInitialize(await peer.request("initialize", { ...acpInitializeRequest(),
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, { deadlineAt: Date.now() + HANDSHAKE_MS }));
    if (signal.aborted) return { text: null };
    // From here agy may have saved a conversation, so its id is waited for even when `signal` aborts.
    const created = await peer.request<{ sessionId?: unknown }>("session/new", { cwd: folder, mcpServers: [] },
      { deadlineAt: Date.now() + SESSION_MS });
    const id = created?.sessionId;
    if (typeof id !== "string" || !CONVERSATION_ID.test(id)) throw new Error("Antigravity named its conversation in an unknown way");
    this.open.add(id);
    this.pending.add(id);
    opened(id);
    await this.writeRecord(id);
    if (signal.aborted) return { text: null };
    if (!await this.selectModel(peer, id)) {
      this.modelRefused = true;
      return { text: null };
    }
    return signal.aborted ? { text: null } : this.ask(peer, id, request);
  }

  /** Only the exact model counts: agy's reply has to say that it is selected. */
  private async selectModel(peer: JsonRpcPeer, sessionId: string): Promise<boolean> {
    let selected: unknown;
    try {
      selected = await peer.request("session/set_config_option", { sessionId, configId: "model", value: MODEL_ID },
        { deadlineAt: Date.now() + HANDSHAKE_MS });
    } catch (error) {
      // agy's answer for a model the account doesn't have. Another one is never used instead.
      if ((error as { code?: unknown } | null)?.code === -32602) return false;
      throw error;
    }
    const options = normalizeAcpConfigOptions((selected as { configOptions?: unknown } | null)?.configOptions);
    return optionForCategory(options, "model")?.currentValue === MODEL &&
      optionForCategory(options, "thought_level")?.currentValue === THOUGHT_LEVEL;
  }

  private async ask(peer: JsonRpcPeer, sessionId: string, { prompt, messages, signal }: AntigravitySuggestionRequest): Promise<PromptSuggestionAnswer> {
    let text = "";
    let refused = false;
    let abandon: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (abandon) return;
      peer.notify("session/cancel", { sessionId });
      abandon = setTimeout(() => peer.dispose("Antigravity did not answer a cancel"), this.options.cancelMs ?? CANCEL_MS);
    };
    const refuse = () => { refused = true; cancel(); };
    peer.onRequest("session/request_permission", () => { refuse(); return { outcome: { outcome: "cancelled" } }; });
    for (const method of ["fs/read_text_file", "fs/write_text_file", "terminal/create", "elicitation/create"]) {
      peer.onRequest(method, () => { refuse(); throw new Error("not available"); });
    }
    peer.onNotification("session/update", (params) => {
      const update = (params as { update?: { sessionUpdate?: unknown; content?: { type?: unknown; text?: unknown } } } | null)?.update;
      if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") refuse();
      if (update?.sessionUpdate !== "agent_message_chunk" || refused) return;
      if (update.content?.type !== "text" || typeof update.content.text !== "string") return refuse();
      text += update.content.text;
      if (text.length > ANSWER_MAX_CHARS) refuse();
    });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const response = await peer.request<{ stopReason?: unknown; usage?: unknown }>("session/prompt",
        { sessionId, prompt: [{ type: "text", text: excerptPrompt(prompt, messages) }] }, { deadlineAt: Date.now() + PROMPT_MS });
      const usage = suggestionUsage(response?.usage);
      return { text: !refused && !signal.aborted && response?.stopReason === "end_turn" ? text : null, ...(usage ? { usage } : {}) };
    } finally {
      signal.removeEventListener("abort", cancel);
      if (abandon) clearTimeout(abandon);
    }
  }

  private async makeFolder(): Promise<string> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const folder = await mkdtemp(join(this.root, "run-"));
    const agents = join(folder, ".agents", "agents");
    try {
      await mkdir(agents, { recursive: true });
      await writeFile(join(agents, `${AGENT}.md`), AGENT_DEFINITION, { mode: 0o600 });
    } catch (error) {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    return folder;
  }

  /** Whether this is the file that was checked. An update can replace it at the same path, and another
   * version may give the agent tools. */
  private unchanged({ command, targetIdentity }: AntigravitySuggestionTarget): boolean {
    if (targetIdentity && launchTargetStillMatches({ command, args: [] }, { kind: "native" }, targetIdentity)) return true;
    this.options.onTargetChanged();
    return false;
  }

  private launch(target: AntigravitySuggestionTarget, args: string[], cwd: string): AgentProcess {
    const child = (this.options.spawn ?? spawnAgent)({
      command: target.command, args, cwd, env: { ...target.context.env },
      scrubInheritedEnv: [...target.context.scrubInheritedEnv, AGENT_CONTROL_RELAY_KEY_ENV, "WOLLIPOG_TOKEN"],
      windowsShell: false,
    });
    child.stdin.on("error", () => {});
    this.children.add(child);
    return child;
  }

  private kill(child: AgentProcess): Promise<boolean> {
    return (this.options.kill ?? killTreeAndWait)(child).catch(() => false);
  }

  /** On disk before anything of the person's is sent: a crash from here on still leaves the id. */
  private async writeRecord(id: string): Promise<void> {
    await mkdir(this.recordsDir, { recursive: true, mode: 0o700 });
    const record = await open(join(this.recordsDir, id), "w", 0o600);
    try { await record.sync(); } finally { await record.close(); }
    // Each folder's own entry too: the first request may have made them.
    for (const directory of [this.recordsDir, this.root, this.options.dataDir]) {
      await (this.options.syncDirectory ?? syncDirectory)(directory);
    }
  }

  /** Delete one conversation by its id, and forget the id only once agy says that it is gone. */
  private async clean(id: string): Promise<boolean> {
    const target = this.options.acquireCleanupTarget();
    if (!target) return false;
    let child: AgentProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!this.unchanged(target)) return false;
      child = this.launch(target, ["conversations", "clean", "--yes", id], this.root);
      let output = "";
      const capture = (chunk: Buffer) => { output = `${output}${chunk.toString("utf8")}`.slice(-OUTPUT_MAX_CHARS); };
      child.stdout.on("data", capture);
      child.stderr.on("data", capture);
      child.stdin.end();
      const code = await Promise.race([whenClosed(child),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CLEAN_MS); })]);
      // agy leaves a conversation that is still in use alone, and succeeds.
      const gone = code === 0 ? /\bDeleted 1 conversation\b/u.test(output)
        : code !== null && output.includes(`conversation "${id}" not found`);
      if (!gone) return false;
      await rm(join(this.recordsDir, id), { force: true });
      this.pending.delete(id);
      return true;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      if (child) {
        await this.kill(child);
        this.children.delete(child);
      }
      target.release();
    }
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer || !this.pending.size) return;
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      const work = this.retry().finally(() => { this.work.delete(work); });
      this.work.add(work);
    }, delays[Math.min(this.retries, delays.length - 1)]);
    this.retryTimer.unref?.();
  }

  private async retry(): Promise<void> {
    this.retries++;
    for (const id of [...this.pending]) if (!this.stopped && !this.open.has(id)) await this.clean(id);
    const left = [...this.pending].filter((id) => !this.open.has(id)).length;
    if (left) this.options.log(`Google Antigravity: ${left} suggestion conversation${left === 1 ? "" : "s"} could not be deleted yet; trying again later.`);
    else this.retries = 0;
    this.scheduleRetry();
  }
}

/** Resolves with the exit code, or -1 without one. */
function whenClosed(child: AgentProcess): Promise<number> {
  return new Promise((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("close", (code) => resolve(code ?? -1));
  });
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return; // It can't sync one.
  const directory = await open(path, "r");
  try { await directory.sync(); } finally { await directory.close(); }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
}

/** Never the message: a path in it can name the person. */
function errorCode(error: unknown): string {
  return String((error as { code?: unknown } | null)?.code ?? "unknown error");
}

/** ACP's usage for one request. Input is reported beside cache reads; should agy count them within it,
 * its total says so. Thinking is part of the output. */
function suggestionUsage(value: unknown): PromptSuggestionUsage | undefined {
  const usage = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const count = (name: string): number => {
    const tokens = usage[name];
    return Number.isSafeInteger(tokens) && (tokens as number) > 0 ? tokens as number : 0;
  };
  const cached = count("cachedReadTokens");
  const written = count("cachedWriteTokens");
  const output = count("outputTokens");
  const total = count("totalTokens");
  const reported = count("inputTokens");
  const input = total ? Math.max(0, Math.min(reported, total - output - cached - written)) : reported;
  if (!input && !output && !cached && !written) return undefined;
  return {
    model: MODEL, inputTokens: input, outputTokens: output, cachedInputTokens: cached,
    ...(written ? { cacheCreationInputTokens: written } : {}),
    ...(count("thoughtTokens") ? { reasoningOutputTokens: Math.min(count("thoughtTokens"), output) } : {}),
    pricingContext: { requestInputTokens: input + cached + written },
  };
}
