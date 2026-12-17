import "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { ControlPlaneToUi, ProjectView, SessionReminderView, SessionView, UiSnapshotMessage } from "@wollipog/protocol";
import { INBOX_SELECTION_STORAGE_KEY } from "../inbox.js";
import { saveInstanceStorageValue } from "../instance-storage.js";
import { encodeResourceId, type ViewNavigation } from "../navigation.js";
import { workspaceLocationKey } from "../projects.js";
import { StoreProvider } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { saveSeen, SEEN_CAP, type SeenMap } from "../sessions-seen.js";
import { FeedbackProvider } from "./FeedbackProvider.js";
import { InboxView } from "./InboxView.js";
import type { NewSessionPreset } from "./NewSessionDialog.js";
import type { RightPanelState } from "./RightPanel.js";
import { INBOX_ROW_PROBE, INBOX_VIEW_PROBE, observeRenderProbe } from "./render-probe.js";
import { assertNoDomNode } from "../dom-test-assertions.js";

const domWindow = new Window({ url: "http://localhost/" });
const { cleanup } = installDomTestCleanup(domWindow);
let mobileViewport = false;
Object.defineProperty(domWindow, "matchMedia", {
  configurable: true,
  value: (media: string) => ({
    get matches() { return mobileViewport && media.includes("max-width"); },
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
let customRects = new WeakMap<Element, DOMRect>();
Object.defineProperty(domWindow.Element.prototype, "getBoundingClientRect", {
  configurable: true,
  value(this: Element) {
    const custom = customRects.get(this);
    if (custom) return custom;
    const height = this.classList?.contains("inbox-list") ? VIEWPORT_HEIGHT : ROW_HEIGHT;
    return { x: 0, y: 0, top: 0, left: 0, right: 800, bottom: height, width: 800, height, toJSON: () => ({}) };
  },
});
for (const [name, value] of [["clientHeight", VIEWPORT_HEIGHT], ["offsetHeight", ROW_HEIGHT]] as const) {
  Object.defineProperty(domWindow.HTMLElement.prototype, name, { configurable: true, get: () => value });
}
const activeResizeObservers = new Set<{ targets: Set<Element>; trigger: () => void }>();
class TrackingResizeObserver {
  private readonly callback: ResizeObserverCallback;
  readonly targets = new Set<Element>();
  private readonly record: { targets: Set<Element>; trigger: () => void };
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    this.record = {
      targets: this.targets,
      trigger: () => this.callback([], this as unknown as ResizeObserver),
    };
    activeResizeObservers.add(this.record);
  }
  observe(target: Element) { this.targets.add(target); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() {
    this.targets.clear();
    activeResizeObservers.delete(this.record);
  }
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
  getComputedStyle: domWindow.getComputedStyle.bind(domWindow),
  requestAnimationFrame: domWindow.requestAnimationFrame.bind(domWindow),
  cancelAnimationFrame: domWindow.cancelAnimationFrame.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: TrackingResizeObserver,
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

function makeSnapshot(
  sessions: SessionView[],
  overrides: Partial<UiSnapshotMessage> = {},
): UiSnapshotMessage {
  return {
    type: "snapshot",
    capabilities: {
      sessionSubscriptionsV2: false,
      boundedDelivery: false,
      paginatedSessionHistory: false,
      projects: false,
      ...(overrides.capabilities ?? {}),
    },
    runners: overrides.runners ?? [],
    boxes: overrides.boxes ?? [],
    projects: overrides.projects,
    reminders: overrides.reminders,
    sessions,
  };
}

async function mountInbox(
  instanceId: string,
  initialSessions: SessionView[],
  options: {
    initialExpandedId?: string | null;
    snapshotOverrides?: Partial<UiSnapshotMessage>;
    onShortcutNewSessionPresetChange?: (preset?: NewSessionPreset) => void;
  } = {},
) {
  const mountPoint = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(mountPoint as never);
  const root = createRoot(mountPoint);
  cleanup(async () => {
    mobileViewport = false;
    customRects = new WeakMap();
    await act(async () => { root.unmount(); });
    mountPoint.remove();
    domWindow.localStorage.clear();
  });
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId,
    runtimeKey: `${instanceId}:1`,
    createSocket: () => socket,
    close() {},
  };
  let expandedId: string | null = options.initialExpandedId ?? null;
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
              onShortcutNewSessionPresetChange={options.onShortcutNewSessionPresetChange}
            />
          </FeedbackProvider>
        </StoreProvider>,
      );
    });
  };
  await render(expandedId);
  await act(async () => { socket.push(makeSnapshot(initialSessions, options.snapshotOverrides)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  return { container: mountPoint, socket, render, currentExpanded: () => expandedId };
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

test("expanded J/K holds navigation order across live reorders within the settle window (#5192)", async () => {
  const sessions = [
    makeSession("s-a", 3_000),
    makeSession("s-b", 2_000),
    makeSession("s-c", 1_000),
  ];
  const view = await mountInbox("inbox-expanded-held-order", sessions);
  await view.render("s-a");
  // Wait for lazy SessionDetail to mount and register its expanded reading shortcuts.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });

  // First Alt+ArrowDown moves A -> B and starts the 500 ms held-order settle window.
  await act(async () => {
    domWindow.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true }) as never);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  assert.equal(view.currentExpanded(), "s-b", "first Alt+ArrowDown advances from s-a to s-b");

  // Promote s-c ahead of s-a while the settle window is active (live order becomes [s-c, s-a, s-b]).
  await act(async () => {
    view.socket.push({
      type: "session_upsert",
      session: {
        ...sessions[2]!,
        status: "input_required",
        pendingApproval: { requestId: "req-1", kind: "permission", title: "Approve", options: [] },
        attention: { version: 1, meaningfulAt: 4_000, result: null, acknowledgedRevision: null, humanActions: [{ requestId: "req-1", rank: 0, requestedAt: 4_000 }] },
      },
    });
  });

  // Second Alt+ArrowDown within the settle window must follow the held [s-a, s-b, s-c] order to s-c.
  await act(async () => {
    domWindow.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true }) as never);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  assert.equal(view.currentExpanded(), "s-c", "second Alt+ArrowDown follows held order to s-c instead of clamping on reordered s-b");
});

test("expanded selection updates when a snoozed session returns while open (#5192)", async () => {
  const sessions = [
    makeSession("s-active", 3_000),
    makeSession("s-snoozed", 2_000),
  ];
  const pendingReminder: SessionReminderView = {
    sessionId: "s-snoozed",
    reminderId: "rem-1",
    scheduledFor: Date.now() + 60_000,
    timeZone: "UTC",
    originalExpression: "in 1 minute",
    revision: 1,
    state: "pending",
    wakePolicy: "until_activity",
    createdAt: 2_000,
    updatedAt: 2_000,
  };
  const view = await mountInbox("inbox-expanded-snooze-return", sessions, {
    snapshotOverrides: {
      capabilities: { sessionReminders: true },
      reminders: [pendingReminder],
    },
  });
  // Ordinary Inbox initially selects s-active because s-snoozed is hidden by its pending reminder.
  const gridBefore = view.container.querySelector<HTMLElement>(".inbox-list")!;
  assert.equal(gridBefore.getAttribute("aria-activedescendant"), `inbox-session-${encodeResourceId("s-active")}`);

  // Open s-snoozed expanded (e.g. via deep link), then fire its reminder so it returns to ordinary Inbox.
  await view.render("s-snoozed");
  await act(async () => {
    view.socket.push({
      type: "session_reminder_upsert",
      userId: "user-1",
      reminder: { ...pendingReminder, revision: 2, state: "fired", firedAt: 4_000, wakeReason: "scheduled" },
    });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  // Collapsing must keep s-snoozed selected rather than reverting to s-active.
  await view.render(null);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  const gridAfter = view.container.querySelector<HTMLElement>(".inbox-list")!;
  assert.equal(gridAfter.getAttribute("aria-activedescendant"), `inbox-session-${encodeResourceId("s-snoozed")}`);
});

test("cold expanded route preserves remembered New Session preset for legacy workspaces and legacy project keys (#5192)", async () => {
  // 1. Legacy control plane (projectsSupported: false) with remembered workspace split on another machine.
  const legacyKey = workspaceLocationKey("runner-2", "ws-beta");
  saveInstanceStorageValue(INBOX_SELECTION_STORAGE_KEY, JSON.stringify({
    selectedSessionId: "s-beta",
    splitKey: legacyKey,
    selectedBySplit: [],
  }), "inbox-cold-legacy-preset");
  let latestPreset: NewSessionPreset | undefined;
  await mountInbox("inbox-cold-legacy-preset", [
    makeSession("s-alpha", 3_000, { runnerId: "runner-1", workspaceId: "ws-alpha", workspaceName: "Alpha" }),
    makeSession("s-beta", 2_000, { runnerId: "runner-2", workspaceId: "ws-beta", workspaceName: "Beta" }),
  ], {
    initialExpandedId: "s-alpha",
    snapshotOverrides: { capabilities: { projects: false } },
    onShortcutNewSessionPresetChange: (preset) => { latestPreset = preset; },
  });
  assert.deepEqual(latestPreset, { runnerId: "runner-2", workspaceId: "ws-beta", projectName: "Beta" });

  // 2. Durable Projects control plane with a persisted legacy location key still resolves the project preset.
  saveInstanceStorageValue(INBOX_SELECTION_STORAGE_KEY, JSON.stringify({
    selectedSessionId: "s-beta",
    splitKey: legacyKey,
    selectedBySplit: [],
  }), "inbox-cold-durable-legacy-key");
  const durableProject: ProjectView = {
    id: "proj-beta",
    name: "Beta Project",
    hidden: false,
    activeSessionCount: 1,
    unarchivedSessionCount: 1,
    totalSessionCount: 1,
    createdAt: 1_000,
    updatedAt: 2_000,
    locations: [{
      id: "loc-beta",
      projectId: "proj-beta",
      runnerId: "runner-2",
      workspaceId: "ws-beta",
      name: "Beta",
      path: "/repos/beta",
      source: "reported",
      isDefault: true,
      availability: "available",
      createdAt: 1_000,
      updatedAt: 2_000,
    }],
  };
  let durablePreset: NewSessionPreset | undefined;
  await mountInbox("inbox-cold-durable-legacy-key", [
    makeSession("s-alpha", 3_000, { projectId: null }),
    makeSession("s-beta", 2_000, { projectId: "proj-beta", runnerId: "runner-2", workspaceId: "ws-beta" }),
  ], {
    initialExpandedId: "s-alpha",
    snapshotOverrides: { capabilities: { projects: true }, projects: [durableProject] },
    onShortcutNewSessionPresetChange: (preset) => { durablePreset = preset; },
  });
  assert.deepEqual(durablePreset, {
    projectId: "proj-beta",
    runnerId: "runner-2",
    workspaceId: "ws-beta",
    projectLocationId: "loc-beta",
  });

  // 3. Two durable projects sharing one legacy location follow Inbox pin/name/ID order even after
  // an in-place rename changes sort order without changing Map insertion order.
  saveInstanceStorageValue(INBOX_SELECTION_STORAGE_KEY, JSON.stringify({
    selectedSessionId: "s-beta",
    splitKey: legacyKey,
    selectedBySplit: [],
  }), "inbox-cold-shared-location-order");
  const projectAlpha: ProjectView = {
    id: "proj-alpha",
    name: "Alpha",
    hidden: false,
    activeSessionCount: 1,
    unarchivedSessionCount: 1,
    totalSessionCount: 1,
    createdAt: 1_000,
    updatedAt: 2_000,
    locations: [{
      id: "loc-alpha-shared",
      projectId: "proj-alpha",
      runnerId: "runner-2",
      workspaceId: "ws-beta",
      name: "Beta",
      path: "/repos/beta",
      source: "reported",
      isDefault: true,
      availability: "available",
      createdAt: 1_000,
      updatedAt: 2_000,
    }],
  };
  const projectZeta: ProjectView = {
    id: "proj-zeta",
    name: "Zeta",
    hidden: false,
    activeSessionCount: 1,
    unarchivedSessionCount: 1,
    totalSessionCount: 1,
    createdAt: 1_000,
    updatedAt: 2_000,
    locations: [{
      id: "loc-zeta-shared",
      projectId: "proj-zeta",
      runnerId: "runner-2",
      workspaceId: "ws-beta",
      name: "Beta",
      path: "/repos/beta",
      source: "reported",
      isDefault: true,
      availability: "available",
      createdAt: 1_000,
      updatedAt: 2_000,
    }],
  };
  let sharedPreset: NewSessionPreset | undefined;
  const sharedView = await mountInbox("inbox-cold-shared-location-order", [
    makeSession("s-other", 4_000, { projectId: null }),
    makeSession("s-alpha", 3_000, { projectId: "proj-alpha" }),
    makeSession("s-zeta", 2_000, { projectId: "proj-zeta" }),
  ], {
    initialExpandedId: "s-other",
    snapshotOverrides: { capabilities: { projects: true }, projects: [projectAlpha, projectZeta] },
    onShortcutNewSessionPresetChange: (preset) => { sharedPreset = preset; },
  });
  assert.equal(sharedPreset?.projectId, "proj-alpha", "initially Alpha sorts ahead of Zeta");

  // Rename proj-zeta to "AAA" in place (Map insertion order stays [proj-alpha, proj-zeta]).
  await act(async () => {
    sharedView.socket.push({
      type: "project_upsert",
      project: { ...projectZeta, name: "AAA", updatedAt: 3_000 },
    });
  });
  assert.equal(sharedPreset?.projectId, "proj-zeta", "expanded preset follows renamed Inbox sort order");
  const expandedPresetAfterRename = sharedPreset;

  // Collapsing must resolve the exact same project preset in visible Inbox mode.
  await sharedView.render(null);
  assert.deepEqual(sharedPreset, expandedPresetAfterRename, "visible Inbox and expanded preset agree on shared location");

  // 4. Unrelated durable project count updates (e.g. background session completion in another project)
  // must not re-render expanded InboxView or change its resolved preset.
  saveInstanceStorageValue(INBOX_SELECTION_STORAGE_KEY, JSON.stringify({
    selectedSessionId: "s-alpha",
    splitKey: "project:proj-alpha",
    selectedBySplit: [],
  }), "inbox-expanded-project-count-noop");
  let countPreset: NewSessionPreset | undefined;
  let presetCallbacks = 0;
  const countView = await mountInbox("inbox-expanded-project-count-noop", [
    makeSession("s-alpha", 3_000, { projectId: "proj-alpha" }),
    makeSession("s-zeta", 2_000, { projectId: "proj-zeta" }),
  ], {
    initialExpandedId: "s-alpha",
    snapshotOverrides: { capabilities: { projects: true }, projects: [projectAlpha, projectZeta] },
    onShortcutNewSessionPresetChange: (preset) => {
      countPreset = preset;
      presetCallbacks += 1;
    },
  });
  assert.equal(countPreset?.projectId, "proj-alpha");
  presetCallbacks = 0;
  let projectCountRenders = 0;
  const stopProjectProbe = observeRenderProbe(INBOX_VIEW_PROBE, () => { projectCountRenders += 1; });
  try {
    await act(async () => {
      countView.socket.push({
        type: "session_upsert",
        session: makeSession("s-zeta", 4_000, { projectId: "proj-zeta", status: "completed", column: "done" }),
      });
      countView.socket.push({
        type: "project_upsert",
        project: { ...projectZeta, activeSessionCount: 0, unarchivedSessionCount: 2, updatedAt: 4_000 },
      });
    });
    assert.equal(projectCountRenders, 0, "unrelated count-only project_upsert must not re-render expanded InboxView");
    assert.equal(presetCallbacks, 0, "unrelated count-only project_upsert must not churn the preset callback");
    assert.equal(countPreset?.projectId, "proj-alpha");
  } finally {
    stopProjectProbe();
  }
});

test("expanded legacy preset updates workspaceName when an earlier archived session returns (#5192)", async () => {
  const legacyKey = workspaceLocationKey("runner-2", "ws-beta");
  saveInstanceStorageValue(INBOX_SELECTION_STORAGE_KEY, JSON.stringify({
    selectedSessionId: "s-late",
    splitKey: legacyKey,
    selectedBySplit: [],
  }), "inbox-legacy-returning-name");
  const earlyArchived = makeSession("s-early", 1_000, {
    archived: true,
    runnerId: "runner-2",
    workspaceId: "ws-beta",
    workspaceName: "Old Name",
  });
  const lateActive = makeSession("s-late", 2_000, {
    archived: false,
    runnerId: "runner-2",
    workspaceId: "ws-beta",
    workspaceName: "Old Name",
  });
  let latestPreset: NewSessionPreset | undefined;
  const view = await mountInbox("inbox-legacy-returning-name", [
    makeSession("s-other", 3_000, { runnerId: "runner-1", workspaceId: "ws-alpha", workspaceName: "Alpha" }),
    earlyArchived,
    lateActive,
  ], {
    initialExpandedId: "s-other",
    snapshotOverrides: { capabilities: { projects: false } },
    onShortcutNewSessionPresetChange: (preset) => { latestPreset = preset; },
  });
  assert.deepEqual(latestPreset, { runnerId: "runner-2", workspaceId: "ws-beta", projectName: "Old Name" });

  // Unarchive the earlier session with an updated display name: Map order keeps s-early before s-late.
  await act(async () => {
    view.socket.push({
      type: "session_upsert",
      session: { ...earlyArchived, archived: false, workspaceName: "Renamed Workspace", updatedAt: 4_000 },
    });
  });
  assert.deepEqual(latestPreset, { runnerId: "runner-2", workspaceId: "ws-beta", projectName: "Renamed Workspace" });
  const expandedPreset = latestPreset;

  await view.render(null);
  assert.deepEqual(latestPreset, expandedPreset, "visible Inbox and expanded preset agree on returning session's updated workspaceName");
});

test("expanded legacy preset lookup avoids scanning or serializing a 2,000-session catalog on background updates (#5192)", async () => {
  const tailKey = workspaceLocationKey("runner-2", "ws-tail");
  saveInstanceStorageValue(INBOX_SELECTION_STORAGE_KEY, JSON.stringify({
    selectedSessionId: "s-1999",
    splitKey: tailKey,
    selectedBySplit: [],
  }), "inbox-legacy-2000-perf");
  const sessions = Array.from({ length: 2_000 }, (_, index) =>
    index === 1_999
      ? makeSession("s-1999", 10_000 - index, { runnerId: "runner-2", workspaceId: "ws-tail", workspaceName: "Tail" })
      : makeSession(`s-${index}`, 10_000 - index, {
          runnerId: "runner-1",
          workspaceId: `ws-${index % 10}`,
          workspaceName: `Workspace ${index % 10}`,
          ...(index === 500 ? { eventEpoch: 1 } : {}),
        }),
  );
  let latestPreset: NewSessionPreset | undefined;
  const view = await mountInbox("inbox-legacy-2000-perf", sessions, {
    initialExpandedId: "s-0",
    snapshotOverrides: { capabilities: { projects: false } },
    onShortcutNewSessionPresetChange: (preset) => { latestPreset = preset; },
  });
  assert.deepEqual(latestPreset, { runnerId: "runner-2", workspaceId: "ws-tail", projectName: "Tail" });

  let inboxViewRenders = 0;
  let workspaceKeySerializations = 0;
  let largeMapValuesCalls = 0;
  let largeMapGetCalls = 0;
  const stopProbe = observeRenderProbe(INBOX_VIEW_PROBE, () => { inboxViewRenders += 1; });
  const originalStringify = JSON.stringify;
  const originalMapValues = Map.prototype.values;
  const originalMapGet = Map.prototype.get;
  JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string") {
      workspaceKeySerializations += 1;
    }
    return (originalStringify as (...args: unknown[]) => string)(value, ...rest);
  }) as typeof JSON.stringify;
  Map.prototype.values = function patchedValues<K, V>(this: Map<K, V>) {
    if (this.size >= 2_000) largeMapValuesCalls += 1;
    return originalMapValues.call(this);
  };
  Map.prototype.get = function patchedGet<K, V>(this: Map<K, V>, key: K) {
    if (this.size >= 2_000) largeMapGetCalls += 1;
    return originalMapGet.call(this, key);
  };
  try {
    // 25 streaming-only upserts + 5 unrelated structural upserts near the end of the catalog + session_event.
    for (let i = 1; i <= 25; i += 1) {
      const target = sessions[i]!;
      await act(async () => {
        view.socket.push({
          type: "session_upsert",
          session: { ...target, messageCount: target.messageCount + i, preview: `Delta ${i}`, updatedAt: 20_000 + i, lastEventAt: 20_000 + i },
        });
      });
    }
    for (let i = 1_994; i < 1_999; i += 1) {
      const target = sessions[i]!;
      await act(async () => {
        view.socket.push({
          type: "session_upsert",
          session: { ...target, status: "idle", title: `Finished ${i}` },
        });
      });
    }
    await act(async () => {
      view.socket.push({
        type: "session_event",
        event: { id: 1, sessionId: "s-1", seq: 1, ts: 25_000, payload: { kind: "agent_message", text: "delta" } },
      });
    });

    assert.equal(workspaceKeySerializations, 0, "background publications must not serialize workspace location keys");
    assert.equal(largeMapValuesCalls, 0, "background publications must not scan sessions.values()");
    assert.ok(
      largeMapGetCalls < 1_000,
      `expected bounded O(1) large-map lookups across 31 updates (not O(N) scans), got ${largeMapGetCalls}`,
    );
    assert.equal(inboxViewRenders, 0, "InboxView must not re-render on background traffic while expanded");
    assert.deepEqual(latestPreset, { runnerId: "runner-2", workspaceId: "ws-tail", projectName: "Tail" });

    // Batched streaming-only upsert on an eventEpoch: 1 snapshot session (which refreshes local history cache)
    // flushed immediately by an unrelated status change in the same frame must not scan sessions.values().
    largeMapValuesCalls = 0;
    largeMapGetCalls = 0;
    workspaceKeySerializations = 0;
    await act(async () => {
      view.socket.push({
        type: "session_upsert",
        session: { ...sessions[500]!, messageCount: 99, preview: "Epoch 1 stream", updatedAt: 26_000, lastEventAt: 26_000 },
      });
      view.socket.push({
        type: "session_upsert",
        session: { ...sessions[501]!, status: "idle", title: "Flush Epoch Batch" },
      });
    });
    assert.equal(workspaceKeySerializations, 0, "batched epoch-1 stream + unrelated status flush must not serialize keys");
    assert.equal(largeMapValuesCalls, 0, "batched epoch-1 stream + unrelated status flush must not scan sessions.values()");
    assert.ok(largeMapGetCalls < 100, `expected bounded lookups on batched epoch flush, got ${largeMapGetCalls}`);
    assert.deepEqual(latestPreset, { runnerId: "runner-2", workspaceId: "ws-tail", projectName: "Tail" });

    // Appending a brand-new session ID to the remembered legacy workspace cannot precede s-1999 and
    // must keep s-1999's workspaceName with zero sessions.values() scans.
    largeMapValuesCalls = 0;
    workspaceKeySerializations = 0;
    await act(async () => {
      view.socket.push({
        type: "session_upsert",
        session: makeSession("s-tail-appended", 27_000, {
          runnerId: "runner-2",
          workspaceId: "ws-tail",
          workspaceName: "Appended Tail Name",
        }),
      });
    });
    assert.equal(workspaceKeySerializations, 0, "appended workspace session must not serialize keys");
    assert.equal(largeMapValuesCalls, 0, "appended workspace session must not scan sessions.values()");
    assert.deepEqual(latestPreset, { runnerId: "runner-2", workspaceId: "ws-tail", projectName: "Tail" });

    // Archive s-1999 (first match) and s-tail-appended -> clears preset.
    await act(async () => {
      view.socket.push({
        type: "session_upsert",
        session: { ...sessions[1_999]!, archived: true },
      });
    });
    assert.deepEqual(latestPreset, { runnerId: "runner-2", workspaceId: "ws-tail", projectName: "Appended Tail Name" });
    await act(async () => {
      view.socket.push({
        type: "session_upsert",
        session: makeSession("s-tail-appended", 28_000, {
          archived: true,
          runnerId: "runner-2",
          workspaceId: "ws-tail",
          workspaceName: "Appended Tail Name",
        }),
      });
    });
    assert.equal(latestPreset, undefined, "archiving the last session in the remembered legacy workspace clears the preset");

    // Once the remembered legacy workspace is empty, unrelated structural upserts must still do 0 catalog scans.
    largeMapValuesCalls = 0;
    largeMapGetCalls = 0;
    workspaceKeySerializations = 0;
    await act(async () => {
      view.socket.push({
        type: "session_upsert",
        session: { ...sessions[1_993]!, status: "completed", title: "Unrelated After Empty" },
      });
    });
    assert.equal(workspaceKeySerializations, 0, "unrelated upsert after empty workspace must not serialize keys");
    assert.equal(largeMapValuesCalls, 0, "unrelated upsert after empty workspace must not scan sessions.values()");
    assert.ok(
      largeMapGetCalls < 50,
      `expected O(1) large-map lookups on unrelated upsert after empty workspace, got ${largeMapGetCalls}`,
    );
  } finally {
    JSON.stringify = originalStringify;
    Map.prototype.values = originalMapValues;
    Map.prototype.get = originalMapGet;
    stopProbe();
  }
});

test("evicting an older seen marker clears its row unread dot without a structural session upsert (#5192)", async () => {
  const initialSeen: SeenMap = { "s-evict": 1_000 };
  for (let i = 1; i < SEEN_CAP; i += 1) initialSeen[`s-pad-${i}`] = 2_000 + i;
  saveSeen(initialSeen);
  cleanup(() => { saveSeen({}); });

  const view = await mountInbox("inbox-seen-eviction", [
    makeSession("s-fresh", 9_000),
    makeSession("s-evict", 8_000),
  ]);
  assert.equal(view.container.querySelectorAll(".inbox-unread-dot").length, 1, "s-evict starts unread");

  // Select s-fresh and toggle unread -> read via keyboard U twice so markSeen writes the 201st entry
  // and evicts the oldest marker (s-evict) without any session_upsert arriving.
  const grid = view.container.querySelector<HTMLElement>(".inbox-list")!;
  assert.equal(grid.getAttribute("aria-activedescendant"), `inbox-session-${encodeResourceId("s-fresh")}`);
  grid.focus();
  await act(async () => {
    domWindow.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "u", bubbles: true, cancelable: true }) as never);
  });
  await act(async () => {
    domWindow.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "u", bubbles: true, cancelable: true }) as never);
  });
  assert.equal(view.container.querySelectorAll(".inbox-unread-dot").length, 0, "evicting s-evict from seen clears its unread dot");
});

test("mobile notice focus ResizeObserver reattaches after collapsing from expanded mode (#5192)", async () => {
  mobileViewport = true;
  const view = await mountInbox("inbox-mobile-notices-remount", [makeSession("s-0", 5_000)]);
  await view.render("s-0");
  assertNoDomNode(view.container.querySelector(".inbox-list-notices"), "notices unmount while expanded");

  await view.render(null);
  const notices = view.container.querySelector<HTMLElement>(".inbox-list-notices")!;
  assert.ok(notices, "notices remount on collapse");
  const button = domWindow.document.createElement("button") as unknown as HTMLButtonElement;
  button.textContent = "Notice Action";
  button.style.outlineStyle = "none";
  button.style.outlineWidth = "0px";
  button.style.outlineOffset = "0px";
  notices.append(button as never);
  customRects.set(notices, { x: 0, y: 0, top: 0, left: 0, right: 320, bottom: 100, width: 320, height: 100, toJSON: () => ({}) } as DOMRect);
  customRects.set(button, { x: 0, y: 120, top: 120, left: 0, right: 200, bottom: 150, width: 200, height: 30, toJSON: () => ({}) } as DOMRect);
  notices.scrollTop = 0;
  button.focus();
  assert.equal(notices.ownerDocument.activeElement, button, "focused notice button owns document focus");
  assert.equal(notices.scrollTop, 51, "remounted mobile notices focusin reveals focused control");

  notices.scrollTop = 0;
  const matchingObservers = [...activeResizeObservers].filter((entry) => entry.targets.has(notices));
  assert.ok(matchingObservers.length > 0, "ResizeObserver must be attached to the remounted mobile notices node");
  matchingObservers.forEach((entry) => entry.trigger());
  assert.equal(notices.scrollTop, 51, "remounted mobile notices ResizeObserver reveals focused control on resize");
});
