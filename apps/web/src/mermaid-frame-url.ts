// Vite builds the renderer frame's module as a bundle of its own (the `worker` build), so it shares
// no chunk with the app: loading it in the frame can never evaluate application code there (#5305).
import url from "./mermaid-frame.ts?worker&url";

export const MERMAID_FRAME_SCRIPT_URL: string = url;
