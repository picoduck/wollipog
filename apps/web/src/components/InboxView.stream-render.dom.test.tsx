import "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { ControlPlaneToUi, SessionView, UiSnapshotMessage } from "@wollipog/protocol";
import type { ViewNavigation } from "../navigation.js";
import { StoreProvider } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { saveSeen } from "../sessions-seen.js";
import { FeedbackProvider } from "./FeedbackProvider.js";
import { InboxView } from "./InboxView.js";
import type { RightPanelState } from "./RightPanel.js";
import { INBOX_ROW_PROBE, INBOX_VIEW_PROBE, observeRenderProbe } from "./render-probe.js";
import { assertNoDomNode } from "../dom-test-assertions.js";

const domWindow = new Window({ url: "http://localhost/" });
const { cleanup } = installDomTestCleanup(domWindow);
Object.defineProperty(domWindow, "matchMedia", {
  configurable: true,
  value: (media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => true,
  }),
});
const VIEWPORT_HEIGHT = 2_000;
const ROW_HEIGHT = 56;
Object.defineProperty(domWindow.Element.prototype, "getBoundingClientRect", {
  configurable: true,
  value(this: Element) {
    const height = this.classList?.contains("inbox-list") ? VIEWPORT_HEIGHT : ROW_HEIGHT;
    return { x: 0, y: 0, top: 0, left: 0, right: 800, bottom: height, width: 800, height, toJSON: () => ({}) };
  },
});
for (const [name, value] of [["clientHeight", VIEWPORT_HEIGHT], ["offsetHeight", ROW_HEIGHT]] as const) {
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
  Node: domWindow.Node,
  Event: domWindow.Event,
  MouseEvent: domWindow.MouseEvent,
  PointerEvent: domWindow.PointerEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  MutationObserver: domWindow.MutationObserver,
  requestAnimationFrame: domWindow.requestAnimationFrame.bind(domWindow),
  cancelAnimationFrame: domWindow.cancelAnimationFrame.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
Object.defineProperty(domWindow.document, "visibilityState", { configurable: true, value: "visible" });
Object.defineProperty(domWindow.document, "hasFocus", { configurable: true, value: () => true });

class FakeSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  close() {}
  push(message: ControlPlaneToUi) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const navigation: ViewNavigation = {
  current: () => ({ name: "inbox" }),
  push() {},
  listen: () => () => {},
};

const rightPanel = {
  open: false,
  mode: "launcher",
  width: 380,
  dragging: false,
  subagentTarget: null,
  toggle() {},
  openMode() {},
  show() {},
  setMode() {},
  setWidth() {},
  expanded: false,
  setExpanded() {},
  setDragging() {},
  close() {},
  selectSubagent() {},
  showSubagent() {},
  consumeSubagentFocusRequest() {},
} satisfies RightPanelState;

function makeSession(id: string, at: number, overrides: Partial<SessionView> = {}): SessionView {
  return {
    attention: { version: 1, meaningfulAt: at, result: null, acknowledgedRevision: null, humanActions: [] },
    id,
    runnerId: "runner-1",
    workspaceId: "workspace-1",
    workspaceName: "Wollipog",
    agentId: "codex",
    agentName: "Codex",
    title: `Session ${id}`,
    status: "running",
    column: "running",
    useWorktree: false,
    worktreePath: null,
    archived: false,
    createdAt: at,
    updatedAt: at,
    lastEventAt: at,
    messageCount: 1,
    preview: `Preview ${id}`,
    pendingApproval: null,
    driver: "codex-app-server",
    model: null,
    effort: null,
    permissionMode: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: false,
    ...overrides,
  };
}

function makeSnapshot(sessions: SessionView[]): UiSnapshotMessage {
  return {
    type: "snapshot",
    capabilities: {
      sessionSubscriptionsV2: false,
      boundedDelivery: false,
      paginatedSessionHistory: false,
      projects: false,
    },
    runners: [],
    boxes: [],
    sessions,
  };
}

async function mountInbox(instanceId: string, initialSessions: SessionView[]) {
  const mountPoint = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(mountPoint as never);
  const root = createRoot(mountPoint);
  cleanup(async () => {
    await act(async () => { root.unmount(); });
    mountPoint.remove();
  });
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId,
    runtimeKey: `${instanceId}:1`,
    createSocket: () => socket,
    close() {},
  };
  let expandedId: string | null = null;
  const render = async (nextExpanded: string | null) => {
    expandedId = nextExpanded;
    await act(async () => {
      root.render(
        <StoreProvider connection={connection} navigation={navigation}>
          <FeedbackProvider>
            <InboxView
              expandedSessionId={expandedId}
              rightPanel={rightPanel}
              onOpenTerminal={() => undefined}
              onExpand={(id) => { void render(id); }}
              onCollapse={() => { void render(null); }}
            />
          </FeedbackProvider>
        </StoreProvider>,
      );
    });
  };
  await render(null);
  await act(async () => { socket.push(makeSnapshot(initialSessions)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  return { container: mountPoint, socket, render };
}

test("expanding a session pauses InboxView renders on streaming and structural background upserts while preserving scroll and shortcuts on collapse (#5192)", async () => {
  const sessions = Array.from({ length: 12 }, (_, index) => makeSession(`s-${index}`, 10_000 - index * 10));
  const view = await mountInbox("inbox-expanded-pause", sessions);
  const gridBefore = view.container.querySelector<HTMLElement>(".inbox-list")!;
  assert.ok(gridBefore, "list is mounted before expansion");
  await act(async () => {
    gridBefore.scrollTop = 128;
    gridBefore.dispatchEvent(new domWindow.Event("scroll", { bubbles: true }) as unknown as Event);
  });

  await view.render("s-0");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  assertNoDomNode(view.container.querySelector(".inbox-list"), "hidden list unmounts while expanded");

  let inboxViewRenders = 0;
  let inboxRowRenders = 0;
  const stops = [
    observeRenderProbe(INBOX_VIEW_PROBE, () => { inboxViewRenders += 1; }),
    observeRenderProbe(INBOX_ROW_PROBE, () => { inboxRowRenders += 1; }),
  ];
  try {
    // Stream both streaming-only and structural background session_upserts + session_events.
    for (let i = 1; i <= 25; i += 1) {
      const target = sessions[1 + (i % 8)]!;
      await act(async () => {
        view.socket.push({
          type: "session_upsert",
          session: {
            ...target,
            messageCount: target.messageCount + i,
            preview: `Streamed preview ${i}`,
            tokensIn: i * 100,
            updatedAt: 20_000 + i,
            lastEventAt: 20_000 + i,
          },
        });
      });
    }
    await act(async () => {
      view.socket.push({
        type: "session_upsert",
        session: { ...sessions[2]!, status: "idle", title: "Background Finished" },
      });
      view.socket.push({
        type: "session_upsert",
        session: makeSession("s-new", 30_000, { status: "input_required", title: "New Arriving Session" }),
      });
      view.socket.push({
        type: "session_event",
        event: { id: 1, sessionId: "s-1", seq: 1, ts: 30_001, payload: { kind: "agent_message", text: "delta" } },
      });
    });

    assert.equal(inboxViewRenders, 0, "InboxView must not re-render on background traffic while expanded");
    assert.equal(inboxRowRenders, 0, "InboxRow must not render while expanded");
  } finally {
    stops.forEach((stop) => stop());
  }

  // Collapsing remounts the list with fresh background changes, restores scrollTop, and re-enables keyboard shortcuts.
  await view.render(null);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 35)); });
  const gridAfter = view.container.querySelector<HTMLElement>(".inbox-list")!;
  assert.ok(gridAfter, "list remounts on collapse");
  assert.equal(gridAfter.scrollTop, 128, "saved scrollTop is restored on collapse");
  assert.ok(view.container.textContent?.includes("New Arriving Session"), "background arrivals appear on collapse");
  assert.ok(view.container.textContent?.includes("Background Finished"), "background structural edits appear on collapse");

  const selectedBeforeKey = gridAfter.getAttribute("aria-activedescendant");
  gridAfter.focus();
  await act(async () => {
    domWindow.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }) as never);
  });
  const selectedAfterKey = gridAfter.getAttribute("aria-activedescendant");
  assert.notEqual(selectedAfterKey, selectedBeforeKey, "keyboard navigation works immediately after collapse");
});

test("visible InboxView skips full-list re-renders on streaming upserts and updates only affected leaf rows (#5192)", async () => {
  const scope = "inbox-visible-leaf-stream";
  saveSeen({ "s-seen": 5_000 });
  cleanup(() => { saveSeen({}); });
  const sessions = [
    makeSession("s-modern", 5_500),
    makeSession("s-seen", 5_000),
    makeSession("s-legacy", 3_000, { attention: undefined }),
  ];
  const view = await mountInbox(scope, sessions);
  assert.equal(view.container.querySelectorAll(".inbox-unread-dot").length, 0, "initially all rows are read");

  let inboxViewRenders = 0;
  const rowRenders = new Map<string, number>();
  const stops = [
    observeRenderProbe(INBOX_VIEW_PROBE, () => { inboxViewRenders += 1; }),
    observeRenderProbe(INBOX_ROW_PROBE, (id) => { rowRenders.set(id, (rowRenders.get(id) ?? 0) + 1); }),
  ];
  try {
    // 1. Streaming-only upsert updating preview/tokens/counters without changing activity renders nothing.
    await act(async () => {
      view.socket.push({
        type: "session_upsert",
        session: { ...sessions[0]!, messageCount: 25, preview: "New delta", tokensIn: 500, costUsd: 0.12 },
      });
    });
    assert.equal(inboxViewRenders, 0, "InboxView must not re-render on streaming-only upsert");
    assert.equal(rowRenders.size, 0, "streaming counters/preview alone need not re-render any row");

    // 1b. Advancing lastEventAt updates activity on ONLY the affected leaf row, never InboxView or siblings.
    await act(async () => {
      view.socket.push({
        type: "session_upsert",
        session: { ...sessions[0]!, messageCount: 26, preview: "Newer delta", updatedAt: 6_000, lastEventAt: 6_000 },
      });
    });
    assert.equal(inboxViewRenders, 0, "InboxView must not re-render on streaming activity update");
    assert.deepEqual([...rowRenders.keys()], [`${INBOX_ROW_PROBE}:s-modern`], "only the streaming leaf row re-renders");

    // 2. Streaming-only upsert on a previously seen row flips its unread dot in ONLY that leaf row.
    rowRenders.clear();
    await act(async () => {
      view.socket.push({
        type: "session_upsert",
        session: { ...sessions[1]!, messageCount: 10, preview: "Fresh output", updatedAt: 7_000, lastEventAt: 7_000 },
      });
    });
    assert.equal(inboxViewRenders, 0, "InboxView must not re-render when a streaming upsert marks a leaf row unread");
    assert.deepEqual([...rowRenders.keys()], [`${INBOX_ROW_PROBE}:s-seen`], "only the affected leaf row re-renders");
    assert.equal(view.container.querySelectorAll(".inbox-unread-dot").length, 1, "unread dot appears live on the leaf row");

    // 3. Streaming-only upsert on a legacy row without attention.meaningfulAt updates ONLY that leaf row.
    rowRenders.clear();
    await act(async () => {
      view.socket.push({
        type: "session_upsert",
        session: { ...sessions[2]!, messageCount: 4, preview: "Legacy delta", updatedAt: 8_000, lastEventAt: 8_000 },
      });
    });
    assert.equal(inboxViewRenders, 0, "InboxView must not re-render for legacy timestamp streaming updates");
    assert.deepEqual([...rowRenders.keys()], [`${INBOX_ROW_PROBE}:s-legacy`], "only the legacy leaf row re-renders");
  } finally {
    stops.forEach((stop) => stop());
  }
});
