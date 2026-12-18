import { useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { SessionEvent, SessionEventPayload } from "@wollipog/protocol";
import { TimelineBuilder } from "../timeline.js";
import { EventTimeline } from "../components/EventTimeline.js";
import { FeedbackProvider } from "../components/FeedbackProvider.js";
import { applyThemeToDocument } from "../theme.js";
import { mermaidPendingRenders, mermaidRenderCount } from "../mermaid-diagrams.js";
import "../styles.css";

/**
 * Mermaid diagrams in a session transcript (#5305).
 *
 * The default transcript has a person's diagram, a reply with two diagrams, ordinary code, a
 * malformed diagram and a hostile one. `?gallery` replaces it with one diagram of each supported
 * type; `?plain` with a transcript that has no diagram at all; `?long` puts a person's diagram
 * between two long replies, far from both ends; `?titled` has one diagram with a long title.
 * `?theme=light` starts in the light theme, and `window.mermaidSetTheme` switches it.
 * `?closable` adds a Close Transcript button that unmounts the transcript, and `window.mermaidQueue`
 * reports the renderer's queue, to show that diagrams no longer shown are never drawn.
 */
const params = new URLSearchParams(location.search);
applyThemeToDocument(document, params.get("theme") === "light" ? "light" : "dark");
Object.defineProperty(window, "mermaidSetTheme", {
  value: (theme: "light" | "dark") => applyThemeToDocument(document, theme),
});

// `?sanitize` exposes the SVG sanitizer, with its own DOMPurify, to test it against a real DOM.
if (params.has("sanitize")) {
  void Promise.all([import("dompurify"), import("../mermaid-svg.js")]).then(([purify, svg]) => {
    Object.defineProperty(window, "mermaidSanitize", {
      value: (markup: string, background: string) =>
        svg.sanitizeMermaidSvg(markup, purify.default(window), new XMLSerializer(), background),
    });
  });
}

Object.defineProperty(window, "mermaidQueue", {
  value: () => ({ pending: mermaidPendingRenders(), rendered: mermaidRenderCount() }),
});

const fence = (body: string) => `\`\`\`mermaid\n${body}\n\`\`\``;

const PERSON_DIAGRAM = `flowchart LR
  Ask[Ask a Question] --> Plan[Plan] --> Answer[Answer]`;

const FLOW_DIAGRAM = `flowchart TD
    A[User Request] --> B[Orchestrator]
    B --> C[Implementation Session]
    B --> D[Implementation Session]
    C --> E[Cross-Model Review]
    D --> E
    E --> F{Approved?}
    F -->|Yes| G[Merge Queue]
    F -->|No| C`;

const SEQUENCE_DIAGRAM = `sequenceDiagram
    title Review Round
    participant Author
    participant Reviewer
    Author->>Reviewer: Request review of the pushed head
    Reviewer-->>Author: Findings
    Author->>Author: Fix verified defects
    Author->>Reviewer: Request the next round`;

const MALFORMED_DIAGRAM = `flowchart TD
    A[Start] -->
    B[[[ unbalanced`;

const HOSTILE_DIAGRAM = `%%{init: {"securityLevel": "loose", "htmlLabels": true, "themeCSS": ".node rect { fill: url(https://evidence.example/theme.png) } @import url(https://evidence.example/theme.css);", "fontFamily": "x; background: url(https://evidence.example/font.png)"}}%%
flowchart TD
    A["<img src='https://evidence.example/label.png' onerror='window.mermaidPwned = true'> Label"] --> B[Plain]
    click A "https://evidence.example/click" "Open"
    click B call alert()`;

const IMAGE_SHAPE_DIAGRAM = `flowchart TD
    A[Start] --> C@{ img: "https://evidence.example/shape.png", label: "Image Shape", pos: "t", w: 60, h: 60, constraint: "on" }`;

const TITLED_DIAGRAM = `flowchart LR
    accTitle: How a change moves from a claimed issue through implementation, cross-model review and the merge queue to delivery
    accDescr: Each stage hands its result to the next.
    Claim --> Build --> Review --> Queue --> Deliver`;

const TYPES: ReadonlyArray<[string, string]> = [
  ["Flowchart", FLOW_DIAGRAM],
  ["Sequence diagram", SEQUENCE_DIAGRAM],
  ["State diagram", `stateDiagram-v2
    [*] --> Queued
    Queued --> Running: claim
    Running --> Review: push
    Review --> Running: findings
    Review --> Merged: approve
    Merged --> [*]`],
  ["Class diagram", `classDiagram
    class Session {
      +String id
      +start()
    }
    class Worktree {
      +String path
      +discard()
    }
    Session "1" --> "1" Worktree : owns`],
  ["Entity relationship diagram", `erDiagram
    PROJECT ||--o{ SESSION : runs
    SESSION ||--|{ EVENT : records
    SESSION }o--|| WORKTREE : uses`],
  ["Gantt chart", `gantt
    title Release Plan
    dateFormat YYYY-MM-DD
    section Build
    Implement :a1, 2026-12-01, 5d
    Review :after a1, 3d
    section Ship
    Merge queue :2026-12-10, 2d`],
  ["Git graph", `gitGraph
    commit
    branch feature
    checkout feature
    commit
    commit
    checkout main
    merge feature
    commit`],
  ["Mind map", `mindmap
  root((Diagrams))
    Rendering
      Isolated frame
      Sanitized SVG
    Controls
      Source
      Expand
      Download`],
  ["Timeline", `timeline
    title Issue Lifecycle
    Claim : Read the issue
    Build : Implement : Test
    Review : Cross-model review
    Deliver : Merge queue`],
  ["Pie chart", `pie title Review Findings
    "Correctness" : 42
    "Security" : 18
    "Style" : 25
    "Tests" : 15`],
  ["Architecture diagram", `architecture-beta
    group app(cloud)[Wollipog]
    service web(server)[Web] in app
    service cp(database)[Control Plane] in app
    service runner(disk)[Runner] in app
    web:R --> L:cp
    cp:R --> L:runner`],
];

function transcript(): SessionEventPayload[] {
  if (params.has("plain")) {
    return [
      { kind: "user_message", text: "What changed?" },
      { kind: "agent_message", messageId: "plain", text: "Nothing that needs a diagram.\n\n```ts\nconst answer = 42;\n```", final: true },
    ];
  }
  if (params.has("gallery")) {
    return [
      { kind: "user_message", text: "Show me each kind of diagram you can draw." },
      {
        kind: "agent_message",
        messageId: "gallery",
        text: TYPES.map(([name, body]) => `**${name}**\n\n${fence(body)}`).join("\n\n"),
        final: true,
      },
    ];
  }
  if (params.has("titled")) {
    return [
      { kind: "user_message", text: "How does a change ship?" },
      { kind: "agent_message", messageId: "titled", text: `Like this:\n\n${fence(TITLED_DIAGRAM)}`, final: true },
    ];
  }
  if (params.has("long")) {
    const paragraphs = (part: string) => Array.from({ length: 60 }, (_, index) =>
      `${part} paragraph ${index + 1} explains one more detail of the review.`).join("\n\n");
    return [
      { kind: "user_message", text: "Walk me through the review." },
      { kind: "agent_message", messageId: "before", text: paragraphs("Earlier"), final: true },
      { kind: "user_message", text: `Does this match?\n\n${fence(FLOW_DIAGRAM)}` },
      { kind: "agent_message", messageId: "after", text: `${paragraphs("Later")}\n\nThat is everything.`, final: true },
    ];
  }
  return [
    { kind: "user_message", text: `Can you check my plan?\n\n${fence(PERSON_DIAGRAM)}` },
    {
      kind: "agent_message",
      messageId: "diagrams",
      text: [
        "Here is how a change moves through review.",
        fence(FLOW_DIAGRAM),
        "And one review round:",
        fence(SEQUENCE_DIAGRAM),
        "Ordinary code keeps its block:",
        "```ts\nconst reviewed = await review(head);\n```",
        "This one has a mistake:",
        fence(MALFORMED_DIAGRAM),
        "And this one tries to load things:",
        fence(HOSTILE_DIAGRAM),
        "And this one draws a picture from another site:",
        fence(IMAGE_SHAPE_DIAGRAM),
        "That is everything.",
      ].join("\n\n"),
      final: true,
    },
  ];
}

function Fixture() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(true);
  const items = useMemo(() => {
    const builder = new TimelineBuilder();
    transcript().forEach((payload, index) => {
      builder.push({ id: index + 1, sessionId: "mermaid-e2e", seq: index + 1, ts: (index + 1) * 1_000, payload } as SessionEvent);
    });
    builder.push({ id: 99, sessionId: "mermaid-e2e", seq: 99, ts: 99_000, payload: { kind: "agent_response_completed" } } as SessionEvent);
    return builder.snapshot();
  }, []);
  return (
    <FeedbackProvider>
      <main style={{ display: "flex", flexDirection: "column", height: "100dvh", background: "var(--bg)" }}>
        <header style={{ borderBottom: "1px solid var(--border)", padding: "14px 20px", background: "var(--surface)" }}>
          <h1 style={{ fontSize: 18, margin: 0 }}>Diagrams in a Transcript</h1>
          {params.has("closable") && <button type="button" onClick={() => setOpen(false)}>Close Transcript</button>}
        </header>
        <div className="detail-scroll" ref={scrollRef} data-testid="reader" style={{ flex: 1, padding: "20px" }}>
          {open && <EventTimeline items={items} scrollRef={scrollRef} historyKey="mermaid-e2e" sessionActive={false} />}
        </div>
      </main>
    </FeedbackProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
