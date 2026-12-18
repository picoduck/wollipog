import "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type {
  ControlPlaneToUi, GitStatusInfo, GitSummaryInfo, IdentityAdministrationView, RunnerView, SessionEvent,
  SessionEventsResponse, SessionView,
} from "@wollipog/protocol";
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

// #5222: opening a session from the Inbox, counted at the API boundary. The detail lookup, the
// bounded opening and the stream subscription start together; nothing is read twice; the
// acknowledgement's certificate settles history without another read; the expanded view reuses
// the viewer's identity; the summary starts only after the local status read.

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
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

function transcript(sessionId: string, last: number): SessionEvent[] {
  return Array.from({ length: last }, (_, index) => ({
    id: index + 1, seq: index + 1, ts: index + 1, sessionId,
    payload: index === 0 ? { kind: "user_message", text: "Open the session", images: [] }
      : { kind: "agent_message", text: `Answer part ${index + 1}`, final: true },
  }));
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

test("opening a session from the Inbox pipelines its first reads and repeats none (#5222)", async () => {
  const target = sessionRow("open-target", { backgroundJobsAvailable: true });
  const detail = deferred<{ session: SessionView }>();
  const opening = deferred<SessionEventsResponse>();
  const status = deferred<{ status: GitStatusInfo }>();
  const summary = deferred<{ summary: GitSummaryInfo }>();
  const identity = { context: { userId: "user-1", organizationId: "org-1", role: "owner" }, organizations: [],
    memberships: [], teams: [] } as unknown as IdentityAdministrationView;
  const recorder = recordingClient({
    session: () => detail.promise,
    getSessionTurnStartPage: () => opening.promise,
    getIdentity: async () => identity,
    git: () => status.promise,
    gitSummary: () => summary.promise,
  });
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: "inbox-session-open", runtimeKey: "inbox-session-open:1", createSocket: () => socket, close() {},
  };
  const mountPoint = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(mountPoint as never);
  const root = createRoot(mountPoint);
  cleanup(async () => {
    await act(async () => { root.unmount(); });
    mountPoint.remove();
    domWindow.localStorage.clear();
  });
  let panel: RightPanelState = rightPanel;
  const render = async (expandedSessionId: string | null) => {
    await act(async () => {
      root.render(
        <ApiProvider client={recorder.client}>
          <StoreProvider connection={connection} navigation={navigation}>
            <ViewerIdentityProvider>
              <FeedbackProvider>
                <InboxView expandedSessionId={expandedSessionId} rightPanel={panel} onOpenTerminal={() => undefined}
                  onExpand={(id) => { void render(id); }} onCollapse={() => { void render(null); }} />
              </FeedbackProvider>
            </ViewerIdentityProvider>
          </StoreProvider>
        </ApiProvider>,
      );
    });
  };
  await render(null);
  // A paged snapshot carries list rows only; the preview must hydrate its detail.
  await act(async () => socket.push({
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true, paginatedSessionHistory: true,
      currentTurnOpening: true, subscriptionCoverage: true, projects: false },
    runners: [runner], boxes: [], sessions: [{ ...target, projection: "summary" }], sessionsComplete: true,
  }));
  await settle();

  // The desktop Inbox previews its first row: detail, opening and subscription are all in flight
  // together, before any of them has answered.
  assert.equal(recorder.count("session"), 1, "one detail lookup");
  assert.equal(recorder.count("getSessionTurnStartPage"), 1, "one bounded opening, not waiting for detail");
  const subscription = socket.sent.filter((frame) => frame.type === "session_subscriptions" &&
    frame.sessionIds?.includes(target.id)).at(-1);
  assert.ok(subscription?.revision != null, "the subscription is requested alongside");

  await act(async () => socket.push({ type: "session_subscriptions_applied", revision: subscription.revision!,
    sessionIds: [target.id], coverage: [{ sessionId: target.id, eventEpoch: 0, throughSeq: 3 }] }));
  await act(async () => detail.resolve({ session: { ...target, backgroundJobs: [] } }));
  await act(async () => opening.resolve({ events: transcript(target.id, 3), eventEpoch: 0, turnStartSeq: 1,
    nextAfter: 3, tailSeq: 3, hasMoreLater: false, hasMoreOlder: false, turnAligned: true, cacheComplete: true }));
  await settle();
  assert.ok(mountPoint.textContent!.includes("Answer part 3"), "the transcript painted");
  assert.equal(recorder.count("session"), 1, "the mounted reader does not read its detail again");
  assert.equal(recorder.count("getSessionTurnStartPage"), 1);
  assert.equal(recorder.count("getSessionEventPage"), 0, "the certificate leaves no post-acknowledgement read");
  assert.equal(recorder.count("getSessionEventTailPage"), 0, "no viewport backfill after a complete opening");
  assert.equal(recorder.count("getIdentity"), 1, "the viewer provider's read");

  // Expanding the same session keeps its reader and its reads, adds no identity request, and
  // starts the summary only once the local status read has answered.
  await render(target.id);
  await settle();
  assert.equal(recorder.count("session"), 1);
  assert.equal(recorder.count("getSessionTurnStartPage"), 1);
  assert.equal(recorder.count("getIdentity"), 1, "the expanded composer reuses the viewer's identity");
  assert.equal(recorder.count("git"), 1);
  assert.equal(recorder.count("gitSummary"), 0, "the summary waits for the status read");
  await act(async () => status.resolve({ status: { branch: "main", files: [], hasChanges: false, ahead: 0, remoteUrl: null } }));
  await settle();
  assert.equal(recorder.count("gitSummary"), 1);
  assert.equal(recorder.count("git"), 1);

  // Session Tools and Background Work show the inventory the lookup already hydrated.
  for (const mode of ["launcher", "background"] as const) {
    panel = { ...rightPanel, open: true, mode };
    await render(target.id);
    await settle();
    assert.equal(recorder.count("session"), 1, `${mode} reuses the hydrated inventory`);
  }
});
