import "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { flushSync } from "react-dom";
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
import { InboxView } from "./InboxView.js";
import type { RightPanelState } from "./RightPanel.js";
import { ViewerIdentityProvider } from "./ViewerIdentityProvider.js";

// #5222: the first session surface the Inbox opens after its idle prefetch loaded the code. A
// React.lazy component initialises once per module, so this file opens no other surface first.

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

test("a session surface opened after its code loaded in idle time mounts without suspending (#5222)", async () => {
  const target = sessionRow("loaded-target");
  const recorder = recordingClient({});
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: "inbox-loaded-surface", runtimeKey: "inbox-loaded-surface:1", createSocket: () => socket, close() {},
  };
  const mountPoint = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(mountPoint as never);
  const root = createRoot(mountPoint);
  // Every element React adds, so a fallback that is shown and then replaced is still seen.
  const fallbacks: string[] = [];
  const observer = new domWindow.MutationObserver((records) => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        const element = node as unknown as Element;
        if (typeof element.querySelector !== "function") continue;
        if (element.matches(".inbox-preview-skeleton") || element.querySelector(".inbox-preview-skeleton")) {
          fallbacks.push("preview skeleton");
        }
      }
    }
  });
  cleanup(async () => {
    observer.disconnect();
    await act(async () => { root.unmount(); });
    mountPoint.remove();
    domWindow.localStorage.clear();
  });
  await act(async () => {
    root.render(
      <ApiProvider client={recorder.client}>
        <StoreProvider connection={connection} navigation={navigation}>
          <ViewerIdentityProvider>
            <FeedbackProvider>
              <InboxView expandedSessionId={null} rightPanel={rightPanel} onOpenTerminal={() => undefined}
                onExpand={() => undefined} onCollapse={() => undefined} />
            </FeedbackProvider>
          </ViewerIdentityProvider>
        </StoreProvider>
      </ApiProvider>,
    );
  });
  const capabilities = { sessionSubscriptionsV2: true, boundedDelivery: true, paginatedSessionHistory: true,
    currentTurnOpening: true, subscriptionCoverage: true, projects: false };
  // An empty Inbox shows only its list, so the idle prefetch loads the session surface's code.
  await act(async () => socket.push({ type: "snapshot", capabilities, runners: [runner], boxes: [], sessions: [],
    sessionsComplete: true }));
  await import("./SessionDetail.js");
  await settle();

  observer.observe(mountPoint as never, { childList: true, subtree: true });
  // Under act() React retries a lazy component whose code has loaded before committing anything,
  // and so does a default-priority render. A browser opening is a click, rendered synchronously,
  // where a suspending surface commits its fallback at once and its reveal is then paced; the
  // opening renders that way here, on React's own scheduler.
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: false });
  try {
    flushSync(() => socket.push({ type: "snapshot", capabilities, runners: [runner], boxes: [],
      sessions: [{ ...target, projection: "summary" }], sessionsComplete: true }));
    for (let wait = 0; wait < 40 && !mountPoint.querySelector(".session-detail"); wait++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
  }
  await settle();
  assert.ok(mountPoint.querySelector(`[data-session-surface-id="${target.id}"], .session-detail`),
    "the row's surface mounted");
  assert.deepEqual(fallbacks, [], "the loaded surface rendered at once, with no suspense fallback");
});
