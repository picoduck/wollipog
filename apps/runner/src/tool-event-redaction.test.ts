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
