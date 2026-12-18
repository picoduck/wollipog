import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { DESKTOP_EXCLUDED_ASSETS, isDesktopBuild, stripManifestLink } from "./src/desktop-bundle.js";
import catalog from "./src/model-picker-catalog.json" with { type: "json" };
import { webviewTargets } from "./src/css-support.js";
import { precompressEmittedAssets } from "./src/precompressed-assets.js";
import { inboxEntryBudget } from "./src/entry-bundle-budget.js";
import { jsFloorGuard } from "./src/js-floor.js";
import { mermaidFrameDevScript } from "./src/mermaid-frame-dev.js";

const appRoot = dirname(fileURLToPath(import.meta.url));

// Keep production output compatible with the webviews supported by the desktop application rather
// than inheriting a moving Vite default.
//
// COMPUTED, not declared (#914). A hand-written list drifted silently for exactly as long as nobody
// checked it: a build target is not a validator, so the stylesheet adopted `:has()`, `color-mix()`,
// and container queries while the list still named versions that could parse none of them. Deriving
// it from `FEATURE_SUPPORT` means adopting a newer feature raises the floor in the same commit, and
// `css-support.test.ts` fails if the stylesheet uses anything that registry does not account for.
// `jsFloorGuard()` holds the emitted JavaScript to the same floor (#3213): the target lowers what it
// can and silently defers the rest, such as regex lookbehind, to a run-time SyntaxError.
export const WOLLIPOG_WEBVIEW_TARGETS = webviewTargets();

/**
 * §23.6 — the desktop bundle ships neither a service worker nor a web-app manifest.
 *
 * Both are copied out of `public/` into every build, and both are meaningless inside a Tauri
 * webview. Registration was already guarded on the `tauri.localhost` host in `pwa.ts`; this removes
 * the files themselves, and the `<link rel="manifest">` that would otherwise 404 on every launch.
 */
function excludePwaAssetsFromDesktop(): Plugin {
  // Taken from the RESOLVED config, not hardcoded to `dist`. A hardcoded path silently does nothing
  // whenever the output directory is anything else — including the directory the test that guards
  // this builds into, which is how the miss was found.
  let outDir = "";
  return {
    name: "wollipog-desktop-bundle",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root ?? dirname(fileURLToPath(import.meta.url)), config.build.outDir);
    },
    async closeBundle() {
      if (!isDesktopBuild(process.env)) return;
      for (const asset of DESKTOP_EXCLUDED_ASSETS) await rm(join(outDir, asset), { force: true });
      const indexPath = join(outDir, "index.html");
      await writeFile(indexPath, stripManifestLink(await readFile(indexPath, "utf8")));
    },
  };
}

/**
 * #2767 — write `.br` / `.gz` sidecars for the hashed assets, which the control plane serves to
 * browsers that accept them (see `precompressed-assets.ts` and the control plane's
 * `web-static.ts`).
 *
 * The desktop bundle gets them too: the webview ignores them, but the app also ships this
 * directory as its `web/` resource, which its control-plane sidecar serves to paired phones. Not
 * for the Playwright bundle, which `vite preview` serves without them. A watched build uses a
 * faster brotli level so a rebuild does not spend seconds per save; until a sidecar is written,
 * the file is served as is.
 */
function precompressAssets(mode: string): Plugin {
  return {
    name: "wollipog-precompress-assets",
    apply: "build",
    async writeBundle(output, bundle) {
      if (mode === "production-e2e" || !output.dir) return;
      await precompressEmittedAssets(output.dir, Object.keys(bundle), this.meta.watchMode ? 9 : 11);
    },
  };
}

// Keep this name stable so operators can deliver presentation-only updates between app releases.
function modelPickerCatalog(): Plugin {
  return {
    name: "wollipog-model-picker-catalog",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "model-picker-catalog.json", source: JSON.stringify(catalog) });
    },
  };
}

// The control plane runs separately (default http://127.0.0.1:4317). The web app
// talks to it directly over CORS + websocket; override via VITE_CONTROL_PLANE_*.
export default defineConfig(({ mode }) => ({
  plugins: [react(), modelPickerCatalog(), inboxEntryBudget(), jsFloorGuard(), excludePwaAssetsFromDesktop(), precompressAssets(mode),
    mermaidFrameDevScript(resolve(appRoot, "src/mermaid-frame.ts"))],
  // The Mermaid renderer frame's script is the only "worker" bundle (#5305): one classic script that
  // shares nothing with the application's chunks. The frame is sandboxed to an opaque origin, which
  // cannot load module scripts from the app without CORS; a classic script needs none.
  worker: {
    format: "iife",
  },
  build: {
    target: WOLLIPOG_WEBVIEW_TARGETS,
    cssTarget: WOLLIPOG_WEBVIEW_TARGETS,
    ...(mode === "same-origin-dev" ? { emptyOutDir: false } : {}),
    ...(mode === "production-e2e" ? {
      outDir: "dist-e2e",
      rolldownOptions: {
        input: {
          inboxApp: resolve(appRoot, "index.html"),
          timelineReflow: resolve(appRoot, "timeline-reflow-e2e.html"),
          settingsRows: resolve(appRoot, "settings-rows-e2e.html"),
          xtermSmoke: resolve(appRoot, "xterm-smoke-e2e.html"),
        },
      },
    } : {}),
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
}));
