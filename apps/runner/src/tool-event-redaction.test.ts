import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

/**
 * A driver or importer that shortens tool text has to redact it first: a link that lost its end can lose the
 * signature it is recognized by, and keep the rest of its credential (#1329). Each line here shortens something
 * else, and says what.
 */
const NOT_TOOL_TEXT = [
  // Marks a result; nothing of the text is stored.
  "return typeof text === \"string\" ? receiptPrefix.exec(text.slice(0, 128))?.[1] : undefined;",
  // A person decides on this title: it stays exactly what will run.
  "const title = req.tool_name ? `${req.tool_name}: ${truncate(detail, 80)}` : \"Permission requested\";",
  // Diagnostics, errors and a folder.
  "return text.length > MAX_DIAGNOSTIC_VALUE ? `${text.slice(0, MAX_DIAGNOSTIC_VALUE)}\u2026` : text;",
  "context: { toolName: \"pi.project_trust\", input: this.cwd.slice(0, 4096) },",
  ": { kind: \"stderr\", text: event.message.slice(0, 4000) });",
  "out.push({ kind: \"error\", message: clip(message.errorMessage.trim(), BODY_CLIP) });",
  // Session titles.
  "this.cb.onAcpSessionInfo?.({ title: event.title.slice(0, 200) });",
  "return (title ?? \"\").replace(/[\\u0000-\\u001f\\u007f]+/g, \" \").replace(/\\s+/g, \" \").trim().slice(0, 300);",
  "const t = stripClaudeNoise(claudeText(obj)).slice(0, TITLE_MAX);",
  "if (!title) title = text.slice(0, TITLE_MAX);",
  "if (!title) title = stripCodexNoise(p.message).slice(0, TITLE_MAX);",
  "if (!title && message.role === \"user\") title = piText(message.content).slice(0, TITLE_MAX);",
  "title: (explicitName || title).slice(0, TITLE_MAX),",
];

/**
 * Everything that records command output. The session stores it as it comes, because only its producer can tell
 * one output stream from the other, so each producer removes the queries of signed links itself (#1329). The
 * drivers' own tests hold them to it: acp-conformance.test.ts and codex-app-server.test.ts.
 */
const COMMAND_OUTPUT: Record<string, string[]> = {
  // Output that one redactor for each stream has read.
  "acp.ts": ["this.ev.onEvent({ kind: \"command_output\", text: signed === null ? \"\u2026\" : rest });",
    "this.ev.onEvent({ kind: \"command_output\", text: chunk });"],
  // Codex hands over both streams as one finished text.
  "drivers/codex-app-server.ts": ["kind: \"command_output\", text: truncate(redactSignedUrls(String(out)), 2000),"],
  // The project's own setup and teardown hooks, which are no tool calls: not redacted, as documented.
  "session-manager.ts": Array.from({ length: 4 }, (_, index) => `kind: "command_output", text: \`[Worktree ${index < 2 ? "Setup" : "Teardown"} \u2014 `),
};

test("whatever records command output is listed here, with how signed links stay out of it (#1329)", async () => {
  const source = new URL("./", import.meta.url);
  const found: Record<string, string[]> = {};
  for (const file of await readdir(source, { recursive: true })) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const lines = (await readFile(new URL(file, source), "utf8")).split("\n").map((text) => text.trim());
    lines.forEach((line, index) => {
      if (/kind: "command_output"/u.test(line)) (found[file.replaceAll("\\", "/")] ??= []).push(line.endsWith(",") ? `${line} ${lines[index + 1]}` : line);
    });
  }
  assert.deepEqual(Object.keys(found).sort(), Object.keys(COMMAND_OUTPUT).sort());
  for (const [file, expected] of Object.entries(COMMAND_OUTPUT)) {
    assert.equal(found[file]!.length, expected.length, file);
    expected.forEach((start, index) => assert.ok(found[file]![index]!.startsWith(start), found[file]![index]));
  }
});

test("no driver or importer shortens a title or text of a tool call before it is redacted (#1329)", async () => {
  const shortens = /\b(?:truncate|clip|cap)\(|\.(?:slice|substring|substr)\(0,/u;
  const redacted = /\b(?:redactSignedUrls|redactPartialToolText|clipTool)\(|\bredactor\.push\(/u;
  const found: string[] = [];
  let redactedFirst = 0;
  for (const folder of ["drivers", "external"]) {
    const directory = new URL(`./${folder}/`, import.meta.url);
    for (const file of (await readdir(directory)).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
      for (const line of (await readFile(new URL(file, directory), "utf8")).split("\n").map((text) => text.trim())) {
        if (!shortens.test(line) || !/title|text|_CLIP|\$\{name\}|emitTool/iu.test(line)) continue;
        if (redacted.test(line)) redactedFirst++;
        else found.push(line);
      }
    }
  }
  assert.ok(redactedFirst >= 7, `${redactedFirst} lines that redact first`);
  assert.deepEqual(found.sort(), [...NOT_TOOL_TEXT].sort(),
    "Redact tool text before shortening it: truncate(redactSignedUrls(text), n). If this is not tool text, list the line above and say what it is.");
});
