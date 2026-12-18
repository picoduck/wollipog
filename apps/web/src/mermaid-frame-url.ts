// Vite builds the renderer frame's script as a bundle of its own (the `worker` build, one classic
// IIFE script), so it shares no chunk with the app: loading it in the frame can never evaluate
// application code there (#5305). The development server, which serves workers unbundled as
// modules, serves the same entry bundled at `MERMAID_FRAME_DEV_PATH` instead (`mermaid-frame-dev.ts`).
import url from "./mermaid-frame.ts?worker&url";

export const MERMAID_FRAME_SCRIPT_URL: string = import.meta.env.DEV ? "/@wollipog/mermaid-frame.js" : url;
