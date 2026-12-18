import {
  FALLBACK_PALETTES,
  MERMAID_FRAME_CONNECT,
  MERMAID_FRAME_MARKER,
  MERMAID_FRAME_READY,
  MERMAID_MAX_DIMENSION,
  MERMAID_RENDER_TIMEOUT_MS,
  MERMAID_SOURCE_MAX_CHARS,
  MERMAID_SVG_MAX_CHARS,
  paletteKey,
  safeFontFamily,
  safePaletteColor,
  type MermaidFrameRequest,
  type MermaidPalette,
  type MermaidTheme,
  type RenderedMermaidDiagram,
} from "./mermaid-config.js";

/**
 * Mermaid diagrams in rendered Markdown (#5305), on the page's side. Mermaid itself never loads in
 * the page: `requestMermaidDiagram` hands each completed fence to an isolated renderer frame (see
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

/**
 * How many statements a diagram may hold. Mermaid lays a diagram out in one synchronous step, and
 * the time that takes grows faster than the diagram: in WebKit a tangled 300-edge flowchart took
 * 5 seconds and a 500-edge one 25, against about a second at 200. Safari and the desktop webviews
 * run the renderer frame on the page's own thread, so that time is a frozen page; no deadline can
 * interrupt it, and only bounding the work keeps it short.
 */
export const MERMAID_MAX_STATEMENTS = 200;

/**
 * The statements in a diagram's source, counted generously: every line that is not blank or a
 * comment, every `;` that may separate two statements on one line, every word of a block diagram,
 * which lists its blocks side by side, and every event of a timeline, which lists a period's events
 * on one line.
 */
export function mermaidStatementCount(source: string): number {
  const lines = source.split(/\r\n|\r|\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("%%"));
  // Any line that could declare one of those diagrams counts so; counting too many only refuses.
  const blocks = lines.some((line) => /^block(?:-beta)?\b/i.test(line));
  const timeline = lines.some((line) => /^timeline\b/i.test(line));
  let count = 0;
  for (const line of lines) {
    count += blocks ? line.split(/\s+/).length : 1;
    count += line.split(";").length - 1;
    if (timeline) count += line.split(":").length - 1;
  }
  return count;
}

/**
 * Days a Gantt chart with `excludes` may give its tasks. To move a task's end past excluded dates,
 * Mermaid steps through every day of the task, whatever the statement count: five tasks of a
 * million days froze WebKit for 20 seconds, while 100,000 days took about a second. It skips only
 * tasks whose end is a literal `YYYY-MM-DD` date. (Its axis is bounded by Mermaid itself, at 10,000
 * ticks, and so is drawing the excluded days, at five years.)
 */
export const MERMAID_GANTT_MAX_EXCLUDED_DAYS = 36_600;

const DURATION_DAYS: Record<string, number> = { ms: 1 / 86_400_000, s: 1 / 86_400, m: 1 / 1_440, h: 1 / 24, d: 1, w: 7, M: 31, y: 366 };

/**
 * The days Mermaid would step through in a Gantt chart that excludes dates; 0 for any other
 * diagram. Only task durations are walked when dates are `YYYY-MM-DD`, so those are summed, counted
 * generously (every number with a duration unit anywhere). With any other date format, or an end
 * given as `until` another task, an end date is walked too, and its length cannot be told from the
 * source: that is Infinity.
 *
 * Mermaid's lexer finds its keywords anywhere, in any case: after a directive (`%%{…}%%gantt`) or
 * another statement on the same line (`gantt excludes weekends`), not only at the start of a line.
 * So the source is searched as a whole, as generously as that. A date format is read the way
 * Mermaid reads it, up to `#`, `;` or a line ending, and must be exactly `YYYY-MM-DD`. Without one,
 * Mermaid's format is empty, which parses no end date at all, so every end is a duration.
 * `until` counts only where Mermaid reads it: starting a task's data field, after its `:` or a `,`.
 */
export function mermaidGanttExcludedDays(source: string): number {
  if (!/gantt/i.test(source) || !/excludes\s/i.test(source)) return 0;
  const formats = [...source.matchAll(/dateFormat\s[^#\n;]*/gi)].map((match) => match[0].slice("dateFormat ".length));
  if (formats.some((format) => format !== "YYYY-MM-DD") || /[:,][^\S\n]*until\s/i.test(source)) return Infinity;
  let days = 0;
  for (const match of source.matchAll(/(\d+(?:\.\d+)?)\s*(ms|[smhdwMy])(?![A-Za-z])/g)) {
    days += Number(match[1]) * DURATION_DAYS[match[2]!]!;
  }
  return days;
}

/** A failure decided from the source alone, before anything is loaded; null when it may render. */
export function mermaidPreflight(source: string): string | null {
  if (!source.trim()) return "This diagram is empty.";
  if (source.length > MERMAID_SOURCE_MAX_CHARS) {
    return `This diagram is too large to render (over ${MERMAID_SOURCE_MAX_CHARS.toLocaleString("en-US")} characters).`;
  }
  if (mermaidStatementCount(source) > MERMAID_MAX_STATEMENTS) {
    return `This diagram is too complex to render (over ${MERMAID_MAX_STATEMENTS} statements).`;
  }
  if (mermaidGanttExcludedDays(source) > MERMAID_GANTT_MAX_EXCLUDED_DAYS) {
    return "This chart's excluded dates are too costly to render. They need YYYY-MM-DD dates, no until, " +
      `and tasks of at most ${MERMAID_GANTT_MAX_EXCLUDED_DAYS.toLocaleString("en-US")} days in all.`;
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
  return cache.get(palette.key, source) ?? (tooSlow.has(source) ? { status: "failed", reason: RENDER_TIMED_OUT } : undefined);
}

/**
 * Sources that ran past the deadline, whatever palette they were drawn in. Where the renderer
 * shares the page's thread that time was a frozen page, so a theme change never pays for it again.
 */
const tooSlow = new Set<string>();
const TOO_SLOW_ENTRIES = 32;

function rememberTooSlow(source: string): void {
  tooSlow.delete(source);
  tooSlow.add(source);
  if (tooSlow.size > TOO_SLOW_ENTRIES) tooSlow.delete(tooSlow.values().next().value!);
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
 * The frame's own policy, added to whatever policy the page's own document passes down. It may run
 * only the renderer's one script, use inline styles, and show `data:` images; every fetch, font,
 * connection, frame, form and base change is refused. `script-src` is filled in with a nonce made
 * for that frame when it is written, so only the one script element the app wrote can run there.
 */
export const MERMAID_FRAME_CSP = [
  "default-src 'none'",
  "script-src %SCRIPT%",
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
const RENDER_TIMED_OUT = "This diagram took too long to render.";

interface RendererFrame {
  element: HTMLIFrameElement;
  port: Promise<MessagePort>;
  released: boolean;
}

let frame: RendererFrame | null = null;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
let frameUrl: Promise<string> | null = null;

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function scriptUrl(): Promise<string> {
  frameUrl ??= import("./mermaid-frame-url.js").then((module) => new URL(module.MERMAID_FRAME_SCRIPT_URL, document.baseURI).href).catch((error: unknown) => {
    frameUrl = null;
    throw error;
  });
  return frameUrl;
}

/** A fresh, unguessable nonce for one renderer frame. */
export function mermaidFrameNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * The frame's document. Its policy allows exactly the script element carrying this frame's nonce.
 * It cannot name the script by address instead: the packaged desktop app serves the page from a
 * custom scheme (`tauri://localhost` on macOS and Linux) whose origin is opaque, so a source
 * expression built from it would match nothing and the renderer would never start.
 */
export function mermaidFrameDocument(url: string, nonce: string): string {
  if (!/^[A-Za-z0-9_-]{16,}$/.test(nonce)) throw new Error("A renderer frame nonce must be base64url.");
  const policy = MERMAID_FRAME_CSP.replace("%SCRIPT%", `'nonce-${nonce}'`);
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${escapeAttribute(policy)}">` +
    `<script nonce="${nonce}" src="${escapeAttribute(url)}"></script></head><body></body></html>`;
}

function releaseFrame(target: RendererFrame | null = frame): void {
  if (!target) return;
  target.released = true;
  target.element.remove();
  if (frame === target) frame = null;
}

function startFrame(): RendererFrame {
  const element = document.createElement("iframe");
  // Scripts only: an opaque origin, so the renderer can reach nothing of the app's.
  element.setAttribute("sandbox", "allow-scripts");
  element.dataset[MERMAID_FRAME_MARKER] = "";
  element.setAttribute("aria-hidden", "true");
  element.tabIndex = -1;
  element.title = "Diagram Renderer";
  // Laid out (Mermaid measures text) but never seen, never hit-tested and never in the tab order.
  element.style.cssText = "position:fixed;left:-10000px;top:0;width:1024px;height:768px;border:0;" +
    "visibility:hidden;pointer-events:none;contain:strict";
  const started: RendererFrame = { element, released: false, port: Promise.resolve(null as unknown as MessagePort) };
  started.port = new Promise<MessagePort>((resolve, reject) => {
    let onReady: ((event: MessageEvent) => void) | null = null;
    const stop = () => {
      if (onReady) window.removeEventListener("message", onReady);
      onReady = null;
    };
    const timer = setTimeout(() => {
      stop();
      reject(new Error("The diagram renderer did not start."));
    }, FRAME_START_TIMEOUT_MS);
    scriptUrl().then((url) => {
      // Released (timed out) while the script's address was still loading: never attach it.
      if (started.released) return;
      onReady = (event: MessageEvent) => {
        const data = event.data as { type?: unknown } | null;
        if (event.source !== element.contentWindow || !event.source || data?.type !== MERMAID_FRAME_READY) return;
        stop();
        clearTimeout(timer);
        const channel = new MessageChannel();
        // An opaque origin cannot be named as the target; the source window itself is the check.
        (event.source as Window).postMessage({ type: MERMAID_FRAME_CONNECT }, "*", [channel.port2]);
        resolve(channel.port1);
      };
      window.addEventListener("message", onReady);
      element.srcdoc = mermaidFrameDocument(url, mermaidFrameNonce());
      document.body.append(element);
    }).catch((error: unknown) => {
      stop();
      clearTimeout(timer);
      reject(error);
    });
  });
  // A frame that never started is discarded so the next diagram tries again.
  started.port.catch(() => releaseFrame(started));
  return started;
}

const MAX_TEXT = 1_000;

/** Only well-formed plain data from the frame is believed; anything else is a failure. */
export function mermaidFrameResult(value: unknown): MermaidRenderResult {
  const result = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (result.ok === false && typeof result.reason === "string") {
    return { status: "failed", reason: result.reason.slice(0, 200) };
  }
  const diagram = (result.ok === true && result.diagram && typeof result.diagram === "object" ? result.diagram : null) as Record<string, unknown> | null;
  const dimension = (field: unknown) => typeof field === "number" && Number.isFinite(field) && field > 0 && field <= MERMAID_MAX_DIMENSION;
  const text = (field: unknown) => typeof field === "string" && field.length <= MAX_TEXT;
  if (diagram && typeof diagram.svg === "string" && diagram.svg.length <= MERMAID_SVG_MAX_CHARS && /^<svg[\s>]/.test(diagram.svg)
    && dimension(diagram.width) && dimension(diagram.height) && text(diagram.type) && text(diagram.title) && text(diagram.description)) {
    return {
      status: "rendered",
      diagram: {
        svg: diagram.svg as string,
        width: diagram.width as number,
        height: diagram.height as number,
        type: diagram.type as string,
        title: diagram.title as string,
        description: diagram.description as string,
      },
    };
  }
  return { status: "failed", reason: "The diagram renderer returned something unexpected." };
}

let renderCount = 0;

async function renderInFrame(source: string, palette: MermaidPalette): Promise<MermaidRenderResult> {
  clearTimeout(releaseTimer);
  frame ??= startFrame();
  const current = frame;
  const port = await current.port;
  renderCount += 1;
  const id = `wollipog-mermaid-${renderCount}`;
  const started = performance.now();
  const reply = await new Promise<{ result: unknown } | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), MERMAID_RENDER_TIMEOUT_MS);
    port.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data as { id?: unknown; result?: unknown } | null;
      if (data?.id !== id) return;
      clearTimeout(timer);
      resolve({ result: data.result });
    };
    port.postMessage({ id, source, palette } satisfies MermaidFrameRequest);
  });
  port.onmessage = null;
  // A renderer that hung, or answered only after its deadline (its work held the thread past the
  // timer), is replaced: whatever it was doing is abandoned with its document.
  if (!reply || performance.now() - started > MERMAID_RENDER_TIMEOUT_MS) {
    releaseFrame(current);
    return { status: "failed", reason: RENDER_TIMED_OUT };
  }
  return mermaidFrameResult(reply.result);
}

/* ------------------------------------------------------------------------------------------------
 * The render queue.
 * ---------------------------------------------------------------------------------------------- */

interface Job {
  key: string;
  source: string;
  palette: MermaidPalette;
  /** Mounted diagrams still waiting for this result. At zero, a job not yet started is dropped. */
  consumers: number;
  started: boolean;
  promise: Promise<MermaidRenderResult | null>;
  resolve: (result: MermaidRenderResult | null) => void;
}

const jobs = new Map<string, Job>();
const waiting: Job[] = [];
let pumping = false;

/** Let the page handle input and paint between two diagrams. */
const yieldToPage = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function finish(job: Job, result: MermaidRenderResult | null): void {
  jobs.delete(job.key);
  job.resolve(result);
}

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  clearTimeout(releaseTimer);
  try {
    for (;;) {
      await yieldToPage();
      // Released jobs have already left the queue; whatever is first now is wanted.
      const job = waiting.shift();
      if (!job) break;
      job.started = true;
      // Queued (another palette, say) before the same source ran past the deadline: never redrawn.
      if (tooSlow.has(job.source)) {
        finish(job, { status: "failed", reason: RENDER_TIMED_OUT });
        continue;
      }
      let result: MermaidRenderResult;
      try {
        result = await renderInFrame(job.source, job.palette);
        cache.set(job.palette.key, job.source, result);
        if (result.status === "failed" && result.reason === RENDER_TIMED_OUT) rememberTooSlow(job.source);
      } catch {
        result = { status: "failed", reason: MERMAID_RENDERER_UNAVAILABLE };
      }
      finish(job, result);
    }
  } finally {
    pumping = false;
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => releaseFrame(), MERMAID_IDLE_RELEASE_MS);
  }
}

export interface MermaidRenderRequest {
  /** The result, or null if every requester released it before it started. */
  promise: Promise<MermaidRenderResult | null>;
  /** This requester no longer needs the result; call once, when it unmounts or changes. */
  release: () => void;
}

/**
 * Request one completed Mermaid fence. Identical requests share one render; renders run one at a
 * time with a pause between them, so a reply with many diagrams never blocks the page for long. A
 * request whose every requester has released it before it starts is dropped, so diagrams a reader
 * has left, or drawn in a palette no longer shown, never delay the ones on screen. A renderer that
 * cannot start yields `MERMAID_RENDERER_UNAVAILABLE`, which is not cached.
 */
export function requestMermaidDiagram(source: string, palette: MermaidPalette): MermaidRenderRequest {
  const cached = cachedMermaidDiagram(source, palette);
  if (cached) return { promise: Promise.resolve(cached), release: () => undefined };
  const key = `${palette.key}\u0000${source}`;
  let job = jobs.get(key);
  if (!job) {
    let resolve!: (result: MermaidRenderResult | null) => void;
    const promise = new Promise<MermaidRenderResult | null>((settle) => { resolve = settle; });
    job = { key, source, palette, consumers: 0, started: false, promise, resolve };
    jobs.set(key, job);
    waiting.push(job);
    void pump();
  }
  const held = job;
  held.consumers += 1;
  let released = false;
  return {
    promise: held.promise,
    release: () => {
      if (released) return;
      released = true;
      held.consumers -= 1;
      // Nobody wants a job that has not started: it leaves the queue now, so it neither holds its
      // source nor delays the diagrams still on screen.
      if (held.consumers === 0 && !held.started) {
        const index = waiting.indexOf(held);
        if (index !== -1) waiting.splice(index, 1);
        finish(held, null);
      }
    },
  };
}

/** Requests waiting for the renderer or being drawn; tests use it to prove released work is dropped. */
export function mermaidPendingRenders(): number {
  return jobs.size;
}

/** How many diagrams the renderer has been asked to draw; tests use it to prove cache reuse. */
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

/**
 * The SVG file. A downloaded file opens on its own, outside the renderer frame's policy, so it is
 * sanitized again here, with the page's own DOMPurify, whatever the frame returned.
 */
export async function mermaidSvgBlob(diagram: RenderedMermaidDiagram): Promise<Blob> {
  // The background the frame painted on the root, kept as it is.
  const background = /background-color: (#[0-9a-f]{6})/i.exec(diagram.svg.slice(0, diagram.svg.indexOf(">")))?.[1] ?? "#ffffff";
  const [{ default: createDOMPurify }, { sanitizeMermaidSvg }] = await Promise.all([import("dompurify"), import("./mermaid-svg.js")]);
  const sanitized = sanitizeMermaidSvg(diagram.svg, createDOMPurify(window), new XMLSerializer(), background);
  if (!sanitized.ok) throw new Error(sanitized.reason);
  return new Blob([`<?xml version="1.0" encoding="UTF-8"?>\n${sanitized.diagram.svg}\n`], { type: "image/svg+xml" });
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
