import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FALLBACK_PALETTES,
  MERMAID_MAX_EDGES,
  MERMAID_SECURE_KEYS,
  MERMAID_SOURCE_MAX_CHARS,
  mermaidConfig,
  mermaidFailureReason,
  paletteKey,
  safeFontFamily,
  safePaletteColor,
  type MermaidPalette,
} from "./mermaid-config.js";
import {
  MERMAID_CACHE_ENTRIES,
  MERMAID_FRAME_CSP,
  MERMAID_MAX_STATEMENTS,
  MERMAID_PNG_MAX_PIXELS,
  MERMAID_PNG_MAX_SIDE,
  MermaidDiagramCache,
  isMermaidLanguage,
  mermaidFrameDocument,
  mermaidFrameNonce,
  mermaidGanttExcludedDays,
  MERMAID_GANTT_MAX_EXCLUDED_DAYS,
  mermaidFrameResult,
  mermaidFileName,
  mermaidPngScale,
  mermaidPreflight,
  mermaidStatementCount,
  mermaidSvgDataUrl,
  type MermaidRenderResult,
} from "./mermaid-diagrams.js";
import { cssLoadsResource, decodeCssEscapes, safeMermaidReference } from "./mermaid-svg.js";
import { unified } from "unified";
import remarkParse from "remark-parse";
import { fenceClosedAt } from "./components/markdown-blocks.js";
import { MERMAID_INLINE_MAX_HEIGHT, mermaidDiagramLabel, mermaidDiagramName, mermaidInlineSize } from "./components/MermaidDiagram.js";

const palette: MermaidPalette = { ...FALLBACK_PALETTES.dark, key: paletteKey(FALLBACK_PALETTES.dark) };

function rendered(svg: string): MermaidRenderResult {
  return { status: "rendered", diagram: { svg, width: 10, height: 10, type: "flowchart-v2", title: "", description: "" } };
}

test("only a mermaid fence is a diagram, whatever its case", () => {
  assert.equal(isMermaidLanguage("mermaid"), true);
  assert.equal(isMermaidLanguage("Mermaid"), true);
  assert.equal(isMermaidLanguage("mmd"), false);
  assert.equal(isMermaidLanguage(""), false);
});

test("empty and oversized sources fail before anything loads", () => {
  assert.equal(mermaidPreflight("  \n"), "This diagram is empty.");
  assert.equal(mermaidPreflight("flowchart TD\nA-->B"), null);
  assert.equal(mermaidPreflight("x".repeat(MERMAID_SOURCE_MAX_CHARS)), null);
  assert.equal(mermaidPreflight("x".repeat(MERMAID_SOURCE_MAX_CHARS + 1)),
    "This diagram is too large to render (over 20,000 characters).");
});

test("a diagram with more statements than a page can lay out without freezing fails before anything loads", () => {
  const lines = (header: string, count: number, line: (index: number) => string) =>
    [header, ...Array.from({ length: count }, (_, index) => line(index))].join("\n");
  assert.equal(mermaidStatementCount("flowchart TD\n\n  %% a comment\n  A-->B\n  B-->C"), 3);
  assert.equal(mermaidStatementCount("flowchart TD; A-->B; B-->C"), 3);
  assert.equal(mermaidStatementCount("flowchart TD\r\nA-->B\rB-->C"), 3);
  assert.equal(mermaidStatementCount("block-beta\ncolumns 3\na b c\nd e f"), 9, "a block diagram's blocks share lines");
  assert.equal(mermaidStatementCount("---\ntitle: Blocks\n---\nblock\na b"), 7, "front matter counts too");
  assert.equal(mermaidStatementCount("timeline\n2024 : Claim : Build\n     : Review"), 6, "a timeline counts its events");
  assert.equal(mermaidPreflight(lines("flowchart TD", MERMAID_MAX_STATEMENTS - 1, (index) => `N${index} --> N${index + 1}`)), null);
  const reason = `This diagram is too complex to render (over ${MERMAID_MAX_STATEMENTS} statements).`;
  assert.equal(mermaidPreflight(lines("flowchart TD", MERMAID_MAX_STATEMENTS, (index) => `N${index} --> N${index + 1}`)), reason);
  assert.equal(mermaidPreflight(`flowchart TD\n${Array.from({ length: MERMAID_MAX_STATEMENTS }, (_, index) => `N${index}`).join(";")}`), reason);
  assert.equal(mermaidPreflight(`block-beta\n${Array.from({ length: MERMAID_MAX_STATEMENTS }, (_, index) => `b${index}`).join(" ")}`), reason);
  assert.equal(mermaidPreflight(lines("mindmap\n  root", MERMAID_MAX_STATEMENTS, (index) => `    n${index}`)), reason);
  assert.equal(MERMAID_MAX_EDGES <= MERMAID_MAX_STATEMENTS, true);
});

test("a Gantt chart whose excluded dates Mermaid would walk day by day for too long fails before anything loads", () => {
  const gantt = (body: string) => `gantt\n  dateFormat YYYY-MM-DD\n  excludes weekends\n${body}`;
  // Without excludes there is no walk, however long the tasks.
  assert.equal(mermaidGanttExcludedDays("gantt\n  dateFormat YYYY-MM-DD\n  a :2000-01-01, 1000000d"), 0);
  assert.equal(mermaidGanttExcludedDays("flowchart TD\n  excludes --> 5d"), 0);
  assert.equal(mermaidGanttExcludedDays(gantt("  Build :a1, 2024-01-01, 3d\n  Test :after a1, 2w\n  Ship :2024-02-01, 2024-03-01")), 17);
  assert.equal(mermaidGanttExcludedDays(gantt("  a :2024-01-01, 12h\n  b :2024-01-01, 2M\n  c :2024-01-01, 1y")), 0.5 + 62 + 366);
  assert.equal(mermaidPreflight(gantt("  Build :a1, 2024-01-01, 3d\n  Test :after a1, 2w")), null);
  assert.equal(mermaidPreflight(gantt(`  a :2000-01-01, ${MERMAID_GANTT_MAX_EXCLUDED_DAYS}d`)), null);
  const reason = "This chart's excluded dates are too costly to render. They need YYYY-MM-DD dates, no until, and tasks of at most 36,600 days in all.";
  assert.equal(mermaidPreflight(gantt(`  a :2000-01-01, ${MERMAID_GANTT_MAX_EXCLUDED_DAYS + 1}d`)), reason);
  assert.equal(mermaidPreflight(gantt(Array.from({ length: 5 }, (_, index) => `  t${index} :2000-01-01, 10000d`).join("\n"))), reason);
  // An end date in another format, or `until`, is walked too, for a length the source cannot tell.
  assert.equal(mermaidPreflight("gantt\n  dateFormat YYYY\n  excludes weekends\n  a :0001, 9999"), reason);
  assert.equal(mermaidPreflight("gantt\n  dateFormat x\n  excludes weekends\n  a :0, 1000000000000"), reason);
  assert.equal(mermaidPreflight(gantt("  a :a, 2000-01-01, 1d\n  b :1990-01-01, until a")), reason);
  assert.equal(mermaidPreflight(gantt("  a :a, 2000-01-01, 1d\n  b :until a")), reason);
  assert.equal(mermaidPreflight(gantt("  a :a, 2000-01-01, 1d\n  b :1990-01-01,\u00a0until a")), reason);
  // Display text is not read as `until`.
  assert.equal(mermaidPreflight(`gantt\n  title Support until launch\n  dateFormat YYYY-MM-DD\n  excludes weekends\n  section Hold until launch\n  Wait until launch :a, 2026-12-01, 5d`), null);
  // Mermaid finds its keywords anywhere and in any case, so the source is searched as a whole. Its own
  // parser walks the dates of every chart below; it strips the directive before parsing the first.
  const costly = "  a :2000-01-01, 1000000d";
  for (const source of [
    `%%{init: {}}%%gantt\n  dateFormat YYYY-MM-DD\n  excludes weekends\n${costly}`,
    `gantt excludes weekends\n  dateFormat YYYY-MM-DD\n${costly}`,
    `gantt\n  topAxis excludes weekends\n${costly}`,
    `GANTT\n  EXCLUDES weekends\n${costly}`,
    `gantt\n\texcludes\tweekends\n${costly}`,
  ]) assert.equal(mermaidPreflight(source), reason, source);
  // A date format is read up to `#`, `;` or a line ending, and must be exactly YYYY-MM-DD.
  for (const format of ["DATEFORMAT YYYY", "dateFormat YYYY-MM-DD ", "dateFormat  YYYY-MM-DD", "dateFormat YYYY # note", "gantt dateFormat YYYY"]) {
    assert.equal(mermaidGanttExcludedDays(`gantt\n  ${format}\n  excludes weekends\n  a :2000-01-01, 1d`), Infinity, format);
  }
  assert.equal(mermaidGanttExcludedDays("gantt\n  excludes weekends\n  a :2000-01-01, 2d"), 2);
});

test("the cache is least-recently-used and bounded by entries", () => {
  const cache = new MermaidDiagramCache(3, 1_000_000);
  for (const source of ["a", "b", "c"]) cache.set("p", source, rendered(`<svg>${source}</svg>`));
  assert.ok(cache.get("p", "a"));
  cache.set("p", "d", rendered("<svg>d</svg>"));
  assert.equal(cache.size, 3);
  assert.equal(cache.get("p", "b"), undefined, "the least recently used entry is evicted");
  assert.ok(cache.get("p", "a"));
  assert.ok(cache.get("p", "d"));
  assert.equal(MERMAID_CACHE_ENTRIES > 0, true);
});

test("the cache keys by palette as well as source", () => {
  const cache = new MermaidDiagramCache();
  cache.set("dark", "a", rendered("<svg>dark</svg>"));
  assert.equal(cache.get("light", "a"), undefined);
  assert.ok(cache.get("dark", "a"));
});

test("the cache is bounded by characters, and never keeps one larger than its budget", () => {
  const cache = new MermaidDiagramCache(100, 100);
  cache.set("p", "a", rendered("x".repeat(40)));
  cache.set("p", "b", rendered("x".repeat(40)));
  assert.equal(cache.size, 2);
  cache.set("p", "c", rendered("x".repeat(40)));
  assert.equal(cache.size, 2);
  assert.ok(cache.totalChars <= 100);
  assert.equal(cache.get("p", "a"), undefined);
  cache.set("p", "huge", rendered("x".repeat(500)));
  assert.equal(cache.get("p", "huge"), undefined);
  assert.ok(cache.totalChars <= 100);
  // Replacing an entry does not count it twice.
  cache.set("p", "c", rendered("y".repeat(40)));
  assert.ok(cache.totalChars <= 100);
});

test("Mermaid's configuration is strict and locks every security and theme key against directives", () => {
  const config = mermaidConfig(palette) as Record<string, unknown>;
  assert.equal(config.securityLevel, "strict");
  assert.equal(config.htmlLabels, false);
  assert.equal(config.maxTextSize, MERMAID_SOURCE_MAX_CHARS);
  assert.deepEqual(config.secure, [...MERMAID_SECURE_KEYS]);
  for (const key of ["secure", "securityLevel", "htmlLabels", "maxTextSize", "maxEdges", "theme", "themeVariables", "themeCSS", "fontFamily"]) {
    assert.ok(MERMAID_SECURE_KEYS.includes(key as (typeof MERMAID_SECURE_KEYS)[number]), `${key} is locked`);
  }
  const variables = config.themeVariables as Record<string, unknown>;
  assert.equal(variables.background, palette.background);
  assert.equal(variables.darkMode, true);
  const light = mermaidConfig({ ...FALLBACK_PALETTES.light, key: "light" }) as { themeVariables: Record<string, unknown> };
  assert.equal(light.themeVariables.darkMode, false);
});

test("palette values that are not plain colors or font names are replaced", () => {
  assert.equal(safePaletteColor("#AbCdEf", "#000000"), "#abcdef");
  assert.equal(safePaletteColor("red;background:url(x)", "#000000"), "#000000");
  assert.equal(safePaletteColor(undefined, "#111111"), "#111111");
  assert.equal(safeFontFamily('"Inter", system-ui, sans-serif', "sans-serif"), '"Inter", system-ui, sans-serif');
  assert.equal(safeFontFamily("x; } @import url(evil)", "sans-serif"), "sans-serif");
  assert.notEqual(paletteKey(FALLBACK_PALETTES.dark), paletteKey(FALLBACK_PALETTES.light));
});

test("a failure reason is one short sentence, never Mermaid's whole parse dump", () => {
  assert.equal(mermaidFailureReason(new Error("No diagram type detected matching given configuration for text: zzz")),
    "Mermaid doesn't recognize this diagram type.");
  assert.equal(mermaidFailureReason(new Error("The source image cannot be decoded.")), "Diagrams can't load images from other sites.");
  assert.equal(mermaidFailureReason(new Error("Loading error.")), "Diagrams can't load images from other sites.");
  const parse = mermaidFailureReason(new Error("Parse error on line 2:\n...A-->\n---^\nExpecting 'NODE', got 'EOF'"));
  assert.equal(parse, "Parse error on line 2.");
  assert.ok(mermaidFailureReason(new Error("x".repeat(400))).length <= 141);
  assert.equal(mermaidFailureReason("\u0000\u0007"), "Mermaid could not read it.");
  assert.equal(mermaidFailureReason(undefined), "Mermaid could not read it.");
});

test("the renderer frame's document allows only its own script and blocks every fetch", () => {
  const nonce = mermaidFrameNonce();
  assert.match(nonce, /^[A-Za-z0-9_-]{24}$/);
  assert.notEqual(mermaidFrameNonce(), nonce);
  const html = mermaidFrameDocument("https://app.example/assets/mermaid-frame-Ab12.js?v=1", nonce);
  const policy = /content="([^"]*)"/.exec(html)![1]!.replace(/&#39;|&apos;/g, "'");
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, new RegExp(`script-src 'nonce-${nonce}';`));
  assert.match(policy, /img-src data:/);
  assert.match(policy, /connect-src 'none'/);
  const scripts = policy.split(";").map((directive) => directive.trim()).filter((directive) => directive.startsWith("script-src"));
  assert.deepEqual(scripts, [`script-src 'nonce-${nonce}'`]);
  assert.doesNotMatch(policy, /unsafe-eval|strict-dynamic|'self'|\*|https?:/);
  assert.match(html, new RegExp(`<script nonce="${nonce}" src="https://app\\.example/assets/mermaid-frame-Ab12\\.js\\?v=1"></script>`));
  assert.doesNotMatch(html, /type="module"/);
  // The packaged desktop app's custom scheme has an opaque origin; the nonce still admits its script.
  const desktop = mermaidFrameDocument("tauri://localhost/assets/mermaid-frame-Ab12.js", nonce);
  assert.match(desktop, new RegExp(`script-src 'nonce-${nonce}';`));
  assert.match(desktop, /<script nonce="[^"]+" src="tauri:\/\/localhost\/assets\/mermaid-frame-Ab12\.js"><\/script>/);
  // An address cannot break out of the attribute or add a source to the policy.
  const hostile = mermaidFrameDocument(`https://app.example/a";b c'.js`, nonce);
  assert.doesNotMatch(hostile, /a";b/);
  assert.match(hostile, /src="https:\/\/app\.example\/a&quot;;b c'\.js"/);
  assert.throws(() => mermaidFrameDocument("https://app.example/x.js", `x" onload="alert(1)`), /base64url/);
  assert.equal(MERMAID_FRAME_CSP.includes("%SCRIPT%"), true);
});

test("only well-formed plain data from the renderer frame is believed", () => {
  const diagram = { svg: "<svg width=\"4\" height=\"3\"></svg>", width: 4, height: 3, type: "flowchart-v2", title: "", description: "" };
  assert.deepEqual(mermaidFrameResult({ ok: true, diagram }), { status: "rendered", diagram });
  assert.deepEqual(mermaidFrameResult({ ok: false, reason: "Parse error on line 3." }), { status: "failed", reason: "Parse error on line 3." });
  const unexpected = { status: "failed", reason: "The diagram renderer returned something unexpected." };
  for (const value of [
    null, "x", {}, { ok: true }, { ok: true, diagram: { ...diagram, svg: "<script>alert(1)</script>" } },
    { ok: true, diagram: { ...diagram, width: Number.NaN } }, { ok: true, diagram: { ...diagram, height: 100_000 } },
    { ok: true, diagram: { ...diagram, title: 5 } }, { ok: true, diagram: { ...diagram, description: "x".repeat(2_000) } },
    { ok: false, reason: 5 },
  ]) assert.deepEqual(mermaidFrameResult(value), unexpected, JSON.stringify(value));
  assert.equal((mermaidFrameResult({ ok: false, reason: "x".repeat(500) }) as { reason: string }).reason.length, 200);
  // Extra fields from the frame are not carried into the page's copy.
  const extra = mermaidFrameResult({ ok: true, diagram: { ...diagram, onload: "x" } });
  assert.deepEqual(extra.status === "rendered" && Object.keys(extra.diagram).sort(), ["description", "height", "svg", "title", "type", "width"]);
});

test("exported file names come from the diagram's title or type, never its source", () => {
  assert.equal(mermaidFileName({ title: "Release Flow", type: "flowchart-v2" }, "svg"), "release-flow-diagram.svg");
  assert.equal(mermaidFileName({ title: "", type: "flowchart-v2" }, "png"), "flowchart-diagram.png");
  assert.equal(mermaidFileName({ title: "", type: "" }, "svg"), "mermaid-diagram.svg");
  assert.equal(mermaidFileName({ title: "../../etc/passwd", type: "" }, "svg"), "etc-passwd-diagram.svg");
  assert.equal(mermaidFileName({ title: "日本", type: "" }, "svg"), "mermaid-diagram.svg");
});

test("a PNG is drawn at 2x unless that exceeds the side or pixel limits", () => {
  assert.equal(mermaidPngScale(400, 300), 2);
  const wide = mermaidPngScale(10_000, 100);
  assert.ok(10_000 * wide <= MERMAID_PNG_MAX_SIDE);
  const big = mermaidPngScale(8_000, 8_000);
  assert.ok(8_000 * big * 8_000 * big <= MERMAID_PNG_MAX_PIXELS + 1);
});

test("an inline diagram keeps its proportions under the height cap", () => {
  assert.deepEqual(mermaidInlineSize({ width: 400, height: 300 }), { width: 400, height: 300 });
  const tall = mermaidInlineSize({ width: 300, height: 3_000 });
  assert.equal(tall.height, MERMAID_INLINE_MAX_HEIGHT);
  assert.equal(tall.width, 56);
});

test("a diagram's accessible name says what kind it is, then its title", () => {
  assert.equal(mermaidDiagramName("flowchart-v2"), "Flowchart");
  assert.equal(mermaidDiagramName("sequence"), "Sequence Diagram");
  assert.equal(mermaidDiagramName("er"), "Entity Relationship Diagram");
  assert.equal(mermaidDiagramName("unknown-thing"), "Diagram");
  assert.equal(mermaidDiagramLabel({ type: "gantt", title: "Q3 Plan" }), "Gantt Chart: Q3 Plan");
});

test("the SVG data URL encodes every character that could end the attribute", () => {
  const url = mermaidSvgDataUrl(`<svg><text>" #%</text></svg>`);
  assert.match(url, /^data:image\/svg\+xml;charset=utf-8,/);
  assert.doesNotMatch(url.slice(url.indexOf(",") + 1), /["#<>\s]/);
});

/** The first fenced code block's extent, as the parser reports it to the renderer. */
function firstCodeBlock(text: string): { start: number; end: number; value: string } | null {
  const tree = unified().use(remarkParse).parse(text);
  let found: { start: number; end: number; value: string } | null = null;
  type Node = { type: string; value?: string; position?: { start: { offset?: number }; end: { offset?: number } }; children?: unknown[] };
  const visit = (node: Node) => {
    if (found) return;
    if (node.type === "code" && node.position) found = { start: node.position.start.offset!, end: node.position.end.offset!, value: node.value ?? "" };
    for (const child of (node.children ?? []) as Node[]) visit(child);
  };
  visit(tree as unknown as Node);
  return found;
}

function closed(text: string): boolean {
  const block = firstCodeBlock(text);
  return block !== null && fenceClosedAt(text, block.start, block.end, block.value);
}

test("a streaming fence counts as closed only once its closing fence line has ended", () => {
  assert.equal(closed("```mermaid"), false);
  assert.equal(closed("```mermaid\n"), false);
  assert.equal(closed("```mermaid\nflowchart TD\n  A-->B"), false);
  assert.equal(closed("```mermaid\nflowchart TD\n  A-->B\n"), false);
  assert.equal(closed("```mermaid\nflowchart TD\n  A-->B\n``"), false);
  assert.equal(closed("```mermaid\nflowchart TD\n  A-->B\n```"), false, "the closing line may still become ```x");
  assert.equal(closed("```mermaid\nflowchart TD\n  A-->B\n```\n"), true);
  assert.equal(closed("```mermaid\nflowchart TD\n  A-->B\n```\nMore text"), true);
  assert.equal(closed("~~~mermaid\nflowchart TD\n  A-->B\n~~~~\n"), true);
  assert.equal(closed("````mermaid\nflowchart TD\n```\n"), false, "a shorter fence is body text");
  assert.equal(closed("```mermaid\n```\n"), true, "an empty fence that is really closed");
});

test("a fence inside a block quote or list item is confirmed like any other", () => {
  assert.equal(closed("> ```mermaid\n> flowchart TD\n>   A-->B\n> ```\n"), true);
  assert.equal(closed("> ```mermaid\n> flowchart TD\n>   A-->B\n"), false);
  assert.equal(closed("> ```mermaid\n> flowchart TD\n>   A-->B\n> ```"), false);
  assert.equal(closed("- Plan:\n\n  ```mermaid\n  flowchart TD\n    A-->B\n  ```\n"), true);
  assert.equal(closed("- ```mermaid\n  flowchart TD\n  ```\n"), true);
  assert.equal(closed("- Plan:\n\n  ```mermaid\n  flowchart TD\n    A-->B\n"), false);
  // Four spaces past the quote marker make a fence-like line code, not a close; the parser ends the
  // block there only because the text ends.
  assert.equal(closed("> ```mermaid\n> flowchart TD\n>     ```\n"), false);
  assert.equal(closed("> ```mermaid\n> flowchart TD\n>     ```\n> ```\n"), true);
  assert.equal(closed("- ```mermaid\n  flowchart TD\n      ```\n"), false);
  assert.equal(closed("> ```mermaid\n> flowchart TD\n\nAfter the quote.\n"), false, "a block quote that ended closes no fence");
  assert.equal(closed("- ```mermaid\n  flowchart TD\n- Next item\n"), false, "nor does a list item that ended");
  assert.equal(closed("> ```mermaid\n>\n\nAfter\n"), false, "one empty code line ended by its container");
});

test("a fence counts as closed with any CommonMark line ending", () => {
  assert.equal(closed("```mermaid\r\nflowchart TD\r\n  A-->B\r\n```\r\n"), true);
  assert.equal(closed("```mermaid\r\nflowchart TD\r\n  A-->B\r\n```\r"), true, "a carriage return alone ends a line");
  assert.equal(closed("```mermaid\r\nflowchart TD\r\n  A-->B\r\n```"), false);
  assert.equal(closed("```mermaid\r\nflowchart TD\r\n  A-->B\r\n"), false);
  assert.equal(closed("> ```mermaid\r\n> flowchart TD\r\n> ```\r\n"), true);
  assert.equal(closed("```mermaid\n\n```\n"), true, "one empty code line, closed");
  assert.equal(closed("```mermaid\n\n"), false);
  // The parser drops a leading byte-order mark before counting offsets.
  assert.equal(closed("\uFEFF```mermaid\nflowchart TD\n```\n"), true);
  assert.equal(closed("\uFEFF```mermaid\nflowchart TD\n```"), false);
  assert.equal(closed("\uFEFF```mermaid\nflowchart TD\n"), false);
  assert.equal(closed("\uFEFF> ```mermaid\n> flowchart TD\n>     ```\n"), false);
});

test("no prefix of a streaming reply is confirmed with a source the finished reply does not have", () => {
  const replies = [
    "Intro\n\n```mermaid\nflowchart TD\n  A-->B\n```\nAfter\n",
    "> ```mermaid\n> flowchart TD\n>     ```\n>   A-->B\n> ```\n",
    "- Plan:\n\n  ```mermaid\n  flowchart TD\n      ```\n    A-->B\n  ```\n- Next\n",
    "```mermaid\r\nflowchart TD\r\n  A-->B\r\n````\r\n```\r\nDone\r\n",
    "~~~~mermaid\nflowchart TD\n~~~\n  A-->B\n~~~~~\n",
    "> - ```mermaid\n>   flowchart TD\n>   A-->B\n>   ```\n",
    "\uFEFF```mermaid\r\nflowchart TD\r\n  A-->B\r\n```\r\nDone\r\n",
  ];
  for (const reply of replies) {
    const final = firstCodeBlock(reply)!;
    assert.ok(closed(reply), reply);
    for (let length = 1; length <= reply.length; length += 1) {
      const prefix = reply.slice(0, length);
      if (closed(prefix)) assert.equal(firstCodeBlock(prefix)!.value, final.value, JSON.stringify(prefix));
    }
  }
});

test("offsets outside the text never count as closed", () => {
  assert.equal(fenceClosedAt("```\n```\n", -1, -1, ""), false);
  assert.equal(fenceClosedAt("```\n```\n", 0, 100, ""), false);
  assert.equal(fenceClosedAt("```\r\nx\r\n```\r\n", 0, 10, "x"), false);
  assert.equal(fenceClosedAt("```\r\nx\r\n```\r\n", 0, 11, "x\r\ny"), false, "a value with more lines than the block");
});

test("CSS escapes decode the way a CSS parser reads them", () => {
  assert.equal(decodeCssEscapes("u\\72 l("), "url(");
  assert.equal(decodeCssEscapes("\\75\\72\\6c("), "url(");
  assert.equal(decodeCssEscapes("\\@import"), "@import");
  assert.equal(decodeCssEscapes("url(\\\"#x) \\27 "), "url(\"#x) '", "an escaped quote decodes as itself by default");
  assert.equal(decodeCssEscapes("url(\\\"#x) \\27 ", "�"), "url(�#x) �");
});

test("CSS that could load anything is recognized, fragment references are not", () => {
  for (const css of [
    "@import 'https://example.com/x.css';",
    "@font-face { font-family: x; src: url(https://example.com/f.woff) }",
    "fill: url(https://example.com/x)",
    "background: url( 'data:image/png;base64,AAAA' )",
    "background:u\\72 l(https://example.com/x)",
    "background-image: image-set('a.png' 1x)",
    "behavior: url(x.htc)",
    "fill: url(/*x*/https://example.com/x)",
    // A comment marker inside a string must not hide what follows it.
    `.a { content: "/*" } .b { fill: url(https://example.com/x) } .c { content: "*/" }`,
    "fill: image('https://example.com/x.png')",
    "background: cross-fade(url(#a), url(https://example.com/x))",
    "@namespace svg url(https://example.com/ns);",
    // Only CSS whitespace may precede the value, and inside quotes only what the URL parser strips:
    // with any other space first, the value is a relative address that merely holds a fragment.
    "fill: url(\u00a0#gradient)",
    "fill: url('\u00a0#gradient')",
    "fill: url(\u2003#gradient)",
    "fill: url(\ufeff#gradient)",
    "fill: url(\\a0 #gradient)",
    "fill: url(\"\ufffd#gradient\")",
    "fill: url(\"\u0000#gradient\")",
    "fill: url(/**/#gradient)",
    // An escaped quote is a character of an unquoted URL, never its delimiter: `"#gradient` is a
    // relative address.
    "fill: url(\\\"#gradient)",
    "fill: url(\\'#gradient)",
    "fill: url(\\22 #gradient)",
    "fill: url(\\000027#gradient)",
    "fill: url(\"\\\"#gradient\")",
  ]) assert.equal(cssLoadsResource(css), true, JSON.stringify(css));
  for (const css of ["fill: url(#gradient)", "marker-end: url( '#arrow' )", "fill: #fff; stroke: red", ".node rect { fill: #333 }",
    "fill: url(\t\n\f#gradient)", "fill: url(' \t#gradient')", "fill: url(\"\u0001#gradient\")", "fill: URL(#Gradient)",
    // An escaped `#` is still a fragment marker, and an escaped quote inside a string is only text.
    "fill: url(\\23 gradient)", "fill: url(\"#a\\\"b\")"]) {
    assert.equal(cssLoadsResource(css), false, css);
  }
});

test("only fragment references, and inline rasters on images, survive as hrefs", () => {
  assert.equal(safeMermaidReference("use", "#marker"), true);
  assert.equal(safeMermaidReference("use", "https://example.com/#x"), false);
  assert.equal(safeMermaidReference("image", "data:image/png;base64,AAAA"), true);
  assert.equal(safeMermaidReference("image", "data:image/svg+xml;base64,AAAA"), false);
  assert.equal(safeMermaidReference("use", "data:image/png;base64,AAAA"), false);
  assert.equal(safeMermaidReference("image", "javascript:alert(1)"), false);
  // The URL parser strips C0 controls and space from an address's ends, and nothing else.
  assert.equal(safeMermaidReference("use", " \t\n#marker\u0000 "), true);
  for (const space of ["\u00a0", "\u2003", "\u3000", "\ufeff", "\u2028"]) {
    assert.equal(safeMermaidReference("use", `${space}#marker`), false, JSON.stringify(space));
    assert.equal(safeMermaidReference("image", `${space}data:image/png;base64,AAAA`), false, JSON.stringify(space));
  }
});
