import assert from "node:assert/strict";
import test from "node:test";
import mermaid from "mermaid";
import { FALLBACK_PALETTES, MERMAID_MAX_EDGES, mermaidConfig, mermaidFailureReason } from "./mermaid-config.js";
import { transcriptMindmapLayout } from "./mermaid-layout.js";

mermaid.registerLayoutLoaders([transcriptMindmapLayout]);

test("v13 emits standalone colors in each app palette and cannot override them in diagram config", async () => {
  for (const palette of Object.values(FALLBACK_PALETTES)) {
    mermaid.initialize(mermaidConfig({ ...palette, key: palette.theme }));
    const { svg } = await mermaid.render("palette", `---
config:
  themeVariables:
    primaryColor: '#ff00ff'
    nodeTextColor: '#ff00ff'
  output:
    cssVariables: true
---
flowchart LR
  A[Start] --> B[Done]`);
    assert.ok(svg.includes(palette.surface));
    assert.ok(svg.includes(palette.text));
    assert.ok(!svg.includes("#ff00ff"));
    assert.ok(!svg.includes("var("));
  }
});

test("v13 enforces the app edge and scheduling limits despite frontmatter overrides", async () => {
  mermaid.initialize(mermaidConfig({ ...FALLBACK_PALETTES.dark, key: "dark" }));
  const edges = Array.from({ length: MERMAID_MAX_EDGES + 1 }, (_, index) => ` A --> N${index}`).join("\n");
  await assert.rejects(mermaid.render("edges", `---
config:
  limits:
    maxEdges: 10000
---
flowchart TD
${edges}`), (error: unknown) => (error as { code: string }).code === "LIMIT");
  const source = "gantt\n dateFormat YYYY-MM-DD\n excludes 2000-01-03\n Forever :2000-01-01, 1000000d";
  await assert.rejects(mermaid.render("dates", source), (error: unknown) =>
    mermaidFailureReason(error) === "This diagram is too costly to render.");
});

test("ordinary large non-Gantt diagrams fit the scheduling budget", async () => {
  mermaid.initialize(mermaidConfig({ ...FALLBACK_PALETTES.dark, key: "dark" }));
  for (const source of [
    "flowchart TD\n" + Array.from({ length: 200 }, (_, i) => ` A --> N${i}`).join("\n"),
    "classDiagram\n class Session {\n" + Array.from({ length: 100 }, (_, i) => ` +String field${i}`).join("\n") + "\n }",
    "sequenceDiagram\n" + Array.from({ length: 200 }, (_, i) => ` A->>B: Message ${i}`).join("\n"),
  ]) {
    const result = await mermaid.render("large", source);
    assert.ok(result.svg.startsWith("<svg"));
  }
  // ZenUML also charges this budget. Its real failure must not blame Gantt dates.
  mermaid.initialize({ ...mermaidConfig({ ...FALLBACK_PALETTES.dark, key: "dark" }), limits: { maxLayoutWork: 0 } });
  await assert.rejects(mermaid.render("zenuml", "zenuml\nA->B: call"), (error: unknown) =>
    mermaidFailureReason(error) === "This diagram is too costly to render.");
});
