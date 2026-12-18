import {
  FALLBACK_PALETTES,
  MERMAID_FRAME_MARKER,
  MERMAID_RENDER_TIMEOUT_MS,
  MERMAID_SOURCE_MAX_CHARS,
  paletteKey,
  safeFontFamily,
  safePaletteColor,
  type MermaidFrameApi,
  type MermaidFrameHost,
  type MermaidFrameResult,
  type MermaidPalette,
  type MermaidTheme,
  type RenderedMermaidDiagram,
} from "./mermaid-config.js";

/**
 * Mermaid diagrams in rendered Markdown (#5305), on the page's side. Mermaid itself never loads in
 * the page: `renderMermaidDiagram` hands each completed fence to an isolated renderer frame (see
 * `mermaid-frame.ts`), one at a time, and keeps the sanitized result in a bounded cache keyed by the
 * exact source and the palette it was drawn in. The page shows results only as images.
 */

export type MermaidRenderResult =
  | { status: "rendered"; diagram: RenderedMermaidDiagram }
  | { status: "failed"; reason: string };

/** Failure shown when the renderer itself could not run; it is not cached, so a later view retries. */
export const MERMAID_RENDERER_UNAVAILABLE = "The diagram renderer is unavailable.";

export function isMermaidLanguage(language: string): boolean {
  return language.toLowerCase() === "mermaid";
}

/** A failure decided from the source alone, before anything is loaded; null when it may render. */
export function mermaidPreflight(source: string): string | null {
  if (!source.trim()) return "This diagram is empty.";
  if (source.length > MERMAID_SOURCE_MAX_CHARS) {
    return `This diagram is too large to render (over ${MERMAID_SOURCE_MAX_CHARS.toLocaleString("en-US")} characters).`;
  }
  return null;
}

/** Results kept for reuse: a long session scrolls back over far fewer distinct diagrams. */
export const MERMAID_CACHE_ENTRIES = 48;
/** Total SVG characters kept, so a few very large diagrams cannot hold unbounded memory. */
export const MERMAID_CACHE_MAX_CHARS = 6_000_000;

interface CacheEntry {
  source: string;
  palette: string;
  result: MermaidRenderResult;
  size: number;
}

/** A least-recently-used map from (palette, source) to a render result, bounded twice. */
export class MermaidDiagramCache {
  private readonly entries = new Map<string, CacheEntry>();
  private chars = 0;

  constructor(private readonly limit = MERMAID_CACHE_ENTRIES, private readonly maxChars = MERMAID_CACHE_MAX_CHARS) {}

  private static key(palette: string, source: string): string {
    return `${palette}\u0000${source}`;
  }

  get(palette: string, source: string): MermaidRenderResult | undefined {
    const key = MermaidDiagramCache.key(palette, source);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.result;
  }

  set(palette: string, source: string, result: MermaidRenderResult): void {
    const key = MermaidDiagramCache.key(palette, source);
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.chars -= previous.size;
    }
    const size = source.length + (result.status === "rendered" ? result.diagram.svg.length : result.reason.length);
    // An entry larger than the whole budget is shown once and simply not kept.
    if (size > this.maxChars) return;
    this.entries.set(key, { source, palette, result, size });
    this.chars += size;
    while (this.entries.size > this.limit || this.chars > this.maxChars) {
      const [oldest, entry] = this.entries.entries().next().value!;
      this.entries.delete(oldest);
      this.chars -= entry.size;
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get totalChars(): number {
    return this.chars;
  }
}

const cache = new MermaidDiagramCache();

export function cachedMermaidDiagram(source: string, palette: MermaidPalette): MermaidRenderResult | undefined {
  const preflight = mermaidPreflight(source);
  if (preflight) return { status: "failed", reason: preflight };
  return cache.get(palette.key, source);
}

/* ------------------------------------------------------------------------------------------------
 * The palette: the app's current theme tokens as hex colors.
 * ---------------------------------------------------------------------------------------------- */

let probe: CanvasRenderingContext2D | null | undefined;

/** Any CSS color the browser understands (including `color-mix()`), as `#rrggbb`; null if unreadable. */
function hexColor(value: string): string | null {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  if (probe === undefined) {
    try {
      probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    } catch {
      probe = null;
    }
  }
  if (!probe || !value) return null;
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = "#000000";
  probe.fillStyle = value;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
  if (a !== 255) return null;
  return `#${[r, g, b].map((channel) => channel!.toString(16).padStart(2, "0")).join("")}`;
}

export function currentMermaidTheme(doc: Document = document): MermaidTheme {
  return doc.documentElement.dataset.theme === "light" ? "light" : "dark";
}

/** The palette the document renders now. Tokens that cannot be read keep Wollipog's defaults. */
export function readMermaidPalette(doc: Document = document): MermaidPalette {
  const theme = currentMermaidTheme(doc);
  const fallback = FALLBACK_PALETTES[theme];
  let style: CSSStyleDeclaration | null = null;
  try {
    style = doc.defaultView?.getComputedStyle(doc.documentElement) ?? null;
  } catch {
    style = null;
  }
  const token = (name: string, fallbackColor: string) =>
    safePaletteColor(hexColor(style?.getPropertyValue(name).trim() ?? "") ?? undefined, fallbackColor);
  const palette = {
    theme,
    background: token("--code-bg", fallback.background),
    surface: token("--bg-elev", fallback.surface),
    surfaceAlt: token("--bg-elev-2", fallback.surfaceAlt),
    text: token("--text", fallback.text),
    textDim: token("--text-dim", fallback.textDim),
    border: token("--border-strong", fallback.border),
    accent: token("--accent", fallback.accent),
    accent2: token("--accent-2", fallback.accent2),
    series: fallback.series.map((color, index) => token(`--usage-series-${index + 1}`, color)),
    fontFamily: safeFontFamily(style?.getPropertyValue("--font-ui").trim(), fallback.fontFamily),
  };
  return { ...palette, key: paletteKey(palette) };
}

/**
 * Theme and colour-scheme changes, for `useSyncExternalStore`. One observer serves every mounted
 * diagram, and the snapshot is the attributes the stylesheet keys its palettes on.
 */
const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | null = null;

export function subscribeMermaidTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  if (!themeObserver && typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
    themeObserver = new MutationObserver(() => { for (const notify of themeListeners) notify(); });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-scheme"] });
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0) {
      themeObserver?.disconnect();
      themeObserver = null;
    }
  };
}

export function mermaidThemeSnapshot(): string {
  if (typeof document === "undefined") return "dark|";
  const { theme, scheme } = document.documentElement.dataset;
  return `${theme === "light" ? "light" : "dark"}|${scheme ?? ""}`;
}

/** At most one entry per theme and colour scheme the person switches between. */
const palettes = new Map<string, MermaidPalette>();

export function mermaidPaletteFor(snapshot: string): MermaidPalette {
  const known = palettes.get(snapshot);
  if (known) return known;
  const palette = readMermaidPalette();
  // Kept only once the stylesheet is in force, so a read before it loads is not remembered.
  let styled = false;
  try {
    styled = getComputedStyle(document.documentElement).getPropertyValue("--text").trim() !== "";
  } catch {
    styled = false;
  }
  if (styled) palettes.set(snapshot, palette);
  return palette;
}

/* ------------------------------------------------------------------------------------------------
 * The renderer frame.
 * ---------------------------------------------------------------------------------------------- */

/**
 * The frame's own policy, added to whatever the page's policy already enforces. It may run only
 * same-origin scripts (the renderer's chunks), use inline styles, and show `data:` images; every
 * fetch, font, connection, frame, form and base change is refused.
 */
export const MERMAID_FRAME_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** How long the renderer may take to start before diagrams fall back to their source. */
const FRAME_START_TIMEOUT_MS = 20_000;
/** An idle renderer is discarded, releasing Mermaid's memory until another diagram needs it. */
export const MERMAID_IDLE_RELEASE_MS = 120_000;

interface RendererFrame {
  element: HTMLIFrameElement;
  api: Promise<MermaidFrameApi>;
}

let frame: RendererFrame | null = null;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
let frameUrl: Promise<string> | null = null;

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function moduleUrl(): Promise<string> {
  frameUrl ??= import("./mermaid-frame-url.js").then((module) => new URL(module.MERMAID_FRAME_SCRIPT_URL, document.baseURI).href).catch((error: unknown) => {
    frameUrl = null;
    throw error;
  });
  return frameUrl;
}

function releaseFrame(target: RendererFrame | null = frame): void {
  if (!target) return;
  target.element.remove();
  if (frame === target) frame = null;
}

function startFrame(): RendererFrame {
  const element = document.createElement("iframe") as MermaidFrameHost;
  element.dataset[MERMAID_FRAME_MARKER] = "";
  element.setAttribute("aria-hidden", "true");
  element.tabIndex = -1;
  element.title = "Diagram Renderer";
  // Laid out (Mermaid measures text) but never seen, never hit-tested and never in the tab order.
  element.style.cssText = "position:fixed;left:-10000px;top:0;width:1024px;height:768px;border:0;" +
    "visibility:hidden;pointer-events:none;contain:strict";
  const api = new Promise<MermaidFrameApi>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The diagram renderer did not start.")), FRAME_START_TIMEOUT_MS);
    element.__wollipogMermaidConnect = (connected) => {
      clearTimeout(timer);
      resolve(connected);
    };
    moduleUrl().then((url) => {
      document.body.append(element);
      const doc = element.contentDocument;
      if (!doc) throw new Error("The diagram renderer frame has no document.");
      // Written as markup so the policy is in force before the parser reaches the script.
      doc.open();
      doc.write(`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${escapeAttribute(MERMAID_FRAME_CSP)}">` +
        `<script type="module" src="${escapeAttribute(url)}"></script></head><body></body></html>`);
      doc.close();
      const script = doc.querySelector("script");
      script?.addEventListener("error", () => reject(new Error("The diagram renderer failed to load.")));
    }).catch((error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  const started: RendererFrame = { element, api };
  // A frame that never started is discarded so the next diagram tries again.
  api.catch(() => releaseFrame(started));
  return started;
}

let queue: Promise<unknown> = Promise.resolve();
let pending = 0;
let renderCount = 0;
const inFlight = new Map<string, Promise<MermaidRenderResult>>();

function timeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** Let the page handle input and paint between two diagrams. */
const yieldToPage = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function renderInFrame(source: string, palette: MermaidPalette): Promise<MermaidRenderResult> {
  clearTimeout(releaseTimer);
  frame ??= startFrame();
  const current = frame;
  let result: MermaidFrameResult;
  try {
    const api = await current.api;
    renderCount += 1;
    result = await timeout(api.render({ id: `wollipog-mermaid-${renderCount}`, source, palette }), MERMAID_RENDER_TIMEOUT_MS,
      "This diagram took too long to render.");
  } catch (error) {
    // A renderer that hung is replaced: whatever it was doing is abandoned with its document.
    if (error instanceof Error && error.message === "This diagram took too long to render.") {
      releaseFrame(current);
      return { status: "failed", reason: error.message };
    }
    releaseFrame(current);
    throw error;
  }
  // Only plain values cross back from the frame's realm.
  return result.ok
    ? { status: "rendered", diagram: { ...result.diagram } }
    : { status: "failed", reason: String(result.reason) };
}

/**
 * Render one completed Mermaid fence. Identical requests share one render; renders run one at a
 * time with a pause between them, so a reply with many diagrams never blocks the page for long.
 * A renderer that cannot start yields `MERMAID_RENDERER_UNAVAILABLE`, which is not cached.
 */
export function renderMermaidDiagram(source: string, palette: MermaidPalette): Promise<MermaidRenderResult> {
  const cached = cachedMermaidDiagram(source, palette);
  if (cached) return Promise.resolve(cached);
  const key = `${palette.key}\u0000${source}`;
  const existing = inFlight.get(key);
  if (existing) return existing;
  pending += 1;
  const run = queue.then(yieldToPage).then(async () => {
    try {
      const result = await renderInFrame(source, palette);
      cache.set(palette.key, source, result);
      return result;
    } catch {
      return { status: "failed", reason: MERMAID_RENDERER_UNAVAILABLE } as const;
    }
  }).finally(() => {
    inFlight.delete(key);
    pending -= 1;
    if (pending === 0) {
      clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => releaseFrame(), MERMAID_IDLE_RELEASE_MS);
    }
  });
  inFlight.set(key, run);
  queue = run;
  return run;
}

/** How many diagrams the renderer has drawn; tests use it to prove cache reuse. */
export function mermaidRenderCount(): number {
  return renderCount;
}

/* ------------------------------------------------------------------------------------------------
 * Exports.
 * ---------------------------------------------------------------------------------------------- */

export function mermaidSvgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** A file name from the diagram's title or type, never from arbitrary source text. */
export function mermaidFileName(diagram: Pick<RenderedMermaidDiagram, "title" | "type">, extension: "svg" | "png"): string {
  const base = (diagram.title || diagram.type.replace(/-v\d+$/, "") || "diagram")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "diagram";
  return `${base === "diagram" ? "mermaid-diagram" : `${base}-diagram`}.${extension}`;
}

export function mermaidSvgBlob(diagram: RenderedMermaidDiagram): Blob {
  return new Blob([`<?xml version="1.0" encoding="UTF-8"?>\n${diagram.svg}\n`], { type: "image/svg+xml" });
}

/** The largest PNG side and area drawn, so a huge diagram cannot exhaust canvas memory. */
export const MERMAID_PNG_MAX_SIDE = 8_192;
export const MERMAID_PNG_MAX_PIXELS = 24_000_000;

/** The scale a PNG is drawn at: crisp (2x) when it fits, smaller when the diagram is huge. */
export function mermaidPngScale(width: number, height: number, preferred = 2): number {
  return Math.min(preferred, MERMAID_PNG_MAX_SIDE / width, MERMAID_PNG_MAX_SIDE / height,
    Math.sqrt(MERMAID_PNG_MAX_PIXELS / (width * height)));
}

/** Rasterize the sanitized SVG through an image and a canvas; it never touches the live DOM. */
export async function mermaidPngBlob(diagram: RenderedMermaidDiagram): Promise<Blob> {
  const image = new Image();
  image.decoding = "async";
  image.src = mermaidSvgDataUrl(diagram.svg);
  await image.decode();
  const scale = mermaidPngScale(diagram.width, diagram.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(diagram.width * scale));
  canvas.height = Math.max(1, Math.round(diagram.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable.");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The PNG could not be created."))), "image/png");
  });
}
