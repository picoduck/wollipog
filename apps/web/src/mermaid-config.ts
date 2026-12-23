/**
 * The application-controlled side of Mermaid rendering (#5305), shared by the page and the isolated
 * renderer frame. Nothing here imports Mermaid: the page decides limits, theme and failure wording,
 * and the frame applies them.
 */

/** Longer sources fall back to their text without ever reaching the renderer. */
export const MERMAID_SOURCE_MAX_CHARS = 20_000;
/** Mermaid's own edge ceiling, applied to every diagram type that counts edges; see `MERMAID_MAX_STATEMENTS`. */
export const MERMAID_MAX_EDGES = 200;
/** A sanitized SVG larger than this is refused rather than kept, shown or cached. */
export const MERMAID_SVG_MAX_CHARS = 2_000_000;
/** Either side of a laid-out diagram beyond this is refused as too complex to read or rasterize. */
export const MERMAID_MAX_DIMENSION = 16_384;
/** One render may not take longer; the renderer frame is discarded and rebuilt after it. */
export const MERMAID_RENDER_TIMEOUT_MS = 15_000;
/**
 * Day steps one render may take. A Gantt chart that excludes dates has Mermaid step through every
 * day of its tasks to move their ends past the excluded ones, one `setDate` per day, however short
 * the source: a task of a million days froze WebKit for about 4 seconds. Mermaid's own limits bound
 * the rest of its date work (10,000 axis ticks, five years of excluded days drawn), and an ordinary
 * chart takes a few dozen steps. At this many the walk stops within about a quarter of a second.
 */
export const MERMAID_MAX_DATE_STEPS = 50_000;
export const DATE_STEPS_EXCEEDED = "This chart's dates are too costly to render.";

/**
 * Configuration keys a `%%{init}%%` directive or front-matter `config:` block may not change. Mermaid
 * deletes these from every directive before applying it, so a diagram cannot turn scripts, HTML
 * labels or its own styling back on, lift the size limits, or restyle itself away from the app's
 * readable theme. `secure` must list itself, or a directive could replace the list.
 */
export const MERMAID_SECURE_KEYS = [
  "secure",
  "limits",
  "output",
  "imageLabels",
  "securityLevel",
  "startOnLoad",
  "maxTextSize",
  "maxEdges",
  "suppressErrorRendering",
  "htmlLabels",
  "theme",
  "themeVariables",
  "themeCSS",
  "darkMode",
  "fontFamily",
  "altFontFamily",
  "fontSize",
  "dompurifyConfig",
  "arrowMarkerAbsolute",
  "deterministicIds",
  "deterministicIDSeed",
  "legacyMathML",
  "forceLegacyMathML",
  "logLevel",
] as const;

export type MermaidTheme = "light" | "dark";

/** The app palette as concrete sRGB hex colors, which Mermaid's color math can read. */
export interface MermaidPalette {
  /** Distinguishes every palette that renders differently; part of the diagram cache key. */
  key: string;
  theme: MermaidTheme;
  background: string;
  surface: string;
  surfaceAlt: string;
  text: string;
  textDim: string;
  border: string;
  accent: string;
  accent2: string;
  series: readonly string[];
  fontFamily: string;
}

/** Wollipog's default palette, for environments without computed styles (tests, a failed read). */
export const FALLBACK_PALETTES: Readonly<Record<MermaidTheme, Omit<MermaidPalette, "key">>> = {
  dark: {
    theme: "dark",
    background: "#0d1117",
    surface: "#121a24",
    surfaceAlt: "#182430",
    text: "#e6edf3",
    textDim: "#9aa9b8",
    border: "#374b5c",
    accent: "#45d6cc",
    accent2: "#ef8f3f",
    series: ["#d95926", "#3987e5", "#199e70", "#9085e9", "#c7648b"],
    fontFamily: "\"Segoe UI\", system-ui, -apple-system, \"Helvetica Neue\", Arial, sans-serif",
  },
  light: {
    theme: "light",
    background: "#eef2f6",
    surface: "#ffffff",
    surfaceAlt: "#f6f8fa",
    text: "#17212b",
    textDim: "#4f5d6a",
    border: "#afb8c1",
    accent: "#055d56",
    accent2: "#bc4c00",
    series: ["#d75f30", "#2a78d6", "#18966a", "#7d6fd9", "#b9547c"],
    fontFamily: "\"Segoe UI\", system-ui, -apple-system, \"Helvetica Neue\", Arial, sans-serif",
  },
};

export function paletteKey(palette: Omit<MermaidPalette, "key">): string {
  return [palette.theme, palette.background, palette.surface, palette.surfaceAlt, palette.text, palette.textDim,
    palette.border, palette.accent, palette.accent2, ...palette.series, palette.fontFamily].join("|");
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** A palette color is only ever a six-digit hex value; anything else uses the fallback's. */
export function safePaletteColor(value: string | undefined, fallback: string): string {
  return value && HEX_COLOR.test(value) ? value.toLowerCase() : fallback;
}

/** A font stack that cannot close the CSS declaration or attribute Mermaid writes it into. */
export function safeFontFamily(value: string | undefined, fallback: string): string {
  return value && /^[\w\s"',.-]+$/.test(value) ? value : fallback;
}

/** The full Mermaid configuration for one render. Directives can change only what this omits. */
export function mermaidConfig(palette: MermaidPalette): Record<string, unknown> {
  const dark = palette.theme === "dark";
  const [s1, s2, s3, s4, s5] = palette.series as [string, string, string, string, string];
  const scale = [palette.surface, s2, s3, s4, s5, s1, palette.surfaceAlt, s2, s3, s4, s5, s1];
  return {
    startOnLoad: false,
    // Scripts, click callbacks and links stay off; labels pass through Mermaid's own sanitizer.
    securityLevel: "strict",
    // Throw instead of drawing Mermaid's error picture: the page shows the source and a reason.
    suppressErrorRendering: true,
    // Text labels are SVG text rather than HTML in a foreignObject: smaller, sharper when zoomed,
    // and drawable onto a canvas for PNG export in every engine.
    htmlLabels: false,
    limits: {
      maxSourceLength: MERMAID_SOURCE_MAX_CHARS,
      maxEdges: MERMAID_MAX_EDGES,
      maxOutputLength: MERMAID_SVG_MAX_CHARS,
      maxLayoutWork: MERMAID_MAX_DATE_STEPS,
    },
    imageLabels: false,
    // Resolve v13's root CSS-variable aliases before sanitization, for identical standalone
    // SVG/PNG colors and compatibility with webviews without CSS Color 5 support.
    output: { cssVariables: false },
    deterministicIds: true,
    deterministicIDSeed: "wollipog",
    logLevel: 5,
    arrowMarkerAbsolute: false,
    theme: "base",
    // Avoid v13's uniform 180px boxes without making tall chains thinner than v12.
    flowchart: { minNodeWidth: 100, rankSpacing: 30 },
    mindmap: { layout: "wollipog-mindmap", padding: 5 },
    darkMode: dark,
    fontFamily: palette.fontFamily,
    themeVariables: {
      darkMode: dark,
      fontFamily: palette.fontFamily,
      fontSize: "14px",
      background: palette.background,
      primaryColor: palette.surface,
      primaryTextColor: palette.text,
      primaryBorderColor: palette.accent,
      secondaryColor: palette.surfaceAlt,
      secondaryTextColor: palette.text,
      secondaryBorderColor: palette.border,
      tertiaryColor: palette.background,
      tertiaryTextColor: palette.text,
      tertiaryBorderColor: palette.border,
      mainBkg: palette.surface,
      nodeBorder: palette.accent,
      nodeTextColor: palette.text,
      textColor: palette.text,
      titleColor: palette.text,
      lineColor: palette.textDim,
      defaultLinkColor: palette.textDim,
      edgeLabelBackground: palette.background,
      clusterBkg: palette.surfaceAlt,
      clusterBorder: palette.border,
      noteBkgColor: palette.surfaceAlt,
      noteTextColor: palette.text,
      noteBorderColor: palette.accent2,
      actorBkg: palette.surface,
      actorBorder: palette.accent,
      actorTextColor: palette.text,
      actorLineColor: palette.textDim,
      signalColor: palette.text,
      signalTextColor: palette.text,
      labelBoxBkgColor: palette.surface,
      labelBoxBorderColor: palette.border,
      labelTextColor: palette.text,
      loopTextColor: palette.text,
      activationBkgColor: palette.surfaceAlt,
      activationBorderColor: palette.accent,
      sequenceNumberColor: palette.background,
      sectionBkgColor: palette.surfaceAlt,
      altSectionBkgColor: palette.background,
      sectionBkgColor2: palette.surface,
      taskBkgColor: palette.surface,
      taskBorderColor: palette.accent,
      taskTextColor: palette.text,
      taskTextOutsideColor: palette.text,
      taskTextLightColor: palette.text,
      taskTextDarkColor: palette.text,
      activeTaskBkgColor: palette.surfaceAlt,
      activeTaskBorderColor: palette.accent2,
      doneTaskBkgColor: palette.background,
      doneTaskBorderColor: palette.border,
      critBkgColor: palette.surface,
      critBorderColor: palette.accent2,
      gridColor: palette.border,
      todayLineColor: palette.accent2,
      pieTitleTextColor: palette.text,
      pieSectionTextColor: dark ? palette.background : "#ffffff",
      pieLegendTextColor: palette.text,
      pieStrokeColor: palette.background,
      pieOuterStrokeColor: palette.border,
      pie1: s1, pie2: s2, pie3: s3, pie4: s4, pie5: s5,
      pie6: palette.accent, pie7: palette.accent2, pie8: palette.textDim,
      git0: palette.accent, git1: s2, git2: s3, git3: s4, git4: s5, git5: s1, git6: palette.accent2, git7: palette.textDim,
      gitBranchLabel0: palette.background,
      commitLabelColor: palette.text,
      commitLabelBackground: palette.surfaceAlt,
      tagLabelColor: palette.text,
      tagLabelBackground: palette.surfaceAlt,
      tagLabelBorder: palette.border,
      ...Object.fromEntries(scale.map((color, index) => [`cScale${index}`, color])),
      ...Object.fromEntries(scale.map((_, index) => [`cScaleLabel${index}`, palette.text])),
      archEdgeColor: palette.textDim,
      archEdgeArrowColor: palette.textDim,
      archGroupBorderColor: palette.border,
    },
    secure: [...MERMAID_SECURE_KEYS],
  };
}

/** What the renderer frame is asked to do. Only plain data crosses between the two realms. */
export interface MermaidFrameRequest {
  id: string;
  source: string;
  palette: MermaidPalette;
}

export interface RenderedMermaidDiagram {
  /** A standalone, sanitized SVG document with explicit width and height. */
  svg: string;
  width: number;
  height: number;
  /** Mermaid's diagram type, such as `flowchart-v2` or `sequence`. */
  type: string;
  /** The diagram's own `accTitle` and `accDescr`, when it declares them. */
  title: string;
  description: string;
}

export type MermaidFrameResult =
  | { ok: true; diagram: RenderedMermaidDiagram }
  | { ok: false; reason: string };

/** The frame's answer to one request, over the channel. */
export interface MermaidFrameReply {
  id: string;
  result: MermaidFrameResult;
}

/** The frame announces itself to its parent with this message... */
export const MERMAID_FRAME_READY = "wollipog-mermaid-ready";
/** ...and the page answers with this one, carrying the channel's port. */
export const MERMAID_FRAME_CONNECT = "wollipog-mermaid-connect";
/** Data attribute marking the renderer iframe. */
export const MERMAID_FRAME_MARKER = "wollipogMermaidFrame";

/**
 * A short, single-line reason from a Mermaid failure. Parse errors keep their location ("Parse
 * error on line 3") and drop the multi-line caret picture; anything longer is cut, so the source
 * never floods the notice.
 */
export function mermaidFailureReason(error: unknown): string {
  const structured = error && typeof error === "object" ? error as Record<string, unknown> : {};
  if (structured.code === "UNSUPPORTED_DIAGRAM") return "Mermaid doesn't recognize this diagram type.";
  if (structured.code === "LIMIT" && structured.limit === "maxLayoutWork") return "This diagram is too costly to render.";
  if (structured.code === "SYNTAX" && Number.isSafeInteger(structured.line) && Number(structured.line) > 0) {
    const column = Number.isSafeInteger(structured.column) && Number(structured.column) > 0 ? `, column ${structured.column}` : "";
    return `Parse error on line ${structured.line}${column}.`;
  }
  const raw = typeof structured.shortMessage === "string" ? structured.shortMessage
    : error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const firstLine = raw.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  // Mermaid's detector error repeats the whole source after its colon.
  if (/^No diagram type detected/i.test(firstLine)) return "Mermaid doesn't recognize this diagram type.";
  // An image shape whose picture the renderer's policy refused to load (#5305): Chromium's and
  // WebKit's `HTMLImageElement.decode()` rejections, and Mermaid's own wording.
  if (/source image cannot be decoded|^loading error\.?$|image.*(?:failed to load|could not be loaded)/i.test(firstLine)) {
    return "Diagrams can't load images from other sites.";
  }
  const text = firstLine
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[:\s]+$/, "")
    .trim();
  if (!text) return "Mermaid could not read it.";
  const bounded = text.length > 140 ? `${text.slice(0, 139).trimEnd()}…` : text;
  return /[.!?…]$/.test(bounded) ? bounded : `${bounded}.`;
}

interface DaySetters {
  setDate(this: Date, date: number): number;
  setUTCDate(this: Date, date: number): number;
}

/**
 * Counts day steps on a realm's `Date.prototype` (the renderer frame's own), and throws once a
 * render takes more than `limit`. The count is checked where the work happens, so how a source is
 * written cannot get past it, as it could a reading of the source. Outside a render nothing counts.
 */
export function limitDateSteps(prototype: DaySetters, limit: number) {
  let remaining = Infinity;
  let exceeded = false;
  for (const name of ["setDate", "setUTCDate"] as const) {
    const original = prototype[name];
    prototype[name] = function (this: Date, date: number) {
      remaining -= 1;
      if (remaining < 0) {
        exceeded = true;
        throw new Error(DATE_STEPS_EXCEEDED);
      }
      return original.call(this, date);
    };
  }
  return {
    /** Starts a render's count. */
    arm(): void {
      remaining = limit;
      exceeded = false;
    },
    /** Ends it; steps are free again. */
    disarm(): void {
      remaining = Infinity;
    },
    /** Whether the current or last render ran out, even if Mermaid caught the error. */
    get exceeded(): boolean {
      return exceeded;
    },
  };
}
