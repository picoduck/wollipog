import "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { register } from "node:module";
import { assertNoDomNode, assertSameDomNode } from "../dom-test-assertions.js";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { ControlPlaneToUi, RunnerView, SessionView } from "@wollipog/protocol";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import type { ViewNavigation } from "../navigation.js";
import { StoreProvider } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { FeedbackProvider } from "./FeedbackProvider.js";

import type { RightPanelState } from "./RightPanel.js";
import { ViewerIdentityProvider } from "./ViewerIdentityProvider.js";

// Reject the actual dynamic-import boundary, before InboxView can preload or lazily render it.
// The delayed module lets the test observe the pending state as well as the rejection.
register(`data:text/javascript,${encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (!resolved.url.endsWith("/SnoozeDialog.tsx")) return resolved;
  const source = 'await new Promise((resolve, reject) => { globalThis[Symbol.for("reject-snooze-import")] = reject; });'
    + 'export function SnoozeDialog() { throw new Error("failed module must never render"); }';
  return {url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true};
}
`)}`, import.meta.url);
const { InboxView } = await import("./InboxView.js");

const domWindow = new Window({ url: "http://localhost/" });
const { cleanup } = installDomTestCleanup(domWindow);
Object.defineProperty(domWindow, "matchMedia", {
  configurable: true,
  value: (media: string) => ({
    matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => true,
  }),
});
Object.defineProperty(domWindow.Element.prototype, "getBoundingClientRect", {
  configurable: true,
  value(this: Element) {
    const height = this.classList?.contains("inbox-list") ? 2_000 : 56;
    return { x: 0, y: 0, top: 0, left: 0, right: 800, bottom: height, width: 800, height, toJSON: () => ({}) };
  },
});
for (const [name, value] of [["clientHeight", 2_000], ["offsetHeight", 56]] as const) {
  Object.defineProperty(domWindow.HTMLElement.prototype, name, { configurable: true, get: () => value });
}
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  Element: domWindow.Element,
  HTMLElement: domWindow.HTMLElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  HTMLTextAreaElement: domWindow.HTMLTextAreaElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  MouseEvent: domWindow.MouseEvent,
  PointerEvent: domWindow.PointerEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  MutationObserver: domWindow.MutationObserver,
  getComputedStyle: domWindow.getComputedStyle.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id as unknown as NodeJS.Timeout),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
Object.defineProperty(domWindow.document, "visibilityState", { configurable: true, value: "visible" });
Object.defineProperty(domWindow.document, "hasFocus", { configurable: true, value: () => true });

class FakeSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<{ type: string; revision?: number; sessionIds?: string[] }> = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() {}
  push(message: ControlPlaneToUi) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

const navigation: ViewNavigation = { current: () => ({ name: "inbox" }), push() {}, listen: () => () => {} };
const rightPanel = {
  open: false, mode: "launcher", width: 380, dragging: false, subagentTarget: null, toggle() {}, openMode() {},
  show() {}, setMode() {}, setWidth() {}, expanded: false, setExpanded() {}, setDragging() {}, close() {},
  selectSubagent() {}, showSubagent() {}, consumeSubagentFocusRequest() {},
} satisfies RightPanelState;
const runner = {
  runnerId: "runner-1", hostname: "runner-host", os: "linux", version: "1", status: "online", agents: [],
  workspaces: [], connectedAt: 1, lastSeen: 1, protocolVersion: 999,
} as unknown as RunnerView;

function sessionRow(id: string, overrides: Partial<SessionView> = {}): SessionView {
  return {
    id, runnerId: runner.runnerId, workspaceId: null, workspaceName: null, projectId: null, agentId: "codex",
    agentName: "Codex", title: `Session ${id}`, status: "idle", column: "review", useWorktree: true,
    worktreePath: `/work/${id}`, archived: false, createdAt: 1, updatedAt: 1, lastEventAt: 1, messageCount: 3,
    eventEpoch: 0, preview: null, pendingApproval: null, driver: "codex-app-server", model: null, effort: null,
    permissionMode: null, tokensIn: 0, tokensOut: 0, costUsd: 0, adopted: false, ...overrides,
  };
}

/** Records every API call by name in order. Stubbed calls answer; any other call never settles. */
function recordingClient(stubs: Partial<Record<keyof ApiClient, (...args: never[]) => unknown>>) {
  const calls: string[] = [];
  const wrappers = new Map<string, unknown>();
  const client = new Proxy(api, {
    get(target, prop: string) {
      const real = (target as Record<string, unknown>)[prop];
      if (typeof real !== "function") return real;
      if (!wrappers.has(prop)) {
        wrappers.set(prop, (...args: never[]) => {
          calls.push(prop);
          const stub = (stubs as Record<string, ((...args: never[]) => unknown) | undefined>)[prop];
          return stub ? stub(...args) : new Promise(() => {});
        });
      }
      return wrappers.get(prop);
    },
  }) as ApiClient;
  return { client, calls, count: (name: keyof ApiClient) => calls.filter((call) => call === name).length };
}

async function settle(turns = 6) {
  for (let turn = 0; turn < turns; turn++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  }
}

test("a rejected Snooze chunk restores the invoker, clears pending state and mounts no partial sheet", async () => {
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: "snooze-load-failure", runtimeKey: "snooze-load-failure:1", createSocket: () => socket, close() {},
  };
  const { client } = recordingClient({});
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  cleanup(async () => {
    await act(async () => root.unmount());
    container.remove();
    domWindow.localStorage.clear();
  });
  await act(async () => root.render(
    <ApiProvider client={client}>
      <StoreProvider connection={connection} navigation={navigation}>
        <ViewerIdentityProvider><FeedbackProvider>
          <InboxView rightPanel={rightPanel} onOpenTerminal={() => undefined} />
        </FeedbackProvider></ViewerIdentityProvider>
      </StoreProvider>
    </ApiProvider>,
  ));
  await act(async () => socket.push({ type: "snapshot", capabilities: {
    sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false,
    projects: false, sessionReminders: true,
  }, runners: [runner], boxes: [], sessions: [sessionRow("target")], sessionsComplete: true }));
  const row = container.querySelector<HTMLElement>(".inbox-row")!;
  assert.ok(row);
  const openMenu = async () => {
    await act(async () => row.dispatchEvent(new domWindow.MouseEvent("contextmenu", {
      bubbles: true, clientX: 10, clientY: 10,
    }) as never));
    const snooze = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes("Snooze"));
    assert.ok(snooze, "the session menu offers Snooze");
    await act(async () => { snooze.focus(); snooze.click(); });
  };
  await openMenu();
  await settle();
  assertNoDomNode(document.querySelector('[role="dialog"]'), "pending code must not expose a partial sheet");
  const rejectImport = (globalThis as unknown as Record<symbol, (error: Error) => void>)[Symbol.for("reject-snooze-import")];
  assert.ok(rejectImport, "the real import boundary is pending");
  // Move focus elsewhere so menu dismissal alone cannot satisfy the failure recovery assertion.
  const elsewhere = document.createElement("button");
  document.body.append(elsewhere);
  elsewhere.focus();
  try {
    await act(async () => rejectImport(new Error("chunk unavailable")));
    await settle();
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "",
      /The reminder dialog could not load\. Reload the page to try again\./);
    const restoreTarget = document.activeElement;
    assert.ok(restoreTarget === row || restoreTarget === row.closest('[role="grid"]'), "focus returns to the session invoker");
    assertNoDomNode(document.querySelector('[role="dialog"]'), "rejected code leaves no dialog");
    assertNoDomNode(document.querySelector(".snooze-dialog, .phone-sheet"), "rejected code leaves no sheet");
    // A second request for the same session must run the rejection path again. If the session id
    // remained pending, setting it to the same id would not start a new effect.
    await openMenu();
    await settle();
    assert.equal(document.querySelectorAll('[role="alert"]').length, 2, "a fresh request proves pending state was cleared");
    assertSameDomNode(document.activeElement, restoreTarget, "retry failure restores the same invoker");
  } finally {
    elsewhere.remove();
  }
});

