import { layered } from "@mermaid-js/core/layout";
import type { LayoutLoader } from "mermaid";

/** v13's default two-sided mindmap tree is too wide for a transcript. Reuse its built-in
 * layered engine in one direction so branches fit beside their parent, keeping labels readable. */
export const transcriptMindmapLayout: LayoutLoader = {
  name: "wollipog-mindmap",
  loader: async () => (graph, context) => layered({
    ...graph,
    direction: "LR",
    spacing: { ...graph.spacing, rank: 10 },
  }, context),
};
