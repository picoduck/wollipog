import "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { ControlPlaneToUi, RunnerView, SessionEvent, SessionView } from "@wollipog/protocol";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import type { ViewNavigation } from "../navigation.js";
import { animationFramePublishScheduler, setDefaultPublishScheduler, StoreProvider } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { loadSeen } from "../sessions-seen.js";
import { FeedbackProvider } from "./FeedbackProvider.js";
import { SessionDetail } from "./SessionDetail.js";
import { observeRenderProbe, SESSION_DETAIL_PROBE, TIMELINE_ROW_PROBE } from "./render-probe.js";

/**
 * While an agent streams, only the transcript row whose data changed renders (#2763).
 *
 * Every transcript row reports to a render probe as `timeline-row:<item id>`. A reply streams into
 * the session one socket frame at a time; each frame is published on its animation frame, and the
 * rows before the reply (the earlier prompts, replies and a settled tool step) must not render.
 */

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
// This file exercises the batching, so it publishes on (hand-cranked) animation frames.
setDefaultPublishScheduler(animationFramePublishScheduler);
Object.defineProperty(domWindow.Element.prototype, "getBoundingClientRect", {
  configurable: true,
  value() {
    return { x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 72, width: 800, height: 72, toJSON: () => ({}) };
  },
});
for (const [name, value] of [["clientHeight", 1_200], ["offsetHeight", 72]] as const) {
  Object.defineProperty(domWindow.HTMLElement.prototype, name, { configurable: true, get: () => value });
}
const animationFrames = new Map<number, FrameRequestCallback>();
let nextFrame = 1;
domWindow.requestAnimationFrame = ((callback: FrameRequestCallback) => {
  const handle = nextFrame++;
  animationFrames.set(handle, callback);
  return handle;
}) as unknown as typeof domWindow.requestAnimationFrame;
domWindow.cancelAnimationFrame = ((handle: number) => { animationFrames.delete(handle); }) as unknown as typeof domWindow.cancelAnimationFrame;
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  Element: domWindow.Element,
  HTMLElement: domWindow.HTMLElement,
  HTMLTextAreaElement: domWindow.HTMLTextAreaElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  File: domWindow.File,
  FileReader: domWindow.FileReader,
  MutationObserver: domWindow.MutationObserver,
  getComputedStyle: domWindow.getComputedStyle.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const runner = {
  runnerId: "runner-1",
  hostname: "runner-host",
  os: "linux",
  version: "1",
  status: "online",
  agents: [{
    id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex-app-server", available: true,
  }],
  workspaces: [],
  connectedAt: 1,
  lastSeen: 1,
  protocolVersion: 106,
} as RunnerView;

function sessionView(id: string, patch: Partial<SessionView> = {}): SessionView {
  return {
    id,
    runnerId: runner.runnerId,
    workspaceId: null,
    workspaceName: null,
    projectId: null,
    agentId: "codex",
    agentName: "Codex",
    title: "Stream Render Fixture",
    status: "running",
    column: "running",
    useWorktree: false,
    worktreePath: null,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastEventAt: null,
    messageCount: 0,
    eventEpoch: 0,
    preview: null,
    pendingApproval: null,
    driver: "codex-app-server",
    model: null,
    effort: null,
    permissionMode: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: false,
    ...patch,
  };
}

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

const history: SessionEvent["payload"][] = [
  { kind: "user_message", text: "Summarize the repository", images: [] },
  { kind: "agent_message", text: "It is a control plane, a runner and a **web** client." },
  { kind: "user_message", text: "Which one owns sessions?", images: [] },
  { kind: "tool_call", toolCallId: "tool-1", title: "Read sessions.ts", toolKind: "read", status: "completed" },
  { kind: "agent_message", text: "The control plane, in `sessions.ts`." },
  { kind: "user_message", text: "And the transcript?", images: [] },
];

async function mount() {
  const fixture = sessionView("stream-render");
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: "stream-render",
    runtimeKey: "stream-render:1",
    createSocket: () => socket,
    close() {},
  };
  const navigation: ViewNavigation = {
    current: () => ({ name: "session", id: fixture.id }),
    push() {},
    listen: () => () => {},
  };
  const apiClient = {
    ...api,
    session: () => new Promise<never>(() => {}),
    searchWorkspaceReferences: async () => ({ results: [], truncated: false }),
  } as unknown as ApiClient;
  const rightPanel = {
    open: false, mode: "launcher", width: 360, dragging: false, subagentTarget: null,
    toggle() {}, openMode() {}, show() {}, setMode() {}, setWidth() {}, expanded: false, setExpanded() {}, setDragging() {}, close() {},
    selectSubagent() {}, showSubagent() {}, consumeSubagentFocusRequest() {},
  };
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  let seq = 0;
  const frame = async () => {
    await act(async () => {
      for (let round = 0; round < 4 && animationFrames.size > 0; round += 1) {
        const due = [...animationFrames.values()];
        animationFrames.clear();
        for (const callback of due) callback(performance.now());
      }
    });
  };
  const push = async (message: ControlPlaneToUi) => {
    await act(async () => socket.push(message));
    await frame();
  };
  const append = async (payload: SessionEvent["payload"]) => {
    seq += 1;
    await push({ type: "session_event", event: { id: seq, sessionId: fixture.id, seq, ts: seq, payload } });
  };
  await act(async () => root.render(
    <ApiProvider client={apiClient}>
      <StoreProvider connection={connection} navigation={navigation}>
        <FeedbackProvider>
          <SessionDetail sessionId={fixture.id} mode="expanded" rightPanel={rightPanel as never} onOpenTerminal={() => {}} />
        </FeedbackProvider>
      </StoreProvider>
    </ApiProvider>,
  ));
  await push({
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false, projects: true },
    runners: [runner], boxes: [], projects: [], sessions: [fixture]
  });
  for (const payload of history) await append(payload);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
  await frame();
  return {
    fixture,
    container,
    push,
    append,
    /** Several frames received before one animation frame publishes them together. */
    async pushTogether(messages: ControlPlaneToUi[]) {
      await act(async () => { for (const message of messages) socket.push(message); });
      await frame();
    },
    lastSeq: () => seq,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("streaming a reply renders only its own transcript row", async () => {
  const view = await mount();
  const rendered = new Map<string, number>();
  const stop = observeRenderProbe(TIMELINE_ROW_PROBE, (id) => rendered.set(id, (rendered.get(id) ?? 0) + 1));
  try {
    assert.ok(view.container.textContent?.includes("And the transcript?"), "the history is rendered");
    const words = "The transcript is folded from the session's events by the web client".split(" ");
    for (const word of words) await view.append({ kind: "agent_message", text: `${word} ` });
    assert.ok(view.container.textContent?.includes("folded from the session's events"), "the reply streamed in");
    // A paced upsert carrying the streamed counters, as the control plane sends four times a second.
    await view.push({
      type: "session_upsert",
      session: sessionView(view.fixture.id, { messageCount: history.length + words.length, preview: "folded" }),
    });

    const replyRow = `${TIMELINE_ROW_PROBE}:${history.length + 1}`;
    assert.ok((rendered.get(replyRow) ?? 0) > 0, `the streaming reply renders (${[...rendered.keys()].join(", ")})`);
    const others = [...rendered].filter(([id]) => id !== replyRow);
    assert.deepEqual(others, [], "no row whose data did not change renders while the reply streams");
    assert.ok((rendered.get(replyRow) ?? 0) <= words.length, "and the reply renders at most once per frame");
  } finally {
    stop();
    await view.unmount();
  }
});

test("a chunk that only lengthens the reply renders the transcript, not the session view", async () => {
  const view = await mount();
  let sessionViewRenders = 0;
  const transcriptRows = new Map<string, number>();
  const stops = [
    observeRenderProbe(SESSION_DETAIL_PROBE, () => { sessionViewRenders += 1; }),
    observeRenderProbe(TIMELINE_ROW_PROBE, (id) => transcriptRows.set(id, (transcriptRows.get(id) ?? 0) + 1)),
  ];
  try {
    const words = "Each chunk folds into the reply the session view already derived".split(" ");
    await view.append({ kind: "agent_message", text: `${words[0]} ` });
    const afterFirst = sessionViewRenders;
    assert.ok(afterFirst > 0, "the reply's first chunk is a new transcript item, which the session view derives");
    for (const word of words.slice(1)) await view.append({ kind: "agent_message", text: `${word} ` });
    const reply = words.join(" ");
    const text = () => view.container.textContent ?? "";
    assert.ok(text().includes(reply), "every chunk is shown");
    assert.equal(sessionViewRenders, afterFirst, "and none of the later chunks rendered the session view");
    const replyRow = `${TIMELINE_ROW_PROBE}:${history.length + 1}`;
    assert.ok((transcriptRows.get(replyRow) ?? 0) >= words.length - 1, "the reply's row rendered for each of them");

    // A paced upsert that only moves the streamed counters renders no more of the session view
    // (#2872); what reads them reads them live, like the seen marker for the inbox's unread badge. It
    // was first marked at the time it opened, with no activity yet, so the new activity comes later.
    const activityAt = Date.now() + 60_000;
    await view.push({
      type: "session_upsert",
      session: sessionView(view.fixture.id, {
        messageCount: history.length + words.length, preview: "derived", lastEventAt: activityAt, updatedAt: activityAt,
      }),
    });
    assert.equal(sessionViewRenders, afterFirst, "a streaming-only upsert does not render the session view");
    assert.equal(loadSeen()[view.fixture.id], activityAt, "the open session is marked seen at its new activity time");
    assert.equal(text().split(reply).length, 2, "the reply appears exactly once");

    // A change to anything else renders it, and it then derives the chunks itself: nothing doubles.
    await view.push({ type: "session_upsert", session: sessionView(view.fixture.id, { title: "Renamed Fixture" }) });
    assert.ok(sessionViewRenders > afterFirst, "a title change renders the session view");
    assert.equal(text().split(reply).length, 2, "the reply still appears exactly once");

    // Chunks after that render fold onto the item it derived, each once.
    const afterRename = sessionViewRenders;
    const more = "and keeps folding after the view rendered".split(" ");
    for (const word of more) await view.append({ kind: "agent_message", text: `${word} ` });
    const whole = `${reply} ${more.join(" ")}`;
    assert.equal(text().split(whole).length, 2, "the whole reply appears exactly once");
    assert.equal(sessionViewRenders, afterRename, "and the later chunks rendered no session view");

    // A tool call is a new item: the session view renders, and the reply stays whole before it.
    const before = sessionViewRenders;
    await view.append({ kind: "tool_call", toolCallId: "tool-2", title: "Read timeline.ts", toolKind: "read", status: "completed" });
    assert.ok(sessionViewRenders > before, "a structural event renders the session view");
    await view.append({ kind: "agent_message", text: "After the tool." });
    assert.ok(text().includes("After the tool."), "a reply after the tool is its own item");
    assert.equal(text().split(reply).length, 2, "the first reply still appears exactly once");
  } finally {
    stops.forEach((stop) => stop());
    await view.unmount();
  }
});

test("a replayed chunk that replaces one already folded shows its own text (#2872)", async () => {
  const view = await mount();
  try {
    for (const word of ["Alpha", "Bravo", "Charlie"]) await view.append({ kind: "agent_message", text: `${word} ` });
    const text = () => view.container.textContent ?? "";
    assert.ok(text().includes("Alpha Bravo Charlie"));
    const bravo = view.lastSeq() - 1;
    const next = view.lastSeq() + 1;
    // A replay rewrites Bravo's event in place while a new chunk arrives, both in one published frame.
    await view.pushTogether([
      { type: "session_event", event: { id: 9_000 + bravo, sessionId: view.fixture.id, seq: bravo, ts: bravo, payload: { kind: "agent_message", text: "Xray " } } },
      { type: "session_event", event: { id: next, sessionId: view.fixture.id, seq: next, ts: next, payload: { kind: "agent_message", text: "Delta " } } },
    ]);
    assert.ok(text().includes("Alpha Xray Charlie Delta"), `the replaced chunk's text is shown: ${text()}`);
    assert.ok(!text().includes("Bravo"));
  } finally {
    await view.unmount();
  }
});

test("a replay that rewrites an event the view already derived renders the view (#2872)", async () => {
  const view = await mount();
  try {
    for (const word of ["Alpha", "Bravo"]) await view.append({ kind: "agent_message", text: `${word} ` });
    const text = () => view.container.textContent ?? "";
    assert.ok(text().includes("in sessions.ts"));
    const charlie = view.lastSeq() + 1;
    // A chunk, then a replay of an earlier reply with corrected text, then a paced upsert, all in
    // one published frame: the array keeps both ends, but the store marks it as a merge.
    await view.pushTogether([
      { type: "session_event", event: { id: charlie, sessionId: view.fixture.id, seq: charlie, ts: charlie, payload: { kind: "agent_message", text: "Charlie " } } },
      { type: "session_event", event: { id: 9_005, sessionId: view.fixture.id, seq: 5, ts: 5, payload: { kind: "agent_message", text: "The control plane, in the hub." } } },
      { type: "session_upsert", session: sessionView(view.fixture.id, { messageCount: 12, preview: "Charlie" }) },
    ]);
    assert.ok(text().includes("The control plane, in the hub."), `the corrected reply is shown: ${text()}`);
    assert.ok(!text().includes("in sessions.ts"));
    assert.ok(text().includes("Alpha Bravo Charlie"));
  } finally {
    await view.unmount();
  }
});

test("SessionDetailLoaded does not re-render on unrelated structural session upserts (#5192)", async () => {
  const view = await mount();
  let sessionViewRenders = 0;
  const stop = observeRenderProbe(SESSION_DETAIL_PROBE, () => { sessionViewRenders += 1; });
  try {
    const baseline = sessionViewRenders;
    await view.push({
      type: "session_upsert",
      session: sessionView("other-1", { status: "running", title: "Background 1", projectId: "proj-other" }),
    });
    await view.push({
      type: "session_upsert",
      session: sessionView("other-1", { status: "idle", title: "Background 1 Renamed", projectId: "proj-other" }),
    });
    await view.push({
      type: "session_upsert",
      session: sessionView("other-2", { status: "input_required", title: "Background 2" }),
    });
    await view.push({ type: "session_removed", sessionId: "other-1" });
    assert.equal(
      sessionViewRenders,
      baseline,
      "unrelated structural session changes must not re-render SessionDetailLoaded for showWorktreeSetupNotice",
    );
  } finally {
    stop();
    await view.unmount();
  }
});
