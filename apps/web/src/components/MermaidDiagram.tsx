import React, {
  Component,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ErrorInfo,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { RenderedMermaidDiagram } from "../mermaid-config.js";
import {
  cachedMermaidDiagram,
  mermaidFileName,
  mermaidPaletteFor,
  mermaidPngBlob,
  mermaidSvgBlob,
  mermaidSvgDataUrl,
  mermaidThemeSnapshot,
  requestMermaidDiagram,
  subscribeMermaidTheme,
  type MermaidRenderResult,
} from "../mermaid-diagrams.js";
import { MAX_ZOOM, STEP_ZOOM } from "../artifact-gallery-gestures.js";
import { requestBlobDownload } from "../transcript-download.js";
import { CopyButton } from "./common.js";
import { Modal } from "./Modal.js";
import { MenuItem, MenuSurface } from "./Menu.js";
import { useAccessibleMenu } from "./interactions.js";
import { useFeedback } from "./FeedbackProvider.js";
import { SegmentedControl } from "./ui/ChoiceControls.js";
import { ZoomableImage, type ZoomControls } from "./ZoomableImage.js";
import { DownloadIcon, Maximize2Icon, Minimize2Icon, PlusIcon } from "./Icons.js";

export const MERMAID_DIAGRAM_COPY = {
  view: "Diagram View",
  diagram: "Diagram",
  source: "Source",
  copySource: "Copy Source",
  expand: "Expand Diagram",
  download: "Download",
  downloadSvg: "Download SVG",
  downloadPng: "Download PNG",
  zoomIn: "Zoom In",
  fit: "Fit to View",
  done: "Done",
  failed: (reason: string) => `Couldn't render this diagram. ${reason} Its source is shown instead.`,
  sourceIntro: "Mermaid source:",
  pngFailed: "Couldn't create the PNG.",
  svgFailed: "Couldn't create the SVG.",
} as const;

/** How far an arrow key moves a zoomed diagram: the image moves opposite to the way the reader looks. */
const PAN_STEP = 48;
const PAN_KEYS: Readonly<Record<string, [number, number]>> = {
  ArrowLeft: [PAN_STEP, 0],
  ArrowRight: [-PAN_STEP, 0],
  ArrowUp: [0, PAN_STEP],
  ArrowDown: [0, -PAN_STEP],
};

/** Mermaid's `aria-roledescription` for each diagram type, as the name a person reads. */
const DIAGRAM_NAMES: ReadonlyArray<[RegExp, string]> = [
  [/^flowchart|^graph/i, "Flowchart"],
  [/^sequence/i, "Sequence Diagram"],
  [/^class/i, "Class Diagram"],
  [/^state/i, "State Diagram"],
  [/^er$|^entity/i, "Entity Relationship Diagram"],
  [/^gantt/i, "Gantt Chart"],
  [/^git/i, "Git Graph"],
  [/^mindmap/i, "Mind Map"],
  [/^timeline/i, "Timeline"],
  [/^pie/i, "Pie Chart"],
  [/^architecture/i, "Architecture Diagram"],
  [/^journey/i, "User Journey"],
  [/^quadrant/i, "Quadrant Chart"],
  [/^xychart/i, "XY Chart"],
  [/^sankey/i, "Sankey Diagram"],
  [/^block/i, "Block Diagram"],
  [/^packet/i, "Packet Diagram"],
  [/^kanban/i, "Kanban Board"],
  [/^requirement/i, "Requirement Diagram"],
  [/^c4/i, "C4 Diagram"],
  [/^radar/i, "Radar Chart"],
  [/^treemap/i, "Treemap"],
];

export function mermaidDiagramName(type: string): string {
  return DIAGRAM_NAMES.find(([pattern]) => pattern.test(type))?.[1] ?? "Diagram";
}

/** The image's name: the diagram's own title when it declares one, after what kind it is. */
export function mermaidDiagramLabel(diagram: Pick<RenderedMermaidDiagram, "type" | "title">): string {
  const name = mermaidDiagramName(diagram.type);
  return diagram.title ? `${name}: ${diagram.title}` : name;
}

function useMermaidPalette() {
  const snapshot = useSyncExternalStore(subscribeMermaidTheme, mermaidThemeSnapshot, () => "dark|");
  return useMemo(() => mermaidPaletteFor(snapshot), [snapshot]);
}

/**
 * The element `element` scrolls in. A transcript scrolls in its own pane, which clips what lies
 * beyond it before the viewport's margin is applied, so the margin must be the pane's.
 */
function scrollParent(element: Element): Element | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return node;
  }
  return null;
}

/** True once the block is within a screen or so of its scrolling pane; it never turns false again. */
function useNearViewport(ref: { current: Element | null }): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const element = ref.current;
    if (near || !element) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setNear(true);
        observer.disconnect();
      }
    }, { root: scrollParent(element), rootMargin: "800px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [near, ref]);
  return near;
}

function DiagramDownloadMenu({ diagram, inline = false }: { diagram: RenderedMermaidDiagram; inline?: boolean }) {
  const [open, setOpen] = useState(false);
  const menu = useAccessibleMenu(open, setOpen, "diagram-download");
  const { showToast } = useFeedback();
  const finish = () => {
    menu.triggerRef.current?.focus();
    menu.close(false);
  };
  const downloadSvg = () => {
    finish();
    mermaidSvgBlob(diagram).then(
      (blob) => requestBlobDownload(blob, mermaidFileName(diagram, "svg")),
      () => showToast(MERMAID_DIAGRAM_COPY.svgFailed, { tone: "error" }),
    );
  };
  const downloadPng = () => {
    finish();
    mermaidPngBlob(diagram).then(
      (blob) => requestBlobDownload(blob, mermaidFileName(diagram, "png")),
      () => showToast(MERMAID_DIAGRAM_COPY.pngFailed, { tone: "error" }),
    );
  };
  return (
    <>
      <button
        ref={menu.triggerRef}
        type="button"
        className="icon-btn sm"
        aria-label={MERMAID_DIAGRAM_COPY.download}
        title={MERMAID_DIAGRAM_COPY.download}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menu.menuId : undefined}
        onClick={menu.toggle}
        onKeyDown={menu.onTriggerKeyDown}
      >
        <DownloadIcon size={16} />
      </button>
      {open && (
        <MenuSurface
          surfaceRef={menu.menuRef}
          anchor={{ trigger: menu.triggerRef }}
          id={menu.menuId}
          label={MERMAID_DIAGRAM_COPY.download}
          align="end"
          inline={inline}
          onDismiss={() => menu.close(true)}
          onKeyDown={menu.onMenuKeyDown}
        >
          <MenuItem onClick={downloadSvg}>{MERMAID_DIAGRAM_COPY.downloadSvg}</MenuItem>
          <MenuItem onClick={downloadPng}>{MERMAID_DIAGRAM_COPY.downloadPng}</MenuItem>
        </MenuSurface>
      )}
    </>
  );
}

/**
 * The expanded viewer: the diagram fitted to a full dialog (a full-height sheet on phones), zoomed
 * with the wheel, a pinch, a double click or tap, the toolbar, + and -; dragged, or moved with the
 * arrow keys, to pan once zoomed; and returned to fit with Fit to View or 0. Its heading names the
 * kind of diagram, never the diagram's own title, which may be long; the image carries both.
 */
function MermaidDiagramViewer({ diagram, source, onClose, returnFocusRef }: {
  diagram: RenderedMermaidDiagram;
  source: string;
  onClose: () => void;
  returnFocusRef: { current: HTMLElement | null };
}) {
  const zoomRef = useRef<ZoomControls | null>(null);
  const label = mermaidDiagramLabel(diagram);
  const zoom = (factor: number) => zoomRef.current?.zoomBy(factor);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const pan = PAN_KEYS[event.key];
    if (event.key === "+" || event.key === "=") zoom(STEP_ZOOM);
    else if (event.key === "-") zoom(1 / STEP_ZOOM);
    else if (event.key === "0") zoomRef.current?.fit();
    else if (pan && !(event.target instanceof Element && event.target.closest('[role="menu"]'))) zoomRef.current?.panBy(...pan);
    else return;
    event.preventDefault();
  };
  return (
    <Modal
      title={mermaidDiagramName(diagram.type)}
      onClose={onClose}
      size="full"
      phoneSheet="full"
      className="md-diagram-viewer"
      returnFocusRef={returnFocusRef}
      onKeyDown={onKeyDown}
      headerActions={(
        <>
          <CopyButton text={source} iconOnly ariaLabel={MERMAID_DIAGRAM_COPY.copySource} className="icon-btn" />
          <DiagramDownloadMenu diagram={diagram} inline />
        </>
      )}
      footer={(
        <>
          <div className="md-diagram-zoom" role="group" aria-label="Zoom">
            <button type="button" className="icon-btn" aria-label={MERMAID_DIAGRAM_COPY.zoomIn} title={MERMAID_DIAGRAM_COPY.zoomIn}
              aria-keyshortcuts="+" onClick={() => zoom(STEP_ZOOM)}>
              <PlusIcon />
            </button>
            <button type="button" className="btn" aria-keyshortcuts="0" onClick={() => zoomRef.current?.fit()}>
              <Minimize2Icon size={16} />{MERMAID_DIAGRAM_COPY.fit}
            </button>
          </div>
          <button type="button" className="btn md-diagram-done" autoFocus onClick={onClose}>{MERMAID_DIAGRAM_COPY.done}</button>
        </>
      )}
    >
      <ZoomableImage
        src={mermaidSvgDataUrl(diagram.svg)}
        alt={label}
        controlsRef={zoomRef}
        wheel="always"
        zoomControls={false}
        // A wide diagram fitted to a phone shrinks far below its own size; allow zooming until its
        // text is several times larger than drawn, at most 40x.
        maxZoom={(fit) => Math.min(40, Math.max(MAX_ZOOM, 3 / fit))}
        className="md-diagram-stage"
      />
    </Modal>
  );
}

/** A tall diagram shows at most this high inline; Expand shows it whole. */
export const MERMAID_INLINE_MAX_HEIGHT = 560;

/**
 * The inline image's size: its own, scaled down to fit the height cap. Given as attributes, it
 * reserves the image's box before it decodes, so rendering never moves the transcript twice; CSS
 * then narrows it to the column, keeping its proportions.
 */
export function mermaidInlineSize(diagram: Pick<RenderedMermaidDiagram, "width" | "height">): { width: number; height: number } {
  const scale = Math.min(1, MERMAID_INLINE_MAX_HEIGHT / diagram.height);
  // Rounding a thin diagram's width up can push its decoded height past the cap. Reserve
  // exactly the aspect ratio that CSS height:auto will paint, so decoding cannot move the footer.
  const scaledWidth = diagram.width * scale;
  const width = scaledWidth < 1 ? scaledWidth : Math.floor(scaledWidth);
  return { width, height: diagram.height * width / diagram.width };
}

type View = "diagram" | "source";

function SourceBlock({ source }: { source: string }) {
  return <pre><code>{source}{source ? "\n" : null}</code></pre>;
}

/**
 * A completed ```` ```mermaid ```` fence (#5305). Until it is rendered (and for good, if it cannot
 * be) it reads as the code block it is. Rendered, it shows the diagram as an image, sized to the
 * conversation and never wider, with Diagram and Source views, Copy Source, Download and Expand.
 * The Markdown text it came from is never changed: Copy Source copies it exactly.
 */
function MermaidDiagramBlock({ source }: { source: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const near = useNearViewport(rootRef);
  const palette = useMermaidPalette();
  const [view, setView] = useState<View>("diagram");
  const [expanded, setExpanded] = useState(false);
  const expandRef = useRef<HTMLButtonElement>(null);
  const describedId = useId();
  const key = `${palette.key}\u0000${source}`;
  const [settled, setSettled] = useState<{ key: string; result: MermaidRenderResult } | null>(null);
  const result = cachedMermaidDiagram(source, palette) ?? (settled?.key === key ? settled.result : undefined);
  // While a theme change re-renders it, the diagram keeps showing in its previous palette rather
  // than falling back to its source for a moment.
  const shown = useRef<{ source: string; diagram: RenderedMermaidDiagram } | null>(null);
  if (result?.status === "rendered") shown.current = { source, diagram: result.diagram };
  else if (shown.current?.source !== source) shown.current = null;
  const diagram = result?.status === "rendered" ? result.diagram : result ? null : shown.current?.diagram ?? null;

  useEffect(() => {
    if (result || !near) return;
    let current = true;
    const request = requestMermaidDiagram(source, palette);
    void request.promise.then((next) => {
      if (current && next) setSettled({ key, result: next });
    });
    // Unmounted, or drawn in a palette no longer shown: the render is dropped if it has not started.
    return () => {
      current = false;
      request.release();
    };
  }, [key, near, palette, result, source]);

  const state = diagram ? (view === "source" ? "source" : "rendered") : result?.status === "failed" ? "failed" : "pending";
  return (
    <div ref={rootRef} className="md-code-block md-diagram" data-diagram-state={state}>
      <div className="md-code-head">
        <span className="md-code-lang">mermaid</span>
        {diagram && (
          <SegmentedControl
            className="sm"
            label={MERMAID_DIAGRAM_COPY.view}
            value={view}
            onChange={setView}
            options={[
              { value: "diagram", label: MERMAID_DIAGRAM_COPY.diagram },
              { value: "source", label: MERMAID_DIAGRAM_COPY.source },
            ]}
          />
        )}
        <div className="md-code-actions">
          <CopyButton text={source} iconOnly ariaLabel={MERMAID_DIAGRAM_COPY.copySource} className="icon-btn sm" />
          {diagram && <DiagramDownloadMenu diagram={diagram} />}
          {diagram && (
            <button ref={expandRef} type="button" className="icon-btn sm" aria-label={MERMAID_DIAGRAM_COPY.expand}
              title={MERMAID_DIAGRAM_COPY.expand} aria-haspopup="dialog" onClick={() => setExpanded(true)}>
              <Maximize2Icon size={16} />
            </button>
          )}
        </div>
      </div>
      {result?.status === "failed" && (
        <p className="md-diagram-notice">{MERMAID_DIAGRAM_COPY.failed(result.reason)}</p>
      )}
      {diagram && view === "diagram" ? (
        <div className="md-diagram-figure" onClick={() => setExpanded(true)}>
          <img
            className="md-diagram-image"
            src={mermaidSvgDataUrl(diagram.svg)}
            {...mermaidInlineSize(diagram)}
            alt={mermaidDiagramLabel(diagram)}
            aria-describedby={describedId}
            decoding="async"
            draggable={false}
          />
          <div className="sr-only" id={describedId}>
            {diagram.description && <p>{diagram.description}</p>}
            <p>{MERMAID_DIAGRAM_COPY.sourceIntro}</p>
            <p>{source}</p>
          </div>
        </div>
      ) : (
        <SourceBlock source={source} />
      )}
      {expanded && diagram && (
        <MermaidDiagramViewer diagram={diagram} source={source} returnFocusRef={expandRef} onClose={() => setExpanded(false)} />
      )}
    </div>
  );
}

/** A failure while drawing the block leaves its source readable and the rest of the message intact. */
class DiagramBoundary extends Component<{ source: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("A Mermaid diagram failed to display.", error, info.componentStack);
  }

  override componentDidUpdate(previous: { source: string }): void {
    if (this.state.failed && previous.source !== this.props.source) this.setState({ failed: false });
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="md-code-block md-diagram" data-diagram-state="failed">
        <div className="md-code-head">
          <span className="md-code-lang">mermaid</span>
          <div className="md-code-actions">
            <CopyButton text={this.props.source} iconOnly ariaLabel={MERMAID_DIAGRAM_COPY.copySource} className="icon-btn sm" />
          </div>
        </div>
        <SourceBlock source={this.props.source} />
      </div>
    );
  }
}

/** Memoized on the exact source: text streaming in elsewhere in the reply never redraws it. */
export const MermaidDiagram = React.memo(function MermaidDiagram({ source }: { source: string }) {
  return (
    <DiagramBoundary source={source}>
      <MermaidDiagramBlock source={source} />
    </DiagramBoundary>
  );
});
