/** What suggested follow-ups rely on in Codex's experimental `thread/sample` (#5539), against a real
 * `codex app-server` and a scripted loopback provider. No account, credential or model is used. */
import { spawn } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isolatedProbeEnv, ownProbeProcess, probeExit, probeResult, type ProbeStatus } from "./codex-probe-support.js";
import { MIN_VERIFIED_CODEX_THREAD_SAMPLE_VERSION, versionAtLeast } from "../src/discovery/codex-app-server.js";
import { threadSampleRefused } from "../src/drivers/codex-app-server.js";
import { codexServerVersion } from "../src/drivers/codex-inference-transport.js";
import { parsePromptSuggestionAnswer, PROMPT_SUGGESTION_PROMPT } from "../src/prompt-suggestion-request.js";

type Json = Record<string, any>;
const documentation = "docs/DRIVERS.md#suggested-follow-ups";
const root = mkdtempSync(join(tmpdir(), "wollipog-codex-thread-sample-"));
const home = join(root, "home");
const repo = join(root, "repo");
const statuses: ProbeStatus[] = [];
const record = (assumption: string, ok: boolean, observed: string): void => {
  statuses.push(ok ? "unchanged" : "changed");
  probeResult(assumption, statuses.at(-1)!, observed, documentation);
};
const within = <T>(promise: Promise<T>, what: string, ms = 15_000): Promise<T> => {
  let timer: NodeJS.Timeout;
  return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms); })])
    .finally(() => clearTimeout(timer));
};

const ANSWER = '{"suggestion":"Run the tests"}';
const USAGE = { input_tokens: 1200, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 9, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1209 };

async function main(): Promise<void> {
  mkdirSync(repo);
  mkdirSync(home);
  const requests: Json[] = [];
  /** While set, the provider answers nothing, so a request stays in progress. */
  let hold: ((response: ServerResponse) => void) | undefined;
  let callTool = false;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    request.on("end", () => {
      let parsed: Json; try { parsed = JSON.parse(body) as Json; } catch { response.writeHead(404).end(); return; }
      requests.push(parsed);
      if (hold) { hold(response); return; }
      const sample = JSON.stringify(parsed.input).includes(JSON.stringify(PROMPT_SUGGESTION_PROMPT).slice(1, 60));
      const item = callTool ? { type: "function_call", id: "f", call_id: "c", status: "completed", name: "exec_command",
        arguments: JSON.stringify({ cmd: "touch ran" }) } : { type: "message", id: `m${requests.length}`, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: sample ? ANSWER : "finished" }] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const [event, value] of [
        ["response.created", { response: { id: "r", status: "in_progress", output: [] } }],
        ["response.output_item.done", { output_index: 0, item }],
        ["response.completed", { response: { id: "r", status: "completed", output: [item], usage: USAGE } }],
      ] as const) response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...value })}\n\n`);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  writeFileSync(join(home, "config.toml"),
    'model = "gpt-6.1-sol"\nmodel_provider = "probe"\n[model_providers.probe]\nname = "Probe"\n' +
    `base_url = "http://127.0.0.1:${(server.address() as { port: number }).port}/v1"\n` +
    'wire_api = "responses"\nenv_key = "PROBE_KEY"\n');
  const child = ownProbeProcess(spawn(process.env.CODEX_BIN || "codex", ["app-server"], {
    cwd: repo, env: isolatedProbeEnv(home), stdio: ["pipe", "pipe", "ignore"], detached: true,
  }));
  const pending = new Map<number, { resolve: (value: Json) => void; reject: (error: unknown) => void }>();
  const finished = new Set<string>();
  const usageReports: Json[] = [];
  let turnEnded: () => void = () => {};
  let seq = 0;
  let buffer = "";
  const send = (payload: Json) => { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n"); };
  /** The request's id comes back at once, because `thread/sample/cancel` names it. */
  const call = (method: string, params: Json) => {
    const id = ++seq;
    const answer = within(new Promise<Json>((resolve, reject) => { pending.set(id, { resolve, reject }); }), method);
    answer.catch(() => {});
    send({ id, method, params });
    return { id, answer };
  };
  const rpc = (method: string, params: Json) => call(method, params).answer;
  const failure = (method: string, params: Json) => rpc(method, params).then(() => null, (error: unknown) => error);
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let newline: number; (newline = buffer.indexOf("\n")) >= 0;) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      let frame: Json; try { frame = JSON.parse(line) as Json; } catch { continue; }
      const request = frame.method ? undefined : pending.get(frame.id as number);
      if (request) { pending.delete(frame.id as number); if (frame.error) request.reject(frame.error); else request.resolve(frame.result as Json); }
      if (frame.method === "thread/tokenUsage/updated") usageReports.push(frame.params as Json);
      if (frame.method === "turn/completed") { finished.add(frame.params.turn.id as string); turnEnded(); }
    }
  });
  const gone = () => { for (const request of pending.values()) request.reject(new Error("app-server unavailable")); pending.clear(); };
  child.on("error", gone); child.on("close", gone); child.stdin.on("error", gone);
  try {
    const identity = await rpc("initialize", { clientInfo: { name: "wollipog", version: "0" }, capabilities: { experimentalApi: true } });
    send({ method: "initialized", params: {} });
    // Some earlier releases answer the method too. They are not offered it, so only that is measured.
    const version = codexServerVersion(String(identity.userAgent));
    if (!version || !versionAtLeast(version, MIN_VERIFIED_CODEX_THREAD_SAMPLE_VERSION)) {
      record(`the running server names its version, and suggestions are not offered before ${MIN_VERIFIED_CODEX_THREAD_SAMPLE_VERSION}`,
        !!version, `version=${version ?? "unknown"}`);
      return;
    }
    const threadId = (await rpc("thread/start", { cwd: repo, modelProvider: "probe" })).thread.id as string;
    const turn = async (text: string) => {
      const { turn: started } = await rpc("turn/start", { threadId, input: [{ type: "text", text }], approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } });
      const ended = new Promise<void>((resolve) => { turnEnded = () => { if (finished.has(started.id as string)) resolve(); }; turnEnded(); });
      return { id: started.id as string, ended: within(ended, "turn") };
    };
    const first = await turn("Write a plan");
    await first.ended;
    const sample = { threadId, expectedTurnId: first.id, prompt: PROMPT_SUGGESTION_PROMPT, effort: "low", disableMcp: true, threadSource: "wollipog_prompt_suggestion" };

    const history = async () => (await rpc("thread/read", { threadId, includeTurns: true })).thread.turns as Json[];
    const before = await history();
    const reports = usageReports.length;
    const turnRequest = requests.at(-1)!;
    let answer: Json;
    try { answer = await rpc("thread/sample", sample); } catch (error) {
      if (typeof (error as Json).code !== "number") throw error;
      record("thread/sample answers", false, `error ${(error as Json).code}; suggestions ${threadSampleRefused(error) ? "turn" : "do not turn"} off`);
      return;
    }
    const sampleRequest = requests.at(-1)!;
    const shape = answer.sourceTurnId === first.id && parsePromptSuggestionAnswer(answer.text) === "Run the tests" &&
      [answer.inputTokens, answer.cachedInputTokens, answer.outputTokens].every(Number.isSafeInteger);
    record("thread/sample answers {text, sourceTurnId, inputTokens, cachedInputTokens, outputTokens}", shape, `fields: ${Object.keys(answer).sort().join(", ")}`);

    // A provider reads a request from its cache only while it starts exactly like an earlier one.
    const prefix = turnRequest.input as unknown[];
    const same = { input: isDeepStrictEqual((sampleRequest.input as unknown[]).slice(0, prefix.length), prefix),
      instructions: sampleRequest.instructions === turnRequest.instructions, tools: isDeepStrictEqual(sampleRequest.tools, turnRequest.tools),
      model: sampleRequest.model === turnRequest.model, cacheKey: sampleRequest.prompt_cache_key === turnRequest.prompt_cache_key };
    const reported = answer.inputTokens === USAGE.input_tokens && answer.cachedInputTokens === USAGE.input_tokens_details.cached_tokens &&
      answer.outputTokens === USAGE.output_tokens;
    record("a sample starts with the turn's own request, and reports the cached input the provider reported",
      requests.length > 1 && Object.values(same).every(Boolean) && reported,
      `same as the turn: ${Object.entries(same).map(([key, value]) => `${key}=${value}`).join(", ")}; cached=${answer.cachedInputTokens} of ${answer.inputTokens}; effort=${sampleRequest.reasoning?.effort}`);

    const kept = isDeepStrictEqual(await history(), before);
    record("a sample changes neither the thread's history nor its token counters", kept && usageReports.length === reports,
      `history unchanged=${kept}; token usage updates=${usageReports.length - reports}`);

    const stale = await failure("thread/sample", { ...sample, expectedTurnId: "019a0000-0000-7000-8000-000000000000" });
    const unknown = await failure("thread/sample/unknown", {});
    record("a stale turn is declined, and an unknown method is refused, distinguishably",
      !!stale && !threadSampleRefused(stale) && threadSampleRefused(unknown), `stale=${(stale as Json)?.code}; unknown=${(unknown as Json)?.code}`);

    callTool = true;
    const asked = requests.length;
    const attempt = await rpc("thread/sample", sample);
    callTool = false;
    record("a sample that tries to use a tool answers without text and runs nothing",
      attempt.text === null && !existsSync(join(repo, "ran")) && requests.length === asked + 1,
      `text=${attempt.text === null ? "null" : typeof attempt.text}; model requests=${requests.length - asked}`);

    const waiting: ServerResponse[] = [];
    let arrived: () => void = () => {};
    const inProgress = new Promise<void>((resolve) => { arrived = resolve; });
    hold = (response) => { waiting.push(response); arrived(); };
    const running = call("thread/sample", sample);
    await within(inProgress, "sample request");
    hold = undefined;
    const canceled = running.answer.then(() => "answered", (error: Json) => `error ${error.code ?? "timeout"}`);
    void failure("thread/sample/cancel", { requestId: running.id });
    // The next message is sent without waiting for either answer.
    const second = await turn("Thanks");
    const outcome = await within(canceled, "canceled sample", 5_000).catch(() => "no answer");
    await second.ended;
    record("thread/sample/cancel ends a sample in progress, and a new turn runs meanwhile", outcome.startsWith("error -"), `canceled sample: ${outcome}`);
    for (const response of waiting) response.destroy();
  } finally {
    const closed = new Promise<void>((resolve) => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once("close", () => resolve()); });
    if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* exited */ } }
    await closed;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

try { await main(); }
catch { statuses.push("could not run"); probeResult("thread/sample", "could not run", "isolated app-server fixture unavailable", documentation); }
finally { rmSync(root, { recursive: true, force: true }); }
process.exitCode = probeExit(statuses);
