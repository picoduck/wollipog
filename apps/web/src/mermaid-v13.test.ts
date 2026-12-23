import assert from "node:assert/strict";
import test from "node:test";
import mermaid from "mermaid";
import { FALLBACK_PALETTES, MERMAID_MAX_EDGES, mermaidConfig, mermaidFailureReason } from "./mermaid-config.js";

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
    mermaidFailureReason(error) === "This chart's dates are too costly to render.");
});
