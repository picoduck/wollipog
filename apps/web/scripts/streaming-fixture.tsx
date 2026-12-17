import { useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { EventTimeline } from "../src/components/EventTimeline.js";
import { TimelineBuilder, type TimelineItem } from "../src/timeline.js";
import "../src/styles.css";

const builder = new TimelineBuilder();
let seq = 0;
function push(payload: Parameters<typeof builder.push>[0]["payload"]) {
  builder.push({ id: ++seq, seq, ts: seq, sessionId: "fixture", payload });
}
for (let i = 0; i < Number(location.search.slice(1)); i++) {
  push({ kind: "user_message", text: "Prompt " + i });
  push({ kind: "agent_message", text: "Answer " + i, final: true });
}
push({ kind: "user_message", text: "Explain the implementation" });
push({ kind: "agent_message", text: "Introduction.\n\n" });
const root = createRoot(document.body.appendChild(document.createElement("main")));
function Reader({ items }: { items: TimelineItem[] }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return <div className="detail-scroll measured-virtual-scroll" style={{ height: 600, overflow: "auto" }} ref={scrollRef}>
    <EventTimeline preserveAnchor={false} sessionActive items={items} scrollRef={scrollRef} historyKey="fixture" />
  </div>;
}
const render = () => flushSync(() => root.render(<Reader items={builder.snapshot()} />));
render();
const reader = document.querySelector(".detail-scroll")!;
reader.scrollTop = reader.scrollHeight;

const chunks = Array.from({ length: 5 }, (_, i) => [
  "Here is the example " + i, " with a **bold", " word** and ", "some details.\n\n",
  "```ts\n", ...Array.from({ length: 24 }, (_, j) => "const value" + j + " = compute(" + j + ");\n"),
  "```\n\n",
]).flat();
declare global {
  interface Window {
    counts: { Markdown: number; CodeBlockPre: number; summarizeTimelineTurns: number };
    burst(): { blocks: number; maxMarkdown: number; maxCode: number };
  }
}

window.burst = () => {
  let maxMarkdown = 0;
  let maxCode = 0;
  for (const text of chunks) {
    push({ kind: "agent_message", text });
    const { Markdown, CodeBlockPre } = window.counts;
    render();
    maxMarkdown = Math.max(maxMarkdown, window.counts.Markdown - Markdown);
    maxCode = Math.max(maxCode, window.counts.CodeBlockPre - CodeBlockPre);
  }
  return { blocks: document.querySelectorAll(".md-code-block").length, maxMarkdown, maxCode };
};
