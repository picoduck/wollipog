import { pathToFileURL } from "node:url";
import { writeSync } from "node:fs";
import { Window } from "happy-dom";
import { aboveFloor } from "../src/js-floor.js";
import type { SupportMatrix } from "../src/css-support.js";

// The real entry now contains browser startup code as well as the shared modules. Keep its DOM,
// globals and scheduled bootstrap work in a disposable process, never in the test runner.
const [entry, serializedFloor] = process.argv.slice(2);
if (!entry || !serializedFloor) throw new Error("Expected entry path and floor");
const floor = JSON.parse(serializedFloor) as SupportMatrix;
const window = new Window({ url: "http://floor.test/" });
window.document.body.innerHTML = '<div id="root"></div>';
for (const [name, value] of Object.entries({
  window,
  document: window.document,
  navigator: window.navigator,
  localStorage: window.localStorage,
  HTMLElement: window.HTMLElement,
  Node: window.Node,
  MutationObserver: window.MutationObserver,
  location: window.location,
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  // This is module evaluation, not an integration with a running control plane.
  fetch: () => Promise.reject(new Error("Network is disabled in the floor check")),
  WebSocket: class { constructor() { throw new Error("Network is disabled in the floor check"); } },
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const Native = globalThis.RegExp;
const check = ([source, flags]: unknown[]) => {
  const pattern = source instanceof Native ? source.source : String(source);
  const flagText = flags === undefined ? source instanceof Native ? source.flags : "" : String(flags);
  const problems = aboveFloor(pattern, flagText, floor);
  if (problems.length > 0) throw new SyntaxError(`Invalid regular expression: /${pattern}/: ${problems.join("; ")}`);
};
globalThis.RegExp = new Proxy(Native, {
  construct(target, args, newTarget) {
    check(args);
    return Reflect.construct(target, args, newTarget) as object;
  },
  apply(target, thisArg, args) {
    check(args);
    return Reflect.apply(target, thisArg, args) as unknown;
  },
});

const failures: string[] = [];
await import(pathToFileURL(entry).href)
  .catch((error: unknown) => failures.push((error as Error).stack ?? String((error as Error).message)));
// Import has evaluated every static dependency. Stop before the app's background work can keep
// this process alive. writeSync avoids truncating the result when exiting with piped stdout.
writeSync(1, JSON.stringify(failures));
process.exit(0);
