import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { FeedbackContext, type ConfirmationOptions, type ToastOptions } from "./FeedbackProvider.js";
import { DesktopUpdateNotifier } from "./DesktopUpdateNotifier.js";
import type { DesktopUpdateCheck, DesktopUpdateRuntime } from "../desktop-updates.js";
import { DESKTOP_UPDATE_CHANNEL_CHANGED } from "../desktop-updates.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  HTMLElement: domWindow.HTMLElement,
  Node: domWindow.Node,
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const available: DesktopUpdateCheck = {
  state: "available",
  version: "0.28.0",
  releaseUrl: "https://github.com/picoduck/wollipog/releases/tag/v0.28.0",
  checkedAt: 1,
};

function harness({
  isTauri = true,
  check = available as DesktopUpdateCheck | null,
} = {}) {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const toasts: Array<{ message: string } & ToastOptions> = [];
  const confirmations: ConfirmationOptions[] = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const desktop: DesktopUpdateRuntime = {
    isTauri: () => isTauri,
    listen: async (event, handler) => { handlers.set(event, handler); return () => { handlers.delete(event); }; },
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args });
      if (command === "check_for_desktop_update") return check as T;
      return undefined as T;
    },
  };
  return { calls, toasts, confirmations, desktop, handlers };
}

async function mount(h: ReturnType<typeof harness>) {
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  const feedback = {
    // Records the question and answers Restart Anyway, running the confirmation's action.
    confirm: async (options: ConfirmationOptions) => {
      h.confirmations.push(options);
      await options.onConfirm?.(new AbortController().signal);
      return true;
    },
    showToast: (message: string, options: ToastOptions = {}) => {
      h.toasts.push({ message, ...options });
      return h.toasts.length;
    },
    showUndo: () => -1,
    dismissToast: () => {},
  };
  await act(async () => {
    root.render(
      <FeedbackContext.Provider value={feedback as never}>
        <DesktopUpdateNotifier desktop={h.desktop} firstCheckDelayMs={0} recheckIntervalMs={60_000} />
      </FeedbackContext.Provider>,
    );
  });
  // Let the zero-delay timer and the awaited invokes settle.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  return { unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
}

test("automatic discovery and channel rechecks never interrupt work", async () => {
  for (const prereleaseUpdates of [true, false]) {
    const h = harness({ check: { ...available, prereleaseUpdates } });
    const { unmount } = await mount(h);
    await act(async () => h.handlers.get(DESKTOP_UPDATE_CHANNEL_CHANGED)!({}));
    assert.deepEqual(h.calls, Array(2).fill({ command: "check_for_desktop_update", args: { automatic: true } }));
    assert.deepEqual(h.toasts, []);
    assert.deepEqual(h.confirmations, []);
    await unmount();
    assert.equal(h.handlers.size, 0);
  }
});

test("nothing is shown when the check is off, current, or in a browser", async () => {
  for (const h of [harness({ check: null }), harness({ check: { state: "current", checkedAt: 1 } })]) {
    const { unmount } = await mount(h);
    assert.equal(h.toasts.length, 0);
    await unmount();
  }
  const browser = harness({ isTauri: false });
  const { unmount } = await mount(browser);
  assert.equal(browser.calls.length, 0);
  await unmount();
});

test("the notifier is mounted beside the close guard, above the instance boundary", () => {
  const app = readFileSync(fileURLToPath(new URL("../App.tsx", import.meta.url)), "utf8");
  const desktopApp = app.slice(app.indexOf("function DesktopApp()"), app.indexOf("function DesktopInstanceBoundary()"));
  assert.ok(desktopApp.indexOf("<DesktopUpdateNotifier />") > 0, "a notifier that is never mounted checks nothing");
  assert.ok(desktopApp.indexOf("<DesktopUpdateNotifier />") < desktopApp.indexOf("<InstanceProvider>"));
});
