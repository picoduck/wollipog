import type { DOMPurify } from "dompurify";
import { MERMAID_MAX_DIMENSION, MERMAID_SVG_MAX_CHARS, safePaletteColor, type RenderedMermaidDiagram } from "./mermaid-config.js";

/**
 * Sanitizing a rendered Mermaid SVG (#5305). Mermaid already runs with `securityLevel: "strict"`
 * inside a frame whose Content Security Policy blocks every fetch; this is the second, independent
 * layer, and the one that makes an exported `.svg` file safe to open on its own.
 *
 * What survives is drawing only: no scripts or event handlers, no links, no HTML `<img>`, no
 * reference to anything outside the document. `href`s may point at a fragment of the same SVG (a
 * marker, a `<use>`d symbol) or, on `<image>`, at an inline raster; CSS may use `url(#fragment)` and
 * nothing else that loads.
 */

/**
 * CSS text with its escapes decoded, so `u\72 l(` reads as the `url(` the CSS parser would see. An
 * escaped quote is never a string delimiter to CSS, only a character of the value, so it decodes to
 * `escapedQuote` when one is given: `url(\"#x)` is the relative address `"#x`, not a fragment.
 */
export function decodeCssEscapes(css: string, escapedQuote?: string): string {
  return css.replace(/\\([0-9a-f]{1,6})[ \t\n\r\f]?|\\([^\n\r\f0-9a-f])|\\[\n\r\f]/gi, (_match, hex: string | undefined, char: string | undefined) => {
    let decoded = char ?? "";
    if (hex) {
      const code = Number.parseInt(hex, 16);
      decoded = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
    }
    return escapedQuote !== undefined && (decoded === "\"" || decoded === "'") ? escapedQuote : decoded;
  });
}

/**
 * Whether CSS (a stylesheet, a style attribute or a presentation attribute) could load anything.
 *
 * Deliberately not a CSS parser: it reads the whole text, strings and comments included, so no
 * tokenizing difference (a comment marker inside a string, say) can hide a loading construct from
 * it. Anything that only looks like one also counts; the cost is a dropped style, never a load.
 */
export function cssLoadsResource(css: string): boolean {
  // U+FFFD for an escaped quote: a value starting with it is never read as a fragment.
  const text = decodeCssEscapes(css, "�").toLowerCase();
  if (/@import|@font-face|@namespace|image-set\(|cross-fade\(|element\(|(?:^|[^a-z0-9-])(?:src|image)\(|expression\(|-moz-binding|behavior\s*:/.test(text)) {
    return true;
  }
  for (const match of text.matchAll(/url\(([^)]*)/g)) {
    if (!cssUrlIsFragment(match[1]!)) return true;
  }
  return false;
}

/**
 * Whether the text after `url(` names a fragment of this document. Whitespace is CSS's own (space,
 * tab and line breaks) before the value, and inside quotes only what the URL parser strips from a
 * URL's start (controls and space; a NUL is already U+FFFD to CSS). Any other leading character,
 * a non-breaking space say, makes the value a relative address that merely contains a fragment.
 */
function cssUrlIsFragment(argument: string): boolean {
  const value = argument.replace(/^[ \t\n\r\f]+/, "");
  if (value.startsWith("\"") || value.startsWith("'")) return value.slice(1).replace(/^[\u0001- ]+/, "").startsWith("#");
  return value.startsWith("#");
}

/** What the URL parser strips from both ends of an address: C0 controls and space, nothing else. */
const URL_EDGE_SPACE = /^[\u0000- ]+|[\u0000- ]+$/g;

const SAFE_IMAGE_DATA = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]*$/i;
const URL_ATTRIBUTES = new Set(["href", "xlink:href", "src", "srcset", "action", "formaction", "background", "poster", "data"]);

/** An `href` that stays inside this document, or an inline raster on an `<image>`. */
export function safeMermaidReference(element: string, value: string): boolean {
  // Not `trim()`: it also drops a non-breaking space, which the URL parser keeps as a path.
  const trimmed = value.replace(URL_EDGE_SPACE, "");
  if (/^#[^\s]*$/.test(trimmed)) return true;
  return element === "image" && SAFE_IMAGE_DATA.test(trimmed);
}

/** DOMPurify compares lowercased names, so these are lowercase too. */
const FORBIDDEN_TAGS = [
  "a", "script", "img", "iframe", "object", "embed", "video", "audio", "source", "track", "link", "meta",
  "base", "form", "input", "button", "textarea", "select", "animate", "animatemotion", "animatetransform",
  "set", "feimage", "discard", "handler", "listener",
];

function scrubAttributes(element: Element): void {
  const tag = element.localName.toLowerCase();
  for (const attribute of [...element.attributes]) {
    const name = attribute.name.toLowerCase();
    if (name.startsWith("on")) {
      element.removeAttribute(attribute.name);
    } else if (URL_ATTRIBUTES.has(name) || name.endsWith(":href")) {
      if (!(name === "href" || name.endsWith(":href")) || !safeMermaidReference(tag, attribute.value)) {
        element.removeAttribute(attribute.name);
      }
    } else if (cssLoadsResource(attribute.value)) {
      element.removeAttribute(attribute.name);
    }
  }
}

/** A dedicated DOMPurify instance's hooks: they apply to this instance's sanitize calls only. */
function configure(purify: DOMPurify): void {
  purify.addHook("uponSanitizeElement", (node, data) => {
    if (data.tagName === "style" && cssLoadsResource(node.textContent ?? "")) node.textContent = "";
  });
  purify.addHook("afterSanitizeAttributes", (node) => {
    if (node.nodeType === 1) scrubAttributes(node as Element);
  });
}

const configured = new WeakSet<DOMPurify>();

function number(value: string | null): number {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** The diagram's laid-out size: its viewBox, else its numeric width and height. */
function diagramSize(svg: Element): { width: number; height: number } | null {
  const box = (svg.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (box.length === 4 && box.every(Number.isFinite) && box[2]! > 0 && box[3]! > 0) return { width: box[2]!, height: box[3]! };
  const width = number(svg.getAttribute("width"));
  const height = number(svg.getAttribute("height"));
  return width > 0 && height > 0 ? { width, height } : null;
}

export type SanitizedMermaidSvg =
  | { ok: true; diagram: RenderedMermaidDiagram }
  | { ok: false; reason: string };

/**
 * Sanitize Mermaid's SVG markup into a standalone SVG document: explicit pixel width and height
 * (Mermaid emits `width="100%"`, which an `<img>` cannot size), the palette's background painted on
 * the root so an exported file reads the same anywhere, and its accessible title and description.
 */
export function sanitizeMermaidSvg(markup: string, purify: DOMPurify, serializer: XMLSerializer, background: string): SanitizedMermaidSvg {
  if (markup.length > MERMAID_SVG_MAX_CHARS) return { ok: false, reason: "This diagram is too complex to show." };
  if (!configured.has(purify)) {
    configure(purify);
    configured.add(purify);
  }
  const fragment = purify.sanitize(markup, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["foreignobject", "style"],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORBID_TAGS: FORBIDDEN_TAGS,
    RETURN_DOM_FRAGMENT: true,
  }) as unknown as DocumentFragment;
  const svg = fragment.firstElementChild;
  if (!svg || !/^svg$/i.test(svg.localName)) return { ok: false, reason: "Mermaid produced no diagram." };
  const size = diagramSize(svg);
  if (!size) return { ok: false, reason: "Mermaid produced an empty diagram." };
  if (size.width > MERMAID_MAX_DIMENSION || size.height > MERMAID_MAX_DIMENSION) {
    return { ok: false, reason: "This diagram is too large to show." };
  }
  const width = Math.ceil(size.width);
  const height = Math.ceil(size.height);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("style", `background-color: ${safePaletteColor(background, "#ffffff")}`);
  const child = (name: string) => [...svg.children].find((node) => node.localName.toLowerCase() === name)?.textContent?.trim() ?? "";
  const serialized = serializer.serializeToString(svg);
  if (serialized.length > MERMAID_SVG_MAX_CHARS) return { ok: false, reason: "This diagram is too complex to show." };
  return {
    ok: true,
    diagram: {
      svg: serialized,
      width,
      height,
      type: svg.getAttribute("aria-roledescription") ?? "",
      title: child("title"),
      description: child("desc"),
    },
  };
}
