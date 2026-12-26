import mermaid from "mermaid";
import createDOMPurify from "dompurify";
import {
  DATE_STEPS_EXCEEDED,
  limitDateSteps,
  MERMAID_FRAME_CONNECT,
  MERMAID_FRAME_READY,
  MERMAID_MAX_DATE_STEPS,
  mermaidConfig,
  mermaidFailureReason,
  type MermaidFrameReply,
  type MermaidFrameRequest,
  type MermaidFrameResult,
} from "./mermaid-config.js";
import { safeMermaidReference, sanitizeMermaidSvg } from "./mermaid-svg.js";
import { transcriptMindmapLayout } from "./mermaid-layout.js";

/**
 * The Mermaid renderer (#5305), built as its own classic script (see `mermaid-frame-url.ts`) and
 * run only inside a hidden `sandbox="allow-scripts"` iframe. Without `allow-same-origin` the frame
 * has an opaque origin: it cannot reach the app's document, storage or cookies, and the app reaches
 * it only through one `MessageChannel`. The frame's own Content Security Policy allows nothing but
 * this script, inline styles and `data:` images, so every load a diagram asks for is refused.
 *
 * Mermaid measures text in a live document, which is why it needs a frame rather than a worker.
 */

// A private instance: its hooks never reach any other DOMPurify user.
const purify = createDOMPurify(window);
// Only this frame's realm: the page's own dates are never counted.
const dateSteps = limitDateSteps(Date.prototype, MERMAID_MAX_DATE_STEPS);
mermaid.registerLayoutLoaders([transcriptMindmapLayout]);

function isRequest(value: unknown): value is MermaidFrameRequest {
  if (!value || typeof value !== "object") return false;
  const request = value as Partial<MermaidFrameRequest>;
  return typeof request.id === "string" && typeof request.source === "string"
    && !!request.palette && typeof request.palette === "object";
}

async function render(request: MermaidFrameRequest): Promise<MermaidFrameResult> {
  try {
    // Mermaid's configuration is global; renders arrive one at a time from the page's queue.
    mermaid.initialize(mermaidConfig(request.palette) as Parameters<typeof mermaid.initialize>[0]);
    dateSteps.arm();
    const { svg } = await mermaid.render(request.id, request.source);
    if (dateSteps.exceeded) return { ok: false, reason: DATE_STEPS_EXCEEDED };
    // v13 emits image shapes without loading them. Refuse the diagram rather than silently
    // exporting an empty picture after the sanitizer removes its external reference.
    const drawing = new DOMParser().parseFromString(svg, "image/svg+xml");
    for (const image of drawing.querySelectorAll("image")) {
      for (const attribute of image.attributes) {
        if (attribute.localName === "href" && !safeMermaidReference("image", attribute.value)) {
          return { ok: false, reason: "Diagrams can't load images from other sites." };
        }
      }
    }
    return sanitizeMermaidSvg(svg, purify, new XMLSerializer(), request.palette.background);
  } catch (error) {
    return { ok: false, reason: dateSteps.exceeded ? DATE_STEPS_EXCEEDED : mermaidFailureReason(error) };
  } finally {
    dateSteps.disarm();
    // Whatever Mermaid left behind while measuring, including after a failure, goes with this render.
    document.body.replaceChildren();
  }
}

function serve(port: MessagePort): void {
  port.onmessage = (event: MessageEvent<unknown>) => {
    const request = event.data;
    if (!isRequest(request)) return;
    void render(request).then((result) => port.postMessage({ id: request.id, result } satisfies MermaidFrameReply));
  };
}

// The page answers this frame's announcement with the port it will talk through, once.
function onConnect(event: MessageEvent<unknown>): void {
  const data = event.data as { type?: unknown } | null;
  const port = event.ports[0];
  if (event.source !== window.parent || data?.type !== MERMAID_FRAME_CONNECT || !port) return;
  window.removeEventListener("message", onConnect);
  serve(port);
}

if (typeof window !== "undefined" && window.parent !== window) {
  window.addEventListener("message", onConnect);
  window.parent.postMessage({ type: MERMAID_FRAME_READY }, "*");
}
