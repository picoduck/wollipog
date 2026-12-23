import { devices, expect, test, type Locator, type Page } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { viewPath } from "../src/navigation.js";
import { expectNoHorizontalOverflow, expectPageNoHorizontalOverflow } from "./layout-invariants.js";

/**
 * Mermaid diagrams in rendered Markdown (#5305): session transcripts (`mermaid-diagrams-e2e.html`)
 * and streaming replies in Assistant threads and sessions (`assistants-e2e.html?streaming-reply`).
 * `MERMAID_EVIDENCE_DIR` saves screenshots for review.
 */
const EVIDENCE_DIR = process.env.MERMAID_EVIDENCE_DIR;
const PHONE = { width: devices["iPhone 13"].viewport.width, height: devices["iPhone 13"].viewport.height };

const FLOW_SOURCE = `flowchart TD
    A[User Request] --> B[Orchestrator]
    B --> C[Implementation Session]
    B --> D[Implementation Session]
    C --> E[Cross-Model Review]
    D --> E
    E --> F{Approved?}
    F -->|Yes| G[Merge Queue]
    F -->|No| C`;

const diagrams = (page: Page) => page.locator(".md-diagram");
const rendered = (page: Page) => page.locator('.md-diagram[data-diagram-state="rendered"]');
const reader = (page: Page) => page.getByTestId("reader");

/** Requests to the hostile diagram's site that actually left the browser. */
async function watchExternal(page: Page): Promise<string[]> {
  const reached: string[] = [];
  await page.route("https://evidence.example/**", async (route) => {
    reached.push(route.request().url());
    await route.abort();
  });
  return reached;
}

async function openTranscript(page: Page, query = "") {
  await page.goto(`/mermaid-diagrams-e2e.html${query}`);
  await expect(page.getByRole("heading", { name: "Diagrams in a Transcript" })).toBeVisible();
}

async function scrollReaderTo(page: Page, text: string) {
  await page.getByText(text, { exact: true }).evaluate((element) => element.scrollIntoView({ block: "start" }));
}

async function evidence(page: Page, name: string) {
  if (!EVIDENCE_DIR) return;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: join(EVIDENCE_DIR, `${name}.png`) });
}

test("a person's and an agent's diagrams render in a session transcript, and ordinary code stays code", async ({ page }) => {
  const reached = await watchExternal(page);
  await openTranscript(page);
  const person = page.locator(".tl-user-msg, .bubble-text").locator(".md-diagram").first();
  await expect(person).toHaveAttribute("data-diagram-state", "rendered");
  await expect(person.getByRole("img", { name: "Flowchart" })).toBeVisible();

  const flow = diagrams(page).nth(1);
  await expect(flow).toHaveAttribute("data-diagram-state", "rendered");
  await expect(flow.getByRole("img", { name: "Flowchart" })).toBeVisible();
  await expect(diagrams(page).nth(2).getByRole("img", { name: "Sequence Diagram" })).toBeVisible();

  const code = page.locator(".md-code-block:not(.md-diagram)").filter({ hasText: "const reviewed" });
  await expect(code.locator(".md-code-lang")).toHaveText("ts");
  await expect(code.locator("pre code")).toHaveText("const reviewed = await review(head);");
  await expect(code.getByRole("button", { name: "Copy Code" })).toBeVisible();

  // Mermaid and DOMPurify run only inside the renderer frame; the page loads neither.
  const pageScripts = await page.evaluate(() => performance.getEntriesByType("resource").map((entry) => entry.name));
  expect(pageScripts.filter((name) => /deps\/(?:mermaid|dompurify)|mermaid\.core|purify\.es/.test(name))).toEqual([]);
  const frame = page.locator("iframe[data-wollipog-mermaid-frame]");
  await expect(frame).toHaveCount(1);
  await expect(frame).toHaveAttribute("aria-hidden", "true");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  const renderer = page.frames().find((candidate) => candidate !== page.mainFrame());
  expect(renderer).toBeDefined();
  // The renderer runs in an opaque origin: it can reach neither the app's document nor its storage.
  const reach = await renderer!.evaluate(() => {
    const attempt = (read: () => unknown) => {
      try { return typeof read(); } catch { return "blocked"; }
    };
    return {
      origin: window.origin,
      parentDocument: attempt(() => window.parent.document),
      storage: attempt(() => window.localStorage),
    };
  });
  expect(reach).toEqual({ origin: "null", parentDocument: "blocked", storage: "blocked" });
  expect(reached).toEqual([]);
});

test("a malformed diagram falls back to its source with a short reason, and the rest of the message renders", async ({ page }) => {
  await openTranscript(page);
  await scrollReaderTo(page, "That is everything.");
  const malformed = page.locator('.md-diagram[data-diagram-state="failed"]').first();
  await expect(malformed.locator(".md-diagram-notice")).toHaveText(
    "Couldn't render this diagram. Parse error on line 3, column 8. Its source is shown instead.");
  await expect(malformed.locator("pre code")).toContainText("B[[[ unbalanced");
  await expect(malformed.getByRole("button", { name: "Copy Source" })).toBeVisible();
  await expect(malformed.getByRole("radiogroup", { name: "Diagram View" })).toHaveCount(0);
  await expect(page.getByText("That is everything.", { exact: true })).toBeVisible();
  await evidence(page, "fallback-desktop-dark");
});

test("directives cannot loosen rendering, and nothing in a diagram loads from another site", async ({ page }) => {
  const reached = await watchExternal(page);
  const violations: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy/.test(message.text())) violations.push(message.text());
  });
  await openTranscript(page);
  await scrollReaderTo(page, "That is everything.");
  const hostile = diagrams(page).nth(4);
  await expect(hostile).toHaveAttribute("data-diagram-state", "rendered");
  const svg = await hostile.locator("img.md-diagram-image").evaluate((image: HTMLImageElement) =>
    decodeURIComponent(image.src.slice(image.src.indexOf(",") + 1)));
  // HTML in labels stays text, links and callbacks are dropped, and the theme stays the app's.
  const executable = await page.evaluate((svg) => {
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    return [...doc.querySelectorAll("*")].flatMap((element) => [
      ...(/^(?:script|img|a)$/i.test(element.localName) ? [element.localName] : []),
      ...[...element.attributes].filter((attribute) => /^on/i.test(attribute.localName)
        || /^\s*javascript:/i.test(attribute.value)).map((attribute) => attribute.name),
    ]);
  }, svg);
  expect(executable).toEqual([]);
  expect(svg).not.toMatch(/url\((?!#)/i);
  expect(svg).not.toContain("https://evidence.example/theme");
  expect(svg).not.toContain("https://evidence.example/click");
  expect(await page.evaluate(() => (window as { mermaidPwned?: boolean }).mermaidPwned ?? false)).toBe(false);

  const imageShape = diagrams(page).nth(5);
  await expect(imageShape.locator(".md-diagram-notice")).toHaveText(
    "Couldn't render this diagram. Diagrams can't load images from other sites. Its source is shown instead.");
  expect(reached).toEqual([]);
  expect(violations.every((text) => /evidence\.example/.test(text))).toBe(true);
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`a large diagram keeps its turn footer and controls visible after rendering at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const path = viewPath({ name: "assistants", threadId: "thr_triage" });
    await page.goto(`/assistants-e2e.html?streaming-reply&path=${encodeURIComponent(path)}`);
    await expect(page.getByText("What did you find in the tracker review?", { exact: true })).toBeVisible();
    const source = "flowchart TD\n" + Array.from({ length: 40 }, (_, i) => ` N${i}[Stage ${i + 1}] --> N${i + 1}`).join("\n");
    await page.evaluate((text) => {
      const feed = (window as unknown as { assistantsReplyChunk(text: string, settle: boolean): void }).assistantsReplyChunk;
      feed(text, false);
      feed("", true);
    }, `Large review pipeline:\n\n\`\`\`mermaid\n${source}\n\`\`\`\n`);
    const diagram = diagrams(page).last();
    await expect(diagram).toHaveAttribute("data-diagram-state", "rendered");
    const footer = page.locator(".tl-turn-footer").last();
    await expect(footer).toBeInViewport({ ratio: 1 });
    await diagram.scrollIntoViewIfNeeded();
    await expect(footer).toBeInViewport({ ratio: 1 });
    await expect(diagram.getByRole("button", { name: "Expand Diagram" })).toBeInViewport({ ratio: 1 });
    // At the inline height cap, the chain's nodes must retain their v12 size. This guards
    // against a layout change squeezing the entire chain into a thinner vertical strip.
    const nodeWidth = await diagram.locator("img").evaluate((image: HTMLImageElement) => {
      const svg = new DOMParser().parseFromString(decodeURIComponent(image.src.split(",")[1]!), "image/svg+xml");
      const node = svg.querySelector(".node rect")!;
      return Number(node.getAttribute("width")) * image.getBoundingClientRect().width / image.naturalWidth;
    });
    expect(nodeWidth).toBeGreaterThanOrEqual(26);
    await expectPageNoHorizontalOverflow(page);
  });

  test(`mindmap labels stay readable and timeline and pie render at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openTranscript(page, "?gallery");
    for (const index of [7, 8, 9]) {
      const diagram = diagrams(page).nth(index);
      await diagram.scrollIntoViewIfNeeded();
      await expect(diagram).toHaveAttribute("data-diagram-state", "rendered");
      await expect(diagram.getByRole("radio", { name: "Diagram", exact: true })).toBeVisible();
    }
    const mindmap = diagrams(page).nth(7);
    await mindmap.scrollIntoViewIfNeeded();
    const labelSize = await mindmap.locator("img").evaluate((image: HTMLImageElement) => {
      const svg = new DOMParser().parseFromString(decodeURIComponent(image.src.split(",")[1]!), "image/svg+xml");
      return Number.parseFloat(svg.documentElement.getAttribute("font-size")!) * image.getBoundingClientRect().width / image.naturalWidth;
    });
    expect(labelSize).toBeGreaterThanOrEqual(11);
    await expectPageNoHorizontalOverflow(page);
  });
}

test("a transcript without diagrams never loads the renderer", async ({ page }) => {
  const requested: string[] = [];
  page.on("request", (request) => requested.push(request.url()));
  await openTranscript(page, "?plain");
  await expect(page.getByText("Nothing that needs a diagram.")).toBeVisible();
  await expect(page.locator(".md-code-block")).toHaveCount(1);
  await page.waitForTimeout(500);
  await expect(page.locator("iframe[data-wollipog-mermaid-frame]")).toHaveCount(0);
  expect(requested.filter((url) => /mermaid-frame|deps\/mermaid|deps\/dompurify/.test(url))).toEqual([]);
});

test("Diagram and Source switch views without changing the source, and Copy Source copies it exactly", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openTranscript(page);
  const flow = diagrams(page).nth(1);
  await expect(flow).toHaveAttribute("data-diagram-state", "rendered");
  const views = flow.getByRole("radiogroup", { name: "Diagram View" });
  await expect(views.getByRole("radio", { name: "Diagram" })).toBeChecked();
  await views.getByRole("radio", { name: "Source" }).click();
  await expect(flow).toHaveAttribute("data-diagram-state", "source");
  await expect(flow.locator("pre code")).toHaveText(`${FLOW_SOURCE}\n`);
  await expect(flow.locator("img")).toHaveCount(0);
  await views.getByRole("radio", { name: "Diagram" }).click();
  await expect(flow.getByRole("img", { name: "Flowchart" })).toBeVisible();

  await page.evaluate(() => navigator.clipboard.writeText(""));
  await flow.getByRole("button", { name: "Copy Source" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FLOW_SOURCE);
});

test("a diagram's image is named by its type and described by its source for screen readers", async ({ page }) => {
  await openTranscript(page);
  const image = diagrams(page).nth(1).getByRole("img", { name: "Flowchart" });
  await expect(image).toBeVisible();
  const description = await image.evaluate((element) =>
    document.getElementById(element.getAttribute("aria-describedby")!)?.textContent ?? "");
  expect(description).toContain("Mermaid source:");
  expect(description).toContain("A[User Request] --> B[Orchestrator]");
  const expand = diagrams(page).nth(1).getByRole("button", { name: "Expand Diagram" });
  await expect(expand).toHaveAttribute("aria-haspopup", "dialog");
  await expect(diagrams(page).nth(1).getByRole("button", { name: "Download" })).toHaveAttribute("aria-haspopup", "menu");
});

async function stageScale(stage: Locator): Promise<number> {
  return Number(await stage.getAttribute("data-scale"));
}

test("the expanded viewer zooms, pans and fits, by toolbar, keys and wheel, and returns focus", async ({ page }) => {
  await openTranscript(page);
  const flow = diagrams(page).nth(1);
  await expect(flow).toHaveAttribute("data-diagram-state", "rendered");
  const expand = flow.getByRole("button", { name: "Expand Diagram" });
  await expand.click();
  const dialog = page.getByRole("dialog", { name: "Flowchart" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Done" })).toBeFocused();
  const stage = dialog.locator(".md-diagram-stage");
  await expect(stage.getByRole("img", { name: "Flowchart" })).toBeVisible();
  expect(await stageScale(stage)).toBe(1);

  await dialog.getByRole("button", { name: "Zoom In" }).click();
  await expect.poll(() => stageScale(stage)).toBeGreaterThan(1);
  const zoomed = await stageScale(stage);
  await page.keyboard.press("-");
  await expect.poll(() => stageScale(stage)).toBeLessThan(zoomed);
  await dialog.getByRole("button", { name: "Fit to View" }).click();
  await expect.poll(() => stageScale(stage)).toBe(1);

  await page.keyboard.press("+");
  await expect.poll(() => stageScale(stage)).toBeGreaterThan(1);
  await page.keyboard.press("0");
  await expect.poll(() => stageScale(stage)).toBe(1);

  const box = (await stage.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -400);
  await expect.poll(() => stageScale(stage)).toBeGreaterThan(1);
  const image = stage.locator("img");
  const before = await image.evaluate((element) => element.style.transform);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 40, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => image.evaluate((element) => element.style.transform)).not.toBe(before);
  // Arrow keys pan a diagram zoomed past the stage in both directions.
  const offset = async () => {
    const match = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(await image.evaluate((element) => element.style.transform));
    return { x: Number(match![1]), y: Number(match![2]) };
  };
  for (let step = 0; step < 3; step += 1) await page.keyboard.press("+");
  await expect.poll(() => stageScale(stage)).toBeGreaterThan(4);
  const centred = await offset();
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await offset()).x).toBeLessThan(centred.x);
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await offset()).y).toBeLessThan(centred.y);
  await evidence(page, "viewer-zoomed-desktop");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(expand).toBeFocused();
});

test("SVG and PNG downloads are sanitized images named for the diagram", async ({ page }) => {
  await openTranscript(page);
  const flow = diagrams(page).nth(1);
  await expect(flow).toHaveAttribute("data-diagram-state", "rendered");

  await flow.getByRole("button", { name: "Download" }).click();
  const [svgDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: "Download SVG" }).click(),
  ]);
  expect(svgDownload.suggestedFilename()).toBe("flowchart-diagram.svg");
  const svg = readFileSync((await svgDownload.path())!, "utf8");
  expect(svg).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<svg[\s>]/);
  expect(svg).toContain(">Orchestrator<");
  expect(svg).not.toMatch(/<script|on\w+=|<foreignObject|https?:\/\/(?!www\.w3\.org)/i);
  await expect(flow.getByRole("button", { name: "Download" })).toBeFocused();

  await flow.getByRole("button", { name: "Download" }).click();
  const [pngDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: "Download PNG" }).click(),
  ]);
  expect(pngDownload.suggestedFilename()).toBe("flowchart-diagram.png");
  const png = readFileSync((await pngDownload.path())!);
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // Drawn at twice the diagram's size.
  const naturalWidth = await flow.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth);
  expect(png.readUInt32BE(16)).toBe(Math.round(naturalWidth * 2));
  // Open the actual downloaded files as standalone images. A background-only export still has
  // valid SVG/XML or PNG headers, so inspect its pixels as well.
  for (const file of [{ bytes: [...Buffer.from(svg)], type: "image/svg+xml" }, { bytes: [...png], type: "image/png" }]) {
    const colors = await page.evaluate(async ({ bytes, type }) => {
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
      try {
        const image = new Image();
        image.src = url;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        const colors = new Set<number>();
        for (let index = 0; index < pixels.length; index += 4) {
          colors.add((pixels[index]! << 16) | (pixels[index + 1]! << 8) | pixels[index + 2]!);
        }
        return colors.size;
      } finally {
        URL.revokeObjectURL(url);
      }
    }, file);
    expect(colors).toBeGreaterThan(10);
  }
});

test("switching themes redraws existing diagrams in the new palette", async ({ page }) => {
  await openTranscript(page);
  const image = diagrams(page).nth(1).locator("img.md-diagram-image");
  await expect(image).toBeVisible();
  const background = async () => image.evaluate((element: HTMLImageElement) =>
    /background-color: (#[0-9a-f]{6})/.exec(decodeURIComponent(element.src))?.[1] ?? "");
  const codeBackground = () => page.evaluate(() => {
    const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--code-bg").trim();
    context.fillRect(0, 0, 1, 1);
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return `#${[r, g, b].map((channel) => channel!.toString(16).padStart(2, "0")).join("")}`;
  });
  const dark = await background();
  expect(dark).toBe(await codeBackground());
  await page.evaluate(() => (window as unknown as { mermaidSetTheme(theme: string): void }).mermaidSetTheme("light"));
  await expect.poll(background).not.toBe(dark);
  expect(await background()).toBe(await codeBackground());
  // It never fell back to source while redrawing.
  await expect(diagrams(page).nth(1)).toHaveAttribute("data-diagram-state", "rendered");
});

test("every supported diagram type renders", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 4_000 });
  await openTranscript(page, "?gallery");
  const names = ["Flowchart", "Sequence Diagram", "State Diagram", "Class Diagram", "Entity Relationship Diagram", "Gantt Chart",
    "Git Graph", "Mind Map", "Timeline", "Pie Chart", "Architecture Diagram"];
  await expect(diagrams(page)).toHaveCount(names.length);
  for (const [index, name] of names.entries()) {
    await diagrams(page).nth(index).scrollIntoViewIfNeeded();
    await expect(diagrams(page).nth(index), name).toHaveAttribute("data-diagram-state", "rendered", { timeout: 20_000 });
    await expect(diagrams(page).nth(index).getByRole("img", { name })).toBeVisible();
  }
  if (EVIDENCE_DIR) await page.screenshot({ path: join(EVIDENCE_DIR, "gallery-desktop-dark.png"), fullPage: true });
});

test("rendering a diagram above the viewport keeps the reader's place", async ({ page }) => {
  await openTranscript(page, "?long");
  const diagram = diagrams(page).first();
  await scrollReaderTo(page, "That is everything.");
  await page.waitForTimeout(500);
  // Far above the reader, the diagram has not been drawn.
  await expect(diagram).toHaveAttribute("data-diagram-state", "pending");
  // Scrolled to just below it, it renders above the viewport, and the text in view stays put.
  const text = "Later paragraph 15 explains one more detail of the review.";
  await scrollReaderTo(page, text);
  const anchor = page.getByText(text, { exact: true });
  const start = (await anchor.boundingBox())!.y;
  await expect(diagram).toHaveAttribute("data-diagram-state", "rendered");
  await expect(diagram.locator("img")).toHaveJSProperty("complete", true);
  await page.waitForTimeout(300);
  expect(Math.abs((await anchor.boundingBox())!.y - start)).toBeLessThanOrEqual(2);
});

for (const theme of ["dark", "light"] as const) {
  for (const [label, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", PHONE]] as const) {
    test(`diagrams fit the transcript without page overflow on ${label} in the ${theme} theme`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await openTranscript(page, `?theme=${theme}`);
      await expect(rendered(page).nth(1)).toBeVisible();
      for (const diagram of await rendered(page).all()) {
        await expectNoHorizontalOverflow(diagram, "A diagram block");
        const [image, block] = await Promise.all([diagram.locator("img").boundingBox(), diagram.boundingBox()]);
        expect(image!.width).toBeLessThanOrEqual(block!.width);
      }
      await expectPageNoHorizontalOverflow(page);
      await evidence(page, `transcript-${label}-${theme}`);
      if (label === "phone") {
        await diagrams(page).nth(1).getByRole("button", { name: "Expand Diagram" }).click();
        const dialog = page.getByRole("dialog", { name: "Flowchart" });
        await expect(dialog.getByRole("img", { name: "Flowchart" })).toBeVisible();
        await expectPageNoHorizontalOverflow(page);
        await expect(dialog.getByRole("button", { name: "Fit to View" })).toBeInViewport();
        await evidence(page, `viewer-phone-${theme}`);
      }
    });
  }
}

test("a diagram with a long title keeps the viewer's controls on screen on a phone", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await openTranscript(page, "?titled");
  const name = /^Flowchart: How a change moves from a claimed issue/;
  const diagram = rendered(page).first();
  await expect(diagram.getByRole("img", { name })).toBeVisible();
  await diagram.getByRole("button", { name: "Expand Diagram" }).click();
  const dialog = page.getByRole("dialog", { name: "Flowchart" });
  await expect(dialog.getByRole("img", { name })).toBeVisible();
  for (const control of ["Copy Source", "Download", "Zoom In", "Fit to View", "Done"]) {
    await expect(dialog.getByRole("button", { name: control })).toBeInViewport({ ratio: 1 });
  }
  await expectPageNoHorizontalOverflow(page);
  await evidence(page, "viewer-titled-phone-dark");
});

test("diagrams a reader closes before they are drawn are dropped from the renderer's queue", async ({ page }) => {
  // Tall enough that every gallery diagram asks to be drawn at once.
  await page.setViewportSize({ width: 1440, height: 9_000 });
  const queue = () => page.evaluate(() =>
    (window as unknown as { mermaidQueue(): { pending: number; rendered: number } }).mermaidQueue());
  // Hold the renderer's script until the transcript closes, so every diagram is still waiting.
  let releaseRenderer!: () => void;
  const held = new Promise<void>((resolve) => { releaseRenderer = resolve; });
  await page.route(/mermaid-frame[^/]*\.js/, async (route) => {
    await held;
    await route.continue();
  });
  await openTranscript(page, "?gallery&closable");
  await expect.poll(async () => (await queue()).pending).toBeGreaterThan(3);
  await page.getByRole("button", { name: "Close Transcript" }).click();
  // The released diagrams leave the queue at once, while the renderer is still held: only the one
  // it had already started on remains.
  await expect.poll(async () => (await queue()).pending).toBe(1);
  const atClose = await queue();
  releaseRenderer();
  await expect.poll(async () => (await queue()).pending).toBe(0);
  // Only the diagram already being drawn when the transcript closed is finished.
  expect((await queue()).rendered - atClose.rendered).toBeLessThanOrEqual(1);
});

/* ------------------------------------------------------------------------------------------------
 * Streaming replies, in an Assistant thread and in a session.
 * ---------------------------------------------------------------------------------------------- */

const streamPaths = {
  assistant: viewPath({ name: "assistants", threadId: "thr_triage" }),
  session: viewPath({ name: "session", id: "sess-triage" }),
};
const reply = (page: Page) => page.locator(".tl-agent-msg .md");

async function stream(page: Page, text: string, settle = false) {
  await page.evaluate(({ text, settle }) => {
    (window as unknown as { assistantsReplyChunk(text: string, settle: boolean): void }).assistantsReplyChunk(text, settle);
  }, { text, settle });
}

for (const surface of ["assistant", "session"] as const) {
  test(`a streamed diagram renders once its fence closes, while the ${surface} reply is still streaming`, async ({ page }) => {
    await page.goto(`/assistants-e2e.html?streaming-reply&path=${encodeURIComponent(streamPaths[surface])}`);
    await expect(page.getByText("What did you find in the tracker review?", { exact: true })).toBeVisible();
    const notices = reply(page).locator(".md-diagram-notice");

    await stream(page, "The plan:\n\n```mermaid\nflowchart LR\n  Claim[Claim");
    await expect(reply(page).locator("pre code")).toContainText("Claim[Claim");
    await expect(reply(page).locator(".md-diagram")).toHaveCount(0);
    for (const chunk of ["] --> Build", "[Build]\n", "  Build --> Ship[Ship]", "\n``", "`"]) {
      await stream(page, chunk);
      await expect(reply(page).locator(".md-diagram")).toHaveCount(0);
      await expect(notices).toHaveCount(0);
    }
    await stream(page, "\n\nThen a second one:\n\n```mermaid\nsequenceDiagram\n  Author->>Reviewer: Ask");
    const first = reply(page).locator(".md-diagram").first();
    await expect(first).toHaveAttribute("data-diagram-state", "rendered");
    await expect(first.getByRole("img", { name: "Flowchart" })).toBeVisible();
    await expect(reply(page).locator(".md-streaming-caret")).toBeVisible();
    await evidence(page, `streaming-${surface}-desktop-light`);
    await expect(reply(page).locator(".md-diagram")).toHaveCount(1);
    await expect(notices).toHaveCount(0);

    // The first diagram's image survives text streaming into the rest of the reply.
    await first.locator("img").evaluate((image) => { (image as HTMLImageElement & { kept?: boolean }).kept = true; });
    await stream(page, "\n  Reviewer-->>Author: Answer\n```\n\nDone.");
    await expect(reply(page).locator('.md-diagram[data-diagram-state="rendered"]')).toHaveCount(2);
    expect(await first.locator("img").evaluate((image) => (image as HTMLImageElement & { kept?: boolean }).kept === true)).toBe(true);
    await stream(page, "", true);
    await expect(reply(page).locator('.md-diagram[data-diagram-state="rendered"]')).toHaveCount(2);
    await expect(notices).toHaveCount(0);
  });
}

test("a streamed diagram inside a quote renders once its fence closes, and an unfinished one shows no error", async ({ page }) => {
  await page.goto(`/assistants-e2e.html?streaming-reply&path=${encodeURIComponent(streamPaths.assistant)}`);
  await expect(page.getByText("What did you find in the tracker review?", { exact: true })).toBeVisible();
  const notices = reply(page).locator(".md-diagram-notice");
  for (const chunk of ["Quoted:\n\n> ```mer", "maid\n", "> flowchart LR\n", ">   Claim --> Ship\n", "> ``", "`"]) {
    await stream(page, chunk);
    await page.waitForTimeout(100);
    await expect(reply(page).locator(".md-diagram")).toHaveCount(0);
    await expect(notices).toHaveCount(0);
  }
  await stream(page, "\n\nStill writing");
  const diagram = reply(page).locator(".md-diagram");
  await expect(diagram).toHaveAttribute("data-diagram-state", "rendered");
  await expect(diagram.getByRole("img", { name: "Flowchart" })).toBeVisible();
  await expect(reply(page).locator(".md-streaming-caret")).toBeVisible();
  await expect(notices).toHaveCount(0);
});

test("a fence-like code line in a quote does not close a streaming diagram", async ({ page }) => {
  await page.goto(`/assistants-e2e.html?streaming-reply&path=${encodeURIComponent(streamPaths.assistant)}`);
  await expect(page.getByText("What did you find in the tracker review?", { exact: true })).toBeVisible();
  const notices = reply(page).locator(".md-diagram-notice");
  // Four spaces past the quote marker: CommonMark reads this line as code, so the fence stays open.
  for (const chunk of ["Quoted:\n\n> ```mermaid\n> flowchart LR\n>   Claim --> Ship\n", ">     ```\n", "> More"]) {
    await stream(page, chunk);
    await page.waitForTimeout(150);
    await expect(reply(page).locator(".md-diagram")).toHaveCount(0);
    await expect(notices).toHaveCount(0);
  }
});

test("a diagram in a reply with CRLF line endings renders once its fence closes, while still streaming", async ({ page }) => {
  await page.goto(`/assistants-e2e.html?streaming-reply&path=${encodeURIComponent(streamPaths.session)}`);
  await expect(page.getByText("What did you find in the tracker review?", { exact: true })).toBeVisible();
  const notices = reply(page).locator(".md-diagram-notice");
  for (const chunk of ["The plan:\r\n\r\n```mermaid\r\nflowchart LR\r\n", "  Claim --> Ship\r\n", "```"]) {
    await stream(page, chunk);
    await page.waitForTimeout(100);
    await expect(reply(page).locator(".md-diagram")).toHaveCount(0);
  }
  await stream(page, "\r\n\r\nStill writing");
  const diagram = reply(page).locator(".md-diagram");
  await expect(diagram).toHaveAttribute("data-diagram-state", "rendered");
  await expect(diagram.getByRole("img", { name: "Flowchart" })).toBeVisible();
  await expect(reply(page).locator(".md-streaming-caret")).toBeVisible();
  await expect(notices).toHaveCount(0);
});

const HOSTILE_SVG =`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100%" viewBox="0 0 320.5 200" aria-roledescription="flowchart-v2" style="max-width: 320px;" onload="alert(1)">
<title>Release Flow</title><desc>How a change ships.</desc>
<style>@import url(https://example.com/a.css); .node { fill: url(https://example.com/x) }</style>
<style>.edge { stroke: #888; marker-end: url(#arrow) }</style>
<script>alert(1)</script>
<defs><marker id="arrow"><path d="M0,0 L10,5 L0,10z"/></marker></defs>
<a href="https://example.com"><text>Link</text></a>
<image href="https://example.com/track.png" width="10" height="10"/>
<image href="data:image/png;base64,AAAA" width="10" height="10"/>
<use xlink:href="https://example.com/sprite.svg#x"/>
<use href="#arrow"/>
<rect width="10" height="10" fill="url(https://example.com/x)" style="fill: u\\72 l(https://example.com/y)"/>
<rect width="10" height="10" fill="url(#arrow)" onclick="alert(1)"/>
<foreignObject width="10" height="10"><img src="https://example.com/x.png"/><iframe src="https://example.com"></iframe></foreignObject>
<animate attributeName="href" to="javascript:alert(1)"/>
<set attributeName="onmouseover" to="alert(1)"/>
<text x="1" y="1">Deploy</text>
</svg>`;

/* ------------------------------------------------------------------------------------------------
 * The SVG sanitizer, against a real DOM and DOMPurify.
 * ---------------------------------------------------------------------------------------------- */

type Sanitized = { ok: true; diagram: { svg: string; width: number; height: number; type: string; title: string; description: string } }
  | { ok: false; reason: string };

async function sanitize(page: Page, markup: string, background = "#101418"): Promise<Sanitized> {
  return page.evaluate(({ markup, background }) =>
    (window as unknown as { mermaidSanitize(markup: string, background: string): Sanitized }).mermaidSanitize(markup, background),
  { markup, background });
}

async function openSanitizer(page: Page) {
  await page.goto("/mermaid-diagrams-e2e.html?plain&sanitize");
  await page.waitForFunction(() => "mermaidSanitize" in window);
}

test("sanitizing a hostile SVG keeps only drawing that loads nothing", async ({ page }) => {
  await openSanitizer(page);
  const result = await sanitize(page, HOSTILE_SVG);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const { svg, width, height, type, title, description } = result.diagram;
  expect([width, height]).toEqual([321, 200]);
  expect(type).toBe("flowchart-v2");
  expect(title).toBe("Release Flow");
  expect(description).toBe("How a change ships.");
  expect(svg).toMatch(/width="321"/);
  expect(svg).toMatch(/background-color: #101418/);
  expect(svg).toContain("Deploy");
  expect(svg).not.toMatch(/<use[\s>]/);
  expect(svg).toMatch(/fill="url\(#arrow\)"/);
  expect(svg).toMatch(/marker-end: url\(#arrow\)/);
  expect(svg).toContain("data:image/png;base64,AAAA");
  for (const forbidden of [/example\.com/, /<script/i, /onload|onclick|onmouseover/i, /javascript:/i, /<a[\s>]/i,
    /<img/i, /<iframe/i, /<animate/i, /<set[\s>]/i, /@import/i]) {
    expect(svg).not.toMatch(forbidden);
  }
});

test("sanitizing drops a reference that only looks like a fragment behind a non-CSS space", async ({ page }) => {
  await openSanitizer(page);
  const markup = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30">
<style>.a { fill: url( #g) } .b { stroke: url(" #g") }</style>
<defs><linearGradient id="g"/></defs>
<rect class="a" width="10" height="10" fill="url( #g)" style="stroke: url(' #g')"/>
<use href=" #g"/>
<rect class="keep" width="10" height="10" fill="url( #g)"/>
<rect class="escaped" width="10" height="10" fill="url(\\&quot;#g)" style="stroke: url(\\22 #g)"/>
</svg>`;
  const result = await sanitize(page, markup);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  // The serialized SVG is what an exported file holds and what opens with no policy around it.
  expect(result.diagram.svg).not.toMatch(/[  ]/);
  expect(result.diagram.svg).not.toMatch(/<use[\s>]/);
  expect(result.diagram.svg).not.toMatch(/url\(\s*["']?\s*[^#\s"'][^)]*#g/);
  expect(result.diagram.svg).toMatch(/class="keep"[^>]*fill="url\( #g\)"|fill="url\( #g\)"[^>]*class="keep"/);
  // An escaped quote is part of the address, so `"#g` is a relative path, not a fragment.
  const escaped = /<rect[^>]*class="escaped"[^>]*>/.exec(result.diagram.svg)?.[0] ?? "";
  expect(escaped).toContain('class="escaped"');
  expect(escaped).not.toMatch(/fill=|style=/);
});

test("sanitizing refuses markup that is not one sized SVG, or is too large to show", async ({ page }) => {
  await openSanitizer(page);
  expect(await sanitize(page, "<div>hi</div>")).toEqual({ ok: false, reason: "Mermaid produced no diagram." });
  expect(await sanitize(page, `<svg xmlns="http://www.w3.org/2000/svg"></svg>`))
    .toEqual({ ok: false, reason: "Mermaid produced an empty diagram." });
  expect(await sanitize(page, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20000 10"></svg>`))
    .toEqual({ ok: false, reason: "This diagram is too large to show." });
  expect(await sanitize(page, "x".repeat(2_000_001))).toEqual({ ok: false, reason: "This diagram is too complex to show." });
  const sized = await sanitize(page, `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"></svg>`, "red;x:url(y)");
  expect(sized.ok && sized.diagram.width).toBe(40);
  expect(sized.ok && sized.diagram.svg).toMatch(/background-color: #ffffff/);
});
