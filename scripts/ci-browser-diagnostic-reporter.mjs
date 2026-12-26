import structuralClasses from "./remote-checkbox-classes.json" with { type: "json" };

const marker = "artifact-checkbox-diagnostic ";
const tags = new Set(["DIV", "SPAN", "INPUT", "LABEL", "BUTTON", "DIALOG", "SECTION", "MAIN", "ASIDE", "HEADER", "FOOTER", "SVG", "PATH", "other"]);
const roles = new Set(["dialog", "button", "checkbox", "region", "complementary", "alert", "status", "redacted"]);

const archiveMarker = "archive-scope-diagnostic ";
const archiveKeys = ["schema", "navigationCount", "snapshotAvailable", "sheetPresent", "listboxPresent",
  "triggerExpanded", "lastClosingEvent", "chooseScopeEntryMs", "failureMs"];
function archiveDiagnostic(line) {
  if (line.length > 1024) return;
  let value;
  try { value = JSON.parse(line.slice(archiveMarker.length)); } catch { return; }
  if (!value || typeof value !== "object" || Object.keys(value).length !== archiveKeys.length ||
      !archiveKeys.every((key) => Object.hasOwn(value, key)) || value.schema !== 1 ||
      !Number.isSafeInteger(value.navigationCount) || value.navigationCount < 0 || value.navigationCount > 10000 ||
      ![value.snapshotAvailable, value.sheetPresent, value.listboxPresent].every((item) => typeof item === "boolean") ||
      !["true", "false", "unavailable"].includes(value.triggerExpanded) ||
      !["none", "pointerdown", "focusin", "escape", "tab", "blur", "unavailable"].includes(value.lastClosingEvent) ||
      ![value.chooseScopeEntryMs, value.failureMs].every((item) => Number.isSafeInteger(item) && item >= 0 && item <= 86400000) ||
      value.failureMs < value.chooseScopeEntryMs) return;
  return Object.fromEntries(archiveKeys.map((key) => [key, value[key]]));
}

// GitHub's reporter records worker stdout but does not print it. Forward only this helper's
// bounded structural projection, including on timed-out attempts; never forward arbitrary output.
export default class BrowserDiagnosticReporter {
  serverLine = "";
  onStdOut(chunk, test) {
    // GitHub's reporter also hides server stdout. Keep only fixed Vite lifecycle markers;
    // never forward the line's paths, dependency names or other free-form payload.
    if (test) return;
    for (const character of String(chunk)) {
      if (character !== "\n") {
        this.serverLine = (this.serverLine + character).slice(-4096);
        continue;
      }
      const line = this.serverLine;
      this.serverLine = "";
      if (!line.includes("[WebServer]")) continue;
      const event = line.includes("optimized dependencies changed. reloading") ? "dependencies-reloaded"
        : line.includes("new dependencies optimized") ? "dependencies-optimized"
        : line.includes("page reload") ? "page-reload"
        : line.includes("ready in") ? "ready" : null;
      if (event) console.log("vite-dev-server-diagnostic " + JSON.stringify({ event }));
    }
  }
  onTestEnd(_test, result) {
    for (const line of result.stdout.map(String).join("").split("\n")) {
      if (line.startsWith(archiveMarker)) {
        const safe = archiveDiagnostic(line);
        if (safe) console.log(archiveMarker + JSON.stringify(safe));
        continue;
      }
      if (!line.startsWith(marker) || line.length > 2048) continue;
      let value;
      try { value = JSON.parse(line.slice(marker.length)); } catch { continue; }
      if (!value || !["slow", "failed"].includes(value.trigger)) continue;
      const roundTripMs = value.roundTripMs;
      if (roundTripMs !== "timed out" && !(Number.isSafeInteger(roundTripMs) && roundTripMs >= 0)) continue;
      const safe = { trigger: value.trigger, roundTripMs };
      if (value.unavailable === true) safe.unavailable = true;
      if (value.checkbox && typeof value.checkbox === "object") {
        const checkbox = {};
        for (const key of ["missing", "detached", "hidden", "disabled", "unstable", "intercepted"]) {
          if (typeof value.checkbox[key] === "boolean") checkbox[key] = value.checkbox[key];
        }
        const hit = value.checkbox.interceptor;
        if (hit && typeof hit === "object") checkbox.interceptor = {
          tagName: tags.has(hit.tagName) ? hit.tagName : null,
          role: roles.has(hit.role) ? hit.role : null,
          dataTestId: hit.dataTestId === "redacted" ? "redacted" : null,
        };
        if (checkbox.interceptor && Array.isArray(hit.structure)) {
          checkbox.interceptor.structure = hit.structure.slice(0, 4).map((node) => ({
            tagName: tags.has(node?.tagName) ? node.tagName : "other",
            classes: Array.isArray(node?.classes)
              ? [...new Set(node.classes.map((name) => structuralClasses.includes(name) ? name : "other"))].slice(0, 4) : [],
          }));
        }
        safe.checkbox = checkbox;
      }
      console.log(marker + JSON.stringify(safe));
    }
  }
}
