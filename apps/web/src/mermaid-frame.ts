import {
  MERMAID_FRAME_MARKER,
  mermaidConfig,
  mermaidFailureReason,
  type MermaidFrameHost,
  type MermaidFrameRequest,
  type MermaidFrameResult,
} from "./mermaid-config.js";
import { sanitizeMermaidSvg } from "./mermaid-svg.js";

/**
 * The Mermaid renderer's entry module (#5305), built as a separate bundle (see
 * `mermaid-frame-url.ts`) and loaded only as a script inside a hidden same-origin iframe whose own
 * Content Security Policy allows nothing but same-origin scripts, inline styles and `data:` images.
 * There, and only there, it loads Mermaid and DOMPurify.
 *
 * Mermaid measures text in a live document and some diagram shapes fetch images through the global
 * `Image`; in the frame those globals are the frame's own, so every load a diagram asks for is
 * refused by the frame's policy instead of reaching the network. Nothing the diagram contains runs
 * as script: Mermaid's strict mode, the frame's `script-src 'self'` and the sanitizer each stop it.
 */

type MermaidModule = typeof import("mermaid")["default"];
type PurifyFactory = typeof import("dompurify")["default"];

let libraries: Promise<{ mermaid: MermaidModule; purify: ReturnType<PurifyFactory> }> | null = null;

function load() {
  libraries ??= Promise.all([import("mermaid"), import("dompurify")]).then(([mermaid, dompurify]) => ({
    mermaid: mermaid.default,
    // A private instance: its hooks never reach any other DOMPurify user.
    purify: dompurify.default(window),
  }));
  return libraries;
}

async function render(request: MermaidFrameRequest): Promise<MermaidFrameResult> {
  const { mermaid, purify } = await load();
  // Mermaid's configuration is global; renders arrive one at a time from the page's queue.
  mermaid.initialize(mermaidConfig(request.palette) as Parameters<MermaidModule["initialize"]>[0]);
  try {
    const { svg } = await mermaid.render(request.id, request.source);
    return sanitizeMermaidSvg(svg, purify, new XMLSerializer(), request.palette.background);
  } catch (error) {
    return { ok: false, reason: mermaidFailureReason(error) };
  } finally {
    // Whatever Mermaid left behind while measuring, including after a failure, goes with this render.
    document.body.replaceChildren();
  }
}

function connect(): void {
  const host = window.frameElement as MermaidFrameHost | null;
  if (!host || host.dataset[MERMAID_FRAME_MARKER] === undefined) return;
  host.__wollipogMermaidConnect?.({ render });
}

if (typeof window !== "undefined" && window.parent !== window) connect();
