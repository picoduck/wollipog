// The parts of `agy` that suggested follow-ups use (#5541), as observed on real agy 1.6.7 on Linux on
// 2026-12-31 (see DRIVERS.md): `session/new` saves the conversation at once, selecting
// `gemini-4-hydrogen-low` reports the model and its thinking level apart, a model the account lacks is
// error -32602, a prompt's response and a canceled one's carry `usage`, and `conversations clean --yes
// <id>` deletes one conversation, leaves one in use alone, and fails for an unknown id.
//
// Saved conversations are files in FAKE_AGY_STATE/sessions, and those in use also in
// FAKE_AGY_STATE/in-use. Calls go to suggestion-calls.jsonl.
//
// FAKE_AGY_MODE: suggest_wait (ends only on a cancel), suggest_stuck (ignores the cancel too),
// suggest_no_model, suggest_other_model, suggest_permission, suggest_tool, suggest_file, suggest_error,
// suggest_exit, suggest_refusal, suggest_long, suggest_slow_session, suggest_odd_id, suggest_no_session,
// clean_fail, clean_hang, clean_in_use.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const ANSWER = '{"suggestion":"Zebra run the tests"}';
const USAGE = { inputTokens: 420, outputTokens: 68, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 60, totalTokens: 488 };

/** Whether the process that has a conversation in use still runs. */
function running(file) {
  if (!existsSync(file)) return false;
  try { process.kill(Number(readFileSync(file, "utf8")), 0); return true; } catch { return false; }
}

export async function run(state, modes, args) {
  const sessions = join(state, "sessions");
  const inUse = join(state, "in-use");
  for (const folder of [sessions, inUse]) mkdirSync(folder, { recursive: true });
  const record = (entry) => appendFileSync(join(state, "suggestion-calls.jsonl"), `${JSON.stringify(entry)}\n`);
  if (args[0] === "conversations") {
    record({ method: "clean", args, cwd: process.cwd() });
    const id = args.at(-1);
    if (modes.has("clean_hang")) await new Promise(() => { setInterval(() => {}, 1_000); });
    if (modes.has("clean_fail")) {
      process.stderr.write("Error: read conversation_summaries.db: unable to open database file\n");
      process.exit(1);
    }
    if (args[1] !== "clean" || args[2] !== "--yes" || args.length !== 4 || !existsSync(join(sessions, id))) {
      process.stderr.write(`Error: conversation "${id}" not found\n`);
      process.exit(1);
    }
    if (modes.has("clean_in_use") || running(join(inUse, id))) {
      process.stdout.write("Matched 0 conversation(s) to delete.\n");
      process.exit(0);
    }
    rmSync(join(sessions, id));
    process.stdout.write("Matched 1 conversation(s) to delete.\nDeleted 1 conversation(s).\n");
    process.exit(0);
  }

  const agentFile = join(process.cwd(), ".agents", "agents", `${args[2]}.md`);
  record({ method: "start", args, folder: readdirSync(process.cwd()), agent: existsSync(agentFile) ? readFileSync(agentFile, "utf8") : null });
  process.stderr.write("I1231 06:54:38.691638 84 server_oauth.go:226] OAuth: authenticated successfully as fixture-user@example.com\n");
  const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let sessionId;
  let prompt;
  const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
  const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const end = (stopReason) => {
    const id = prompt;
    prompt = undefined;
    if (id !== undefined) send({ id, result: { stopReason, usage: USAGE } });
  };
  const lines = createInterface({ input: process.stdin });
  lines.on("close", () => process.exit(0));
  lines.on("line", (line) => {
    const { id, method, params, result, error } = JSON.parse(line);
    record({ method: method ?? "response", ...(params ? { params } : {}), ...(result ? { result } : {}), ...(error ? { error } : {}) });
    const reply = (value) => send({ id, result: value });
    if (method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } }, authMethods: [] });
    if (method === "session/new") {
      if (modes.has("suggest_no_session")) return send({ id, error: { code: -32000, message: "Authentication required for fixture-user@example.com" } });
      sessionId = randomUUID();
      writeFileSync(join(sessions, sessionId), "");
      writeFileSync(join(inUse, sessionId), String(process.pid));
      const answer = () => reply({ sessionId: modes.has("suggest_odd_id") ? `--all ${sessionId}` : sessionId });
      return modes.has("suggest_slow_session") ? setTimeout(answer, 400) : answer();
    }
    if (method === "session/set_config_option") {
      if (modes.has("suggest_no_model")) return send({ id, error: { code: -32602, message: `Unknown model ID: ${params.value}` } });
      const option = (key, category, currentValue) => ({ id: key, name: key, category, type: "select", currentValue, options: [{ value: currentValue, name: currentValue }] });
      return reply({ configOptions: [option("model", "model", modes.has("suggest_other_model") ? "gemini-4-neon" : "gemini-4-hydrogen"),
        option("thought_level", "thought_level", "low")] });
    }
    if (method === "session/close") return reply({});
    if (method === "session/cancel") return modes.has("suggest_stuck") ? undefined : end("cancelled");
    if (method !== "session/prompt") return;
    prompt = id;
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reading the excerpt." } });
    if (modes.has("suggest_exit")) process.exit(3);
    if (modes.has("suggest_error")) return send({ id, error: { code: -32603, message: "Quota exhausted for fixture-user@example.com" } });
    if (modes.has("suggest_wait") || modes.has("suggest_stuck")) return say(ANSWER);
    if (modes.has("suggest_tool")) {
      // The default agent's own tools need no permission in its folder.
      update({ sessionUpdate: "tool_call", toolCallId: "call_1", title: "write_file", kind: "edit", status: "in_progress" });
      say(ANSWER);
      return end("end_turn");
    }
    if (modes.has("suggest_permission")) {
      say(ANSWER);
      return send({ id: "permission-1", method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "call_1", title: "cat" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    }
    if (modes.has("suggest_file")) {
      say(ANSWER);
      return send({ id: "file-1", method: "fs/read_text_file", params: { sessionId, path: "/etc/hostname" } });
    }
    if (modes.has("suggest_long")) say("x".repeat(5_000));
    say(ANSWER.slice(0, 10));
    say(ANSWER.slice(10));
    end(modes.has("suggest_refusal") ? "refusal" : "end_turn");
  });
  await new Promise(() => {});
}
