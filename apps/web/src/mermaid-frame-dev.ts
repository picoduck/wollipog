import { build, type Plugin } from "vite";

/** Where the development server serves the Mermaid renderer frame's script (#5305). */
export const MERMAID_FRAME_DEV_PATH = "/@wollipog/mermaid-frame.js";

/**
 * The Mermaid renderer frame's script, for the development server (#5305).
 *
 * The frame is sandboxed to an opaque origin, so it runs one classic script: a module script from
 * the app would need CORS, and the development server serves workers as modules, unbundled.
 * Production builds the same entry as an IIFE `worker` bundle; this serves that build's equivalent,
 * bundled on first request and again after its sources change.
 */
export function mermaidFrameDevScript(entry: string): Plugin {
  let script: Promise<string> | null = null;
  const bundle = () => build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      minify: false,
      emptyOutDir: false,
      lib: { entry, formats: ["iife"], name: "wollipogMermaidFrame", fileName: () => "mermaid-frame.js" },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  }).then((output) => {
    const results = Array.isArray(output) ? output : [output];
    for (const result of results) {
      if (!("output" in result)) continue;
      const chunk = result.output.find((item) => item.type === "chunk");
      if (chunk && chunk.type === "chunk") return chunk.code;
    }
    throw new Error("The Mermaid renderer frame did not build.");
  });
  return {
    name: "wollipog-mermaid-frame-dev",
    apply: "serve",
    configureServer(server) {
      server.watcher.on("change", (file) => {
        if (/[\\/]src[\\/]mermaid-(?:frame|config|svg|layout)\.ts$/.test(file)) script = null;
      });
      server.middlewares.use(MERMAID_FRAME_DEV_PATH, (_request, response, next) => {
        script ??= bundle();
        script.then((code) => {
          response.setHeader("Content-Type", "text/javascript; charset=utf-8");
          response.setHeader("Cache-Control", "no-store");
          response.end(code);
        }, (error: unknown) => {
          script = null;
          next(error);
        });
      });
    },
  };
}
