import structuralClasses from "./remote-checkbox-classes.json" with { type: "json" };

const marker = "artifact-checkbox-diagnostic ";
const tags = new Set(["DIV", "SPAN", "INPUT", "LABEL", "BUTTON", "DIALOG", "SECTION", "MAIN", "ASIDE", "HEADER", "FOOTER", "SVG", "PATH", "other"]);
const roles = new Set(["dialog", "button", "checkbox", "region", "complementary", "alert", "status", "redacted"]);

// GitHub's reporter records worker stdout but does not print it. Forward only this helper's
// bounded structural projection, including on timed-out attempts; never forward arbitrary output.
export default class BrowserDiagnosticReporter {
  onTestEnd(_test, result) {
    for (const line of result.stdout.map(String).join("").split("\n")) {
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
