import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import {
  PROTOCOL_VERSION,
  type ControlPlaneToUi,
  type RunnerView,
  type SessionEvent,
  type SessionEventsResponse,
  type SessionView,
} from "@wollipog/protocol";
import { api, ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import type { ViewNavigation } from "../navigation.js";
import { StoreProvider } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { FeedbackProvider } from "./FeedbackProvider.js";
import { SessionDetail } from "./SessionDetail.js";
import { staticPinnedSummary } from "./pinned-summary-state.js";

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
const READER_HEIGHT = 300;
const isScroller = (element: unknown) => (element as HTMLElement).classList.contains("detail-scroll");
// A small real layout: a 300px reader over 72px rows, placed by the list's own transforms. Every other
// box starts at 0 and is 72px tall, so a point on the rail maps to the message at that share.
Object.defineProperty(domWindow.Element.prototype, "getBoundingClientRect", {
  configurable: true,
  value(this: HTMLElement) {
    const shift = this.dataset?.virtualRow === undefined ? null : /translateY\((-?[\d.]+)px\)/.exec(this.style.transform);
    const inList = shift !== null || this.classList.contains("timeline");
    const top = inList ? Number(shift?.[1] ?? 0) - this.closest(".detail-scroll")!.scrollTop : 0;
    const height = isScroller(this) ? READER_HEIGHT : 72;
    return { x: 0, y: top, top, left: 0, right: 800, bottom: top + height, width: 800, height, toJSON: () => ({}) };
  },
});
const positions = new WeakMap<object, number>();
Object.defineProperties(domWindow.HTMLElement.prototype, {
  clientHeight: { configurable: true, get() { return isScroller(this) ? READER_HEIGHT : 72; } },
  scrollHeight: { configurable: true, get() {
    return isScroller(this) ? Math.max(READER_HEIGHT, parseFloat(this.querySelector(".timeline")?.style.height ?? "0")) : 72;
  } },
  scrollTop: { configurable: true, get() { return positions.get(this) ?? 0; }, set(top: number) {
    const next = Math.max(0, Math.min(top, this.scrollHeight - this.clientHeight));
    if (next === (positions.get(this) ?? 0)) return;
    positions.set(this, next);
    setTimeout(() => this.dispatchEvent(new domWindow.Event("scroll", { bubbles: true })), 0);
  } },
});
domWindow.HTMLElement.prototype.scrollTo = function (this: { scrollTop: number }, options: { top: number }) {
  this.scrollTop = options.top;
} as never;
Object.defineProperties(domWindow.HTMLElement.prototype, {
  offsetWidth: { configurable: true, get() { return 800; } },
  offsetHeight: { configurable: true, get() { return isScroller(this) ? READER_HEIGHT : 72; } },
});
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  Element: domWindow.Element,
  HTMLElement: domWindow.HTMLElement,
  HTMLTextAreaElement: domWindow.HTMLTextAreaElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  MutationObserver: domWindow.MutationObserver,
  getComputedStyle: domWindow.getComputedStyle.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id as unknown as NodeJS.Timeout),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const runner = {
  runnerId: "runner-1", hostname: "studio", displayName: "Studio Workstation", os: "linux", version: "1", status: "online",
  agents: [], workspaces: [], connectedAt: 1, lastSeen: 1, protocolVersion: PROTOCOL_VERSION,
} as unknown as RunnerView;

class FakeSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  close() {}
  push(message: ControlPlaneToUi) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

async function settle(delay = 1) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, delay));
    await Promise.resolve();
  });
}

const TURNS = 21;
const TAIL = TURNS * 3;
/** Message `turn` is event `3 * turn - 2`; a reply and a checkpoint follow it. */
const promptSeq = (turn: number) => 3 * turn - 2;

/** A running session of 21 turns that opens at its last three. */
async function mount(sessionId: string) {
  const events: SessionEvent[] = Array.from({ length: TAIL }, (_, index) => {
    const turn = Math.floor(index / 3) + 1;
    const payload = [
      { kind: "user_message", text: `Question ${turn}`, images: [], turnId: `turn-${turn}` },
      { kind: "agent_message", text: `Answer ${turn}`, final: true },
      { kind: "conversation_checkpoint", turn },
    ][index % 3] as SessionEvent["payload"];
    return { id: index + 1, sessionId, seq: index + 1, ts: 1_000 + index, payload };
  });
  const session = {
    id: sessionId, runnerId: runner.runnerId, workspaceId: null, workspaceName: null, projectId: null,
    agentId: "claude", agentName: "Claude Code", title: "Long Session", status: "running", column: "running",
    useWorktree: false, worktreePath: null, archived: false, createdAt: 1, updatedAt: 1, lastEventAt: null,
    messageCount: TAIL, eventEpoch: 0, preview: null, pendingApproval: null, driver: "claude-code", model: null,
    effort: null, permissionMode: null, tokensIn: 0, tokensOut: 0, costUsd: 0, adopted: false,
  } as unknown as SessionView;
  const slice = (first: number, last: number) => events.slice(first - 1, last);
  const older: (number | undefined)[] = [];
  const later: number[] = [];
  const windows: { seq: number; resolve: (page: SessionEventsResponse) => void; reject: (cause: unknown) => void }[] = [];
  const opening = promptSeq(TURNS - 2);
  const client = {
    ...api,
    session: () => new Promise<never>(() => {}),
    getSessionTurnStartPage: undefined,
    getSessionHistoryPreview: undefined,
    getSessionPromptOutline: async () => ({
      prompts: Array.from({ length: TURNS }, (_, index) => ({ seq: promptSeq(index + 1), text: `Question ${index + 1}` })),
      truncated: false, eventEpoch: 0, cacheComplete: true,
    }),
    getSessionPromptReply: async (_id: string, seq: number) => ({ seq, eventEpoch: 0, reply: "Answer" }),
    getSessionTurnPage: (_id: string, seq: number) =>
      new Promise<SessionEventsResponse>((resolve, reject) => { windows.push({ seq, resolve, reject }); }),
    getSessionEventPage: async (_id: string, after: number) => {
      later.push(after);
      const last = Math.min(TAIL, after + 6);
      return { events: slice(after + 1, last), eventEpoch: 0, nextAfter: last, hasMoreCached: last < TAIL, cacheComplete: true };
    },
    getSessionEventTailPage: async (_id: string, before: number | undefined) => {
      older.push(before);
      const first = before === undefined ? opening : Math.max(1, before - 24);
      return { events: slice(first, (before ?? TAIL + 1) - 1), eventEpoch: 0, nextBefore: first, hasMoreOlder: first > 1, cacheComplete: true };
    },
  } as unknown as ApiClient;
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: sessionId, runtimeKey: `${sessionId}:1`, createSocket: () => socket, close() {},
  };
  const navigation: ViewNavigation = { current: () => ({ name: "session", id: sessionId }), push() {}, listen: () => () => {} };
  const rightPanel = {
    open: false, mode: "background" as const, width: 400, dragging: false, subagentTarget: null, expanded: false,
    toggle() {}, openMode() {}, show() {}, setMode() {}, setWidth() {}, setExpanded() {}, setDragging() {}, close() {},
    selectSubagent() {}, showSubagent() {}, consumeSubagentFocusRequest() {},
  };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(
    <FeedbackProvider>
      <ApiProvider client={client}>
        <StoreProvider connection={connection} navigation={navigation}>
          <SessionDetail sessionId={sessionId} mode="expanded" rightPanel={rightPanel} onOpenTerminal={() => {}}
            pinnedSummary={staticPinnedSummary(false)} composerDraftLoader={async () => null} />
        </StoreProvider>
      </ApiProvider>
    </FeedbackProvider>));
  const scroller = () => container.querySelector<HTMLElement>(".detail-scroll")!;
  await act(async () => socket.push({
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false, projects: true },
    runners: [runner], boxes: [], projects: [], sessions: [session],
  } as unknown as ControlPlaneToUi));
  await settle();
  await settle(5);
  return {
    older, later, windows, socket,
    rail: () => container.querySelector<HTMLElement>(".transcript-minimap"),
    choose: (turn: number) => act(async () => {
      container.querySelector(".transcript-minimap")!.dispatchEvent(new domWindow.MouseEvent("click", {
        bubbles: true, clientY: ((turn - 1) / (TURNS - 1)) * 72,
      }) as never);
    }),
    /** Answers the request for `turn` with its events up to and including turn `through`. */
    answer: (turn: number, through: number, change: Partial<SessionEventsResponse> = {}) => act(async () => {
      const last = promptSeq(through) + 2;
      windows.find((request) => request.seq === promptSeq(turn))!.resolve({
        events: slice(promptSeq(turn), last), eventEpoch: 0, turnStartSeq: promptSeq(turn), nextAfter: last,
        tailSeq: TAIL, hasMoreLater: last < TAIL, hasMoreOlder: turn > 1, cacheComplete: true, ...change,
      } as SessionEventsResponse);
    }),
    scrollToEnd: () => act(async () => { scroller().scrollTop = scroller().scrollHeight; }),
    state: () => scroller().dataset.followTailState,
    target: () => container.querySelector<HTMLElement>('[data-virtual-target="true"]')?.dataset.virtualKey,
    shows: (turn: number) => container.querySelector(`[data-virtual-key="item:user_message:${promptSeq(turn)}"]`) !== null,
    text: () => document.body.textContent ?? "",
    dispose: async () => {
      await settle();
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("a loaded message is revealed in place, and new activity does not pull the reader back", async () => {
  const view = await mount("minimap-loaded");
  try {
    assert.equal(view.state(), "following");
    assert.equal(view.rail()?.getAttribute("aria-valuemax"), String(TURNS));
    await view.choose(TURNS - 1);
    await settle(20);
    assert.deepEqual(view.windows, [], "nothing is read for a message that is already loaded");
    assert.equal(view.target(), `item:user_message:${promptSeq(TURNS - 1)}`);
    assert.equal(view.state(), "paused");
    await act(async () => view.socket.push({ type: "session_event", event: {
      id: TAIL + 1, sessionId: "minimap-loaded", seq: TAIL + 1, ts: 9_000,
      payload: { kind: "user_message", text: "Question 22", images: [], turnId: "turn-22" },
    } } as ControlPlaneToUi));
    await settle();
    assert.equal(view.state(), "paused");
    assert.equal(view.rail()?.getAttribute("aria-valuemax"), String(TURNS + 1), "a new message gets its mark");
  } finally { await view.dispose(); }
});

test("an unloaded message is one read away, and the last choice wins", async () => {
  const view = await mount("minimap-unloaded");
  try {
    const before = view.older.length;
    await view.choose(3);
    assert.equal(view.state(), "paused", "the reader has left the latest message");
    await view.choose(8);
    assert.deepEqual(view.windows.map((request) => request.seq), [promptSeq(3), promptSeq(8)]);
    await view.answer(8, 10);
    await settle(20);
    assert.equal(view.target(), `item:user_message:${promptSeq(8)}`);
    await view.answer(3, 5);
    await settle(20);
    assert.equal(view.target(), `item:user_message:${promptSeq(8)}`, "an earlier choice that answers late is dropped");
    assert.equal(view.shows(3), false);
    assert.equal(view.older.length, before, "no page in between is read");
    await act(async () => view.socket.push({ type: "session_event", event: {
      id: TAIL + 1, sessionId: "minimap-unloaded", seq: TAIL + 1, ts: 9_000, payload: { kind: "agent_message", text: "Live", final: true },
    } } as ControlPlaneToUi));
    await settle();
    assert.equal(view.state(), "paused");
    assert.doesNotMatch(view.text(), /Live/);
  } finally { await view.dispose(); }
});

test("reading down from a message loads what follows and never jumps to the latest one", async () => {
  const view = await mount("minimap-later");
  try {
    await view.choose(3);
    await view.answer(3, 12);
    await settle(20);
    assert.deepEqual(view.later, [], "nothing more is read while the end is far away");
    await view.scrollToEnd();
    await settle(30);
    assert.equal(view.later[0], promptSeq(12) + 2, "the page after the loaded rows");
    assert.equal(view.state(), "paused", "the end of the loaded rows is not the latest message");
    assert.ok(view.later.length <= 4, `one scroll reads a bounded number of pages, not ${view.later.length}`);
  } finally { await view.dispose(); }
});

test("history without a contiguous window loads earlier pages until the message arrives", async () => {
  const view = await mount("minimap-walk");
  try {
    const before = view.older.length;
    await view.choose(3);
    await view.answer(3, 5, { events: [] });
    await settle(20);
    await settle(20);
    assert.ok(view.older.length > before);
    assert.equal(view.target(), `item:user_message:${promptSeq(3)}`);
  } finally { await view.dispose(); }
});

test("a failed read says so and returns a following reader to the latest message", async () => {
  const view = await mount("minimap-failed");
  try {
    await view.choose(3);
    await act(async () => view.windows[0]!.reject(new ApiError("offline", 503)));
    await settle();
    assert.equal(view.state(), "following");
    assert.match(view.text(), /Couldn't load that message/);
  } finally { await view.dispose(); }
});
