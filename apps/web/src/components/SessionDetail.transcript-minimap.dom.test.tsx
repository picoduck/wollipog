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
import { MINIMAP_REPLY_REFRESH_MS } from "./TranscriptMinimap.js";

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
  HTMLButtonElement: domWindow.HTMLButtonElement,
  HTMLInputElement: domWindow.HTMLInputElement,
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

/** Subscription requests the server has yet to acknowledge. */
const acknowledgements: (() => void)[] = [];
class FakeSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(data?: string) {
    const message = JSON.parse(data ?? "{}") as { type?: string; revision: number; sessionIds: string[] };
    if (message.type !== "session_subscriptions") return;
    acknowledgements.push(() => this.push({ type: "session_subscriptions_applied",
      revision: message.revision, sessionIds: message.sessionIds } as ControlPlaneToUi));
  }
  close() {}
  push(message: ControlPlaneToUi) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

async function settle(delay = 1) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, delay));
    await Promise.resolve();
    if (acknowledgements.length === 0) return;
    for (const acknowledge of acknowledgements.splice(0)) acknowledge();
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

const TURNS = 21;
const TAIL = TURNS * 3;
/** Message `turn` is event `3 * turn - 2`; a reply and a checkpoint follow it. */
const promptSeq = (turn: number) => 3 * turn - 2;

interface MountOptions {
  /** A server that delivers each session's events by subscription, as current ones do. */
  targeted?: boolean;
  session?: Partial<SessionView>;
  client?: Partial<Record<keyof ApiClient, unknown>>;
  draft?: string;
  /** Holds each read of an earlier page. */
  olderGate?: () => Promise<void>;
  /** Shows Background Work beside the transcript. */
  backgroundWork?: boolean;
}

/** A running session of 21 turns that opens at its last three. */
async function mount(sessionId: string, options: MountOptions = {}) {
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
    ...options.session,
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
    getSessionPromptReply: async (_id: string, seq: number) => ({ seq, eventEpoch: 0, reply: "Answer", final: true, running: false }),
    getSessionTurnPage: (_id: string, seq: number) =>
      new Promise<SessionEventsResponse>((resolve, reject) => { windows.push({ seq, resolve, reject }); }),
    getSessionEventPage: async (_id: string, after: number) => {
      later.push(after);
      const last = Math.min(events.length, after + 6);
      return { events: slice(after + 1, last), eventEpoch: 0, nextAfter: last, tailSeq: events.length, hasMoreCached: last < events.length, cacheComplete: true };
    },
    getSessionEventTailPage: async (_id: string, before: number | undefined) => {
      older.push(before);
      if (before !== undefined) await options.olderGate?.();
      const first = before === undefined ? opening : Math.max(1, before - 24);
      return { events: slice(first, (before ?? events.length + 1) - 1), eventEpoch: 0, nextBefore: first, hasMoreOlder: first > 1, cacheComplete: true };
    },
    ...options.client,
  } as unknown as ApiClient;
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: sessionId, runtimeKey: `${sessionId}:1`, createSocket: () => socket, close() {},
  };
  const navigation: ViewNavigation = { current: () => ({ name: "session", id: sessionId }), push() {}, listen: () => () => {} };
  const rightPanel = {
    open: options.backgroundWork === true, mode: "background" as const, width: 400, dragging: false, subagentTarget: null, expanded: false,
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
            pinnedSummary={staticPinnedSummary(false)} composerDraftLoader={async () => options.draft ? { text: options.draft, images: [], updatedAt: 1 } as never : null} />
        </StoreProvider>
      </ApiProvider>
    </FeedbackProvider>));
  const scroller = () => container.querySelector<HTMLElement>(".detail-scroll")!;
  if (options.targeted) await act(async () => socket.onopen?.());
  await act(async () => socket.push({
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: options.targeted === true, boundedDelivery: false, paginatedSessionHistory: false, projects: true },
    runners: [runner], boxes: [], projects: [], sessions: [session],
  } as unknown as ControlPlaneToUi));
  await settle();
  await settle(5);
  for (let wait = 0; options.targeted && wait < 40 && !container.querySelector(".transcript-minimap"); wait += 1) await settle(20);
  return {
    older, later, windows, socket, container, session,
    /** The agent's next event, stored and delivered live. */
    live: (payload: Record<string, unknown>) => act(async () => {
      const seq = events.length + 1;
      events.push({ id: seq, sessionId, seq, ts: 9_000 + seq, payload } as unknown as SessionEvent);
      socket.push({ type: "session_event", event: events.at(-1)! } as ControlPlaneToUi);
    }),
    change: (next: Partial<SessionView>) => act(async () =>
      socket.push({ type: "session_upsert", session: { ...session, ...next } } as ControlPlaneToUi)),
    button: (name: RegExp) => [...container.querySelectorAll("button")]
      .find((element) => name.test(element.textContent ?? "") || name.test(element.getAttribute("aria-label") ?? "")),
    working: () => container.querySelector(".tl-working") !== null,
    laterNotice: () => container.querySelector("[data-later-activity-gap]") !== null,
    transcript: () => container.querySelector(".detail-scroll")!.textContent ?? "",
    /** Scrolls down until nothing more loads, and returns every row passed, in order. */
    readToEnd: async () => {
      const seen = new Set<number>();
      for (let step = 0; step < 24; step += 1) {
        await act(async () => { scroller().scrollTop = scroller().scrollHeight; });
        await settle(5);
        for (const row of container.querySelectorAll<HTMLElement>("[data-virtual-key]")) {
          const seq = Number(/:(\d+)$/.exec(row.dataset.virtualKey!)?.[1]);
          if (seq) seen.add(seq);
        }
      }
      return [...seen].sort((a, b) => a - b);
    },
    rail: () => container.querySelector<HTMLElement>(".transcript-minimap"),
    choose: (turn: number) => act(async () => {
      container.querySelector(".transcript-minimap")!.dispatchEvent(new domWindow.MouseEvent("click", {
        bubbles: true, clientY: ((turn - 1) / (TURNS - 1)) * 72,
      }) as never);
    }),
    /** Answers the request for `turn` with its events up to and including turn `through`. */
    answer: (turn: number, through: number, change: Partial<SessionEventsResponse> = {}) => act(async () => {
      const last = promptSeq(through) + 2;
      windows.filter((request) => request.seq === promptSeq(turn)).at(-1)!.resolve({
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

test("a message sent while reading an earlier one returns to the latest, and is shown once", async () => {
  const view = await mount("minimap-send", { targeted: true, session: { status: "idle", column: "review" }, draft: "Brand new",
    client: { prompt: async () => undefined } });
  const shown = () => (view.transcript().match(/Brand new/g) ?? []).length;
  try {
    await view.choose(3);
    await view.answer(3, 12);
    await settle(20);
    await act(async () => view.button(/^Send$/)!.click());
    await settle(30);
    assert.equal(view.state(), "following", "the message belongs after the latest one, not under message 12");
    assert.equal(shown(), 1);
    await view.change({ status: "running", updatedAt: 5 });
    await view.live({ kind: "user_message", text: "Brand new", images: [], turnId: "turn-22" });
    await view.live({ kind: "agent_message", text: "Reply 22", final: true });
    await view.change({ status: "idle", updatedAt: 6 });
    await settle(40);
    assert.equal(shown(), 1);
    assert.equal(view.working(), false);
    assert.match(view.transcript(), /Reply 22/);
  } finally { await view.dispose(); }
});

test("another session's activity leaves an earlier message's rows as they are, and their end is still reachable", async () => {
  const view = await mount("minimap-replaced", { targeted: true });
  try {
    await view.choose(8);
    await view.answer(8, 12);
    await settle(20);
    const before = view.later.length;
    for (const id of ["other-1", "other-2"]) {
      // The subscription is replaced, and the agent keeps going before the server acknowledges it.
      await view.change({ id, title: id, status: "running" });
      await view.live({ kind: "agent_message", text: `Live beside ${id}`, final: true });
      await settle(40);
      await settle(20);
      assert.equal(view.laterNotice(), true, id);
      assert.equal(view.shows(8), true, id);
      assert.equal(view.later.length, before, "nothing the reader did not ask for is read into the transcript");
    }
    assert.equal(view.state(), "paused");
    const read = await view.readToEnd();
    assert.equal(read.at(-1), TAIL + 2);
    assert.equal(view.laterNotice(), false);
    assert.equal(view.state(), "following", "the true end follows again");
    assert.equal(view.working(), true);
    assert.doesNotMatch(view.text(), /could not be loaded|couldn't load/i);
  } finally { await view.dispose(); }
});

test("a reply that arrives while another message is being read is not lost", async () => {
  const view = await mount("minimap-second", { targeted: true });
  try {
    await view.choose(3);
    await view.answer(3, 12);
    await settle(20);
    await view.choose(17);
    await view.live({ kind: "agent_message", text: "The final reply", final: true });
    await view.answer(17, TURNS);
    await settle(20);
    const read = await view.readToEnd();
    assert.equal(read.at(-1), TAIL + 1);
    assert.match(view.transcript(), /The final reply/);
  } finally { await view.dispose(); }
});

test("Fork Conversation waits for the latest message instead of offering an earlier turn", async () => {
  const view = await mount("minimap-fork", { targeted: true, session: { status: "idle", column: "review",
    driver: "codex-app-server", agentId: "codex", agentName: "Codex", useWorktree: true, worktreePath: "/w" } });
  const item = async () => {
    await act(async () => view.button(/^More Actions$/)!.click());
    await settle(5);
    const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) => /Fork Conversation/.test(element.textContent ?? ""));
    const state = [found?.getAttribute("aria-disabled") === "true" || found?.hasAttribute("disabled"), found?.parentElement?.textContent];
    await act(async () => view.button(/^More Actions$/)!.click());
    await settle(5);
    return state;
  };
  try {
    assert.equal((await item())[0], false);
    await view.choose(3);
    await view.answer(3, 12);
    await settle(20);
    const [disabled, text] = await item();
    assert.equal(disabled, true);
    assert.match(String(text), /Jump to the latest message/);
  } finally { await view.dispose(); }
});

test("Jump to Latest ends the walk to an earlier message", async () => {
  const gates: (() => void)[] = [];
  let gated = false;
  const view = await mount("minimap-walk-cancel", { targeted: true,
    olderGate: () => gated ? new Promise<void>((resolve) => { gates.push(resolve); }) : Promise.resolve() });
  try {
    await view.choose(3);
    gated = true;
    await view.answer(3, 5, { events: [] });
    await settle();
    await act(async () => view.button(/Jump to Latest/)!.click());
    for (let page = 0; page < 6; page += 1) {
      for (const open of gates.splice(0)) open();
      await settle(10);
    }
    assert.equal(view.state(), "following");
    assert.equal(view.target(), undefined);
  } finally { await view.dispose(); }
});

test("two failed choices return a following reader to the latest message", async () => {
  const view = await mount("minimap-failed-twice");
  try {
    await view.choose(3);
    await view.choose(8);
    await act(async () => { for (const request of view.windows) request.reject(new ApiError("offline", 503)); });
    await settle(20);
    assert.equal(view.state(), "following");
  } finally { await view.dispose(); }
});

test("a reply read while its turn is still running is read again once the turn ends", async () => {
  let reads = 0;
  let final = false;
  const view = await mount("minimap-steered", { targeted: true,
    client: { getSessionPromptReply: async (_id: string, seq: number) => ({ seq, eventEpoch: 0, reply: `Read ${++reads}`, final, running: false }) } });
  const preview = async (index: number) => {
    const count = Number(view.rail()!.getAttribute("aria-valuemax"));
    await act(async () => { view.rail()!.dispatchEvent(new domWindow.MouseEvent("pointermove", {
      bubbles: true, clientY: (index / (count - 1)) * 72 }) as never); });
    await settle(120);
    return view.container.querySelector(".transcript-minimap-reply")?.textContent;
  };
  try {
    await view.live({ kind: "user_message", text: "Turn start", images: [], turnId: "turn-22" });
    await view.live({ kind: "agent_message", text: "Interim", final: true });
    await view.live({ kind: "user_message", text: "Steer it", images: [], turnId: "turn-22", deliveryIntent: "steer" });
    await settle(20);
    assert.equal(await preview(TURNS), "Read 1");
    await view.live({ kind: "agent_message", text: "The final answer", final: true });
    final = true;
    // The runner still says it is running while it closes the turn.
    await view.live({ kind: "agent_response_completed" });
    await settle(MINIMAP_REPLY_REFRESH_MS + 100);
    assert.equal(view.container.querySelector(".transcript-minimap-reply")?.textContent, "Read 2", "without moving away");
    await preview(0);
    assert.equal(await preview(TURNS), "Read 2", "a finished reply is kept");
  } finally { await view.dispose(); }
});

test("a message chosen across a reconnect is read again instead of walking to it", async () => {
  const view = await mount("minimap-reconnect", { targeted: true });
  try {
    await view.choose(3);
    await view.change({ id: "other", title: "Other", status: "running" });
    await settle(20);
    await view.answer(3, 5);
    await settle(20);
    assert.equal(view.windows.length, 2, "its answer predates the new subscription, so it may miss live events");
    const before = view.older.length;
    await view.answer(3, 5);
    await settle(20);
    assert.equal(view.target(), `item:user_message:${promptSeq(3)}`);
    assert.equal(view.older.length, before);
  } finally { await view.dispose(); }
});

test("a walk that fails returns a following reader to the latest message, and says so", async () => {
  let broken = false;
  const view = await mount("minimap-walk-failed", { targeted: true,
    olderGate: async () => { if (broken) throw new Error("offline"); } });
  try {
    await view.choose(3);
    broken = true;
    await view.answer(3, 5, { events: [] });
    await settle(20);
    await settle(20);
    assert.equal(view.state(), "following");
    assert.match(view.text(), /Couldn't load that message/);
  } finally { await view.dispose(); }
});

for (const [name, turn] of [["a loaded message", TURNS - 1], ["a message still being read", 3]] as const) {
  test(`sending after choosing ${name} returns to the latest, and nothing takes the reader away`, async () => {
    const view = await mount(`minimap-send-${turn}`, { targeted: true, session: { status: "idle", column: "review" },
      draft: "Brand new", client: { prompt: async () => undefined } });
    try {
      await view.choose(turn);
      await settle(20);
      assert.equal(view.state(), "paused");
      await act(async () => view.button(/^Send$/)!.click());
      await settle(30);
      assert.equal(view.state(), "following");
      if (turn === 3) await view.answer(3, 12);
      await settle(20);
      assert.equal(view.state(), "following");
      assert.equal(view.shows(3), false);
      assert.match(view.transcript(), /Brand new/);
    } finally { await view.dispose(); }
  });
}

test("a message whose read is overtaken by Jump to Latest stays dropped after the reader scrolls up", async () => {
  const view = await mount("minimap-overtaken", { targeted: true });
  try {
    await view.choose(3);
    await act(async () => view.button(/Jump to Latest/)!.click());
    await settle(20);
    assert.equal(view.state(), "following");
    await view.choose(TURNS - 1);
    await settle(20);
    await view.answer(3, 12);
    await settle(20);
    assert.equal(view.shows(3), false);
  } finally { await view.dispose(); }
});

test("a failed walk returns a previewing reader to previewing", async () => {
  let broken = false;
  const view = await mount("minimap-previewing", { targeted: true,
    olderGate: async () => { if (broken) throw new Error("offline"); } });
  try {
    await view.live({ kind: "tool_call", toolCallId: "tool", title: "Read the plan", status: "in_progress" });
    // Enough below it that revealing it does not reach the end, which would follow again.
    for (let note = 0; note < 9; note += 1) {
      await view.live({ kind: note % 2 ? "agent_message" : "stderr", text: `Note ${note}`, final: true });
    }
    await settle(20);
    await act(async () => view.container.querySelector<HTMLElement>("button.tl-working-step-text")!.click());
    await settle(20);
    assert.equal(view.state(), "previewing");
    await view.choose(3);
    broken = true;
    await view.answer(3, 5, { events: [] });
    await settle(20);
    await settle(20);
    assert.equal(view.state(), "previewing");
    assert.match(view.text(), /Couldn't load that message/);
  } finally { await view.dispose(); }
});

test("View Turn that finds nothing gives a reader back the state a dropped choice changed", async () => {
  let broken = false;
  const view = await mount("minimap-view-turn", { targeted: true, backgroundWork: true,
    olderGate: async () => { if (broken) throw new Error("offline"); },
    session: { backgroundWorkTracking: "managed", backgroundWorkState: "running", backgroundJobsAvailable: true,
      backgroundDeliveries: [], backgroundJobs: [{ id: "job", parentTurnId: "turn-1", launchType: "shell",
        registeredAt: 1, lastObservedAt: Date.now(), sourcePresent: true }] } as unknown as Partial<SessionView> });
  try {
    await view.choose(3);
    assert.equal(view.state(), "paused");
    broken = true;
    await act(async () => view.container.querySelector<HTMLElement>(".background-work-turn-head button")!.click());
    await settle(20);
    await settle(20);
    assert.equal(view.state(), "following");
    await view.answer(3, 5);
    await settle(20);
    assert.equal(view.shows(3), false, "the choice stays dropped");
  } finally { await view.dispose(); }
});
