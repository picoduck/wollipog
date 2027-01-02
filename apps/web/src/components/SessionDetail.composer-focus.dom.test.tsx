import { fireDomEvent } from "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import {
  MAX_PROMPT_IMAGES,
  WORKSPACE_REFERENCE_MIME_TYPE,
  type ControlPlaneToUi,
  type RunnerView,
  type SessionEvent,
  type SessionView,
  type SideChatView,
} from "@wollipog/protocol";
import { api, ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { COMPOSER_FOCUS_DIAGNOSTIC_EVENT } from "../composer-focus.js";
import { dictationStore } from "../dictation-store.js";
import { TestMicrophone } from "../dictation-test-microphone.js";
import { ENTER_KEY_STORAGE_KEY } from "../enter-key.js";
import { LOCAL_INSTANCE_SCOPE } from "../instance-storage.js";
import { KEYBOARD_DISMISS_BLUR_EVENT, TOUCH_PHONE_MEDIA } from "../mobile-viewport.js";
import { setQuestionResponseStyle } from "../question-response-style.js";
import { focusSessionRequest } from "./SessionApproval.js";
import {
  deleteComposerDraftIfMatches,
  loadComposerDraft,
  saveComposerDraft,
  type ComposerDraft,
} from "../composer-drafts.js";
import type { ViewNavigation } from "../navigation.js";
import { StoreProvider, useStoreActions, useStoreSelector } from "../store.js";
import {
  QUEUED_EDIT_RECOVERY_MAX_BYTES,
  clearDurableQueuedEditRecovery,
  clearQueuedEditRecovery,
  clearRuntimeQueuedEditRecoveriesForInstance,
  loadDurableQueuedEditRecovery,
  loadRuntimeQueuedEditRecovery,
  queuedEditRecoveryAccountKey,
  ownStoredQueuedEditRecovery,
  saveDurableQueuedEditRecovery,
  storeOwnQueuedEditRecovery,
  storedQueuedEditRecovery,
  type QueuedPromptEditRecovery,
} from "../queued-edit-recovery.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { clearSessionDetailComposerRuntimeForInstance, SessionDetail } from "./SessionDetail.js";
import { FeedbackProvider } from "./FeedbackProvider.js";
import { loadComposerEditCopy, saveComposerEditCopy } from "../composer-edit-copy.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { withCapturedAnimationFrames, withScopedClockOverrides } from "./test-clock-overrides.js";
import { forgetViewerIdentity } from "../viewer-identity-read.js";
import type { RightPanelMode } from "../right-panel.js";

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
const VIEWPORT_HEIGHT = 1_200;
const ROW_HEIGHT = 72;
Object.defineProperty(domWindow.Element.prototype, "getBoundingClientRect", {
  configurable: true,
  value() {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 800,
      bottom: ROW_HEIGHT,
      width: 800,
      height: ROW_HEIGHT,
      toJSON: () => ({}),
    };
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
  HTMLTextAreaElement: domWindow.HTMLTextAreaElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  File: domWindow.File,
  FileReader: domWindow.FileReader,
  MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  MutationObserver: domWindow.MutationObserver,
  getComputedStyle: domWindow.getComputedStyle.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

type FrameRequest = { id: number; callback: FrameRequestCallback };
let nextFrameId = 1;
let frames: FrameRequest[] = [];
domWindow.requestAnimationFrame = ((callback: FrameRequestCallback) => {
  const id = nextFrameId++;
  frames.push({ id, callback });
  return id;
}) as unknown as typeof domWindow.requestAnimationFrame;
domWindow.cancelAnimationFrame = ((id: number) => {
  frames = frames.filter((frame) => frame.id !== id);
}) as unknown as typeof domWindow.cancelAnimationFrame;

function flushFrames() {
  const queued = frames;
  frames = [];
  for (const frame of queued) frame.callback(0);
}

const runner = {
  runnerId: "runner-1",
  hostname: "runner-host",
  os: "linux",
  version: "1",
  status: "online",
  agents: [{
    id: "codex",
    name: "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: "codex-app-server",
    available: true,
  }],
  workspaces: [],
  connectedAt: 1,
  lastSeen: 1,
  protocolVersion: 67,
} as RunnerView;

function session(id: string): SessionView {
  return {
    id,
    runnerId: runner.runnerId,
    workspaceId: null,
    workspaceName: null,
    projectId: null,
    agentId: "codex",
    agentName: "Codex",
    title: "Composer Focus Fixture",
    status: "idle",
    column: "review",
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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

interface Fixture {
  composer: HTMLTextAreaElement;
  container: HTMLDivElement;
  mountPoint: HTMLDivElement;
  root: Root;
  rerenderWithDraftLoader: (loader: ComposerDraftLoader) => Promise<void>;
  /** Opens or closes the stub side panel and renders again. */
  setRightPanelOpen: (open: boolean) => Promise<void>;
  /** Opens or hides the bottom terminal dock, as the app shell does (#2866). */
  setTerminalOpen: (open: boolean) => Promise<void>;
  rerenderSessionWithDraftLoader: (sessionId: string, loader: ComposerDraftLoader) => Promise<void>;
  remountWithDraftLoader: (loader: ComposerDraftLoader) => Promise<HTMLTextAreaElement>;
  fullReloadWithDraftLoader: (loader: ComposerDraftLoader) => Promise<HTMLTextAreaElement>;
  /** Drops the shared identity read, as a new connection does, so the next mount reads it again. */
  forgetIdentity: () => void;
  sessionId: string;
  alternateSessionId: string;
  instanceScope: string;
  pushSession: (patch: Partial<SessionView>) => Promise<void>;
  pushSessionSync: (patch: Partial<SessionView>) => void;
  pushEvent: (payload: SessionEvent["payload"]) => Promise<void>;
  closeSocket: (code: number) => Promise<void>;
  /** Rerenders the same SessionDetail (same key) as the Inbox's preview or its expanded view. */
  setMode: (mode: "expanded" | "preview") => Promise<void>;
}

type ComposerDraftLoader = (sessionId: string, instanceScope: string) => Promise<ComposerDraft | null>;

interface FixtureOptions {
  client?: Partial<ApiClient>;
  mainEventPayloads?: SessionEvent["payload"][];
  rightPanelMode?: "launcher" | "sidechat" | "background";
  /** The panel's `setMode` takes effect at the next render, as choosing a tool does (#2844). */
  rightPanelFollowsSetMode?: boolean;
  /**
   * The side panel is expanded over the chat column (#2845); Restore Panel calls are recorded. `value`
   * (default true) can change between renders.
   */
  rightPanelExpanded?: { calls: boolean[]; value?: boolean };
  composerDraftCleanup?: typeof deleteComposerDraftIfMatches;
  sessionCapabilities?: SessionView["agentCapabilities"];
  sessionPatch?: Partial<SessionView>;
  runnerProtocolVersion?: number;
  strictMode?: boolean;
  composerFocusIntent?: "message" | "reply" | null;
  onComposerFocusConsumed?: () => void;
  onApprove?: () => void;
  onDeny?: () => void;
  /** Each Hide Terminal request the session makes (#2866). */
  hideTerminalCalls?: number[];
  /** The terminal dock is open from the first render (#2866). */
  terminalOpen?: boolean;
}

function EventSeeder({ sessionId, payloads }: { sessionId: string; payloads: SessionEvent["payload"][] }) {
  const ready = useStoreSelector((state) => state.sessions.has(sessionId));
  const { dispatch } = useStoreActions();
  React.useEffect(() => {
    if (!ready) return;
    payloads.forEach((payload, index) => {
      dispatch({
        type: "msg",
        msg: {
          type: "session_event",
          event: {
            id: index + 1,
            sessionId,
            seq: index + 1,
            ts: index + 1,
            payload,
          },
        },
      });
    });
  }, [dispatch, payloads, ready, sessionId]);
  return null;
}

let fixtureSequence = 0;

async function mountFixture(draft: Deferred<ComposerDraft | null>, options: FixtureOptions = {}): Promise<Fixture> {
  fixtureSequence += 1;
  frames = [];
  const currentSession = session(`composer-focus-${fixtureSequence}`);
  const alternateSession = session(`composer-focus-${fixtureSequence}-alternate`);
  if (options.sessionPatch) Object.assign(currentSession, options.sessionPatch);
  if (options.sessionCapabilities) currentSession.agentCapabilities = options.sessionCapabilities;
  const fixtureRunner = options.sessionCapabilities && "models" in options.sessionCapabilities
    ? {
        ...runner,
        protocolVersion: options.runnerProtocolVersion ?? runner.protocolVersion,
        agents: runner.agents.map((agent) => ({ ...agent, capabilities: options.sessionCapabilities })),
      } as RunnerView
    : { ...runner, protocolVersion: options.runnerProtocolVersion ?? runner.protocolVersion };
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: `composer-focus-${fixtureSequence}`,
    runtimeKey: `composer-focus-${fixtureSequence}:1`,
    createSocket: () => socket,
    close() {},
  };
  const navigation: ViewNavigation = {
    current: () => ({ name: "session", id: currentSession.id }),
    push() {},
    listen: () => () => {},
  };
  const client = {
    ...api,
    // The authoritative snapshot below wins before the routed-session fallback needs to settle.
    session: () => new Promise<never>(() => {}),
    getIdentity: async () => ({
      context: {
        userId: "user-1",
        userName: "Test User",
        organizationId: "org-1",
        organizationName: "Test Organization",
        role: "owner" as const,
        deviceId: "device-1",
        localBootstrap: false,
      },
      organizations: [],
      memberships: [],
      teams: [],
    }),
    preparePromptImages: async (
      _sessionId: string,
      images: Parameters<ApiClient["preparePromptImages"]>[1],
    ) => images,
    ...options.client,
  } as unknown as ApiClient;
  const rightPanel = {
    open: options.rightPanelMode != null,
    mode: (options.rightPanelMode ?? "launcher") as RightPanelMode,
    width: 360,
    dragging: false,
    subagentTarget: null,
    toggle() {},
    openMode() {},
    show() {},
    setMode(mode: RightPanelMode) { if (options.rightPanelFollowsSetMode) rightPanel.mode = mode; },
    setWidth() {},
    get expanded() { return options.rightPanelExpanded ? options.rightPanelExpanded.value ?? true : false; },
    setExpanded(value: boolean) { options.rightPanelExpanded?.calls.push(value); },
    setDragging() {},
    close() {},
    selectSubagent() {},
    showSubagent() {},
    consumeSubagentFocusRequest() {},
  };
  const mountPoint = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(mountPoint as never);
  // Dialogs are portalled to <body>, so the test queries the body.
  const container = domWindow.document.body as unknown as HTMLDivElement;
  const root = createRoot(mountPoint);
  let detailMount = 0;
  let detailMode: "expanded" | "preview" = "expanded";
  let currentLoader: ComposerDraftLoader = () => draft.promise;
  let terminalOpen = options.terminalOpen ?? false;
  const renderWithDraftLoader = (
    loader: ComposerDraftLoader,
    sessionId = currentSession.id,
    showDetail = true,
  ) => {
    currentLoader = loader;
    const content = (
      <ApiProvider client={client}>
        <StoreProvider connection={connection} navigation={navigation}>
          <FeedbackProvider>
            {options.mainEventPayloads && (
              <EventSeeder sessionId={currentSession.id} payloads={options.mainEventPayloads} />
            )}
            {showDetail && (
              <SessionDetail
                key={detailMount}
                sessionId={sessionId}
                mode={detailMode}
                rightPanel={rightPanel}
                onOpenTerminal={() => {}}
                terminalOpen={terminalOpen}
                onHideTerminal={() => {
                  options.hideTerminalCalls?.push(Date.now());
                  // As the app shell does: the dock goes, and the composer comes back in the same commit.
                  terminalOpen = false;
                  renderWithDraftLoader(currentLoader);
                }}
                composerFocusIntent={options.composerFocusIntent === null ? undefined : options.composerFocusIntent ?? "message"}
                onComposerFocusConsumed={options.onComposerFocusConsumed}
                onApprove={options.onApprove}
                onDeny={options.onDeny}
                composerDraftLoader={loader}
                composerDraftCleanup={options.composerDraftCleanup}
              />
            )}
          </FeedbackProvider>
        </StoreProvider>
      </ApiProvider>
    );
    root.render(options.strictMode ? <React.StrictMode>{content}</React.StrictMode> : content);
  };
  const rerenderWithDraftLoader = async (loader: ComposerDraftLoader) => {
    await act(async () => renderWithDraftLoader(loader));
  };
  const rerenderSessionWithDraftLoader = async (sessionId: string, loader: ComposerDraftLoader) => {
    await act(async () => renderWithDraftLoader(loader, sessionId));
  };
  const remountWithDraftLoader = async (loader: ComposerDraftLoader) => {
    detailMount += 1;
    await act(async () => {
      renderWithDraftLoader(loader);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const remounted = container.querySelector(".composer-input") as HTMLTextAreaElement | null;
    assert.ok(remounted, "the remounted SessionDetail composer is available");
    return remounted;
  };
  const fullReloadWithDraftLoader = async (loader: ComposerDraftLoader) => {
    await act(async () => renderWithDraftLoader(loader, currentSession.id, false));
    clearSessionDetailComposerRuntimeForInstance(LOCAL_INSTANCE_SCOPE);
    // A reload starts a new page: nothing read for the previous one, including identity, survives.
    forgetViewerIdentity(client as unknown as ApiClient);
    detailMount += 1;
    await act(async () => {
      renderWithDraftLoader(loader);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const reloaded = container.querySelector(".composer-input") as HTMLTextAreaElement | null;
    assert.ok(reloaded, "the fully reloaded SessionDetail composer is available");
    return reloaded;
  };
  await act(async () => {
    renderWithDraftLoader(() => draft.promise);
  });
  await act(async () => {
    socket.push({
      type: "snapshot",
      capabilities: {
        sessionSubscriptionsV2: false,
        boundedDelivery: false,
        paginatedSessionHistory: false,
        projects: true,
      },
      runners: [fixtureRunner],
      boxes: [],
      projects: [],
      sessions: [currentSession, alternateSession],
    });
  });
  const composer = container.querySelector(".composer-input") as HTMLTextAreaElement | null;
  assert.ok(composer, "the real SessionDetail composer is mounted");
  const pushSessionSync = (patch: Partial<SessionView>) => {
    Object.assign(currentSession, patch);
    socket.push({ type: "session_upsert", session: { ...currentSession } });
  };
  return {
    composer,
    container,
    mountPoint,
    root,
    rerenderWithDraftLoader,
    setRightPanelOpen: async (open) => {
      rightPanel.open = open;
      await act(async () => renderWithDraftLoader(currentLoader));
    },
    setTerminalOpen: async (open) => {
      terminalOpen = open;
      await act(async () => renderWithDraftLoader(currentLoader));
    },
    rerenderSessionWithDraftLoader,
    remountWithDraftLoader,
    fullReloadWithDraftLoader,
    forgetIdentity: () => forgetViewerIdentity(client as unknown as ApiClient),
    sessionId: currentSession.id,
    alternateSessionId: alternateSession.id,
    instanceScope: LOCAL_INSTANCE_SCOPE,
    pushSession: async (patch) => {
      await act(async () => { pushSessionSync(patch); });
    },
    pushSessionSync,
    pushEvent: async (payload) => {
      currentSession.messageCount += 1;
      const seq = currentSession.messageCount;
      await act(async () => {
        socket.push({
          type: "session_event",
          event: { id: seq, sessionId: currentSession.id, seq, ts: seq + 1, payload },
        });
      });
    },
    closeSocket: async (code) => {
      await act(async () => { socket.onclose?.({ code }); });
    },
    setMode: async (mode) => {
      detailMode = mode;
      await act(async () => renderWithDraftLoader(currentLoader));
    },
  };
}

async function unmountFixture(fixture: Fixture) {
  await act(async () => fixture.root.unmount());
  fixture.mountPoint.remove();
  frames = [];
}

test("a failed account switch notice can be dismissed to edit and retry the current session", async () => {
  const draft = deferred<ComposerDraft | null>();
  const failure = {
    providerAccountId: "other-account",
    providerAccountLabel: "Other Account",
    reason: "the provider conversation cannot be resumed under another account",
    detectedAt: 5,
  };
  const fixture = await mountFixture(draft, {
    sessionPatch: { providerAccountSwitchFailure: failure },
  });
  try {
    assert.equal(fixture.composer.disabled, true);
    const banner = fixture.container.querySelector('[aria-label="Account Switch Failed"]');
    assert.ok(banner);
    const dismiss = [...banner.querySelectorAll("button")].find((button) =>
      button.getAttribute("aria-label") === "Dismiss Notice");
    assert.ok(dismiss);
    await act(async () => { dismiss.click(); });
    assertNoDomNode(fixture.container.querySelector('[aria-label="Account Switch Failed"]'));
    assert.equal(fixture.composer.disabled, false);
    await act(async () => fireDomEvent.change(fixture.composer, { target: { value: "Continue" } }));
    assert.equal(fixture.composer.value, "Continue");

    await fixture.pushSession({ providerAccountSwitchFailure: { ...failure, detectedAt: 6 } });
    assert.ok(fixture.container.querySelector('[aria-label="Account Switch Failed"]'));
    assert.equal(fixture.composer.disabled, true, "a new failure still requires acknowledgement");
  } finally {
    await unmountFixture(fixture);
  }
});

function recordSelections(composer: HTMLTextAreaElement) {
  const calls: Array<{ value: string; start: number | null; end: number | null }> = [];
  const original = composer.setSelectionRange.bind(composer);
  composer.setSelectionRange = (start, end, direction) => {
    calls.push({ value: composer.value, start, end });
    original(start, end, direction);
  };
  return calls;
}

async function focusRequestedComposer(fixture: Fixture) {
  await act(async () => { flushFrames(); });
  assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
}

test("Session Detail schedules its initial reader and composer focus before either frame runs", async () => {
  const draft = deferred<ComposerDraft | null>();
  await withCapturedAnimationFrames(domWindow, async (frames) => {
    const fixture = await mountFixture(draft);
    try {
      assert.ok(frames.pending() >= 2, "reader and message-intent focus each schedule a frame");
      assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer);
      await act(async () => { frames.flush(); });
      assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("the initial reader frame preserves a shell control focused while the session loads", async () => {
  await withCapturedAnimationFrames(domWindow, async (frames) => {
    const fixture = await mountFixture(deferred<ComposerDraft | null>(), { composerFocusIntent: null });
    const toggle = document.createElement("button");
    toggle.textContent = "Side Panel";
    document.body.append(toggle);
    try {
      assert.ok(frames.pending() > 0);
      toggle.focus();
      await act(async () => { frames.flush(); });
      assert.equal(document.activeElement, toggle);
    } finally {
      toggle.remove();
      await unmountFixture(fixture);
    }
  });
});

test("the initial reader frame accepts the shell title's temporary route-focus rescue", async () => {
  await withCapturedAnimationFrames(domWindow, async (frames) => {
    const fixture = await mountFixture(deferred<ComposerDraft | null>(), { composerFocusIntent: null });
    const title = document.createElement("h1");
    title.id = "page-title";
    title.tabIndex = -1;
    document.body.append(title);
    try {
      assert.ok(frames.pending() > 0);
      title.focus();
      await act(async () => { frames.flush(); });
      assert.equal(document.activeElement, fixture.container.querySelector(".detail-scroll"));
    } finally {
      title.remove();
      await unmountFixture(fixture);
    }
  });
});

test("a collapsed phone composer retries focus on the following captured frame", async () => {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px"), media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const prototype = domWindow.HTMLTextAreaElement.prototype;
  const originalFocus = prototype.focus;
  let attempts = 0;
  prototype.focus = function() {
    attempts += 1;
    if (attempts > 1) originalFocus.call(this);
  };
  try {
    await withCapturedAnimationFrames(domWindow, async (frames) => {
      const fixture = await mountFixture(deferred<ComposerDraft | null>());
      try {
        assert.ok(frames.pending() > 0);
        await act(async () => { frames.flush(); });
        assert.ok(attempts > 0, "the immediate phone focus attempt ran");
        assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer);
        assert.ok(frames.pending() > 0, "failed immediate focus schedules a retry");
        await act(async () => { frames.flush(); });
        assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
      } finally {
        await unmountFixture(fixture);
      }
    });
  } finally {
    prototype.focus = originalFocus;
    domWindow.matchMedia = priorMatchMedia;
  }
});

test("Inbox Reply consumes its focus request in a captured frame", async () => {
  const draft = deferred<ComposerDraft | null>();
  let consumed = 0;
  await withCapturedAnimationFrames(domWindow, async (frames) => {
    const fixture = await mountFixture(draft, {
      composerFocusIntent: "reply",
      onComposerFocusConsumed: () => { consumed += 1; },
    });
    try {
      assert.ok(frames.pending() > 0);
      assert.equal(consumed, 0);
      await act(async () => { frames.flush(); });
      assert.equal(consumed, 1);
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("Escape before Inbox Reply is acknowledged leaves Answer Mode for the ordinary draft (#3517)", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  let consumed = 0;
  const fixture = await mountFixture(draft, {
    composerFocusIntent: "reply",
    onComposerFocusConsumed: () => { consumed += 1; },
  });
  try {
    await resolveDraft(draft, "preserved draft");
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-reply-escape",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(answer, "Reply opens Answer Mode for the pending question");
    assert.ok(answer.ownerDocument.activeElement === answer, "the answer owns focus");
    assert.equal(consumed, 0, "the acknowledgement frame has not run yet");

    // The person leaves Answer Mode before the frame that acknowledges Reply has run.
    await act(async () => {
      answer.dispatchEvent(new domWindow.KeyboardEvent("keydown", {
        key: "Escape", bubbles: true, cancelable: true,
      }) as never);
    });
    await act(async () => { flushFrames(); });

    assert.ok(consumed > 0, "Reply is still acknowledged");
    assertNoDomNode(fixture.container.querySelector(".composer-answer"));
    const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.ok(ordinary, "the ordinary composer returns");
    assert.equal(ordinary.value, "preserved draft");
    assert.ok(ordinary.ownerDocument.activeElement === ordinary, "the ordinary composer is focused");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("selecting a slash command restores the composer caret in its captured frame", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    await focusRequestedComposer(fixture);
    await act(async () => {
      fixture.composer.value = "/ren";
      fixture.composer.setSelectionRange(4, 4);
      fireDomEvent.change(fixture.composer);
    });
    assert.ok(fixture.container.querySelector('[role="listbox"][aria-label="Slash Commands"]'));
    const option = fixture.container.querySelector<HTMLButtonElement>(
      '[role="listbox"][aria-label="Slash Commands"] [role="option"]:not([aria-disabled="true"])',
    );
    assert.ok(option, "a matching slash command is available");
    await withCapturedAnimationFrames(domWindow, async (frames) => {
      await act(async () => {
        fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", {
          key: "Enter", bubbles: true, cancelable: true,
        }) as never);
      });
      assert.ok(frames.pending() > 0, "command replacement defers its caret restore");
      const other = domWindow.document.createElement("button");
      domWindow.document.body.append(other);
      await act(async () => { other.focus(); });
      assert.equal(fixture.composer.ownerDocument.activeElement, other);
      await act(async () => { frames.flush(); });
      assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
      assert.equal(fixture.composer.selectionStart, fixture.composer.value.length);
      other.remove();
    });
  } finally {
    await unmountFixture(fixture);
  }
});

test("attaching a workspace result restores composer focus in its captured frame", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 106,
    client: {
      searchWorkspaceReferences: async () => ({
        results: [{ path: "src/index.ts", isDirectory: false }], truncated: false,
      }),
      createWorkspaceReference: async () => ({ reference: {
        ...workspaceReference, artifactId: "workspace:whole-file", kind: "file",
        path: "src/index.ts",
      } }),
    },
  });
  try {
    await resolveDraft(draft, "");
    await focusRequestedComposer(fixture);
    const originalSetTimeout = domWindow.setTimeout;
    let runSearch: (() => void) | undefined;
    await withScopedClockOverrides(domWindow, {
      setTimeout: ((handler: () => void, delay?: number) => {
        if (delay === 150) {
          runSearch = handler;
          return 777 as unknown as ReturnType<typeof domWindow.setTimeout>;
        }
        return originalSetTimeout.call(domWindow, handler, delay);
      }) as typeof domWindow.setTimeout,
    }, async () => {
      await act(async () => {
        fixture.composer.value = "@index";
        fireDomEvent.change(fixture.composer);
        fixture.composer.setSelectionRange(6, 6);
        fireDomEvent.select(fixture.composer);
      });
      assert.ok(runSearch, "workspace search is scheduled");
      await act(async () => { runSearch?.(); });
    });
    const option = fixture.container.querySelector<HTMLButtonElement>(
      '[role="listbox"][aria-label="Workspace Paths"] [role="option"]',
    );
    assert.ok(option);
    await withCapturedAnimationFrames(domWindow, async (frames) => {
      await act(async () => {
        fireDomEvent.pointerDown(option);
        option.focus();
      });
      assert.equal(frames.pending(), 0, "deliberate picker focus does not queue blur recovery");
      await act(async () => { option.click(); });
      await Promise.resolve();
      assert.equal(frames.pending(), 1, "attachment creation schedules its own composer focus");
      assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer);
      await act(async () => { frames.flush(); });
      assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
    });
  } finally {
    await unmountFixture(fixture);
  }
});

type WorkspaceSearch = Awaited<ReturnType<ApiClient["searchWorkspaceReferences"]>>;

/** Mounts a composer whose @ search answers `answer`, recording each search and each reference made. */
async function mountWorkspacePicker(answer: WorkspaceSearch) {
  const searches: unknown[][] = [];
  const created: unknown[] = [];
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 106,
    client: {
      searchWorkspaceReferences: async (...args: unknown[]) => {
        searches.push(args);
        return answer;
      },
      createWorkspaceReference: async (_sessionId: string, target: { path: string; kind: "file" | "directory" }) => {
        created.push(target);
        return { reference: { ...workspaceReference, artifactId: `workspace:${target.path}`, kind: target.kind, path: target.path, startLine: undefined, endLine: undefined } };
      },
    } as Partial<ApiClient>,
  });
  await resolveDraft(draft, "");
  await focusRequestedComposer(fixture);
  return { fixture, searches, created };
}

/** Types `text` (an @ token) into the composer and runs the picker's debounced search at once. */
async function searchWorkspace(fixture: Fixture, text: string) {
  const originalSetTimeout = domWindow.setTimeout;
  let runSearch: (() => void) | undefined;
  await withScopedClockOverrides(domWindow, {
    setTimeout: ((handler: () => void, delay?: number) => {
      if (delay === 150) {
        runSearch = handler;
        return 778 as unknown as ReturnType<typeof domWindow.setTimeout>;
      }
      return originalSetTimeout.call(domWindow, handler, delay);
    }) as typeof domWindow.setTimeout,
  }, async () => {
    await act(async () => {
      fixture.composer.value = text;
      fireDomEvent.change(fixture.composer);
      fixture.composer.setSelectionRange(text.length, text.length);
      fireDomEvent.select(fixture.composer);
    });
    assert.ok(runSearch, "workspace search is scheduled");
    await act(async () => { runSearch?.(); });
  });
}

function workspaceOptions(fixture: Fixture): HTMLElement[] {
  return [...fixture.container.querySelectorAll<HTMLElement>('[role="listbox"][aria-label="Workspace Paths"] [role="option"]')];
}

async function pressComposerKey(fixture: Fixture, key: string) {
  await act(async () => {
    fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as never);
  });
}

test("the @ picker asks for fuzzy matches with folders and lists the strongest name match first (#4129)", async () => {
  // The runner's alignment budget can leave a scattered match ahead; the picker ranks them again.
  const { fixture, searches, created } = await mountWorkspacePicker({
    results: [
      { path: "apps/web/src/components/CheckBadge.tsx", isDirectory: false },
      { path: "apps/web/src/components/SessionDetail.tsx", isDirectory: false },
    ],
    truncated: true,
    match: "fuzzy",
    fuzzyWithDirectories: true,
    limit: "results",
  });
  try {
    await searchWorkspace(fixture, "@sdtsx");
    assert.deepEqual(searches.map((args) => args.slice(1)), [["sdtsx", "fuzzy_with_directories"]]);
    const options = workspaceOptions(fixture);
    assert.deepEqual(options.map((option) => option.getAttribute("aria-label")), [
      "apps/web/src/components/SessionDetail.tsx",
      "apps/web/src/components/CheckBadge.tsx",
    ], "a scattered match never ranks above a clearly stronger name match");
    assert.deepEqual([...options[0]!.querySelectorAll(".picker-name mark")].map((mark) => mark.textContent), ["S", "D", "tsx"],
      "every matched character is underlined, as in Go to File");
    assert.equal(fixture.container.querySelector(".picker-note")?.textContent,
      "Showing the best matches only. Type more to narrow them.");

    await pressComposerKey(fixture, "Enter");
    assert.deepEqual(created, [{ path: "apps/web/src/components/SessionDetail.tsx", kind: "file" }],
      "Enter inserts the top match");
    assert.equal(fixture.composer.value, "", "the @ token is replaced by the reference");
  } finally {
    await unmountFixture(fixture);
  }
});

test("the @ picker lists folders from a fuzzy answer and Tab inserts a folder reference (#4129)", async () => {
  const { fixture, created } = await mountWorkspacePicker({
    results: [
      { path: "apps/web/src/components/ComposerListbox.tsx", isDirectory: false },
      { path: "apps/web/src/components", isDirectory: true },
    ],
    truncated: true,
    match: "fuzzy",
    fuzzyWithDirectories: true,
    limit: "entries",
  });
  try {
    await searchWorkspace(fixture, "@components");
    const options = workspaceOptions(fixture);
    assert.equal(options[0]?.getAttribute("aria-label"), "apps/web/src/components", "the folder named like the query ranks first");
    assert.equal(options[0]?.querySelector(".picker-name mark")?.textContent, "components");
    assert.equal(fixture.container.querySelector(".picker-note")?.textContent,
      "The workspace is too large to search in full, so some matches may be missing.");

    await pressComposerKey(fixture, "Tab");
    assert.deepEqual(created, [{ path: "apps/web/src/components", kind: "directory" }]);
  } finally {
    await unmountFixture(fixture);
  }
});

test("against a runner that predates fuzzy search the @ picker keeps its substring results (#4129)", async () => {
  // An older runner or control plane ignores the request's field and answers without `match`.
  const { fixture, created } = await mountWorkspacePicker({
    results: [
      { path: "src/session", isDirectory: true },
      { path: "apps/session-tools.ts", isDirectory: false },
    ],
    truncated: true,
  });
  try {
    await searchWorkspace(fixture, "@session");
    const options = workspaceOptions(fixture);
    assert.deepEqual(options.map((option) => option.getAttribute("aria-label")), ["src/session", "apps/session-tools.ts"],
      "the runner's order is kept");
    assert.equal(options[1]?.querySelector(".picker-name mark")?.textContent, "session");
    assert.equal(fixture.container.querySelector(".picker-note")?.textContent, "More matches exist. Keep typing to narrow them.");

    await pressComposerKey(fixture, "Enter");
    assert.deepEqual(created, [{ path: "src/session", kind: "directory" }]);
  } finally {
    await unmountFixture(fixture);
  }
});

/** Opens + and activates Reference a File… (#2203). */
async function referenceAFile(fixture: Fixture) {
  const plus = fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Attach and Settings"]');
  assert.ok(plus, "the + button is mounted");
  await act(async () => fireDomEvent.click(plus));
  const row = ([...domWindow.document.querySelectorAll('[role="menu"] [role="menuitem"]')] as unknown as HTMLButtonElement[])
    .find((item) => item.querySelector(".menu-text")?.textContent === "Reference a File…");
  assert.ok(row, "the menu offers Reference a File…");
  await act(async () => {
    fireDomEvent.click(row);
    await new Promise((resolve) => domWindow.setTimeout(resolve, 0));
  });
}

function workspacePickerShown(fixture: Fixture): boolean {
  const listboxId = fixture.composer.getAttribute("aria-controls");
  return fixture.composer.getAttribute("aria-expanded") === "true" && Boolean(listboxId) &&
    domWindow.document.getElementById(listboxId!) !== null &&
    fixture.container.querySelector('[role="listbox"][aria-label="Workspace Paths"]') !== null;
}

for (const { name, draftText, caret, expected, expectedCaret } of [
  { name: "an empty draft", draftText: "", caret: 0, expected: "@", expectedCaret: 1 },
  { name: "the end of a word", draftText: "look at", caret: 7, expected: "look at @", expectedCaret: 9 },
  { name: "after a space mid-draft", draftText: "see  please", caret: 4, expected: "see @ please", expectedCaret: 5 },
]) {
  test(`Reference a File… inserts @ at the caret in ${name} and opens the @ picker with the composer focused (#2203)`, async () => {
    const draft = deferred<ComposerDraft | null>();
    const fixture = await mountFixture(draft, {
      runnerProtocolVersion: 106,
      client: { searchWorkspaceReferences: async () => ({ results: [], truncated: false }) },
    });
    try {
      await resolveDraft(draft, draftText);
      await focusRequestedComposer(fixture);
      await act(async () => {
        fixture.composer.setSelectionRange(caret, caret);
        fireDomEvent.select(fixture.composer);
      });
      assert.equal(workspacePickerShown(fixture), false, "no picker before the row");
      await referenceAFile(fixture);
      assert.equal(fixture.composer.value, expected);
      assert.equal(fixture.composer.selectionStart, expectedCaret, "the caret follows the @");
      assert.equal(domWindow.document.activeElement, fixture.composer, "the composer has focus");
      assert.ok(workspacePickerShown(fixture), "the @ picker is open");
      assertNoDomNode(domWindow.document.querySelector('[role="menu"][aria-label="Attach and Settings"]'),
        "the menu closed");
    } finally {
      await unmountFixture(fixture);
    }
  });
}

test("composer recalls unloaded user messages without loading older transcript pages (#3300)", async () => {
  const draft = deferred<ComposerDraft | null>();
  let promptReads = 0;
  let transcriptReads = 0;
  const fixture = await mountFixture(draft, {
    mainEventPayloads: [
      { kind: "agent_message", text: "loaded activity", final: true },
      { kind: "agent_message", text: "more activity", final: true },
      { kind: "user_message", text: "newest prompt", images: [] },
    ],
    client: {
      getSessionPromptHistory: async () => {
        promptReads++;
        return { prompts: [{ seq: 1, text: "older unloaded prompt" }, { seq: 3, text: "newest prompt" }],
          eventEpoch: 0, hasMore: false, cacheComplete: true };
      },
      getSessionEventTailPage: async () => { transcriptReads++; throw new Error("unexpected transcript fetch"); },
    },
  });
  const press = async (key: string) => {
    await act(async () => {
      fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as never);
      await Promise.resolve();
    });
  };
  try {
    await resolveDraft(draft, "");
    await focusRequestedComposer(fixture);
    const initialTranscriptReads = transcriptReads;
    await press("ArrowUp");
    assert.equal(fixture.composer.value, "newest prompt");
    await press("ArrowUp");
    assert.equal(fixture.composer.value, "older unloaded prompt");
    assert.ok(promptReads > 0);
    assert.equal(transcriptReads, initialTranscriptReads, "recall does not page the transcript");
    await press("ArrowDown");
    assert.equal(fixture.composer.value, "newest prompt");
    await press("ArrowDown");
    assert.equal(fixture.composer.value, "");
  } finally {
    await unmountFixture(fixture);
  }
});

for (const cancel of ["typing", "session switch"] as const) {
  test(`late prompt-history response cannot overwrite ${cancel} (#3300)`, async () => {
    const draft = deferred<ComposerDraft | null>();
    const response = deferred<Awaited<ReturnType<ApiClient["getSessionPromptHistory"]>>>();
    const fixture = await mountFixture(draft, {
      mainEventPayloads: [{ kind: "user_message", text: "newest prompt", images: [] }],
      client: { getSessionPromptHistory: () => response.promise },
    });
    try {
      await resolveDraft(draft, "");
      await focusRequestedComposer(fixture);
      const pressUp = async () => act(async () => {
        fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }) as never);
      });
      await pressUp();
      await pressUp();
      if (cancel === "typing") await act(async () => {
        fixture.composer.value = "my edited draft";
        fireDomEvent.change(fixture.composer);
      });
      else {
        await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId,
          async () => ({ text: "other session draft", images: [], updatedAt: 1 }));
        await flushAsyncWork();
      }
      await act(async () => response.resolve({ prompts: [{ seq: 1, text: "stale history" }],
        eventEpoch: 0, hasMore: false, cacheComplete: true }));
      const composer = fixture.container.querySelector(".composer-input") as HTMLTextAreaElement;
      assert.equal(composer.value, cancel === "typing" ? "my edited draft" : "other session draft");
    } finally { await unmountFixture(fixture); }
  });
}

test("an older server preserves recall over already loaded prompts (#3300)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    mainEventPayloads: [
      { kind: "user_message", text: "old prompt", images: [] },
      { kind: "user_message", text: "new prompt", images: [] },
    ],
    client: { getSessionPromptHistory: async () => { throw new ApiError("not found", 404); } },
  });
  try {
    await resolveDraft(draft, "");
    await focusRequestedComposer(fixture);
    for (const expected of ["new prompt", "old prompt"]) {
      await act(async () => {
        fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }) as never);
      });
      assert.equal(fixture.composer.value, expected);
    }
  } finally { await unmountFixture(fixture); }
});

for (const failure of ["offline", "incomplete cache", "server error"] as const) {
  test(`loaded history remains recallable with ${failure} (#3300)`, async () => {
    const draft = deferred<ComposerDraft | null>();
    const fixture = await mountFixture(draft, {
      mainEventPayloads: [{ kind: "user_message", text: "older prompt" }, { kind: "user_message", text: "newer prompt" }],
      client: { getSessionPromptHistory: async () => {
        if (failure === "incomplete cache") return { prompts: [], eventEpoch: 0, hasMore: true, cacheComplete: false };
        throw failure === "offline" ? new TypeError("fetch failed") : new ApiError("server error", 500);
      } },
    });
    try {
      await resolveDraft(draft, "");
      for (const expected of ["newer prompt", "older prompt"]) {
        await act(async () => {
          fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }) as never);
        });
        assert.equal(fixture.composer.value, expected);
      }
    } finally { await unmountFixture(fixture); }
  });
}

test("history response cannot replace a phrase added by dictation (#3300)", async () => {
  await withMicrophone(async (voice) => {
    const draft = deferred<ComposerDraft | null>();
    const response = deferred<Awaited<ReturnType<ApiClient["getSessionPromptHistory"]>>>();
    const fixture = await mountFixture(draft, {
      mainEventPayloads: [
        { kind: "agent_message", text: "loaded activity", final: true },
        { kind: "agent_message", text: "more activity", final: true },
        { kind: "user_message", text: "newest prompt" },
      ],
      sessionCapabilities: PAUSED_LOOK_CAPABILITIES,
      client: { ...voice.client, getSessionPromptHistory: () => response.promise },
    });
    try {
      await resolveDraft(draft, "");
      for (let i = 0; i < 2; i++) await act(async () => {
        fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }) as never);
      });
      await tapMic(fixture);
      voice.speak("dictated phrase");
      await tapMic(fixture);
      await waitForSettled(() => fixture.composer.value.includes("dictated phrase"), "the dictation never arrived");
      const held = fixture.composer.value;
      assert.ok(held.includes("dictated phrase"));
      await act(async () => response.resolve({ prompts: [{ seq: 1, text: "older prompt" }], eventEpoch: 0,
        hasMore: false, cacheComplete: true }));
      assert.equal(fixture.composer.value, held);
    } finally { await unmountFixture(fixture); }
  });
});

test("replacing the event epoch exits history navigation without swallowing Down (#3300)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    mainEventPayloads: [{ kind: "user_message", text: "recalled prompt" }],
  });
  try {
    await resolveDraft(draft, "");
    await act(async () => {
      fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }) as never);
    });
    await fixture.pushSession({ eventEpoch: 1 });
    const down = new domWindow.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    await act(async () => { fixture.composer.dispatchEvent(down as never); });
    assert.equal(down.defaultPrevented, false);
  } finally { await unmountFixture(fixture); }
});

test("Reference a File… on a recalled prompt exits history browsing, so ArrowDown keeps the edited draft (#2203)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 106,
    mainEventPayloads: [{ kind: "user_message", text: "history prompt", images: [] }],
    client: { searchWorkspaceReferences: async () => ({ results: [], truncated: false }) },
  });
  const press = async (key: string) => {
    await act(async () => {
      fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as never);
      await Promise.resolve();
    });
  };
  try {
    await resolveDraft(draft, "");
    await focusRequestedComposer(fixture);
    await press("ArrowUp");
    assert.equal(fixture.composer.value, "history prompt", "ArrowUp recalls the last prompt");
    await referenceAFile(fixture);
    assert.equal(fixture.composer.value, "history prompt @");
    await press("Escape");
    assert.equal(workspacePickerShown(fixture), false, "Escape dismisses the @ picker");
    await press("ArrowDown");
    assert.equal(fixture.composer.value, "history prompt @", "the edited draft is not replaced by history");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a runner without workspace references has no Reference a File… row (#2203)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    const plus = fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Attach and Settings"]')!;
    await act(async () => fireDomEvent.click(plus));
    const labels = [...domWindow.document.querySelectorAll('[role="menu"] .menu-text')].map((node) => node.textContent);
    assert.ok(labels.includes("Guardrails…"), "the menu opened");
    assert.equal(labels.includes("Reference a File…"), false);
  } finally {
    await unmountFixture(fixture);
  }
});

test("one tap on Reference a File… expands a collapsed phone composer and focuses it inside the tap (#2203)", async () => {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px") || query.includes("pointer: coarse"),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 106,
    client: { searchWorkspaceReferences: async () => ({ results: [], truncated: false }) },
  });
  try {
    await resolveDraft(draft, "");
    const box = () => fixture.container.querySelector(".composer-box");
    assert.equal(box()?.classList.contains("idle-collapsed"), true, "the phone composer starts as the capsule");
    // No animation frame runs: iOS opens the keyboard only for focus inside the activating gesture.
    await withCapturedAnimationFrames(domWindow, async () => {
      await referenceAFile(fixture);
      assert.equal(box()?.classList.contains("idle-collapsed"), false, "the composer expanded");
      assert.equal(domWindow.document.activeElement, fixture.composer, "and has focus without waiting a frame");
      assert.equal(fixture.composer.value, "@");
      assert.ok(workspacePickerShown(fixture), "the @ picker is open");
    });
  } finally {
    domWindow.matchMedia = priorMatchMedia;
    await unmountFixture(fixture);
  }
});

async function resolveDraft(draft: Deferred<ComposerDraft | null>, text: string) {
  await act(async () => {
    draft.resolve({ text, images: [], updatedAt: 1 });
    await draft.promise;
  });
}

async function resolveComposerDraft(draft: Deferred<ComposerDraft | null>, value: ComposerDraft) {
  await act(async () => {
    draft.resolve(value);
    await draft.promise;
  });
}

async function flushAsyncWork(delay = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, delay));
    await Promise.resolve();
  });
}

function sendButton(fixture: Fixture): HTMLButtonElement {
  const button = fixture.container.querySelector('button[aria-label="Send"]') as HTMLButtonElement | null;
  assert.ok(button, "the composer Send button is mounted");
  return button;
}

/** Flushes until `settled` holds, failing with `message` after `timeoutMs`. A send settles only
 * after its draft cleanup, which awaits SubtleCrypto work off the main thread, so how many ticks
 * that takes depends on the machine; a single flush loses the race on a loaded runner (#2558). */
async function waitForSettled(settled: () => boolean, message: string, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!settled()) {
    assert.ok(performance.now() < deadline, `${message} within the bounded test deadline`);
    await flushAsyncWork(10);
  }
}

async function waitForComposerSendToSettle(fixture: Fixture, timeoutMs = 5_000): Promise<void> {
  await waitForSettled(
    () => !sendButton(fixture).querySelector(".spinner"),
    "the composer send request did not settle",
    timeoutMs,
  );
}

function detailedBackgroundSession(id: string): SessionView {
  return {
    ...session(id),
    backgroundWorkTracking: "managed",
    backgroundJobsAvailable: true,
    backgroundJobs: [{
      id: "managed-job-04d2e1",
      parentTurnId: "parent-turn",
      launchType: "agent",
      registeredAt: 1_000,
      lastObservedAt: 2_000,
      sourcePresent: true,
      terminalStatus: "completed",
      terminalObservedAt: 2_000,
      continuationRequired: false,
    }],
  };
}

test("same-session replacement preserves one in-flight background inventory load", async () => {
  const draft = deferred<ComposerDraft | null>();
  const requests: Array<Deferred<{ session: SessionView }>> = [];
  const fixture = await mountFixture(draft, {
    rightPanelMode: "background",
    runnerProtocolVersion: 99,
    sessionPatch: {
      backgroundWorkTracking: "managed",
      backgroundJobsAvailable: true,
    },
    client: {
      session: async () => {
        const request = deferred<{ session: SessionView }>();
        requests.push(request);
        return request.promise;
      },
    },
  });
  try {
    await flushAsyncWork();
    // Loading shows nothing new for 300ms, then skeleton rows; never the empty state (#2858).
    assert.ok(fixture.container.querySelector(".background-work-panel"));
    assert.doesNotMatch(fixture.container.textContent ?? "", /No Background Work/);
    const requestsBeforeReplacement = requests.length;
    assert.ok(requestsBeforeReplacement >= 1, "the lazy inventory request is in flight");

    await fixture.pushSession({ updatedAt: 2 });
    await flushAsyncWork();
    assert.equal(requests.length, requestsBeforeReplacement,
      "an unrelated same-session replacement does not start a concurrent request");

    await act(async () => {
      for (const request of requests) request.resolve({ session: detailedBackgroundSession(fixture.sessionId) });
      await Promise.all(requests.map((request) => request.promise));
    });
    await flushAsyncWork();
    assert.match(fixture.container.textContent ?? "", /Agent Job 04d2e1/);
    assertNoDomNode(fixture.container.querySelector(".background-work-skeleton"));
  } finally {
    await unmountFixture(fixture);
  }
});

test("failed background inventory loads expose a working retry", async () => {
  const draft = deferred<ComposerDraft | null>();
  const requests: Array<Deferred<{ session: SessionView }>> = [];
  const fixture = await mountFixture(draft, {
    rightPanelMode: "background",
    runnerProtocolVersion: 99,
    sessionPatch: {
      backgroundWorkTracking: "managed",
      backgroundJobsAvailable: true,
    },
    client: {
      session: async () => {
        const request = deferred<{ session: SessionView }>();
        requests.push(request);
        return request.promise;
      },
    },
  });
  try {
    await flushAsyncWork();
    const initialRequests = [...requests];
    assert.ok(initialRequests.length >= 1);
    await act(async () => {
      for (const request of initialRequests) request.reject(new Error("inventory unavailable"));
      await Promise.allSettled(initialRequests.map((request) => request.promise));
    });
    await flushAsyncWork();
    assert.match(fixture.container.textContent ?? "", /Couldn't Load Background Work/);
    const retry = [...fixture.container.querySelectorAll(".background-work-panel button")]
      .find((button) => button.textContent === "Retry") as HTMLButtonElement | undefined;
    assert.ok(retry, "the failed inventory load exposes an accessible button");

    await act(async () => retry.click());
    await flushAsyncWork();
    assert.equal(requests.length, initialRequests.length + 1);
    const retried = requests.at(-1)!;
    await act(async () => {
      retried.resolve({ session: detailedBackgroundSession(fixture.sessionId) });
      await retried.promise;
    });
    await flushAsyncWork();
    assert.match(fixture.container.textContent ?? "", /Agent Job 04d2e1/);
    assert.doesNotMatch(fixture.container.textContent ?? "", /Couldn't Load Background Work/);
  } finally {
    await unmountFixture(fixture);
  }
});

const submittedImage = { mimeType: "image/png", data: "aW1hZ2U=" } as const;
const displacedDraftImage = { mimeType: "image/jpeg", data: `/9j/${"A".repeat(1_100_000)}` } as const;
const preparedImageReference = {
  artifactId: "art-prepared-image",
  mimeType: "image/png",
  sizeBytes: 5,
  sha256: "a".repeat(64),
} as const;
const materializedImageReference = {
  artifactId: "art-materialized-image",
  mimeType: "image/png",
  sizeBytes: 5,
  sha256: "6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d",
} as const;
const workspaceReference = {
  artifactId: "workspace:source-lines",
  mimeType: WORKSPACE_REFERENCE_MIME_TYPE,
  sizeBytes: 0,
  sha256: "a".repeat(64),
  referenceVersion: 1,
  kind: "lines",
  path: "src/index.ts",
  rootFingerprint: "b".repeat(64),
  targetFingerprint: "a".repeat(64),
  startLine: 4,
  endLine: 8,
} as const;

test("queued message editing loads exact content and Cancel Edit restores the displaced draft", async () => {
  const draft = deferred<ComposerDraft | null>();
  const reads: Array<{ sessionId: string; promptId: string }> = [];
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "bounded projection",
        hasImages: true,
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_projection",
      }, {
        id: "queue-2",
        text: "Another queued message",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_other",
      }],
    },
    client: {
      readQueuedPrompt: async (sessionId, promptId) => {
        reads.push({ sessionId, promptId });
        return {
          prompt: {
            promptId,
            text: "Exact queued content",
            images: [submittedImage],
            editRevision: "qer_exact",
          },
        };
      },
    },
  });
  try {
    await resolveDraft(draft, "Unsent local draft");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    assert.ok(edit);
    const queue = edit.closest(".composer-queue");
    assert.equal(queue?.parentElement, fixture.composer.closest(".composer-box"));
    assert.equal(queue?.parentElement?.firstElementChild, queue);
    await withCapturedAnimationFrames(domWindow, async (frames) => {
      await act(async () => { edit.focus(); edit.click(); });
      await flushAsyncWork();
      assert.ok(frames.pending() > 0, "loading a queued edit schedules composer focus");
      assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer);
      await act(async () => { frames.flush(); });
      assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
    });

    assert.equal(reads.length, 1);
    assert.equal(reads[0]?.promptId, "queue-1");
    assert.equal(fixture.composer.value, "Exact queued content");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    // The edit is a strip inside the card, its first row, and no banner sits above the card (#2194).
    const strip = fixture.container.querySelector(".composer-mode") as HTMLElement;
    assert.match(strip.textContent ?? "", /Editing Queued Message/);
    assert.equal(strip.parentElement?.classList.contains("composer-box"), true);
    assert.ok(strip.parentElement?.firstElementChild === strip, "the strip is the card's first child");
    assert.equal(strip.nextElementSibling, queue, "the queue sits below the edit controls in the same card");
    assertNoDomNode(strip.querySelector(".composer-mode-reason"), "a plain edit has no reason line");
    // Save looks like Save: a check, the bar's primary, and its own name and tooltip.
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    assert.ok(save.querySelector("svg.lucide-check"));
    assertNoDomNode(save.querySelector("svg.lucide-arrow-up"));
    assert.match(save.title, /^Save queued message/);
    assert.equal(save.hasAttribute("aria-describedby"), false);
    const selectedRow = fixture.container.querySelector('[data-testid="queued-prompt-queue-1"]') as HTMLElement;
    const otherRow = fixture.container.querySelector('[data-testid="queued-prompt-queue-2"]') as HTMLElement;
    assert.equal(selectedRow.getAttribute("aria-current"), "true");
    assert.equal(otherRow.hasAttribute("aria-current"), false);

    const cancel = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Cancel Edit") as HTMLButtonElement | undefined;
    assert.ok(cancel);
    await withCapturedAnimationFrames(domWindow, async (frames) => {
      await act(async () => {
        fireDomEvent.pointerDown(cancel);
        cancel.focus();
      });
      assert.equal(frames.pending(), 0, "deliberate Cancel focus does not queue blur recovery");
      await act(async () => { cancel.click(); });
      assert.equal(frames.pending(), 1, "leaving queued edit queues its ordinary composer restore");
      assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer);
      await act(async () => { frames.flush(); });
      assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
    });
    await flushAsyncWork(450);
    assert.equal(fixture.composer.value, "Unsent local draft");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 0);
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));
  } finally {
    await unmountFixture(fixture);
  }
});

test("Escape cancels a queued edit like Cancel Edit, after an open picker takes its own Escape", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: { queued: [{
      id: "queue-1", text: "Queued projection", liveQueueObserved: true,
      editable: true, editRevision: "qer_exact",
    }] },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({ prompt: {
        promptId, text: "Queued exact content", images: [], editRevision: "qer_exact",
      } }),
    },
  });
  const escape = async () => {
    await act(async () => {
      fireDomEvent.keyDown(fixture.composer, { key: "Escape" });
    });
    await flushAsyncWork(450);
  };
  try {
    await resolveDraft(draft, "Unsent local draft");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork(450);
    assert.equal(fixture.composer.value, "Queued exact content");

    // An open slash picker owns the first Escape; the edit stays open.
    await act(async () => {
      fixture.composer.value = "/";
      fireDomEvent.change(fixture.composer);
    });
    await flushAsyncWork();
    assert.equal(fixture.composer.getAttribute("aria-expanded"), "true");
    await escape();
    assert.equal(fixture.composer.getAttribute("aria-expanded"), "false");
    assert.ok(fixture.container.querySelector(".composer-mode"), "the picker's Escape leaves the edit open");

    // With no picker open, Escape cancels the edit and restores the displaced draft.
    await escape();
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));
    assert.equal(fixture.composer.value, "Unsent local draft");
    assert.equal(fixture.container.querySelector('[data-testid="queued-prompt-queue-1"]')?.hasAttribute("aria-current"),
      false);
  } finally {
    await unmountFixture(fixture);
  }
});

test("Escape never dismisses a recovered queued edit", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: { queued: [{
      id: "queue-1", text: "Queued projection", liveQueueObserved: true,
      editable: true, editRevision: "qer_exact",
    }] },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({ prompt: {
        promptId, text: "Queued exact content", images: [], editRevision: "qer_exact",
      } }),
      editQueuedPrompt: async () => {
        throw new Error("The request timed out before confirmation.");
      },
    },
  });
  try {
    await resolveDraft(draft, "Unsent local draft");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork(450);
    await act(async () => {
      fixture.composer.value = "Recovered revision";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork(450);
    assert.ok(fixture.container.querySelector(".composer-mode.is-recovered"));

    await act(async () => {
      fireDomEvent.keyDown(fixture.composer, { key: "Escape" });
    });
    await flushAsyncWork(450);
    assert.ok(fixture.container.querySelector(".composer-mode.is-recovered"), "only Dismiss Recovery discards it");
    assert.equal(fixture.composer.value, "Recovered revision");
  } finally {
    await unmountFixture(fixture);
  }
});

test("saving a queued edit restores the displaced composer only after its captured frame", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: { queued: [{
      id: "queue-1", text: "Queued projection", liveQueueObserved: true,
      editable: true, editRevision: "qer_exact",
    }] },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({ prompt: {
        promptId, text: "Queued exact content", images: [], editRevision: "qer_exact",
      } }),
      editQueuedPrompt: async (_sessionId, promptId) => ({ prompt: {
        promptId, text: "Queued exact content", images: [], editRevision: "qer_saved",
      } }),
    },
  });
  try {
    await resolveDraft(draft, "Displaced draft");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    assert.ok(save);
    await withCapturedAnimationFrames(domWindow, async (frames) => {
      await act(async () => { save.focus(); save.click(); });
      await flushAsyncWork();
      assert.ok(frames.pending() > 0, "successful save defers focus until the draft is restored");
      assert.equal(fixture.composer.value, "Displaced draft");
      assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer);
      await act(async () => { frames.flush(); });
      assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
      assert.equal(fixture.composer.selectionStart, fixture.composer.value.length);
    });
  } finally {
    await unmountFixture(fixture);
  }
});

test("a queued edit opened before the person lost queue management is not saved (#1857)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const saved: string[] = [];
  const reason = "Your Viewer role is read-only.";
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: { queued: [{
      id: "queue-1", text: "Queued projection", liveQueueObserved: true,
      editable: true, editRevision: "qer_exact",
    }] },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({ prompt: {
        promptId, text: "Queued exact content", images: [], editRevision: "qer_exact",
      } }),
      editQueuedPrompt: async (_sessionId, promptId) => {
        saved.push(promptId);
        return { prompt: { promptId, text: "Queued exact content", images: [], editRevision: "qer_saved" } };
      },
    },
  });
  try {
    await resolveDraft(draft, "Displaced draft");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    assert.ok(fixture.container.querySelector('button[aria-label="Save Queued Message"]'), "the edit is open");
    const refused = { allowed: false as const, reason };
    await fixture.pushSession({ commandPermissions: {
      stop: refused, restart: refused, stopBackgroundJob: refused, manageQueue: refused, prompt: refused,
    } });
    await act(async () => {
      fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as never);
    });
    await flushAsyncWork();
    assert.deepEqual(saved, [], "the open edit is not sent once queue management is refused");
  } finally {
    await unmountFixture(fixture);
  }
});

test("navigating away mid-edit preserves the displaced session draft instead of queued content", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_projection",
      }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: {
          promptId,
          text: "Queued content must not become a draft",
          images: [],
          editRevision: "qer_exact",
        },
      }),
    },
  });
  try {
    await resolveComposerDraft(draft, { text: "Original local draft", images: [submittedImage], updatedAt: 1 });
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork(450);
    assert.equal(fixture.composer.value, "Queued content must not become a draft");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 0);

    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "Original local draft");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
  } finally {
    await unmountFixture(fixture);
  }
});

test("a queued edit that fails after navigation restores its exact retry and keeps the displaced draft separate", async () => {
  const draft = deferred<ComposerDraft | null>();
  const editResult = deferred<Awaited<ReturnType<ApiClient["editQueuedPrompt"]>>>();
  const edits: Array<Parameters<ApiClient["editQueuedPrompt"]>[2]> = [];
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        hasImages: true,
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: {
          promptId,
          text: "Original exact content",
          images: [submittedImage],
          editRevision: "qer_exact",
        },
      }),
      editQueuedPrompt: async (_sessionId, _promptId, request) => {
        edits.push(request);
        return editResult.promise;
      },
    },
  });
  try {
    await resolveDraft(draft, "Displaced local draft");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Revised content awaiting confirmation";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();

    await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, async () => null);
    await flushAsyncWork();
    assertNoDomNode(fixture.container.querySelector(".composer-mode"),
      "the in-flight edit must not leak into another Session");

    const pending = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(pending.value, "Revised content awaiting confirmation");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    assert.ok(fixture.container.querySelector(".composer-mode"));
    assert.ok(fixture.container.querySelector('button[aria-label="Save Queued Message"] .spinner'));

    await act(async () => {
      editResult.reject(new Error("The queued message changed before this edit was saved."));
      await Promise.resolve();
    });
    await flushAsyncWork();
    const recovered = fixture.container.querySelector(".composer-input") as HTMLTextAreaElement;
    assert.equal(recovered.value, "Revised content awaiting confirmation");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    assertNoDomNode(fixture.container.querySelector('button[aria-label="Save Queued Message"] .spinner'));
    assert.match(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)")?.textContent ?? "",
      /edit was not confirmed.*changed before/i);
    assert.equal(edits.length, 1);

    const retry = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { retry.click(); });
    await flushAsyncWork();
    assert.equal(edits.length, 2);
    assert.equal(edits[1]?.submissionId, edits[0]?.submissionId,
      "the recovered byte-identical edit must preserve its idempotency identity");

    const cancel = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Dismiss Recovery") as HTMLButtonElement | undefined;
    assert.ok(cancel);
    await act(async () => { cancel.click(); });
    await flushAsyncWork();
    assert.equal(recovered.value, "Displaced local draft");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 0);
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));

    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "Displaced local draft");
    assertNoDomNode(fixture.container.querySelector(".composer-mode"),
      "explicit cancellation must retire the failed edit recovery");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a live queue revision change disables recovered retry while preserving content for a new message", async () => {
  const draft = deferred<ComposerDraft | null>();
  const edits: Array<Parameters<ApiClient["editQueuedPrompt"]>[2]> = [];
  const prompts: Array<{ text: string; images: Parameters<ApiClient["prompt"]>[2] }> = [];
  const exportedArtifacts: string[] = [];
  let exportFailure: Error | null = null;
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        hasImages: true,
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      preparePromptImages: async (_sessionId, images) => images.map(() => materializedImageReference),
      artifactExport: async (artifactId) => {
        exportedArtifacts.push(artifactId);
        if (exportFailure) throw exportFailure;
        return new Blob([Buffer.from("image")], { type: "image/png" });
      },
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: {
          promptId,
          text: "Original exact content",
          images: [submittedImage],
          editRevision: "qer_exact",
        },
      }),
      editQueuedPrompt: async (_sessionId, _promptId, request) => {
        edits.push(request);
        throw new Error("The request timed out before confirmation.");
      },
      prompt: async (_sessionId, text, images) => {
        prompts.push({ text, images });
        return undefined as never;
      },
    },
  });
  try {
    await resolveDraft(draft, "Displaced local draft");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Recovered revision for reuse";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();
    assert.equal(edits.length, 1);
    assert.equal(save.disabled, false, "the unchanged authoritative target remains retryable");
    assert.match(fixture.container.querySelector(".composer-mode.is-recovered")?.textContent ?? "",
      /Recovered Queued Message.*This edit hasn't been saved yet\./);
    assert.equal(save.hasAttribute("aria-describedby"), false, "a retryable Save is not described by a refusal");

    await fixture.pushSession({
      queued: [{
        id: "queue-1",
        text: "Changed on another client",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_newer",
      }],
    });
    assert.equal(save.disabled, true);
    const reason = fixture.container.querySelector(".composer-mode-reason") as HTMLElement;
    assert.match(reason.textContent ?? "", /changed elsewhere/i);
    // The reason Save is disabled is visible, and it is Save's accessible description (§13.2).
    assert.ok(reason.id);
    assert.equal(save.getAttribute("aria-describedby"), reason.id);
    assert.ok(fixture.container.querySelector(".composer-mode.is-recovered"));
    assert.equal(fixture.composer.value, "Recovered revision for reuse");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);

    await act(async () => {
      fireDomEvent.keyDown(fixture.composer, {
        key: "Enter",
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
      });
    });
    await flushAsyncWork();
    assert.deepEqual(prompts, [], "Enter must not send a stale recovered edit as a new turn");
    assert.ok(fixture.container.querySelector(".composer-mode"));
    assert.equal(fixture.composer.value, "Recovered revision for reuse");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);

    const reuse = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Use as New Message") as HTMLButtonElement | undefined;
    assert.ok(reuse);
    exportFailure = new Error("The retained attachment is unavailable.");
    await act(async () => { reuse.click(); });
    await flushAsyncWork();
    assert.ok(fixture.container.querySelector(".composer-mode"),
      "a failed materialization must keep the recovery available");
    assert.equal(fixture.composer.value, "Recovered revision for reuse");
    assert.match(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)")?.textContent ?? "", /attachment could not be retained/i);

    exportFailure = null;
    await withCapturedAnimationFrames(domWindow, async (frames) => {
      await act(async () => {
        fireDomEvent.pointerDown(reuse);
        reuse.focus();
      });
      assert.equal(frames.pending(), 0, "deliberate Reuse focus does not queue blur recovery");
      await act(async () => { reuse.click(); });
      await flushAsyncWork(450);
      assert.equal(frames.pending(), 2,
        "recovered conversion queues final focus separately from its initial reveal");
      assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer);
      await act(async () => { frames.flush(); });
      assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
    });
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));
    assert.equal(fixture.composer.value, "Recovered revision for reuse");
    assert.ok(exportedArtifacts.includes(materializedImageReference.artifactId));

    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "Recovered revision for reuse");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    assert.deepEqual((await loadComposerDraft(fixture.sessionId, fixture.instanceScope))?.images, [submittedImage],
      "ordinary draft storage retains raw bytes instead of an expiring preparation reference");

    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();
    assert.deepEqual(prompts, [{ text: "Recovered revision for reuse", images: [submittedImage] }],
      "the later ordinary send re-prepares its retained raw image bytes");
  } finally {
    await unmountFixture(fixture);
  }
});

test("Use as New Message preserves workspace references while materializing recovered images", async () => {
  const draft = deferred<ComposerDraft | null>();
  const exportedArtifacts: string[] = [];
  let exportFailure: Error | null = new Error("The retained image is unavailable.");
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 106,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Changed on another client",
        hasImages: true,
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_newer",
      }],
    },
    client: {
      artifactExport: async (artifactId) => {
        exportedArtifacts.push(artifactId);
        if (exportFailure) throw exportFailure;
        return new Blob([Buffer.from("image")], { type: "image/png" });
      },
    },
  });
  const recoveryScope = {
    instanceScope: fixture.instanceScope,
    accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
    sessionId: fixture.sessionId,
  };
  try {
    await resolveDraft(draft, "Ordinary draft");
    assert.equal(saveDurableQueuedEditRecovery(recoveryScope, {
      edit: {
        promptId: "queue-1",
        text: "Original queued content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "Ordinary draft", images: [] },
      },
      draft: {
        text: "Recovered mixed attachments",
        images: [workspaceReference, materializedImageReference],
      },
      error: "Queued message edit was not confirmed.",
    }), true);

    await fixture.fullReloadWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    const reuse = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Use as New Message") as HTMLButtonElement | undefined;
    assert.ok(reuse);

    await act(async () => { reuse.click(); });
    await flushAsyncWork();
    assert.ok(exportedArtifacts.length > 0);
    assert.ok(exportedArtifacts.every((artifactId) => artifactId === materializedImageReference.artifactId),
      "workspace references must never be sent to artifact export, including preview exports");
    assert.ok(fixture.container.querySelector(".composer-mode"));
    assert.deepEqual(loadDurableQueuedEditRecovery(recoveryScope)?.draft.images,
      [workspaceReference, materializedImageReference],
      "a failed image export must retain the full mixed recovery");

    exportFailure = null;
    await act(async () => { reuse.click(); });
    await flushAsyncWork(450);
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));
    assert.ok(exportedArtifacts.every((artifactId) => artifactId === materializedImageReference.artifactId));
    assert.deepEqual((await loadComposerDraft(fixture.sessionId, fixture.instanceScope))?.images,
      [workspaceReference, submittedImage],
      "conversion must structurally preserve the workspace reference and embed only the image");
  } finally {
    await unmountFixture(fixture);
  }
});

test("malformed recovered image collections stay recoverable without starting exports", async () => {
  const draft = deferred<ComposerDraft | null>();
  let exports = 0;
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Changed on another client",
        hasImages: true,
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_newer",
      }],
    },
    client: {
      artifactExport: async () => {
        exports += 1;
        return new Blob([Buffer.from("image")], { type: "image/png" });
      },
    },
  });
  try {
    await resolveDraft(draft, "Ordinary draft");
    assert.equal(saveDurableQueuedEditRecovery({
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.sessionId,
    }, {
      edit: {
        promptId: "queue-1",
        text: "Original queued content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "Ordinary draft", images: [] },
      },
      draft: {
        text: "Recovered queued edit",
        images: Array.from({ length: MAX_PROMPT_IMAGES + 1 }, (_, index) => ({
          ...materializedImageReference,
          artifactId: `oversized-recovery-${index}`,
        })),
      },
      error: "Queued message edit was not confirmed.",
    }), true);

    await fixture.fullReloadWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    const reuse = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Use as New Message") as HTMLButtonElement | undefined;
    assert.ok(reuse);
    const previewExports = exports;
    await act(async () => { reuse.click(); });
    await flushAsyncWork();

    assert.equal(exports, previewExports,
      "materialization validation must fail before starting any additional artifact exports");
    assert.ok(fixture.container.querySelector(".composer-mode"),
      "invalid retained attachments must leave recovery available");
    assert.match(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)")?.textContent ?? "",
      new RegExp(`at most ${MAX_PROMPT_IMAGES} images`, "i"));
  } finally {
    await unmountFixture(fixture);
  }
});

test("mount hydration cannot restore a recovery cleared while its displaced draft loads", async () => {
  const draft = deferred<ComposerDraft | null>();
  const delayedDraft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, { runnerProtocolVersion: 99 });
  const recoveryScope = {
    instanceScope: fixture.instanceScope,
    accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
    sessionId: fixture.sessionId,
  };
  try {
    await resolveDraft(draft, "Ordinary draft");
    assert.equal(saveDurableQueuedEditRecovery(recoveryScope, {
      edit: {
        promptId: "queue-1",
        text: "Original queued content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "Compact ordinary draft", images: [] },
        displacedDraftStoredSeparately: true,
      },
      draft: { text: "Recovered queued edit", images: [] },
      error: "Queued message edit was not confirmed.",
    }), true);

    await fixture.fullReloadWithDraftLoader(() => delayedDraft.promise);
    assert.equal(clearDurableQueuedEditRecovery(recoveryScope), true);
    delayedDraft.resolve({ text: "Hydrated ordinary draft", images: [submittedImage], updatedAt: 2 });
    await flushAsyncWork();

    assert.equal(loadDurableQueuedEditRecovery(recoveryScope), undefined);
    assertNoDomNode(fixture.container.querySelector(".composer-mode"),
      "a delayed mount result must not restore recovery cleared elsewhere");
    const currentComposer = fixture.container.querySelector(".composer-input") as HTMLTextAreaElement;
    assert.equal(currentComposer.value, "Hydrated ordinary draft",
      "the same mount must reveal the ordinary draft after definitive cleanup wins");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
  } finally {
    await unmountFixture(fixture);
  }
});

test("mount hydration reconciles a newer recovery saved while its displaced draft loads", async () => {
  const draft = deferred<ComposerDraft | null>();
  const delayedDraft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionCapabilities: {
      models: [],
      effortLevels: [],
      slashCommands: [],
      supportsImages: true,
      supportsApprovals: true,
      supportsSteering: true,
    },
  });
  const recoveryScope = {
    instanceScope: fixture.instanceScope,
    accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
    sessionId: fixture.sessionId,
  };
  try {
    await resolveDraft(draft, "Ordinary draft");
    assert.equal(saveDurableQueuedEditRecovery(recoveryScope, {
      edit: {
        promptId: "queue-1",
        text: "Older queued content",
        images: [],
        editRevision: "qer_older",
        displacedDraft: { text: "Compact ordinary draft", images: [] },
        displacedDraftStoredSeparately: true,
      },
      draft: { text: "Older recovered edit", images: [] },
      error: "Older recovery",
    }), true);

    await fixture.fullReloadWithDraftLoader(() => delayedDraft.promise);
    const localComposer = fixture.container.querySelector(".composer-input") as HTMLTextAreaElement;
    await act(async () => {
      localComposer.value = "Local work entered while hydration waits";
      fireDomEvent.change(localComposer);
    });
    const attachmentInput = fixture.container.querySelector(".composer-attach-input") as HTMLInputElement;
    Object.defineProperty(attachmentInput, "files", {
      configurable: true,
      value: [new domWindow.File([Buffer.from("local image")], "local.png", { type: "image/png" })],
    });
    await act(async () => {
      attachmentInput.dispatchEvent(
        new domWindow.Event("change", { bubbles: true }) as unknown as Event,
      );
    });
    await flushAsyncWork(25);
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    const newerRecovery = {
      edit: {
        promptId: "queue-1",
        text: "Newer queued content",
        images: [],
        editRevision: "qer_newer",
        displacedDraft: { text: "Compact ordinary draft", images: [] },
        displacedDraftStoredSeparately: true as const,
      },
      draft: { text: "Newer recovered edit", images: [] },
      error: "Newer recovery",
    };
    assert.equal(saveDurableQueuedEditRecovery(recoveryScope, newerRecovery), true);
    delayedDraft.resolve({ text: "Hydrated ordinary draft", images: [submittedImage], updatedAt: 2 });
    await flushAsyncWork();

    const currentComposer = fixture.container.querySelector(".composer-input") as HTMLTextAreaElement;
    assert.equal(currentComposer.value, "Newer recovered edit");
    assert.ok(fixture.container.querySelector(".composer-mode"));
    assertNoDomNode(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)"),
      "the strip says what happened to a restored recovery, so its stored outcome is not also a notice (#2560)");
    await flushAsyncWork(450);
    const reconciled = loadDurableQueuedEditRecovery(recoveryScope);
    assert.equal(reconciled?.edit.editRevision, "qer_newer");
    assert.equal(reconciled?.draft.text, "Newer recovered edit");
    assert.equal(reconciled?.error, "Newer recovery");
    assert.equal(reconciled?.edit.displacedDraft.text, "Local work entered while hydration waits");
    assert.equal(reconciled?.edit.displacedDraft.images.length, 1,
      "settled reconciliation must preserve the winner and its displaced local attachment");

    const dismiss = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Dismiss Recovery") as HTMLButtonElement | undefined;
    assert.ok(dismiss);
    await act(async () => { dismiss.click(); });
    await flushAsyncWork();
    assert.equal(currentComposer.value, "Local work entered while hydration waits",
      "the competing recovery must retain locally entered text as the displaced ordinary draft");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1,
      "the competing recovery must retain locally attached images as the displaced ordinary draft");
  } finally {
    await unmountFixture(fixture);
  }
});

test("recovery cleanup cannot resurrect an ordinary draft reserved by an in-flight send", async () => {
  const draft = deferred<ComposerDraft | null>();
  const delayedDraft = deferred<ComposerDraft | null>();
  const prompt = deferred<never>();
  const fixture = await mountFixture(draft, {
    client: { prompt: () => prompt.promise },
    runnerProtocolVersion: 99,
  });
  const recoveryScope = {
    instanceScope: fixture.instanceScope,
    accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
    sessionId: fixture.sessionId,
  };
  try {
    await resolveDraft(draft, "Submitted ordinary draft");
    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();
    assert.ok(sendButton(fixture).querySelector(".spinner"));
    assert.equal(saveDurableQueuedEditRecovery(recoveryScope, {
      edit: {
        promptId: "queue-1",
        text: "Original queued content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "Submitted ordinary draft", images: [] },
        displacedDraftStoredSeparately: true,
      },
      draft: { text: "Recovered queued edit", images: [] },
      error: "Queued message edit was not confirmed.",
    }), true);

    const remounted = await fixture.remountWithDraftLoader(() => delayedDraft.promise);
    assert.equal(clearDurableQueuedEditRecovery(recoveryScope), true);
    delayedDraft.resolve({ text: "Submitted ordinary draft", images: [], updatedAt: 2 });
    await flushAsyncWork();

    assert.equal(remounted.value, "",
      "cleanup must not reveal an ordinary draft still owned by an in-flight send");
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));
  } finally {
    await unmountFixture(fixture);
  }
});

test("a failed queued edit survives a simulated full runtime reload with its exact retry identity", async () => {
  const draft = deferred<ComposerDraft | null>();
  const edits: Array<Parameters<ApiClient["editQueuedPrompt"]>[2]> = [];
  const prepared: Array<Parameters<ApiClient["preparePromptImages"]>[1]> = [];
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      preparePromptImages: async (_sessionId, images) => {
        prepared.push(images);
        return images.map(() => preparedImageReference);
      },
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: {
          promptId,
          text: "Original exact content",
          images: [submittedImage],
          editRevision: "qer_exact",
        },
      }),
      editQueuedPrompt: async (_sessionId, _promptId, request) => {
        edits.push(request);
        throw new Error("The request timed out before confirmation.");
      },
    },
  });
  try {
    await resolveComposerDraft(draft, {
      text: "Displaced local draft",
      images: [displacedDraftImage],
      updatedAt: 1,
    });
    await flushAsyncWork();
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Durable recovered content";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();
    assert.equal(edits.length, 1);
    assert.deepEqual(prepared[0], [submittedImage, submittedImage],
      "saving a queued edit must not upload the ordinary draft's attachment");

    const reloaded = await fixture.fullReloadWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(reloaded.value, "Durable recovered content");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    assert.match(fixture.container.querySelector(".composer-mode")?.textContent ?? "", /Recovered Queued Message/);

    const retry = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { retry.click(); });
    await flushAsyncWork();
    assert.equal(edits.length, 2);
    assert.equal(edits[1]?.submissionId, edits[0]?.submissionId);
    assert.equal(edits[1]?.expectedRevision, "qer_exact");
    assert.deepEqual(edits[1]?.images, [preparedImageReference]);
    assert.deepEqual(prepared[1], [preparedImageReference, preparedImageReference],
      "an exact retry reuses the prepared queued attachment only");

    const retained = loadDurableQueuedEditRecovery({
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.sessionId,
    });
    assert.deepEqual(retained?.edit.displacedDraft, {
      text: "Displaced local draft",
      images: [],
    }, "large displaced attachments stay out of the bounded localStorage recovery");
    assert.equal(retained?.edit.displacedDraftStoredSeparately, true);
    const retainedDraft = await loadComposerDraft(fixture.sessionId, fixture.instanceScope);
    assert.equal(retainedDraft?.text, "Displaced local draft");
    assert.deepEqual(retainedDraft?.images, [displacedDraftImage],
      "the full ordinary draft remains recoverable from draft storage without uploading its attachment");

    await fixture.closeSocket(1008);
    await flushAsyncWork();
    assert.match(fixture.container.querySelector(".composer-mode")?.textContent ?? "", /Recovered Queued Message/);
    assert.ok(loadDurableQueuedEditRecovery({
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.sessionId,
    }), "a temporary re-pairing state must not erase durable recovery");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a recovery persistence refusal blocks submission and releases the edit lock", async () => {
  const draft = deferred<ComposerDraft | null>();
  const edits: Array<Parameters<ApiClient["editQueuedPrompt"]>[2]> = [];
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: { promptId, text: "Original exact content", images: [], editRevision: "qer_exact" },
      }),
      editQueuedPrompt: async (_sessionId, _promptId, request) => {
        edits.push(request);
        throw new Error("The request timed out before confirmation.");
      },
    },
  });
  try {
    await resolveDraft(draft, "");
    await flushAsyncWork();
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "x".repeat(QUEUED_EDIT_RECOVERY_MAX_BYTES);
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();
    assert.deepEqual(edits, []);
    assert.match(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)")?.textContent ?? "", /could not be saved safely/i);

    await act(async () => {
      fixture.composer.value = "Small retry after storage refusal";
      fireDomEvent.change(fixture.composer);
    });
    await flushAsyncWork();
    await act(async () => { save.click(); });
    await flushAsyncWork();
    assert.equal(edits.length, 1, "the failed persistence reservation must not wedge later saves");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a transient identity failure retries without remounting the Session", async () => {
  const draft = deferred<ComposerDraft | null>();
  let identityCalls = 0;
  const fixture = await mountFixture(draft, {
    client: {
      getIdentity: async () => {
        identityCalls += 1;
        if (identityCalls === 1) throw new Error("temporary identity failure");
        return {
          context: {
            userId: "user-1",
            userName: "Test User",
            organizationId: "org-1",
            organizationName: "Test Organization",
            role: "owner" as const,
            deviceId: "device-1",
            localBootstrap: false,
          },
          organizations: [],
          memberships: [],
          teams: [],
        };
      },
    },
  });
  try {
    await resolveDraft(draft, "Ordinary draft");
    await flushAsyncWork(1_100);
    assert.equal(identityCalls, 2);
  } finally {
    await unmountFixture(fixture);
  }
});

test("late identity hydration with durable recovery cannot replace a modified local queued edit", async () => {
  const draft = deferred<ComposerDraft | null>();
  const delayedIdentity = deferred<Awaited<ReturnType<ApiClient["getIdentity"]>>>();
  const edits: Array<Parameters<ApiClient["editQueuedPrompt"]>[2]> = [];
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      getIdentity: async () => delayedIdentity.promise,
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: { promptId, text: "Original exact content", images: [submittedImage], editRevision: "qer_exact" },
      }),
      editQueuedPrompt: async (_sessionId, _promptId, request) => {
        edits.push(request);
        throw new Error("The request timed out before confirmation.");
      },
    },
  });
  try {
    assert.equal(saveDurableQueuedEditRecovery({
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.sessionId,
    }, {
      edit: {
        promptId: "queue-1",
        text: "Older queued content",
        images: [],
        editRevision: "older-revision",
        displacedDraft: { text: "Older displaced draft", images: [] },
      },
      draft: { text: "Older recovered edit", images: [] },
      error: "Older recovery",
    }), true);
    await resolveDraft(draft, "Displaced local draft");
    await flushAsyncWork();
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Locally revised content";
      fireDomEvent.change(fixture.composer);
    });

    await act(async () => {
      delayedIdentity.resolve({
        context: {
          userId: "user-1",
          userName: "Test User",
          organizationId: "org-1",
          organizationName: "Test Organization",
          role: "owner",
          deviceId: "device-1",
          localBootstrap: false,
        },
        organizations: [],
        memberships: [],
        teams: [],
      });
      await delayedIdentity.promise;
    });
    await flushAsyncWork();
    assert.equal(fixture.composer.value, "Locally revised content");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    assert.ok(fixture.container.querySelector(".composer-mode"));

    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();
    assert.equal(edits[0]?.text, "Locally revised content");
    assert.equal(edits[0]?.expectedRevision, "qer_exact");
    assert.deepEqual(edits[0]?.images, [submittedImage]);
  } finally {
    await unmountFixture(fixture);
  }
});

test("switching Sessions restores the destination recovery instead of retaining the prior local edit", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: { promptId, text: "Current Session edit", images: [], editRevision: "qer_exact" },
      }),
    },
  });
  try {
    await resolveDraft(draft, "Current Session draft");
    await flushAsyncWork();
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    assert.equal(fixture.composer.value, "Current Session edit");

    assert.equal(saveDurableQueuedEditRecovery({
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.alternateSessionId,
    }, {
      edit: {
        promptId: "queue-destination",
        text: "Destination original",
        images: [],
        editRevision: "destination-revision",
        displacedDraft: { text: "Destination displaced draft", images: [] },
      },
      draft: { text: "Destination recovered edit", images: [] },
      error: "Destination recovery",
    }), true);

    await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, async () => null);
    await flushAsyncWork();
    const destinationComposer = fixture.container.querySelector(".composer-input") as HTMLTextAreaElement;
    assert.equal(destinationComposer.value, "Destination recovered edit");
    assert.match(fixture.container.querySelector(".composer-mode")?.textContent ?? "",
      /Recovered Queued Message/);
  } finally {
    await unmountFixture(fixture);
  }
});

test("identity hydration preserves an ordinary draft typed before durable recovery appears", async () => {
  const draft = deferred<ComposerDraft | null>();
  const delayedIdentity = deferred<Awaited<ReturnType<ApiClient["getIdentity"]>>>();
  const identity = {
    context: {
      userId: "user-1",
      userName: "Test User",
      organizationId: "org-1",
      organizationName: "Test Organization",
      role: "owner" as const,
      deviceId: "device-1",
      localBootstrap: false,
    },
    organizations: [],
    memberships: [],
    teams: [],
  };
  let identityCalls = 0;
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      getIdentity: async () => {
        identityCalls += 1;
        return identityCalls === 1 ? identity : delayedIdentity.promise;
      },
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: {
          promptId,
          text: "Original exact content",
          images: [],
          editRevision: "qer_exact",
        },
      }),
      editQueuedPrompt: async () => {
        throw new Error("The request timed out before confirmation.");
      },
    },
  });
  try {
    await resolveDraft(draft, "Earlier displaced draft");
    await flushAsyncWork();
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Recovered queued edit";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();

    const reloaded = await fixture.fullReloadWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));
    await act(async () => {
      reloaded.value = "New ordinary draft typed during sign-in";
      fireDomEvent.change(reloaded);
    });
    assert.equal(loadRuntimeQueuedEditRecovery(
      `${fixture.instanceScope}\u0000${fixture.sessionId}`,
      queuedEditRecoveryAccountKey("org-1", "user-1"),
    ), undefined);

    await act(async () => {
      delayedIdentity.resolve(identity);
      await delayedIdentity.promise;
    });
    await flushAsyncWork();
    assert.equal(reloaded.value, "Recovered queued edit");
    assert.ok(fixture.container.querySelector(".composer-mode"));

    const dismiss = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Dismiss Recovery") as HTMLButtonElement | undefined;
    assert.ok(dismiss);
    await act(async () => { dismiss.click(); });
    await flushAsyncWork();
    assert.equal(reloaded.value, "New ordinary draft typed during sign-in");
  } finally {
    await unmountFixture(fixture);
  }
});

test("late queued-edit recovery exits Answer Mode and reveals the recovered editor", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const delayedIdentity = deferred<Awaited<ReturnType<ApiClient["getIdentity"]>>>();
  const fixture = await mountFixture(draft, {
    sessionPatch: {
      pendingApproval: {
        requestId: "ask-late-recovery",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    },
    client: { getIdentity: async () => delayedIdentity.promise },
  });
  try {
    assert.equal(saveDurableQueuedEditRecovery({
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.sessionId,
    }, {
      edit: {
        promptId: "queue-recovered-answer-mode",
        text: "Original queued content",
        images: [],
        editRevision: "qer_answer_mode",
        displacedDraft: { text: "", images: [] },
      },
      draft: { text: "Recovered queued edit", images: [] },
      error: "Queued message edit was not confirmed.",
    }), true);
    await act(async () => { fixture.composer.focus(); });
    await resolveDraft(draft, "");
    await act(async () => { flushFrames(); });
    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(answer);
    await act(async () => { answer.focus(); });

    await act(async () => {
      delayedIdentity.resolve({
        context: {
          userId: "user-1",
          userName: "Test User",
          organizationId: "org-1",
          organizationName: "Test Organization",
          role: "owner",
          deviceId: "device-1",
          localBootstrap: false,
        },
        organizations: [],
        memberships: [],
        teams: [],
      });
      await delayedIdentity.promise;
    });
    await flushAsyncWork();
    await act(async () => { flushFrames(); });

    assertNoDomNode(fixture.container.querySelector(".composer-answer-input"));
    const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.equal(ordinary?.value, "Recovered queued edit");
    assert.equal(ordinary?.ownerDocument.activeElement, ordinary);
    assert.match(fixture.container.querySelector(".composer-mode")?.textContent ?? "", /Recovered Queued Message/);
    assert.ok(fixture.container.querySelector('button[aria-label="Save Queued Message"]'));
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("recovery appearing after mutation release preserves the dirty ordinary draft it displaces", async () => {
  const draft = deferred<ComposerDraft | null>();
  const prompt = deferred<never>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: { prompt: () => prompt.promise },
    composerDraftCleanup: async () => false,
  });
  try {
    await resolveComposerDraft(draft, {
      text: "Submitted ordinary draft",
      images: [submittedImage],
      updatedAt: 1,
    });
    await act(async () => { sendButton(fixture).click(); });
    await act(async () => {
      fixture.composer.value = "New ordinary draft from this tab";
      fireDomEvent.change(fixture.composer);
    });
    assert.equal(saveDurableQueuedEditRecovery({
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.sessionId,
    }, {
      edit: {
        promptId: "queue-1",
        text: "Original queued content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "Draft from the other tab", images: [] },
      },
      draft: { text: "Recovered queued edit", images: [] },
      error: "Queued message edit was not confirmed.",
    }), true);

    await act(async () => { prompt.resolve(undefined as never); });
    await waitForSettled(
      () => fixture.composer.value === "Recovered queued edit",
      "the recovery saved during the send did not replace the composer once the send settled",
    );
    assert.equal(fixture.composer.value, "Recovered queued edit");
    assert.ok(fixture.container.querySelector(".composer-mode"));

    const dismiss = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Dismiss Recovery") as HTMLButtonElement | undefined;
    assert.ok(dismiss);
    await act(async () => { dismiss.click(); });
    await flushAsyncWork();
    assert.equal(fixture.composer.value, "New ordinary draft from this tab");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);

    const reloaded = await fixture.fullReloadWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(reloaded.value, "New ordinary draft from this tab");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
  } finally {
    await unmountFixture(fixture);
  }
});

test("post-mutation recovery preserves ordinary typing that arrives during displaced-draft hydration", async () => {
  const draft = deferred<ComposerDraft | null>();
  const steering = deferred<Awaited<ReturnType<ApiClient["steer"]>>>();
  const delayedRecoveryDraft = deferred<ComposerDraft | null>();
  let delayedRecoveryReads = 0;
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionCapabilities: {
      models: [],
      effortLevels: [],
      slashCommands: [],
      supportsImages: true,
      supportsApprovals: true,
      supportsSteering: true,
    },
    sessionPatch: {
      status: "running",
      activeTurnId: "turn-active",
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        steerable: true,
        editRevision: "qer_exact",
      }],
    },
    client: { steer: () => steering.promise },
  });
  try {
    await resolveComposerDraft(draft, {
      text: "Ordinary draft before recovery",
      images: [submittedImage],
      updatedAt: 1,
    });
    await fixture.rerenderWithDraftLoader(async () => {
      delayedRecoveryReads += 1;
      return delayedRecoveryDraft.promise;
    });

    const promote = fixture.container.querySelector(
      'button[aria-label="Steer Queued Message"]',
    ) as HTMLButtonElement;
    await act(async () => { promote.click(); });
    assert.equal(saveDurableQueuedEditRecovery({
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.sessionId,
    }, {
      edit: {
        promptId: "queue-1",
        text: "Original queued content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "Compact displaced draft", images: [] },
        displacedDraftStoredSeparately: true,
      },
      draft: { text: "Recovered queued edit", images: [] },
      error: "Queued message edit was not confirmed.",
    }), true);

    await act(async () => {
      steering.resolve({
        submissionId: "steer-1",
        turnId: "turn-active",
        source: "queued",
        sourceQueueId: "queue-1",
        text: "Queued projection",
        state: "accepted",
        reason: "accepted",
        createdAt: 1,
        updatedAt: 1,
      });
      await steering.promise;
    });
    await flushAsyncWork();
    assert.equal(delayedRecoveryReads, 1);

    await act(async () => {
      fixture.composer.value = "Ordinary typing while recovery storage is pending";
      fireDomEvent.change(fixture.composer);
    });
    delayedRecoveryDraft.resolve({
      text: "Older ordinary draft from storage",
      images: [submittedImage],
      updatedAt: 2,
    });
    await flushAsyncWork();
    assert.equal(fixture.composer.value, "Recovered queued edit");
    assert.ok(fixture.container.querySelector(".composer-mode"));

    const dismiss = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Dismiss Recovery") as HTMLButtonElement | undefined;
    assert.ok(dismiss);
    await act(async () => { dismiss.click(); });
    await flushAsyncWork();
    assert.equal(fixture.composer.value, "Ordinary typing while recovery storage is pending");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);

    const reloaded = await fixture.fullReloadWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(reloaded.value, "Ordinary typing while recovery storage is pending");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
  } finally {
    await unmountFixture(fixture);
  }
});

test("a clear that wins during delayed displaced-draft hydration is not resurrected", async () => {
  const draft = deferred<ComposerDraft | null>();
  const steering = deferred<Awaited<ReturnType<ApiClient["steer"]>>>();
  const delayedRecoveryDraft = deferred<ComposerDraft | null>();
  let delayedRecoveryReads = 0;
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionCapabilities: {
      models: [],
      effortLevels: [],
      slashCommands: [],
      supportsImages: true,
      supportsApprovals: true,
      supportsSteering: true,
    },
    sessionPatch: {
      status: "running",
      activeTurnId: "turn-active",
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        steerable: true,
        editRevision: "qer_exact",
      }],
    },
    client: { steer: () => steering.promise },
  });
  const recoveryScope = {
    instanceScope: fixture.instanceScope,
    accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
    sessionId: fixture.sessionId,
  };
  try {
    await resolveComposerDraft(draft, {
      text: "Ordinary draft before recovery",
      images: [submittedImage],
      updatedAt: 1,
    });
    await fixture.rerenderWithDraftLoader(async () => {
      delayedRecoveryReads += 1;
      return delayedRecoveryDraft.promise;
    });

    const promote = fixture.container.querySelector(
      'button[aria-label="Steer Queued Message"]',
    ) as HTMLButtonElement;
    await act(async () => { promote.click(); });
    assert.equal(saveDurableQueuedEditRecovery(recoveryScope, {
      edit: {
        promptId: "queue-1",
        text: "Original queued content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "Compact displaced draft", images: [] },
        displacedDraftStoredSeparately: true,
      },
      draft: { text: "Recovered queued edit", images: [] },
      error: "Queued message edit was not confirmed.",
    }), true);

    await act(async () => {
      steering.resolve({
        submissionId: "steer-1",
        turnId: "turn-active",
        source: "queued",
        sourceQueueId: "queue-1",
        text: "Queued projection",
        state: "accepted",
        reason: "accepted",
        createdAt: 1,
        updatedAt: 1,
      });
      await steering.promise;
    });
    await flushAsyncWork();
    assert.equal(delayedRecoveryReads, 1);

    assert.equal(clearDurableQueuedEditRecovery(recoveryScope), true);
    delayedRecoveryDraft.resolve({
      text: "Older ordinary draft from storage",
      images: [submittedImage],
      updatedAt: 2,
    });
    await flushAsyncWork();

    assert.equal(loadDurableQueuedEditRecovery(recoveryScope), undefined);
    assertNoDomNode(fixture.container.querySelector(".composer-mode"),
      "a delayed hydration result must not restore a recovery cleared elsewhere");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a recovered edit completed after delayed hydration restores the latest ordinary draft", async () => {
  const draft = deferred<ComposerDraft | null>();
  const steering = deferred<Awaited<ReturnType<ApiClient["steer"]>>>();
  const delayedRecoveryDraft = deferred<ComposerDraft | null>();
  let delayedRecoveryReads = 0;
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionCapabilities: {
      models: [],
      effortLevels: [],
      slashCommands: [],
      supportsImages: true,
      supportsApprovals: true,
      supportsSteering: true,
    },
    sessionPatch: {
      status: "running",
      activeTurnId: "turn-active",
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        steerable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      steer: () => steering.promise,
      editQueuedPrompt: async (_sessionId, promptId, request) => ({
        prompt: {
          promptId,
          text: request.text,
          images: request.images,
          editRevision: "qer_applied",
        },
      }),
    },
  });
  try {
    await resolveComposerDraft(draft, {
      text: "Ordinary draft before recovery",
      images: [submittedImage],
      updatedAt: 1,
    });
    await fixture.rerenderWithDraftLoader(async () => {
      delayedRecoveryReads += 1;
      return delayedRecoveryDraft.promise;
    });

    const promote = fixture.container.querySelector(
      'button[aria-label="Steer Queued Message"]',
    ) as HTMLButtonElement;
    await act(async () => { promote.click(); });
    assert.equal(saveDurableQueuedEditRecovery({
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.sessionId,
    }, {
      edit: {
        promptId: "queue-1",
        text: "Original queued content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "Compact displaced draft", images: [] },
        displacedDraftStoredSeparately: true,
      },
      draft: { text: "Recovered queued edit", images: [] },
      error: "Queued message edit was not confirmed.",
    }), true);

    await act(async () => {
      steering.resolve({
        submissionId: "steer-1",
        turnId: "turn-active",
        source: "queued",
        sourceQueueId: "queue-1",
        text: "Queued projection",
        state: "accepted",
        reason: "accepted",
        createdAt: 1,
        updatedAt: 1,
      });
      await steering.promise;
    });
    await flushAsyncWork();
    assert.equal(delayedRecoveryReads, 1);

    await act(async () => {
      fixture.composer.value = "Latest ordinary draft before recovery completion";
      fireDomEvent.change(fixture.composer);
    });
    delayedRecoveryDraft.resolve({
      text: "Older ordinary draft from storage",
      images: [submittedImage],
      updatedAt: 2,
    });
    await flushAsyncWork();
    assert.equal(fixture.composer.value, "Recovered queued edit");

    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();
    assert.equal(fixture.composer.value, "Latest ordinary draft before recovery completion");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));

    const reloaded = await fixture.fullReloadWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(reloaded.value, "Latest ordinary draft before recovery completion");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
  } finally {
    await unmountFixture(fixture);
  }
});

test("a queued edit interrupted by runtime reload returns as unconfirmed recovery", async () => {
  const draft = deferred<ComposerDraft | null>();
  const editResult = deferred<Awaited<ReturnType<ApiClient["editQueuedPrompt"]>>>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: {
          promptId,
          text: "Original exact content",
          images: [],
          editRevision: "qer_exact",
        },
      }),
      editQueuedPrompt: async () => editResult.promise,
    },
  });
  try {
    await resolveDraft(draft, "Displaced local draft");
    await flushAsyncWork();
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Indeterminate submission";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();
    assert.ok(save.querySelector(".spinner"));

    const reloaded = await fixture.fullReloadWithDraftLoader(loadComposerDraft);
    editResult.reject(new Error("The reloaded page interrupted the request."));
    await flushAsyncWork();
    assert.equal(reloaded.value, "Indeterminate submission");
    assertNoDomNode(fixture.container.querySelector('button[aria-label="Save Queued Message"] .spinner'));
    // The strip says what happened, once: the unrecorded outcome is not repeated as an Action Failed
    // notice above it (#2560).
    assert.match(fixture.container.querySelector(".composer-mode.is-recovered")?.textContent ?? "",
      /Recovered Queued Message.*This edit hasn't been saved yet\./);
    assertNoDomNode(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)"),
      "a restored recovery's outcome is not also an Action Failed notice");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a Save watched after a remount stays a notice when it fails before identity loads (#2560)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const editResult = deferred<Awaited<ReturnType<ApiClient["editQueuedPrompt"]>>>();
  const identity = {
    context: {
      userId: "user-1",
      userName: "Test User",
      organizationId: "org-1",
      organizationName: "Test Organization",
      role: "owner" as const,
      deviceId: "device-1",
      localBootstrap: false,
    },
    organizations: [],
    memberships: [],
    teams: [],
  };
  let identityGate: Promise<void> | null = null;
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      getIdentity: async () => {
        if (identityGate) await identityGate;
        return identity;
      },
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: { promptId, text: "Original exact content", images: [], editRevision: "qer_exact" },
      }),
      editQueuedPrompt: async () => editResult.promise,
    },
  });
  const notice = () => fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)");
  try {
    await resolveDraft(draft, "Displaced local draft");
    await flushAsyncWork();
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Edit saved across a remount";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();

    const identityLoaded = deferred<void>();
    identityGate = identityLoaded.promise;
    await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.ok(fixture.container.querySelector('button[aria-label="Save Queued Message"] .spinner'),
      "the remounted composer watches the Save in flight");

    await act(async () => {
      editResult.reject(new Error("The queued message changed before this edit was saved."));
      await Promise.resolve();
    });
    await flushAsyncWork();
    await act(async () => { identityLoaded.resolve(); });
    await flushAsyncWork();

    assert.match(fixture.container.querySelector(".composer-mode.is-recovered")?.textContent ?? "",
      /Recovered Queued Message/);
    assert.match(notice()?.textContent ?? "", /edit was not confirmed.*changed before/i,
      "the Save this view watched fail keeps its reason, even when identity loads after it settles");
  } finally {
    await unmountFixture(fixture);
  }
});

test("another tab's recovery is not taken for a watched Save that succeeded before identity loads (#2560)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const editResult = deferred<Awaited<ReturnType<ApiClient["editQueuedPrompt"]>>>();
  let identityGate: Promise<void> | null = null;
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      getIdentity: async () => {
        if (identityGate) await identityGate;
        return {
          context: {
            userId: "user-1",
            userName: "Test User",
            organizationId: "org-1",
            organizationName: "Test Organization",
            role: "owner" as const,
            deviceId: "device-1",
            localBootstrap: false,
          },
          organizations: [],
          memberships: [],
          teams: [],
        };
      },
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: { promptId, text: "Original exact content", images: [], editRevision: "qer_exact" },
      }),
      editQueuedPrompt: async () => editResult.promise,
    },
  });
  try {
    await resolveDraft(draft, "Displaced local draft");
    await flushAsyncWork();
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Edit that is accepted";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();

    const identityLoaded = deferred<void>();
    identityGate = identityLoaded.promise;
    fixture.forgetIdentity();
    await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    await act(async () => {
      editResult.resolve(undefined as never);
      await Promise.resolve();
    });
    await flushAsyncWork();

    // Another tab's own failed Save of the same queued message, published before identity loads.
    assert.equal(saveDurableQueuedEditRecovery({
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.sessionId,
    }, {
      edit: {
        promptId: "queue-1",
        text: "Original exact content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "Other tab draft", images: [] },
        submissionId: "other-tab-submission",
      },
      draft: { text: "Other tab edit", images: [] },
      error: "Queued message edit was not confirmed. Other tab Save was rejected.",
    }), true);
    await act(async () => { identityLoaded.resolve(); });
    await flushAsyncWork();

    assert.match(fixture.container.querySelector(".composer-mode.is-recovered")?.textContent ?? "",
      /Recovered Queued Message/);
    assertNoDomNode(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)"),
      "a stored recovery from another Save attempt is said by the strip alone");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a restored queued edit shows its outcome only in the strip, and Use as New Message failures stay notices (#2560)", async () => {
  const draft = deferred<ComposerDraft | null>();
  let exportFailure: Error | null = new Error("The retained image is unavailable.");
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 106,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Changed on another client",
        hasImages: true,
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_newer",
      }],
    },
    client: {
      artifactExport: async () => {
        if (exportFailure) throw exportFailure;
        return new Blob([Buffer.from("image")], { type: "image/png" });
      },
    },
  });
  const recoveryScope = {
    instanceScope: fixture.instanceScope,
    accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
    sessionId: fixture.sessionId,
  };
  const notice = () => fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)");
  try {
    await resolveDraft(draft, "Ordinary draft");
    assert.equal(saveDurableQueuedEditRecovery(recoveryScope, {
      edit: {
        promptId: "queue-1",
        text: "Original queued content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "Ordinary draft", images: [] },
      },
      draft: { text: "Recovered edit with an image", images: [materializedImageReference] },
      error: "The prior queued message edit outcome was not recorded. Check the current queue before retrying.",
    }), true);

    await fixture.fullReloadWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    const strip = fixture.container.querySelector(".composer-mode.is-recovered");
    assert.match(strip?.textContent ?? "", /Recovered Queued Message.*changed elsewhere/i);
    assertNoDomNode(notice(), "the strip's sentence is the recovery's only account of what happened");

    const reuse = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Use as New Message") as HTMLButtonElement | undefined;
    assert.ok(reuse);
    await act(async () => { reuse.click(); });
    await flushAsyncWork();
    assert.ok(fixture.container.querySelector(".composer-mode.is-recovered"),
      "a failed conversion keeps the recovery and its strip");
    assert.match(notice()?.textContent ?? "",
      /Recovered message was not converted because an attachment could not be retained\. The retained image is unavailable\./,
      "a Use as New Message failure is still a composer notice");
  } finally {
    exportFailure = null;
    await unmountFixture(fixture);
  }
});

test("a queued edit accepted after navigation restores only the displaced draft", async () => {
  const draft = deferred<ComposerDraft | null>();
  const editResult = deferred<Awaited<ReturnType<ApiClient["editQueuedPrompt"]>>>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_projection",
      }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: {
          promptId,
          text: "Original exact content",
          images: [],
          editRevision: "qer_exact",
        },
      }),
      editQueuedPrompt: async () => editResult.promise,
    },
  });
  try {
    await resolveDraft(draft, "Displaced local draft");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Successfully revised content";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await flushAsyncWork();

    await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, async () => null);
    const pending = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(pending.value, "Successfully revised content");
    assert.ok(fixture.container.querySelector(".composer-mode"));

    await act(async () => {
      editResult.resolve({
        prompt: {
          promptId: "queue-1",
          text: "Successfully revised content",
          images: [],
          editRevision: "qer_applied",
        },
      });
      await editResult.promise;
    });
    await flushAsyncWork();
    assert.equal(pending.value, "Displaced local draft");
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));
    assertNoDomNode(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)"));

    clearSessionDetailComposerRuntimeForInstance(fixture.instanceScope);
    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "Displaced local draft");
    assertNoDomNode(fixture.container.querySelector(".composer-mode"),
      "a successful edit must never resurrect as failed recovery");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a queued edit accepted after navigation clears the composer when its displaced draft was empty", async () => {
  const draft = deferred<ComposerDraft | null>();
  const editResult = deferred<Awaited<ReturnType<ApiClient["editQueuedPrompt"]>>>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_projection",
      }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: {
          promptId,
          text: "Original exact content",
          images: [],
          editRevision: "qer_exact",
        },
      }),
      editQueuedPrompt: async () => editResult.promise,
    },
  });
  try {
    await resolveDraft(draft, "");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Successfully revised content";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, async () => null);
    const pending = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(pending.value, "Successfully revised content");

    await act(async () => {
      editResult.resolve({
        prompt: {
          promptId: "queue-1",
          text: "Successfully revised content",
          images: [],
          editRevision: "qer_applied",
        },
      });
      await editResult.promise;
    });
    await flushAsyncWork();
    assert.equal(pending.value, "");
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));

    clearSessionDetailComposerRuntimeForInstance(fixture.instanceScope);
    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "");
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));
  } finally {
    await unmountFixture(fixture);
  }
});

test("typing during a failing queued edit request keeps the latest composer content", async () => {
  const draft = deferred<ComposerDraft | null>();
  const editResult = deferred<Awaited<ReturnType<ApiClient["editQueuedPrompt"]>>>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_projection",
      }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: {
          promptId,
          text: "Original exact content",
          images: [],
          editRevision: "qer_exact",
        },
      }),
      editQueuedPrompt: async () => editResult.promise,
    },
  });
  try {
    await resolveDraft(draft, "Displaced local draft");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Submitted revision";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    await act(async () => { save.click(); });
    await act(async () => {
      fixture.composer.value = "Submitted revision plus late typing";
      fireDomEvent.change(fixture.composer);
    });
    await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, async () => null);
    const recovered = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(recovered.value, "Submitted revision plus late typing");

    await act(async () => {
      editResult.reject(new Error("The queued message changed before this edit was saved."));
      await Promise.resolve();
    });
    await flushAsyncWork();

    assert.equal(recovered.value, "Submitted revision plus late typing");
    assert.match(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)")?.textContent ?? "", /not confirmed/i);
    assert.ok(fixture.container.querySelector(".composer-mode"));
  } finally {
    await unmountFixture(fixture);
  }
});

test("a failed queued edit keeps its draft and uses idempotency only for byte-identical retries", async () => {
  const draft = deferred<ComposerDraft | null>();
  const edits: unknown[] = [];
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-1",
        text: "Queued",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_exact",
      }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: {
          promptId,
          text: "Original exact content",
          images: [submittedImage],
          editRevision: "qer_exact",
        },
      }),
      editQueuedPrompt: async (_sessionId, _promptId, request) => {
        edits.push(request);
        throw new Error("The request timed out before confirmation.");
      },
    },
  });
  try {
    await resolveDraft(draft, "Displaced draft");
    const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.value = "Revised exact content";
      fireDomEvent.change(fixture.composer);
    });
    const save = fixture.container.querySelector('button[aria-label="Save Queued Message"]') as HTMLButtonElement;
    assert.ok(save);
    await act(async () => { save.click(); });
    await flushAsyncWork();

    assert.equal(edits.length, 1);
    assert.deepEqual(edits[0], {
      submissionId: (edits[0] as { submissionId: string }).submissionId,
      expectedRevision: "qer_exact",
      text: "Revised exact content",
      images: [submittedImage],
    });
    assert.match((edits[0] as { submissionId: string }).submissionId, /.+/);
    assert.equal(fixture.composer.value, "Revised exact content");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    assert.ok(fixture.container.querySelector(".composer-mode"));
    assert.match(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)")?.textContent ?? "", /timed out/i);

    await act(async () => { save.click(); });
    await flushAsyncWork();
    assert.equal(edits.length, 2);
    assert.equal(
      (edits[1] as { submissionId: string }).submissionId,
      (edits[0] as { submissionId: string }).submissionId,
      "an unchanged timeout retry must replay the same idempotency receipt",
    );

    await act(async () => {
      fixture.composer.value = "Corrected exact content";
      fireDomEvent.change(fixture.composer);
    });
    await act(async () => { save.click(); });
    await flushAsyncWork();
    assert.equal(edits.length, 3);
    assert.notEqual(
      (edits[2] as { submissionId: string }).submissionId,
      (edits[1] as { submissionId: string }).submissionId,
      "changed content must use a fresh idempotency key",
    );
    assert.equal((edits[2] as { text: string }).text, "Corrected exact content");
  } finally {
    await unmountFixture(fixture);
  }
});

test("an accepted text-and-image submission stays cleared after SessionDetail remount", async () => {
  const draft = deferred<ComposerDraft | null>();
  const calls: Array<{ text: string; images: unknown[] }> = [];
  const fixture = await mountFixture(draft, {
    client: {
      prompt: async (_sessionId, text, images) => {
        calls.push({ text, images: images ?? [] });
        return undefined as never;
      },
    },
  });
  try {
    await resolveComposerDraft(draft, { text: "inspect this", images: [submittedImage], updatedAt: 1 });
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);

    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();

    assert.deepEqual(calls, [{ text: "inspect this", images: [submittedImage] }]);
    assert.equal(fixture.composer.value, "");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 0);
    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 0);
  } finally {
    await unmountFixture(fixture);
  }
});

test("conditional cleanup returning false cannot restore an accepted submission", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    client: { prompt: async () => undefined as never },
    composerDraftCleanup: async () => false,
  });
  try {
    await resolveComposerDraft(draft, { text: "accepted once", images: [submittedImage], updatedAt: 1 });
    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();

    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 0);
  } finally {
    await unmountFixture(fixture);
  }
});

test("cleanup throwing after provider acceptance cannot recover the accepted draft", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    client: { prompt: async () => undefined as never },
    composerDraftCleanup: async () => { throw new Error("draft storage cleanup failed"); },
  });
  try {
    await resolveComposerDraft(draft, { text: "already accepted", images: [submittedImage], updatedAt: 1 });
    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();

    assertNoDomNode(fixture.container.querySelector('[role="alert"]'), "cleanup is not reported as a send rejection");
    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 0);
  } finally {
    await unmountFixture(fixture);
  }
});

test("direct steering follows the queue-management verdict even when prompting is allowed (#1857)", async () => {
  const reason = "Session credentials cannot use this command.";
  for (const manageQueue of [{ allowed: false as const, reason }, { allowed: true as const }]) {
    const draft = deferred<ComposerDraft | null>();
    const calls: string[] = [];
    const fixture = await mountFixture(draft, {
      runnerProtocolVersion: 73,
      sessionPatch: {
        status: "running",
        activeTurnId: "turn-1",
        commandPermissions: {
          stop: { allowed: true }, restart: { allowed: true }, stopBackgroundJob: { allowed: true },
          prompt: { allowed: true }, manageQueue,
        },
      },
      sessionCapabilities: {
        models: [],
        effortLevels: [],
        slashCommands: [],
        supportsImages: true,
        supportsApprovals: false,
        supportsSteering: true,
      },
      client: {
        steer: async (_sessionId, request) => {
          calls.push(request.text ?? "");
          return {
            submissionId: request.submissionId, turnId: request.turnId, source: "direct",
            text: request.text ?? "", state: "accepted", reason: "accepted", createdAt: 1, updatedAt: 1,
          };
        },
      },
    });
    try {
      await resolveDraft(draft, "steer once");
      await act(async () => {
        fireDomEvent.keyDown(fixture.composer, { key: "Enter", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false });
      });
      await flushAsyncWork();
      assert.deepEqual(calls, manageQueue.allowed ? ["steer once"] : [],
        manageQueue.allowed ? "an allowed person steers as before" : "a refused steer is not sent");
    } finally {
      await unmountFixture(fixture);
    }
  }
});

test("cleanup throwing after accepted steering cannot recover the accepted draft", async () => {
  const draft = deferred<ComposerDraft | null>();
  const calls: string[] = [];
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 73,
    sessionPatch: { status: "running", activeTurnId: "turn-1" },
    sessionCapabilities: {
      models: [],
      effortLevels: [],
      slashCommands: [],
      supportsImages: true,
      supportsApprovals: false,
      supportsSteering: true,
    },
    client: {
      steer: async (_sessionId, request) => {
        calls.push(request.text ?? "");
        return {
          submissionId: request.submissionId,
          turnId: request.turnId,
          source: "direct",
          text: request.text ?? "",
          state: "accepted",
          reason: "accepted",
          createdAt: 1,
          updatedAt: 1,
        };
      },
    },
    composerDraftCleanup: async () => { throw new Error("draft storage cleanup failed"); },
  });
  try {
    await resolveDraft(draft, "steer once");
    await act(async () => {
      fireDomEvent.keyDown(fixture.composer, {
        key: "Enter",
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
      });
    });
    await flushAsyncWork();

    assert.deepEqual(
      calls,
      ["steer once"],
      fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)")?.textContent ?? "steering was not invoked",
    );
    assertNoDomNode(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]:not(.state-error)"));
    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a genuine prompt rejection restores the exact text and attachment after remount", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    client: { prompt: async () => { throw new Error("transport rejected"); } },
  });
  try {
    await resolveComposerDraft(draft, { text: "please retry", images: [submittedImage], updatedAt: 1 });
    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();

    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "please retry");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
  } finally {
    await unmountFixture(fixture);
  }
});

test("an accepted submission marker preserves a newer edit made while the prompt is in flight", async () => {
  const draft = deferred<ComposerDraft | null>();
  const prompt = deferred<never>();
  const fixture = await mountFixture(draft, {
    client: { prompt: () => prompt.promise },
    composerDraftCleanup: async () => false,
  });
  try {
    await resolveComposerDraft(draft, { text: "submitted text", images: [submittedImage], updatedAt: 1 });
    await act(async () => { sendButton(fixture).click(); });
    await act(async () => {
      fixture.composer.value = "newer local edit";
      fireDomEvent.change(fixture.composer);
    });
    await flushAsyncWork(450);
    await act(async () => { prompt.resolve(undefined as never); });
    await flushAsyncWork();

    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "newer local edit");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
  } finally {
    await unmountFixture(fixture);
  }
});

test("an accepted provider command keeps its preserved attachment when cleanup is inconclusive", async () => {
  const draft = deferred<ComposerDraft | null>();
  const invocations: unknown[] = [];
  const fixture = await mountFixture(draft, {
    client: {
      invokeSessionCommand: async (_sessionId, request) => {
        invocations.push(request);
        return undefined as never;
      },
    },
    composerDraftCleanup: async () => false,
    sessionCapabilities: {
      models: [],
      effortLevels: [],
      slashCommands: [{
        name: "Review",
        source: "project",
        invocation: {
          id: "review-command",
          catalogRevision: "catalog-1",
          executionMode: "structured",
        },
      }],
      supportsImages: true,
      supportsApprovals: false,
    },
  });
  try {
    await resolveComposerDraft(draft, { text: "/review focus", images: [submittedImage], updatedAt: 1 });
    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();

    assert.equal(invocations.length, 1);
    assert.equal(fixture.composer.value, "");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    const remounted = await fixture.remountWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assert.equal(remounted.value, "");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
  } finally {
    await unmountFixture(fixture);
  }
});

test("SessionDetail restores a deferred hydrated draft caret only after the text commits", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    const selections = recordSelections(fixture.composer);
    await focusRequestedComposer(fixture);
    assert.deepEqual(selections, [{ value: "", start: 0, end: 0 }]);

    await resolveDraft(draft, "saved multiline\ndraft");

    assert.equal(fixture.composer.value, "saved multiline\ndraft");
    assert.deepEqual(selections.at(-1), {
      value: "saved multiline\ndraft",
      start: fixture.composer.value.length,
      end: fixture.composer.value.length,
    });
    assert.equal(fixture.composer.selectionStart, fixture.composer.value.length);
  } finally {
    await unmountFixture(fixture);
  }
});

test("SessionDetail suppresses deferred hydration after a dirty edit", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    const selections = recordSelections(fixture.composer);
    await focusRequestedComposer(fixture);
    await act(async () => {
      fixture.composer.value = "newer local typing";
      fireDomEvent.change(fixture.composer);
    });
    const selectionCount = selections.length;

    await resolveDraft(draft, "stale saved draft");

    assert.equal(fixture.composer.value, "newer local typing");
    assert.equal(selections.length, selectionCount);
  } finally {
    await unmountFixture(fixture);
  }
});

test("SessionDetail does not restart hydration when a fresh draft-loader identity arrives while typing", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await act(async () => {
      draft.resolve(null);
      await draft.promise;
    });
    await act(async () => {
      fixture.composer.value = "typing must survive parent renders";
      fireDomEvent.change(fixture.composer);
    });

    let replacementLoaderCalls = 0;
    for (let render = 0; render < 6; render += 1) {
      await fixture.rerenderWithDraftLoader(async () => {
        replacementLoaderCalls += 1;
        return { text: `stale draft ${render}`, images: [], updatedAt: render + 2 };
      });
      assert.equal(fixture.composer.value, "typing must survive parent renders");
    }
    await act(async () => { await Promise.resolve(); });

    assert.equal(replacementLoaderCalls, 0, "loader identity churn must not start another hydration loop");
    assert.equal(fixture.composer.value, "typing must survive parent renders");

    let deliberateLoaderCalls = 0;
    await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, async (sessionId) => {
      deliberateLoaderCalls += 1;
      assert.equal(sessionId, fixture.alternateSessionId);
      return { text: "the next session's saved draft", images: [], updatedAt: 20 };
    });
    await act(async () => { await Promise.resolve(); });
    assert.equal(deliberateLoaderCalls, 1, "the next session must capture the latest deliberate loader");
    assert.equal(fixture.composer.value, "the next session's saved draft");
  } finally {
    await unmountFixture(fixture);
  }
});

test("SessionDetail hydrates without restoring the caret after blur", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    const selections = recordSelections(fixture.composer);
    await focusRequestedComposer(fixture);
    const selectionCount = selections.length;
    const transcript = fixture.container.querySelector('[aria-label="Session Activity"]') as HTMLElement;
    await act(async () => { transcript.focus(); });

    await resolveDraft(draft, "saved after blur");

    assert.equal(fixture.composer.value, "saved after blur");
    assert.equal(fixture.composer.ownerDocument.activeElement, transcript);
    assert.equal(selections.length, selectionCount);
  } finally {
    await unmountFixture(fixture);
  }
});

test("SessionDetail suppresses deferred caret restoration during IME composition", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    const selections = recordSelections(fixture.composer);
    await focusRequestedComposer(fixture);
    const selectionCount = selections.length;
    await act(async () => { fireDomEvent.compositionStart(fixture.composer); });

    await resolveDraft(draft, "saved during composition");

    assert.equal(fixture.composer.value, "saved during composition");
    assert.equal(selections.length, selectionCount);
    await act(async () => { fireDomEvent.compositionEnd(fixture.composer); });
  } finally {
    await unmountFixture(fixture);
  }
});

test("SessionDetail invalidates deferred caret restoration after pointer interaction", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    const selections = recordSelections(fixture.composer);
    await focusRequestedComposer(fixture);
    const selectionCount = selections.length;
    await act(async () => { fireDomEvent.pointerDown(fixture.composer); });

    await resolveDraft(draft, "saved after pointer interaction");

    assert.equal(fixture.composer.value, "saved after pointer interaction");
    assert.equal(selections.length, selectionCount);
  } finally {
    await unmountFixture(fixture);
  }
});

test("live turn updates preserve the focused composer, exact draft geometry, and content-free diagnostics", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    sessionPatch: { status: "running", activeTurnId: "turn-1" },
    runnerProtocolVersion: 72,
  });
  const diagnostics: unknown[] = [];
  const onDiagnostic = (event: unknown) => {
    diagnostics.push((event as { detail: unknown }).detail);
  };
  domWindow.addEventListener(COMPOSER_FOCUS_DIAGNOSTIC_EVENT, onDiagnostic);
  try {
    await resolveComposerDraft(draft, { text: "", images: [], updatedAt: 1 });
    await focusRequestedComposer(fixture);
    assert.ok(fixture.container.querySelector('button[aria-label="Stop Turn"]'));
    await act(async () => {
      fixture.composer.value = "alpha\nbeta\ngamma";
      fireDomEvent.change(fixture.composer);
    });
    fixture.composer.setSelectionRange(2, 11, "backward");
    fixture.composer.scrollTop = 47;
    await act(async () => { fireDomEvent.select(fixture.composer); });
    assert.ok(
      diagnostics.some((detail) => (detail as { kind?: unknown }).kind === "selection"),
      "the browser event reaches the composer's React onSelect handler",
    );
    const original = fixture.composer;

    assert.ok(fixture.container.querySelector('button[aria-label="Send"]'),
      "the first character swaps Stop for Send without replacing the composer");
    await act(async () => { fireDomEvent.compositionStart(fixture.composer); });
    await fixture.pushEvent({ kind: "agent_message", text: "streamed update", messageId: "m-1" });
    await fixture.pushEvent({ kind: "tool_call", toolCallId: "tool-1", title: "Background Tool", status: "running" });
    await fixture.pushSession({ updatedAt: 5, status: "idle", activeTurnId: undefined });
    await act(async () => { fireDomEvent.compositionEnd(fixture.composer); });

    assert.equal(fixture.container.querySelector(".composer-input"), original, "live updates must not remount the textarea");
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
    assert.equal(fixture.composer.value, "alpha\nbeta\ngamma");
    assert.deepEqual(
      [fixture.composer.selectionStart, fixture.composer.selectionEnd, fixture.composer.selectionDirection],
      [2, 11, "backward"],
    );
    assert.equal(fixture.composer.scrollTop, 47);
    assert.ok(fixture.container.querySelector('button[aria-label="Send"]'), "Stop-to-Send transition keeps the composer");
    assert.ok(diagnostics.length > 0);
    assert.equal(JSON.stringify(diagnostics).includes("alpha"), false, "diagnostics must never include draft content");
  } finally {
    domWindow.removeEventListener(COMPOSER_FOCUS_DIAGNOSTIC_EVENT, onDiagnostic);
    await unmountFixture(fixture);
  }
});

test("focus recovery distinguishes background loss from explicit transfer and IME ownership", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveComposerDraft(draft, { text: "selection survives", images: [], updatedAt: 1 });
    await focusRequestedComposer(fixture);
    fixture.composer.setSelectionRange(1, 9, "forward");
    fixture.composer.scrollTop = 23;

    await withCapturedAnimationFrames(domWindow, async (frames) => {
      await act(async () => { fixture.composer.blur(); });
      assert.ok(frames.pending() > 0, "background blur defers its restore");
      assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer);
      await act(async () => { frames.flush(); });
    });
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
    assert.deepEqual([fixture.composer.selectionStart, fixture.composer.selectionEnd], [1, 9]);
    assert.equal(fixture.composer.scrollTop, 23);

    const transcript = fixture.container.querySelector('[aria-label="Session Activity"]') as HTMLElement;
    await act(async () => {
      transcript.focus();
      flushFrames();
    });
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "background transcript focus must be reclaimed");

    await act(async () => {
      transcript.dispatchEvent(new domWindow.PointerEvent("pointerdown", { bubbles: true }) as never);
      transcript.focus();
      flushFrames();
    });
    assert.equal(fixture.composer.ownerDocument.activeElement, transcript, "explicit control focus must not be reclaimed");

    await act(async () => {
      fixture.composer.focus();
      fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }) as never);
      fixture.composer.blur();
      transcript.focus();
      flushFrames();
    });
    assert.equal(fixture.composer.ownerDocument.activeElement, transcript,
      "the shell Escape ladder must be allowed to transfer focus to the transcript");

    await act(async () => {
      fixture.composer.focus();
      fixture.composer.blur();
      domWindow.dispatchEvent(new domWindow.Event("blur"));
      flushFrames();
    });
    assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "window deactivation after focusout must cancel queued recovery");
    domWindow.dispatchEvent(new domWindow.Event("focus"));

    await act(async () => {
      fixture.composer.focus();
      fixture.container.dispatchEvent(new domWindow.PointerEvent("pointerdown", { bubbles: true }) as never);
    });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.blur();
      flushFrames();
    });
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "an old pointer intent outside the reader must not suppress a later background-loss recovery");

    await act(async () => {
      fixture.composer.focus();
      fireDomEvent.compositionStart(fixture.composer);
      fixture.composer.blur();
      flushFrames();
      fireDomEvent.compositionEnd(fixture.composer);
      flushFrames();
    });
    assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "focus recovery must not interrupt or resurrect an ended IME composition");
  } finally {
    await unmountFixture(fixture);
  }
});

test("phone composer controls survive a pointer click when the browser does not focus buttons", async () => {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px"),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveComposerDraft(draft, { text: "", images: [], updatedAt: 1 });
    await focusRequestedComposer(fixture);
    const plusTrigger = fixture.container.querySelector(
      'button[aria-label="Attach and Settings"]',
    ) as HTMLButtonElement | null;
    assert.ok(plusTrigger);

    await act(async () => {
      fireDomEvent.pointerDown(plusTrigger, { pointerType: "mouse" });
      // Safari and Firefox on macOS blur the textarea without focusing the button.
      fixture.composer.blur();
      fireDomEvent.click(plusTrigger);
    });

    assert.equal(fixture.container.querySelector(".composer-box")?.classList.contains("idle-collapsed"), false);
    assert.ok(domWindow.document.querySelector('.menu[aria-label="Attach and Settings"]'),
      "the original pointer activation must still open the composer menu (portalled to <body>)");
  } finally {
    domWindow.matchMedia = priorMatchMedia;
    await unmountFixture(fixture);
  }
});

test("a keyboard-opened composer menu keeps the phone composer expanded around it", async () => {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px"),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveComposerDraft(draft, { text: "", images: [], updatedAt: 1 });
    await focusRequestedComposer(fixture);
    const plusTrigger = fixture.container.querySelector(
      'button[aria-label="Attach and Settings"]',
    ) as HTMLButtonElement | null;
    assert.ok(plusTrigger);
    await act(async () => { plusTrigger.focus(); });
    // The menu is portalled to <body>, so opening it from the keyboard moves focus out of the
    // composer box: that is still the composer's own control, not leaving the composer.
    await act(async () => {
      plusTrigger.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }) as never);
      await new Promise((resolve) => domWindow.setTimeout(resolve, 0));
    });
    const menu = domWindow.document.querySelector('.menu[aria-label="Attach and Settings"]');
    assert.ok(menu, "ArrowDown opens the composer menu");
    assert.ok(menu.contains(domWindow.document.activeElement), "the menu takes focus");
    assert.equal(fixture.container.querySelector(".composer-box")?.classList.contains("idle-collapsed"), false,
      "focus in a composer menu keeps the phone composer expanded");
    await act(async () => {
      domWindow.document.activeElement?.dispatchEvent(
        new domWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never,
      );
      await new Promise((resolve) => domWindow.setTimeout(resolve, 0));
    });
    assert.equal(domWindow.document.activeElement, plusTrigger, "Escape returns focus to a trigger that is still shown");
    assert.equal(fixture.container.querySelector(".composer-box")?.classList.contains("idle-collapsed"), false);
  } finally {
    domWindow.matchMedia = priorMatchMedia;
    await unmountFixture(fixture);
  }
});

test("a phone queue tap cannot collapse while WebKit retains textarea focus", async () => {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px"),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveComposerDraft(draft, { text: "preserved mobile draft", images: [], updatedAt: 1 });
    await fixture.pushSession({
      queued: [{ id: "queued-1", text: "Queued message", hasImages: false, steerable: true }],
    });
    await focusRequestedComposer(fixture);
    const queuedText = fixture.container.querySelector(".queue-text") as HTMLElement | null;
    assert.ok(queuedText);

    await act(async () => {
      fireDomEvent.pointerDown(queuedText, { pointerType: "touch" });
      // iOS WebKit can retain textarea focus when the tapped target is non-focusable.
      fireDomEvent.click(queuedText);
    });

    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
    assert.equal(fixture.container.querySelector(".composer-box")?.classList.contains("idle-collapsed"), false,
      "the composer must stay expanded while its textarea still owns focus");
  } finally {
    domWindow.matchMedia = priorMatchMedia;
    await unmountFixture(fixture);
  }
});

test("a delayed mobile transcript gesture relinquishes composer focus through selection and copy", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveComposerDraft(draft, { text: "preserved mobile draft", images: [], updatedAt: 1 });
    await fixture.pushEvent({ kind: "agent_message", text: "Selectable transcript prose", final: true });
    await focusRequestedComposer(fixture);

    const transcript = fixture.container.querySelector('[aria-label="Session Activity"]') as HTMLElement;
    await act(async () => {
      assert.equal(transcript.dispatchEvent(new domWindow.PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerType: "touch",
      }) as never), true, "the transcript touch gesture must remain uncanceled");
    });
    assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "touching transcript prose must dismiss composer focus before mobile gesture recognition");

    await flushAsyncWork();
    await act(async () => {
      transcript.dispatchEvent(new domWindow.Event("selectionchange", { bubbles: true }) as never);
      transcript.dispatchEvent(new domWindow.Event("copy", { bubbles: true }) as never);
      transcript.dispatchEvent(new domWindow.Event("scroll", { bubbles: true }) as never);
      transcript.dispatchEvent(new domWindow.PointerEvent("pointerup", {
        bubbles: true,
        pointerType: "touch",
      }) as never);
      flushFrames();
    });
    await fixture.pushEvent({ kind: "agent_message", text: "Live update during selection", final: true });
    await act(async () => { flushFrames(); });
    assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "selection, copy, scrolling, and live updates must not reclaim composer focus");

    await act(async () => { fixture.composer.focus(); });
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
    assert.equal(fixture.composer.value, "preserved mobile draft");

    await act(async () => {
      transcript.dispatchEvent(new domWindow.PointerEvent("pointerdown", {
        bubbles: true,
        pointerType: "mouse",
      }) as never);
    });
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "desktop mouse gestures must retain the browser's native focus behavior");
  } finally {
    await unmountFixture(fixture);
  }
});

test("the keyboard-dismissal blur is announced and allowed to stand", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveComposerDraft(draft, { text: "dismissed by the detector", images: [], updatedAt: 1 });
    await focusRequestedComposer(fixture);

    // mobile-viewport.ts announces its programmatic blur with this event so the recovery
    // machinery treats it like any user-initiated transfer. Unannounced, the blur reads as
    // background loss, the composer is refocused a frame later, and on Android that refocus
    // re-summons the keyboard the user just collapsed — an instant reopen loop.
    await act(async () => {
      domWindow.dispatchEvent(new domWindow.Event(KEYBOARD_DISMISS_BLUR_EVENT));
      fixture.composer.blur();
      flushFrames();
    });
    assert.notEqual(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "the detector's announced blur must stand");

    // The mark is consumed by the blur it announced: an ordinary background loss afterwards is
    // still recovered, so the announcement cannot latch recovery off.
    await act(async () => { fixture.composer.focus(); });
    await flushAsyncWork();
    await act(async () => {
      fixture.composer.blur();
      flushFrames();
    });
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "a later unannounced background loss must still be recovered");
  } finally {
    await unmountFixture(fixture);
  }
});

test("the send button's press keeps focus in the composer", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveComposerDraft(draft, { text: "ready to send", images: [], updatedAt: 1 });
    await focusRequestedComposer(fixture);
    const sendButton = fixture.container.querySelector(".composer-btn.primary") as HTMLElement;
    assert.ok(sendButton, "the composer must render its send button");
    // Cancelling the press's default is what stops the tap from blurring the textarea. On a
    // phone that blur closed the keyboard and brought the bottom rail back BETWEEN touchstart
    // and click, moving this button out from under the finger — so the first tap collapsed the
    // keyboard instead of sending. The dictation button already presses this way.
    const uncanceled = sendButton.dispatchEvent(new domWindow.PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
    }) as never);
    assert.equal(uncanceled, false, "the send press must cancel the focus-stealing default");
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "the composer keeps focus through the press");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a stopped Session replaces Send with an accessible restart action until restart begins", async () => {
  const draft = deferred<ComposerDraft | null>();
  const restartResult = deferred<SessionView>();
  const restarted: string[] = [];
  const fixture = await mountFixture(draft, {
    sessionPatch: { status: "stopped" },
    client: {
      restart: async (sessionId) => {
        restarted.push(sessionId);
        return restartResult.promise;
      },
    },
  });
  try {
    await resolveDraft(draft, "");
    const restart = fixture.container.querySelector(
      'button[aria-label="Restart Session"]',
    ) as HTMLButtonElement | null;
    assert.ok(restart, "a stopped Session exposes Restart Session in the composer action slot");
    assert.equal(restart.tagName, "BUTTON", "the restart action keeps native keyboard activation");
    assert.equal(restart.disabled, false);
    assertNoDomNode(fixture.container.querySelector('button[aria-label="Send"]'));

    await act(async () => { restart.click(); });
    assert.equal(restarted.length, 1);
    assert.match(restarted[0]!, /^composer-focus-/);
    assert.ok(fixture.container.querySelector('button[aria-label="Restarting Session"] .spinner'));

    restartResult.resolve({ ...session(restarted[0]!), status: "starting" });
    await flushAsyncWork();
    assert.ok(fixture.container.querySelector('button[aria-label="Send"]'),
      "the restart response immediately restores the ordinary Send action");
    assertNoDomNode(fixture.container.querySelector('button[aria-label="Restart Session"]'));
  } finally {
    await unmountFixture(fixture);
  }
});

test("a stopped Session shows the composer's Restart disabled with the reason to a person the server would refuse (#1843)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const restarted: string[] = [];
  const reason = "Your Viewer role is read-only.";
  const fixture = await mountFixture(draft, {
    sessionPatch: {
      status: "stopped",
      commandPermissions: {
        stop: { allowed: false, reason },
        restart: { allowed: false, reason },
        stopBackgroundJob: { allowed: false, reason },
      },
    },
    client: {
      restart: async (sessionId) => {
        restarted.push(sessionId);
        return session(sessionId);
      },
    },
  });
  try {
    await resolveDraft(draft, "");
    const restart = fixture.container.querySelector(
      'button[aria-label="Restart Session"]',
    ) as HTMLButtonElement | null;
    assert.ok(restart, "the action stays in place so the person can see why it is unavailable");
    assert.equal(restart.disabled, true);
    assert.equal(restart.title, reason);
    await act(async () => { restart.click(); });
    await flushAsyncWork();
    assert.deepEqual(restarted, [], "no request is sent");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a person the server refuses a prompt gets a read-only composer that says why, and nothing is sent", async () => {
  const reason = "Your Viewer role is read-only.";
  const refused = { allowed: false as const, reason };
  for (const commandPermissions of [
    { stop: refused, restart: refused, stopBackgroundJob: refused, archive: refused, unarchive: refused, prompt: refused, delete: refused },
    undefined,
  ]) {
    const draft = deferred<ComposerDraft | null>();
    const prompted: string[] = [];
    const fixture = await mountFixture(draft, {
      sessionPatch: commandPermissions ? { commandPermissions } : {},
      client: {
        prompt: async (_sessionId, text) => {
          prompted.push(text);
          return undefined as never;
        },
      },
    });
    try {
      await resolveDraft(draft, "Hello");
      if (!commandPermissions) {
        assert.equal(fixture.composer.disabled, false, "a control plane without permissions keeps the composer as before");
        assert.notEqual(fixture.composer.placeholder, reason);
        continue;
      }
      assert.equal(fixture.composer.disabled, true);
      assert.equal(fixture.composer.placeholder, reason, "the composer states why it is read-only");
      assert.equal(sendButton(fixture).disabled, true);
      await act(async () => {
        fireDomEvent.keyDown(fixture.composer, { key: "Enter" });
        sendButton(fixture).click();
      });
      await flushAsyncWork();
      assert.deepEqual(prompted, [], "no prompt is sent");
    } finally {
      await unmountFixture(fixture);
    }
  }
});

test("a Viewer's Stop Turn, queued-message actions and Plan control are disabled with the reason and send nothing (#1857)", async () => {
  const reason = "Your Viewer role is read-only.";
  const refused = { allowed: false as const, reason };
  const allowed = { allowed: true as const };
  const everything = (permission: typeof refused | typeof allowed) => ({
    stop: permission, restart: permission, stopBackgroundJob: permission, archive: permission,
    unarchive: permission, prompt: permission, delete: permission, cancelTurn: permission,
    manageQueue: permission, rename: permission, configure: permission, respond: permission,
  });
  for (const commandPermissions of [everything(refused), everything(allowed), undefined]) {
    const draft = deferred<ComposerDraft | null>();
    const calls: string[] = [];
    const fixture = await mountFixture(draft, {
      runnerProtocolVersion: 99,
      sessionPatch: {
        status: "running",
        activeTurnId: "turn-1",
        permissionMode: "plan",
        queued: [{ id: "queue-1", text: "Queued message", liveQueueObserved: true, editable: true, editRevision: "qer_1" }],
        ...(commandPermissions ? { commandPermissions } : {}),
      },
      client: {
        cancelTurn: async (sessionId) => { calls.push("cancelTurn"); return session(sessionId); },
        steer: async () => { calls.push("steer"); return new Promise<never>(() => {}); },
        cancelQueuedPrompt: async () => { calls.push("cancelQueuedPrompt"); },
        readQueuedPrompt: async () => { calls.push("readQueuedPrompt"); return new Promise<never>(() => {}); },
        setConfig: async (sessionId) => { calls.push("setConfig"); return session(sessionId); },
      },
    });
    const label = commandPermissions === undefined ? "without permissions" : commandPermissions.cancelTurn === refused ? "refused" : "allowed";
    try {
      await resolveComposerDraft(draft, { text: "", images: [], updatedAt: 1 });
      const stopTurn = fixture.container.querySelector(".stop-turn-btn") as HTMLButtonElement;
      // Steer shows only where steering works for the row (#2178); this agent has not said it steers.
      assertNoDomNode(fixture.container.querySelector('button[aria-label="Steer Queued Message"]'));
      const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
      const cancel = fixture.container.querySelector('button[aria-label="Cancel Queued Message"]') as HTMLButtonElement;
      const plan = fixture.container.querySelector(".plan-toggle") as HTMLButtonElement;
      for (const [name, control] of Object.entries({ stopTurn, edit, cancel, plan })) {
        assert.ok(control, `${label}: ${name} stays in place`);
      }
      if (commandPermissions?.cancelTurn !== refused) {
        assert.equal(stopTurn.disabled, false, `${label}: Stop Turn is offered as before`);
        assert.equal(edit.disabled, false, `${label}: Edit is offered as before`);
        assert.equal(cancel.disabled, false, `${label}: Cancel is offered as before`);
        assert.equal(plan.disabled, false, `${label}: Plan is offered as before`);
        assert.notEqual(stopTurn.title, reason);
        continue;
      }
      // The refusal is said once, above the queue tray's rows, and every queue action references it.
      const notes = fixture.container.querySelector(".queue-notes");
      assert.ok([...notes!.querySelectorAll(".queue-note")].some((note) => note.textContent === reason));
      for (const [name, control] of Object.entries({ stopTurn, edit, cancel, plan })) {
        assert.equal(control.disabled, true, `${name} is disabled for a Viewer`);
        const described = control.getAttribute("aria-describedby");
        assert.ok(described, `${name} carries its reason as a description`);
        assert.equal(fixture.container.ownerDocument.getElementById(described!)?.textContent, reason,
          `${name}'s description is the refusal`);
      }
      assert.equal(stopTurn.title, reason, "Stop Turn says why");
      assert.equal(cancel.title, reason);
      await act(async () => {
        for (const control of [stopTurn, edit, cancel, plan]) control.click();
        domWindow.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Escape", shiftKey: true, bubbles: true }) as never);
        fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Escape", shiftKey: true, bubbles: true }) as never);
      });
      await flushAsyncWork();
      assert.deepEqual(calls, [], "neither the controls nor the Stop Turn shortcut send anything");
    } finally {
      await unmountFixture(fixture);
    }
  }
});

test("a stopped Session with a failed Stop does not offer Restart in the composer", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    sessionPatch: {
      status: "stopped",
      stopOperation: {
        operationId: "stop-operation-composer",
        status: "stop_failed",
        requestedAt: 1,
        lastAttemptAt: 2,
        attemptCount: 1,
        capacityReleased: false,
        failure: { code: "runner_rejected", message: "Stop failed.", failedAt: 3 },
      },
    },
  });
  try {
    await resolveDraft(draft, "");
    assertNoDomNode(fixture.container.querySelector('button[aria-label="Restart Session"]'),
      "the composer mirrors the Runtime menu's failed-Stop restart fence");
  } finally {
    await unmountFixture(fixture);
  }
});

// #2301: the control plane refuses to restart an archived session, so the composer offers none.
test("an archived stopped Session offers no composer Restart, and unarchiving brings a working one back", async () => {
  const draft = deferred<ComposerDraft | null>();
  const restarted: string[] = [];
  const prompted: string[] = [];
  const fixture = await mountFixture(draft, {
    sessionPatch: { status: "stopped", archived: true },
    client: {
      restart: async (sessionId) => {
        restarted.push(sessionId);
        return { ...session(sessionId), status: "starting" };
      },
      prompt: async (sessionId) => {
        prompted.push(sessionId);
        throw new Error("an archived session takes no prompt");
      },
    },
  });
  try {
    await resolveDraft(draft, "");
    assertNoDomNode(fixture.container.querySelector('button[aria-label="Restart Session"]'),
      "an archived session's composer offers no Restart the control plane would refuse");
    const send = fixture.container.querySelector('button[aria-label="Send"]') as HTMLButtonElement | null;
    assert.ok(send, "the action slot keeps the ordinary Send action");
    assert.equal(send.disabled, true);
    assert.equal(fixture.composer.placeholder, "Unarchive the session to send a message.");
    await act(async () => {
      send.click();
      fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", {
        key: "Enter", bubbles: true, cancelable: true,
      }) as never);
    });
    await flushAsyncWork();
    assert.deepEqual(restarted, [], "no restart request is sent");
    assert.deepEqual(prompted, [], "no prompt is sent");

    await fixture.pushSession({ archived: false, updatedAt: 2 });
    const restart = fixture.container.querySelector(
      'button[aria-label="Restart Session"]',
    ) as HTMLButtonElement | null;
    assert.ok(restart, "a stopped session that is not archived keeps Restart Session");
    assert.equal(restart.disabled, false);
    await act(async () => { restart.click(); });
    await flushAsyncWork();
    assert.deepEqual(restarted, [fixture.sessionId], "the unarchived session restarts");
  } finally {
    await unmountFixture(fixture);
  }
});

test("the stop-turn button's press keeps focus in the composer", async () => {
  const draft = deferred<ComposerDraft | null>();
  // An active turn with an EMPTY composer is what renders Stop Turn in the send slot — the state
  // the send-button case never reaches, so reverting only this branch's cancellation left every
  // other test green.
  const fixture = await mountFixture(draft, {
    // turnInterruptionAck arrived at protocol 72; the fixture's default runner predates it.
    runnerProtocolVersion: 73,
    sessionPatch: { status: "running", activeTurnId: "turn-1" },
  });
  try {
    await resolveComposerDraft(draft, { text: "", images: [], updatedAt: 1 });
    await focusRequestedComposer(fixture);
    const stopButton = fixture.container.querySelector(".stop-turn-btn") as HTMLElement;
    assert.ok(stopButton, "an active turn with an empty composer must render Stop Turn");
    const uncanceled = stopButton.dispatchEvent(new domWindow.PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
    }) as never);
    assert.equal(uncanceled, false, "the stop-turn press must cancel the focus-stealing default");
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer,
      "the composer keeps focus through the press");
  } finally {
    await unmountFixture(fixture);
  }
});

test("Enter falls through to a newline on the touch-phone layout and still sends elsewhere", async () => {
  const draft = deferred<ComposerDraft | null>();
  const calls: string[] = [];
  const fixture = await mountFixture(draft, {
    client: {
      prompt: async (_sessionId, text) => {
        calls.push(text);
        return undefined as never;
      },
    },
  });
  try {
    await resolveComposerDraft(draft, { text: "line one", images: [], updatedAt: 1 });
    await focusRequestedComposer(fixture);

    // The touch-phone layout, by the same shared media string the rail hiding and the dismissal
    // blur are gated on. A software keyboard offers no held Shift, so send-on-Enter made a
    // multi-line draft unwritable on a phone; Enter must reach the textarea's native newline.
    const priorMatchMedia = domWindow.matchMedia;
    domWindow.matchMedia = ((query: string) => ({
      matches: query === TOUCH_PHONE_MEDIA,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    })) as never;
    let uncanceled = false;
    try {
      await act(async () => {
        uncanceled = fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }) as never);
      });
    } finally {
      domWindow.matchMedia = priorMatchMedia;
    }
    await flushAsyncWork();
    assert.equal(uncanceled, true, "Enter must fall through to the textarea's native newline");
    assert.deepEqual(calls, [], "Enter must not send on the touch-phone layout");

    // Elsewhere the contract is unchanged: plain Enter is claimed and sends.
    let canceled = false;
    await act(async () => {
      canceled = !fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }) as never);
    });
    await flushAsyncWork();
    assert.equal(canceled, true, "Enter must still be claimed for send off the phone layout");
    assert.deepEqual(calls, ["line one"], "Enter must still send off the phone layout");
  } finally {
    await unmountFixture(fixture);
  }
});

test("the Enter pair swaps as a unit and a stored choice beats the device class", async () => {
  const draft = deferred<ComposerDraft | null>();
  const calls: string[] = [];
  const fixture = await mountFixture(draft, {
    client: {
      prompt: async (_sessionId, text) => {
        calls.push(text);
        return undefined as never;
      },
    },
  });
  const phoneMatchMedia = ((query: string) => ({
    matches: query === TOUCH_PHONE_MEDIA,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const pressEnter = async (shiftKey: boolean) => {
    let uncanceled = true;
    await act(async () => {
      uncanceled = fixture.composer.dispatchEvent(new domWindow.KeyboardEvent("keydown", {
        key: "Enter",
        shiftKey,
        bubbles: true,
        cancelable: true,
      }) as never);
    });
    await waitForComposerSendToSettle(fixture);
    return !uncanceled;
  };
  const seed = async (text: string) => {
    await act(async () => {
      fixture.composer.value = text;
      fireDomEvent.change(fixture.composer);
    });
  };
  const priorMatchMedia = domWindow.matchMedia;
  try {
    await resolveComposerDraft(draft, { text: "swap draft", images: [], updatedAt: 1 });
    await focusRequestedComposer(fixture);
    domWindow.matchMedia = phoneMatchMedia;

    // Newline mode (the phone default): Shift+Enter is the SEND half of the swapped pair. This is
    // also what a hardware keyboard on a phone uses, which no detection could rescue.
    assert.equal(await pressEnter(true), true, "newline mode: Shift+Enter must be claimed for send");
    assert.deepEqual(calls, ["swap draft"], "newline mode: Shift+Enter must send");

    // A stored "send" beats the phone's derived default — the setting is the escape hatch.
    domWindow.localStorage.setItem(ENTER_KEY_STORAGE_KEY, "send");
    await seed("stored send on a phone");
    assert.equal(await pressEnter(false), true, "a stored send must reclaim plain Enter on a phone");
    assert.deepEqual(calls.at(-1), "stored send on a phone");
    assert.equal(await pressEnter(true), false, "and Shift+Enter goes back to being the newline");

    // A stored "newline" beats the desktop's derived default, and the swap holds there too.
    domWindow.matchMedia = priorMatchMedia;
    domWindow.localStorage.setItem(ENTER_KEY_STORAGE_KEY, "newline");
    await seed("stored newline on a desktop");
    assert.equal(await pressEnter(false), false, "a stored newline must release plain Enter off the phone");
    assert.equal(calls.length, 2, "plain Enter must not send in stored newline mode");
    assert.equal(await pressEnter(true), true, "Shift+Enter must send in stored newline mode");
    assert.deepEqual(calls.at(-1), "stored newline on a desktop");
  } finally {
    domWindow.matchMedia = priorMatchMedia;
    domWindow.localStorage.removeItem(ENTER_KEY_STORAGE_KEY);
    await unmountFixture(fixture);
  }
});

test("the send tooltip stops advertising Enter on the touch-phone layout", async () => {
  // Stubbed BEFORE mount: the tooltip is render-time copy, not a keydown-time read.
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query === TOUCH_PHONE_MEDIA,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  try {
    const draft = deferred<ComposerDraft | null>();
    const fixture = await mountFixture(draft);
    try {
      await resolveComposerDraft(draft, { text: "draft", images: [], updatedAt: 1 });
      assert.equal(fixture.container.querySelector(".composer-btn.primary")?.getAttribute("title"), "Send",
        "the tooltip must not advertise an Enter that inserts a newline here");
    } finally {
      await unmountFixture(fixture);
    }
  } finally {
    domWindow.matchMedia = priorMatchMedia;
  }

  // And elsewhere the shortcut is real, so it stays advertised.
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveComposerDraft(draft, { text: "draft", images: [], updatedAt: 1 });
    assert.equal(fixture.container.querySelector(".composer-btn.primary")?.getAttribute("title"), "Send (Enter)",
      "off the phone layout the Enter shortcut exists and stays advertised");
  } finally {
    await unmountFixture(fixture);
  }

  // Stored newline off the phone: Shift+Enter is the live send binding, and a hover surface
  // exists there, so it is advertised rather than suppressed.
  domWindow.localStorage.setItem(ENTER_KEY_STORAGE_KEY, "newline");
  try {
    const storedDraft = deferred<ComposerDraft | null>();
    const storedFixture = await mountFixture(storedDraft);
    try {
      await resolveComposerDraft(storedDraft, { text: "draft", images: [], updatedAt: 1 });
      assert.equal(storedFixture.container.querySelector(".composer-btn.primary")?.getAttribute("title"), "Send (Shift+Enter)",
        "the tooltip must advertise the binding that actually sends");
    } finally {
      await unmountFixture(storedFixture);
    }
  } finally {
    domWindow.localStorage.removeItem(ENTER_KEY_STORAGE_KEY);
  }
});

test("an immediate same-session remount restores exact selection direction and textarea scroll after hydration", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await act(async () => {
      draft.resolve(null);
      await draft.promise;
      fixture.composer.value = "multiline remount draft";
      fireDomEvent.change(fixture.composer);
    });
    await act(async () => {
      fixture.composer.focus();
      fixture.composer.setSelectionRange(3, 16, "backward");
      fixture.composer.scrollTop = 61;
      fireDomEvent.select(fixture.composer);
    });

    const persisted = deferred<ComposerDraft | null>();
    const remounted = await fixture.remountWithDraftLoader(() => persisted.promise);
    assert.equal(remounted.ownerDocument.activeElement, remounted,
      "the replacement textarea must own focus while its persisted draft is still loading");
    await resolveComposerDraft(persisted, {
      text: "multiline remount draft",
      images: [],
      updatedAt: 2,
    });
    await flushAsyncWork();
    await act(async () => { flushFrames(); });

    assert.equal(remounted.ownerDocument.activeElement, remounted);
    assert.deepEqual(
      [remounted.selectionStart, remounted.selectionEnd, remounted.selectionDirection],
      [3, 16, "backward"],
    );
    assert.equal(remounted.scrollTop, 61);
  } finally {
    await unmountFixture(fixture);
  }
});

test("an immediate phone remount reveals the idle textarea before restoring its focus", async () => {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px"),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const textareaPrototype = domWindow.HTMLTextAreaElement.prototype;
  const originalFocus = textareaPrototype.focus;
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveComposerDraft(draft, { text: "phone remount draft", images: [], updatedAt: 1 });
    await act(async () => {
      fixture.composer.focus();
      fixture.composer.setSelectionRange(2, 8, "backward");
      fireDomEvent.select(fixture.composer);
    });
    textareaPrototype.focus = function() {
      if (this.closest(".composer-box.idle-collapsed")) return;
      originalFocus.call(this);
    };

    const persisted = deferred<ComposerDraft | null>();
    const remounted = await fixture.remountWithDraftLoader(() => persisted.promise);
    assert.equal(fixture.container.querySelector(".composer-box")?.classList.contains("idle-collapsed"), false,
      "the remount must commit its expanded state before attempting to restore the hidden textarea");
    assert.equal(remounted.ownerDocument.activeElement, remounted,
      "the revealed phone textarea must own focus while its persisted draft is still loading");
    await resolveComposerDraft(persisted, { text: "phone remount draft", images: [], updatedAt: 2 });
    await flushAsyncWork();

    assert.equal(remounted.ownerDocument.activeElement, remounted);
    assert.deepEqual(
      [remounted.selectionStart, remounted.selectionEnd, remounted.selectionDirection],
      [2, 8, "backward"],
    );
  } finally {
    textareaPrototype.focus = originalFocus;
    domWindow.matchMedia = priorMatchMedia;
    await unmountFixture(fixture);
  }
});

test("a mismatched hydration expires the remount lease before programmatic history recall", async () => {
  const draft = deferred<ComposerDraft | null>();
  const rememberedText = "history prompt";
  const fixture = await mountFixture(draft, {
    mainEventPayloads: [{ kind: "user_message", text: rememberedText, images: [] }],
  });
  try {
    await act(async () => {
      draft.resolve(null);
      await draft.promise;
      fixture.composer.value = rememberedText;
      fireDomEvent.change(fixture.composer);
      fixture.composer.focus();
      fixture.composer.setSelectionRange(2, 5, "backward");
      fixture.composer.scrollTop = 37;
      fireDomEvent.select(fixture.composer);
    });

    const persisted = deferred<ComposerDraft | null>();
    const remounted = await fixture.remountWithDraftLoader(() => persisted.promise);
    await resolveComposerDraft(persisted, { text: "", images: [], updatedAt: 2 });
    await flushAsyncWork();
    await act(async () => {
      remounted.dispatchEvent(new domWindow.KeyboardEvent("keydown", {
        key: "ArrowUp",
        bubbles: true,
        cancelable: true,
      }) as never);
      await Promise.resolve();
    });

    assert.equal(remounted.value, rememberedText);
    assert.deepEqual(
      [remounted.selectionStart, remounted.selectionEnd],
      [rememberedText.length, rememberedText.length],
      "history recall must keep its end caret instead of reviving stale remount geometry",
    );
    assert.notEqual(remounted.scrollTop, 37);
  } finally {
    await unmountFixture(fixture);
  }
});

test("SessionDetail inserts a side-chat response with the shared end-safe focus path", async () => {
  const draft = deferred<ComposerDraft | null>();
  const child = session("side-chat-child");
  const relation: SideChatView = {
    parentSessionId: "unused-by-panel",
    session: child,
    createdAt: 1,
  };
  const response: SessionEvent = {
    id: 1,
    sessionId: child.id,
    seq: 1,
    ts: 2,
    payload: { kind: "agent_message", text: "side-chat answer", final: true },
  };
  const fixture = await mountFixture(draft, {
    rightPanelMode: "sidechat",
    client: {
      sideChat: async () => ({ sideChat: relation }),
      session: async (id: string) => ({ session: id === child.id ? child : session(id) }),
      getSessionEventPage: async () => ({ events: [response], eventEpoch: 0, nextAfter: 1, cacheComplete: true }),
    },
  });
  try {
    const selections = recordSelections(fixture.composer);
    await focusRequestedComposer(fixture);
    await resolveDraft(draft, "existing draft");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const insert = fixture.container.querySelector('button[aria-label="Insert into Draft"]') as HTMLButtonElement;
    assert.ok(insert, "the real Side Chat panel exposes its explicit draft insertion action");
    await act(async () => {
      insert.focus();
      insert.click();
    });
    assert.equal(fixture.composer.ownerDocument.activeElement, insert);

    await act(async () => { flushFrames(); });

    assert.equal(fixture.composer.value, "existing draft side-chat answer");
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
    assert.deepEqual(selections.at(-1), {
      value: "existing draft side-chat answer",
      start: fixture.composer.value.length,
      end: fixture.composer.value.length,
    });
  } finally {
    await unmountFixture(fixture);
  }
});

test("Insert into Draft on an earlier side-chat reply inserts that reply, and Undo restores the draft exactly (#2862)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const child = session("side-chat-undo-child");
  const relation: SideChatView = { parentSessionId: "unused-by-panel", session: child, createdAt: 1 };
  const event = (seq: number, payload: SessionEvent["payload"]): SessionEvent => ({ id: seq, sessionId: child.id, seq, ts: seq, payload });
  const fixture = await mountFixture(draft, {
    rightPanelMode: "sidechat",
    client: {
      sideChat: async () => ({ sideChat: relation }),
      session: async (id: string) => ({ session: id === child.id ? child : session(id) }),
      getSessionEventPage: async () => ({
        events: [
          event(1, { kind: "user_message", text: "first", images: [] }),
          event(2, { kind: "agent_message", text: "earlier answer", final: true }),
          event(3, { kind: "user_message", text: "second", images: [] }),
          event(4, { kind: "agent_message", text: "latest answer", final: true }),
        ],
        eventEpoch: 0,
        nextAfter: 4,
        cacheComplete: true,
      }),
    },
  });
  try {
    // Trailing spaces and a second line: Undo must give back these exact characters.
    const previous = "my draft\nsecond line  ";
    await resolveDraft(draft, previous);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const inserts = [...fixture.container.querySelectorAll<HTMLButtonElement>('button[aria-label="Insert into Draft"]')];
    assert.equal(inserts.length, 2);
    const mainTranscript = fixture.container.querySelector(".detail-scroll");
    assert.ok(mainTranscript);
    assertNoDomNode(mainTranscript.querySelector('button[aria-label="Insert into Draft"]'),
      "the main session's transcript never offers the action");

    await act(async () => { inserts[0]!.click(); });
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "my draft\nsecond line earlier answer", "the earlier reply, not the latest");

    const toast = [...domWindow.document.querySelectorAll(".toast")]
      .find((candidate) => candidate.textContent?.includes("Inserted into your session draft.")) as unknown as HTMLElement | undefined;
    assert.ok(toast, "a toast says where the text went");
    const undo = [...toast.querySelectorAll("button")].find((button) => button.textContent === "Undo")!;
    await act(async () => {
      undo.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, previous, "Undo restores the previous draft exactly");
  } finally {
    await unmountFixture(fixture);
  }
});

test("Undo after Insert into Draft gives back the draft's attachments too (#2862)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const child = session("side-chat-undo-attachment-child");
  const relation: SideChatView = { parentSessionId: "unused-by-panel", session: child, createdAt: 1 };
  const response: SessionEvent = {
    id: 1, sessionId: child.id, seq: 1, ts: 2, payload: { kind: "agent_message", text: "side-chat answer", final: true },
  };
  const fixture = await mountFixture(draft, {
    rightPanelMode: "sidechat",
    client: {
      sideChat: async () => ({ sideChat: relation }),
      session: async (id: string) => ({ session: id === child.id ? child : session(id) }),
      getSessionEventPage: async () => ({ events: [response], eventEpoch: 0, nextAfter: 1, cacheComplete: true }),
    },
  });
  try {
    await resolveComposerDraft(draft, { text: "with a picture", images: [{ mimeType: "image/png", data: "bWluZQ==" }], updatedAt: 1 });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const thumbs = () => [...fixture.container.querySelectorAll(".composer .attach-thumb")].length;
    assert.equal(thumbs(), 1);

    await act(async () => { fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Insert into Draft"]')!.click(); });
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "with a picture side-chat answer");
    // The person then removes the attachment before thinking better of the insert.
    await act(async () => { fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Remove Attached Image 1"]')!.click(); });
    assert.equal(thumbs(), 0);

    const toast = [...domWindow.document.querySelectorAll(".toast")]
      .find((candidate) => candidate.textContent?.includes("Inserted into your session draft.")) as unknown as HTMLElement;
    await act(async () => {
      [...toast.querySelectorAll("button")].find((button) => button.textContent === "Undo")!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "with a picture");
    assert.equal(thumbs(), 1, "the draft as it was includes its attachment");
  } finally {
    await unmountFixture(fixture);
  }
});

test("inserting a side-chat response exits Answer Mode and reveals the ordinary draft", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const child = session("side-chat-answer-mode-child");
  const relation: SideChatView = {
    parentSessionId: "unused-by-panel",
    session: child,
    createdAt: 1,
  };
  const response: SessionEvent = {
    id: 1,
    sessionId: child.id,
    seq: 1,
    ts: 2,
    payload: { kind: "agent_message", text: "side-chat answer", final: true },
  };
  const fixture = await mountFixture(draft, {
    rightPanelMode: "sidechat",
    client: {
      sideChat: async () => ({ sideChat: relation }),
      session: async (id: string) => ({ session: id === child.id ? child : session(id) }),
      getSessionEventPage: async () => ({ events: [response], eventEpoch: 0, nextAfter: 1, cacheComplete: true }),
    },
  });
  try {
    await resolveDraft(draft, "");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-side-chat-insert",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    await act(async () => { flushFrames(); });
    assert.ok(fixture.container.querySelector(".composer-answer-input"));

    const insert = fixture.container.querySelector('button[aria-label="Insert into Draft"]') as HTMLButtonElement;
    assert.ok(insert);
    await act(async () => {
      insert.focus();
      insert.click();
    });
    await act(async () => { flushFrames(); });

    assertNoDomNode(fixture.container.querySelector(".composer-answer-input"));
    const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.equal(ordinary?.value, "side-chat answer");
    assert.equal(ordinary?.ownerDocument.activeElement, ordinary);
    // The question waits on the dock again, as its compact card (#2212).
    assert.ok(fixture.container.querySelector('.request-dock .question-style-composer [data-session-request-control="answer"]'));
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("an ordinary-composer handoff does not arm focus theft for a later question", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    mainEventPayloads: [{ kind: "user_message", text: "original prompt", images: [] }],
  });
  try {
    await resolveDraft(draft, "existing draft");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const edit = fixture.container.querySelector(
      'button[aria-label="Edit as a New Turn"]',
    ) as HTMLButtonElement | null;
    assert.ok(edit);
    await act(async () => { edit.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const replaceDraft = dialogButton("Replace Draft", "Replace Draft");
    assert.ok(replaceDraft);
    await act(async () => {
      replaceDraft.focus();
      replaceDraft.click();
    });
    await act(async () => {
      flushFrames();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });
    const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll");
    assert.ok(reader);
    await act(async () => {
      reader.dispatchEvent(new domWindow.PointerEvent("pointerdown", { bubbles: true }) as never);
      reader.focus();
    });

    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-after-side-chat-insert",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    await act(async () => { flushFrames(); });

    assert.ok(reader.ownerDocument.activeElement === reader,
      "a completed ordinary handoff must not remain armed and steal deliberately transferred reader focus");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

/** The footer button labelled `label` in the open dialog titled `title`. */
function dialogButton(title: string, label: string): HTMLButtonElement | undefined {
  const dialog = [...domWindow.document.querySelectorAll('[role="dialog"]')]
    .find((candidate) => candidate.querySelector(".modal-title")?.textContent === title);
  return [...dialog?.querySelectorAll(".modal-foot button") ?? []]
    .find((button) => button.textContent === label) as HTMLButtonElement | undefined;
}

function editingCopyNotice(fixture: Fixture): Element | null {
  return fixture.container.querySelector('.session-notice-slot[data-notice-key="editing-copy"] .notice');
}

const EDITABLE_TURN: SessionEvent["payload"][] = [
  { kind: "user_message", text: "original prompt", images: [submittedImage] },
  { kind: "agent_message", text: "done", final: true },
  { kind: "conversation_checkpoint", turn: 3 },
];

test("Edit as a New Turn loads an empty composer without a dialog, names the turn, and sending the copy ends the edit (#2185)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const prompts: Array<{ text: string; images: unknown[] }> = [];
  const fixture = await mountFixture(draft, {
    mainEventPayloads: EDITABLE_TURN,
    client: {
      prompt: async (_sessionId, text, images) => {
        prompts.push({ text, images: images ?? [] });
        return undefined as never;
      },
    },
  });
  try {
    await resolveDraft(draft, "");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const edit = fixture.container.querySelector('button[aria-label="Edit as a New Turn"]') as HTMLButtonElement | null;
    assert.ok(edit);
    await act(async () => {
      edit.focus();
      edit.click();
    });
    await act(async () => {
      flushFrames();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });

    assertNoDomNode(domWindow.document.querySelector('[role="dialog"]'), "an empty composer needs no confirmation");
    assert.equal(fixture.composer.value, "original prompt");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1, "the message's attachments come with it");
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer, "the composer has focus");
    assert.deepEqual(
      [fixture.composer.selectionStart, fixture.composer.selectionEnd],
      [fixture.composer.value.length, fixture.composer.value.length],
    );
    const notice = editingCopyNotice(fixture);
    assert.ok(notice, "the notice slot says a copy is being edited");
    assert.ok(notice.classList.contains("compact") && notice.classList.contains("t-info"));
    assert.equal(notice.querySelector(".notice-body")?.textContent,
      "Editing a copy of your Turn 3 message. Earlier turns stay as they are.");
    assert.ok([...notice.querySelectorAll("button")].some((button) => button.textContent === "Discard Edit"));

    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();
    assert.deepEqual(prompts, [{ text: "original prompt", images: [submittedImage] }]);
    await waitForSettled(() => !editingCopyNotice(fixture), "sending the copy did not remove the notice");
    assertNoDomNode(editingCopyNotice(fixture), "sending the copy removes the notice");
  } finally {
    await unmountFixture(fixture);
  }
});

test("Edit as a New Turn over a draft asks Replace Draft first, and Discard Edit restores the draft exactly (#2185)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, { mainEventPayloads: EDITABLE_TURN });
  try {
    await resolveComposerDraft(draft, { text: "my own draft\nwith two lines", images: [{ mimeType: "image/png", data: "bWluZQ==" }], updatedAt: 1 });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const thumbs = () => [...fixture.container.querySelectorAll(".attach-thumb")].map((thumb) => thumb.outerHTML);
    const draftThumbs = thumbs();
    assert.equal(draftThumbs.length, 1);

    const edit = fixture.container.querySelector('button[aria-label="Edit as a New Turn"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const dialog = domWindow.document.querySelector('[role="dialog"]');
    assert.equal(dialog?.querySelector(".modal-title")?.textContent, "Replace Draft");
    assert.equal(dialog?.querySelector(".confirmation-message")?.textContent,
      "Your current draft is replaced by this message. You can restore it with Discard Edit.");
    assert.equal(fixture.composer.value, "my own draft\nwith two lines", "nothing changes before confirming");

    const cancel = dialogButton("Replace Draft", "Cancel");
    assert.ok(cancel);
    await act(async () => { cancel.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(fixture.composer.value, "my own draft\nwith two lines", "Cancel keeps the draft");
    assertNoDomNode(editingCopyNotice(fixture));

    await act(async () => { edit.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { dialogButton("Replace Draft", "Replace Draft")?.click(); });
    await act(async () => {
      flushFrames();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });
    assert.equal(fixture.composer.value, "original prompt");
    assert.notDeepEqual(thumbs(), draftThumbs, "the copy's attachment replaces the draft's");
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);

    // Editing the copy, then a second Edit, still leaves the person's own draft to come back to.
    await act(async () => {
      fixture.composer.value = "original prompt, revised";
      fireDomEvent.change(fixture.composer);
    });
    await act(async () => { edit.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { dialogButton("Replace Draft", "Replace Draft")?.click(); });
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "original prompt");

    const discard = [...editingCopyNotice(fixture)?.querySelectorAll("button") ?? []]
      .find((button) => button.textContent === "Discard Edit") as HTMLButtonElement | undefined;
    assert.ok(discard);
    await act(async () => { discard.click(); });
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "my own draft\nwith two lines", "Discard Edit restores the draft's text");
    assert.deepEqual(thumbs(), draftThumbs, "and its attachments");
    assertNoDomNode(editingCopyNotice(fixture));
    assert.equal(fixture.composer.ownerDocument.activeElement, fixture.composer);
  } finally {
    await unmountFixture(fixture);
  }
});

test("Discard Edit over an empty composer clears it, and Send stays disabled without a validation message (#2185)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, { mainEventPayloads: EDITABLE_TURN });
  try {
    await resolveDraft(draft, "");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const edit = fixture.container.querySelector('button[aria-label="Edit as a New Turn"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "original prompt");
    const discard = [...editingCopyNotice(fixture)?.querySelectorAll("button") ?? []]
      .find((button) => button.textContent === "Discard Edit") as HTMLButtonElement | undefined;
    await act(async () => { discard?.click(); });
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 0);
    assert.equal(sendButton(fixture).disabled, true, "an empty composer cannot send");
    assertNoDomNode(fixture.container.querySelector('.session-notice-slot [role="alert"]'), "and says nothing more about it");
    assertNoDomNode(fixture.container.querySelector(".form-error"));
  } finally {
    await unmountFixture(fixture);
  }
});

async function clickEdit(fixture: Fixture) {
  const edit = fixture.container.querySelector('button[aria-label="Edit as a New Turn"]') as HTMLButtonElement | null;
  assert.ok(edit, "Edit as a New Turn is offered");
  await act(async () => { edit.click(); });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushFrames();
  });
}

async function replaceDraft() {
  const confirm = dialogButton("Replace Draft", "Replace Draft");
  assert.ok(confirm, "Replace Draft asks first");
  await act(async () => { confirm.click(); });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushFrames();
  });
}

function discardEditButton(fixture: Fixture): HTMLButtonElement | undefined {
  return [...editingCopyNotice(fixture)?.querySelectorAll("button") ?? []]
    .find((button) => button.textContent === "Discard Edit") as HTMLButtonElement | undefined;
}

test("a reload keeps Discard Edit and the draft it puts back (#2185)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const ownImage = { mimeType: "image/png", data: "bWluZQ==" } as const;
  const fixture = await mountFixture(draft, { mainEventPayloads: EDITABLE_TURN });
  try {
    await resolveComposerDraft(draft, { text: "my own draft", images: [ownImage], updatedAt: 1 });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    await clickEdit(fixture);
    await replaceDraft();
    assert.equal(fixture.composer.value, "original prompt");

    // The copy was saved as the draft; the page's memory goes, as on a reload.
    const reloaded = await fixture.fullReloadWithDraftLoader(async () => ({
      text: "original prompt", images: [submittedImage], updatedAt: 2,
    }));
    await flushAsyncWork();
    assert.equal(reloaded.value, "original prompt");
    assert.equal(editingCopyNotice(fixture)?.querySelector(".notice-body")?.textContent,
      "Editing a copy of your Turn 3 message. Earlier turns stay as they are.");
    const discard = discardEditButton(fixture);
    assert.ok(discard, "Discard Edit survives the reload");
    await act(async () => { discard.click(); });
    await act(async () => { flushFrames(); });
    const composer = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")!;
    assert.equal(composer.value, "my own draft");
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    assertNoDomNode(editingCopyNotice(fixture));
  } finally {
    await unmountFixture(fixture);
  }
});

test("while a queued message is edited, Discard Edit waits and cannot overwrite it (#2185)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    mainEventPayloads: EDITABLE_TURN,
    sessionPatch: {
      queued: [{ id: "queue-1", text: "queued projection", liveQueueObserved: true, editable: true, editRevision: "qer_1" }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: { promptId, text: "Queued exact content", images: [], editRevision: "qer_1" },
      }),
    },
  });
  try {
    await resolveDraft(draft, "");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    await clickEdit(fixture);
    assert.equal(fixture.composer.value, "original prompt");
    assert.ok(discardEditButton(fixture));

    const editQueued = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
    assert.ok(editQueued);
    await act(async () => { editQueued.click(); });
    await flushAsyncWork();
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "Queued exact content");
    assertNoDomNode(editingCopyNotice(fixture), "the queued edit owns the composer, so Discard Edit is not offered");

    const cancel = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Cancel Edit") as HTMLButtonElement | undefined;
    assert.ok(cancel);
    await act(async () => { cancel.click(); });
    await flushAsyncWork();
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "original prompt", "the copy comes back as the displaced draft");
    assert.ok(discardEditButton(fixture), "and so does its Discard Edit");
  } finally {
    await unmountFixture(fixture);
  }
});

test("a send still in flight does not end an edit made after it, and a failed send gives the edit back (#2185)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const sends: Array<Deferred<void>> = [];
  const fixture = await mountFixture(draft, {
    mainEventPayloads: EDITABLE_TURN,
    client: {
      prompt: async () => {
        const pending = deferred<void>();
        sends.push(pending);
        await pending.promise;
        return undefined as never;
      },
    },
  });
  try {
    await resolveDraft(draft, "");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    await clickEdit(fixture);
    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();
    assert.equal(sends.length, 1);
    assert.ok(discardEditButton(fixture), "the edit holds until the send is accepted");

    // The send fails: the copy is still in the composer, so its edit comes back.
    await act(async () => { sends[0]!.reject(new Error("transport rejected")); });
    await flushAsyncWork();
    assert.equal(fixture.composer.value, "original prompt");
    // The failure is the more severe notice; the edit waits behind it in "+1 More".
    const slot = fixture.container.querySelector(".session-notice-slot");
    assert.match(slot?.textContent ?? "", /Message Not Sent/);
    assert.ok([...slot?.querySelectorAll("button") ?? []].some((button) => button.textContent === "+1 More"));
    const dismiss = slot?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    assert.ok(dismiss);
    await act(async () => { dismiss.click(); });
    assert.ok(discardEditButton(fixture), "a send that did not land gives the edit back");

    // Sent again, and while it is in flight the person writes a new draft and edits over it.
    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();
    assert.equal(sends.length, 2);
    await act(async () => {
      fixture.composer.value = "a newer draft";
      fireDomEvent.change(fixture.composer);
    });
    await clickEdit(fixture);
    await replaceDraft();
    assert.equal(fixture.composer.value, "original prompt");
    assert.ok(discardEditButton(fixture));

    await act(async () => { sends[1]!.resolve(); });
    await flushAsyncWork();
    const discard = discardEditButton(fixture);
    assert.ok(discard, "the earlier send landing does not end the newer edit");
    await act(async () => { discard.click(); });
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "a newer draft", "Discard Edit puts back the draft written during the send");
  } finally {
    await unmountFixture(fixture);
  }
});

for (const outcome of ["fails", "lands"] as const) {
  test(`a send that ${outcome} after the view remounts settles the edit it sent (#2185)`, async () => {
    const draft = deferred<ComposerDraft | null>();
    const sends: Array<Deferred<void>> = [];
    const fixture = await mountFixture(draft, {
      mainEventPayloads: EDITABLE_TURN,
      client: {
        prompt: async () => {
          const pending = deferred<void>();
          sends.push(pending);
          await pending.promise;
          return undefined as never;
        },
      },
    });
    try {
      await resolveDraft(draft, "my own draft");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
      await clickEdit(fixture);
      await replaceDraft();
      await act(async () => { sendButton(fixture).click(); });
      await flushAsyncWork();
      assert.equal(sends.length, 1);

      await fixture.remountWithDraftLoader(async () => ({ text: "original prompt", images: [submittedImage], updatedAt: 2 }));
      await flushAsyncWork();
      if (outcome === "fails") {
        await act(async () => { sends[0]!.reject(new Error("transport rejected")); });
        await flushAsyncWork();
        await act(async () => { flushFrames(); });
        assert.ok(loadComposerEditCopy(fixture.sessionId, fixture.instanceScope), "the edit stays stored");
        const dismiss = fixture.container.querySelector<HTMLButtonElement>('.session-notice-slot button[aria-label="Dismiss"]');
        if (dismiss) await act(async () => { dismiss.click(); });
        const discard = discardEditButton(fixture);
        assert.ok(discard, "the remounted view still offers Discard Edit");
        await act(async () => { discard.click(); });
        await act(async () => { flushFrames(); });
        assert.equal(fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value, "my own draft");
      } else {
        await act(async () => { sends[0]!.resolve(); });
        await waitForSettled(
          () => loadComposerEditCopy(fixture.sessionId, fixture.instanceScope) === null && !editingCopyNotice(fixture),
          "the accepted send did not end the edit in the store and the remounted view",
        );
        assert.equal(loadComposerEditCopy(fixture.sessionId, fixture.instanceScope), null, "the accepted send ends the edit");
        assertNoDomNode(editingCopyNotice(fixture), "and the remounted view follows");
      }
    } finally {
      await unmountFixture(fixture);
    }
  });
}

test("an older send landing after a remount keeps a newer copy loaded in the new view (#2185)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const sends: Array<Deferred<void>> = [];
  const fixture = await mountFixture(draft, {
    mainEventPayloads: EDITABLE_TURN,
    client: {
      prompt: async () => {
        const pending = deferred<void>();
        sends.push(pending);
        await pending.promise;
        return undefined as never;
      },
    },
  });
  try {
    await resolveDraft(draft, "my own draft");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    await clickEdit(fixture);
    await replaceDraft();
    await act(async () => { sendButton(fixture).click(); });
    await flushAsyncWork();
    assert.equal(sends.length, 1);

    // The view remounts while the copy is in flight; there the person writes a new draft and edits
    // over it.
    const composer = await fixture.remountWithDraftLoader(async () => ({ text: "original prompt", images: [submittedImage], updatedAt: 2 }));
    await flushAsyncWork();
    await act(async () => {
      composer.value = "written in the new view";
      fireDomEvent.change(composer);
    });
    await clickEdit(fixture);
    await replaceDraft();
    const newer = loadComposerEditCopy(fixture.sessionId, fixture.instanceScope);
    assert.equal(newer?.previous?.text, "written in the new view");

    await act(async () => { sends[0]!.resolve(); });
    await flushAsyncWork();
    assert.deepEqual(loadComposerEditCopy(fixture.sessionId, fixture.instanceScope), newer,
      "the older send landing leaves the newer copy stored");
    const discard = discardEditButton(fixture);
    assert.ok(discard, "and its Discard Edit");
    await act(async () => { discard.click(); });
    await act(async () => { flushFrames(); });
    assert.equal(fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value, "written in the new view");
  } finally {
    await unmountFixture(fixture);
  }
});

test("Use as New Message for a recovered queued edit ends the copy it displaced (#2185)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 106,
    mainEventPayloads: EDITABLE_TURN,
    sessionPatch: {
      queued: [{ id: "queue-1", text: "Changed on another client", liveQueueObserved: true, editable: true, editRevision: "qer_newer" }],
    },
  });
  const recoveryScope = {
    instanceScope: fixture.instanceScope,
    accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
    sessionId: fixture.sessionId,
  };
  try {
    await resolveDraft(draft, "original prompt");
    // A loaded copy was the ordinary draft when a queued edit displaced it, and that edit failed.
    saveComposerEditCopy(fixture.sessionId, {
      id: "copy-1", turn: 3, previous: { text: "my own draft", images: [] },
    }, fixture.instanceScope);
    assert.equal(saveDurableQueuedEditRecovery(recoveryScope, {
      edit: {
        promptId: "queue-1",
        text: "Original queued content",
        images: [],
        editRevision: "qer_exact",
        displacedDraft: { text: "original prompt", images: [] },
      },
      draft: { text: "Recovered queued content", images: [] },
      error: "Queued message edit was not confirmed.",
    }), true);
    await fixture.fullReloadWithDraftLoader(loadComposerDraft);
    await flushAsyncWork();
    assertNoDomNode(editingCopyNotice(fixture), "the recovered queued edit owns the composer");

    const reuse = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Use as New Message") as HTMLButtonElement | undefined;
    assert.ok(reuse);
    await act(async () => { reuse.click(); });
    await flushAsyncWork(450);
    assertNoDomNode(fixture.container.querySelector(".composer-mode"));
    assert.equal(fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value, "Recovered queued content");
    assertNoDomNode(editingCopyNotice(fixture), "no Editing a Copy notice for a message that is not the copy");
    assert.equal(loadComposerEditCopy(fixture.sessionId, fixture.instanceScope), null);
  } finally {
    await unmountFixture(fixture);
  }
});

test("Edit as a New Turn exits Answer Mode and reveals the copied message", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    mainEventPayloads: [{ kind: "user_message", text: "original prompt", images: [] }],
  });
  try {
    await resolveDraft(draft, "");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-resend",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    await act(async () => { flushFrames(); });
    assert.ok(fixture.container.querySelector(".composer-answer-input"));

    const edit = fixture.container.querySelector(
      'button[aria-label="Edit as a New Turn"]',
    ) as HTMLButtonElement | null;
    assert.ok(edit);
    await act(async () => {
      edit.focus();
      edit.click();
    });
    await flushAsyncWork();
    await act(async () => { flushFrames(); });

    assertNoDomNode(fixture.container.querySelector(".composer-answer-input"));
    const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.equal(ordinary?.value, "original prompt");
    assert.equal(ordinary?.ownerDocument.activeElement, ordinary);
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("a phone's side panel sheet makes the session bar and the transcript column inert while it is open (#2888)", { timeout: 5_000 }, async () => {
  const priorMatchMedia = domWindow.matchMedia;
  let phone = true;
  domWindow.matchMedia = ((query: string) => ({
    get matches() { return phone && query.includes("max-width: 760px"); },
    media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, { rightPanelMode: "launcher" });
  const covered = () => ["header.session-bar", ".detail-body"].map((selector) =>
    fixture.container.querySelector(selector)?.hasAttribute("inert"));
  try {
    await resolveDraft(draft, "");
    assert.deepEqual(covered(), [true, true], "both are inert under the open sheet");

    await fixture.setRightPanelOpen(false);
    assert.deepEqual(covered(), [false, false], "closing the sheet restores them");

    // A desktop panel sits beside the session or overlays it under a visible scrim: nothing is inert.
    phone = false;
    await fixture.setRightPanelOpen(true);
    assert.deepEqual(covered(), [false, false]);
  } finally {
    await unmountFixture(fixture);
    domWindow.matchMedia = priorMatchMedia;
  }
});

test("a multiline message copied out of Answer Mode is grown to fit as its composer mounts (#2764)", { timeout: 5_000 }, async () => {
  // The textarea Answer Mode replaced mounts already holding the copied text. The draft is not the
  // session view's state, so nothing re-renders it for the change; the textarea's own commit has to
  // grow it, in browsers without `field-sizing: content`.
  const prototype = domWindow.HTMLTextAreaElement.prototype;
  const descriptors = ["clientWidth", "scrollHeight"].map((name) =>
    [name, Object.getOwnPropertyDescriptor(prototype, name)] as const);
  Object.defineProperty(prototype, "clientWidth", { configurable: true, get: () => 800 });
  Object.defineProperty(prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLTextAreaElement) { return this.value.split("\n").length * 40; },
  });
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    mainEventPayloads: [{ kind: "user_message", text: "line one\nline two\nline three\nline four", images: [] }],
  });
  try {
    await resolveDraft(draft, "");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-resend-multiline",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    await act(async () => { flushFrames(); });
    assert.ok(fixture.container.querySelector(".composer-answer-input"));

    const edit = fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Edit as a New Turn"]');
    assert.ok(edit);
    await act(async () => { edit.click(); });
    await flushAsyncWork();
    await act(async () => { flushFrames(); });

    const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.equal(ordinary?.value, "line one\nline two\nline three\nline four");
    assert.equal(ordinary?.style.height, "160px", "the copied message is shown at its full height");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(prototype, name, descriptor);
      else delete (prototype as unknown as Record<string, unknown>)[name];
    }
  }
});

test("a pending Composer Response preserves an ordinary draft and R enters and exits Answer Mode", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "ordinary message draft");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-r",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{
          id: "target",
          question: "Choose a target",
          options: [{ label: "Staging" }, { label: "Production" }],
        }],
      },
    });
    await act(async () => { flushFrames(); });

    const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.ok(ordinary);
    assert.equal(ordinary.value, "ordinary message draft");
    // The question waits once, as the dock's compact card; the composer has no strip of its own (#2212).
    const card = fixture.container.querySelector<HTMLElement>(".request-dock .question-style-composer");
    assert.ok(card);
    assert.match(card.textContent ?? "", /Your message draft is kept while you answer\./);
    assertNoDomNode(fixture.container.querySelector(".composer-question-waiting"));
    assertNoDomNode(fixture.container.querySelector(".composer-answer-input"));

    const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll");
    assert.ok(reader);
    reader.focus();
    await act(async () => {
      reader.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "r", bubbles: true }) as never);
      flushFrames();
    });
    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(answer);
    assert.equal(answer.ownerDocument.activeElement, answer);
    assert.equal(fixture.container.querySelector(".composer-answer .answer-kind")?.textContent, "Question");
    assertNoDomNode(fixture.container.querySelector(".composer-input"));
    assertNoDomNode(fixture.container.querySelector(".question-card"), "while it is answered the question is in the composer alone");

    await act(async () => {
      answer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
      flushFrames();
    });
    const restored = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.ok(restored);
    assert.equal(restored.value, "ordinary message draft");
    assert.equal(restored.ownerDocument.activeElement, restored);
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("a Composer Response question is shown once: the compact card while it waits, the composer while it is answered (#2212)", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  const questionCount = () => ({
    cards: fixture.container.querySelectorAll(".request-dock .question-card").length,
    answers: fixture.container.querySelectorAll(".composer-answer").length,
  });
  try {
    await resolveDraft(draft, "kept message draft");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });
    await fixture.pushEvent({
      kind: "question_request",
      requestId: "ask-once",
      questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }, { label: "Production" }] }],
    });
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-once",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }, { label: "Production" }] }],
      },
    });
    await act(async () => { flushFrames(); });
    assert.deepEqual(questionCount(), { cards: 1, answers: 0 }, "waiting: the compact card alone");

    const answerButton = fixture.container.querySelector<HTMLButtonElement>('.request-dock [data-session-request-control="answer"]');
    assert.ok(answerButton);
    await act(async () => {
      answerButton.focus();
      answerButton.click();
      flushFrames();
    });
    assert.deepEqual(questionCount(), { cards: 0, answers: 1 }, "answering: the composer alone");
    const input = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(input);
    assert.equal(input.ownerDocument.activeElement, input, "Answer hands focus to the answer field");

    // Show Context, then Jump to Question on the transcript's marker opens the panel and focuses its field.
    const toggle = fixture.container.querySelector<HTMLButtonElement>(".answer-context-toggle");
    assert.ok(toggle);
    await act(async () => { toggle.click(); });
    assert.equal(fixture.container.querySelector<HTMLElement>(".answer-body")?.hidden, true);
    const jump = fixture.container.querySelector<HTMLButtonElement>(".ask-marker-jump");
    assert.ok(jump, "the transcript marker offers Jump to Question");
    await act(async () => {
      jump.click();
      flushFrames();
    });
    assert.equal(fixture.container.querySelector<HTMLElement>(".answer-body")?.hidden, false);
    assert.equal(input.ownerDocument.activeElement, input);
    assert.deepEqual(questionCount(), { cards: 0, answers: 1 });

    await act(async () => {
      fixture.container.querySelector<HTMLButtonElement>('.answer-head .icon-btn[aria-label="Exit Answer Mode"]')!.click();
      flushFrames();
    });
    assert.deepEqual(questionCount(), { cards: 1, answers: 0 }, "Exit Answer Mode puts the card back");
    assert.equal(fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value, "kept message draft");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

const answerModeQuestion = (requestId: string, extra: Record<string, unknown> = {}) => ({
  requestId,
  title: `Choose for ${requestId}`,
  options: [],
  kind: "question" as const,
  questions: [{ id: "target", question: `Choose for ${requestId}`, options: [{ label: "Staging" }, { label: "Production" }] }],
  ...extra,
});

test("while the top question is answered in the composer, D never dismisses another docked question and A brings the answer up (#2212)", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const answered: unknown[] = [];
  let denied = 0;
  let approved = 0;
  const fixture = await mountFixture(draft, {
    client: { answerQuestion: async (_id: string, body: unknown) => { answered.push(body); return session("unused"); } },
    onDeny: () => { denied += 1; },
    onApprove: () => { approved += 1; },
  });
  try {
    await resolveDraft(draft, "");
    await fixture.pushSession({
      pendingApproval: {
        ...answerModeQuestion("ask-top"),
        additionalRequests: [answerModeQuestion("ask-async", { async: true, occurrenceId: "occurrence-1" })],
      } as SessionView["pendingApproval"],
    });
    await act(async () => { flushFrames(); });
    assert.ok(fixture.container.querySelector(".composer-answer-input"), "the top question is in the composer");
    assert.equal(fixture.container.querySelectorAll(".request-dock .question-card").length, 1, "the other question waits on the dock");

    // Show Context, then read the transcript.
    await act(async () => { fixture.container.querySelector<HTMLButtonElement>(".answer-context-toggle")!.click(); });
    const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll")!;
    await act(async () => { reader.focus(); });
    await act(async () => {
      reader.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "d", bubbles: true }) as never);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(answered, [], "D dismissed nothing");
    assert.equal(denied, 0, "and did not fall through to the session's other requests");

    await act(async () => {
      reader.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "a", bubbles: true }) as never);
      flushFrames();
    });
    assert.equal(approved, 0);
    assert.equal(fixture.container.querySelector<HTMLElement>(".answer-body")?.hidden, false, "A opens the answer again");
    const input = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input")!;
    assert.equal(input.ownerDocument.activeElement, input);
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("a control elsewhere brings a collapsed answer up through the shared request revealer (#2212)", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    await fixture.pushSession({ pendingApproval: answerModeQuestion("ask-reveal") });
    await act(async () => { flushFrames(); });
    await act(async () => { fixture.container.querySelector<HTMLButtonElement>(".answer-context-toggle")!.click(); });
    assert.equal(fixture.container.querySelector<HTMLElement>(".answer-body")?.hidden, true);
    // As the Agents panel's Open Request in Session and the campaign panel do.
    let revealed = false;
    await act(async () => { revealed = focusSessionRequest(fixture.sessionId, "ask-reveal"); });
    assert.equal(revealed, true);
    assert.equal(fixture.container.querySelector<HTMLElement>(".answer-body")?.hidden, false);
    const input = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input")!;
    assert.equal(input.ownerDocument.activeElement, input);
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("an empty pending question payload never blanks the ordinary composer", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-empty",
        title: "Question details are loading",
        options: [],
        kind: "question",
        questions: [],
      },
    });
    await act(async () => { flushFrames(); });

    assert.ok(fixture.container.querySelector(".composer-input"),
      "an unanswerable approval keeps ordinary message composition available");
    assertNoDomNode(fixture.container.querySelector(".composer-answer-input"));
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("Composer Response recovers an omitted approval schema from the matching timeline question", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    await fixture.pushEvent({
      kind: "question_request",
      requestId: "ask-timeline-schema",
      questions: [{
        id: "target",
        question: "Choose a target",
        options: [{ label: "Staging" }, { label: "Production" }],
      }],
    });
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-timeline-schema",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [],
      },
    });
    await act(async () => { flushFrames(); });

    assert.match(fixture.container.querySelector(".composer-answer")?.textContent ?? "", /Choose a target/);
    assert.ok(fixture.container.querySelector(".composer-answer-input"));
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("automatic Answer Mode transfers existing composer focus into the answer field", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    await act(async () => { fixture.composer.focus(); });
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-focused-arrival",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{
          id: "target",
          question: "Choose a target",
          options: [{ label: "Staging" }, { label: "Production" }],
        }],
      },
    });
    await act(async () => { flushFrames(); });

    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(answer);
    assert.equal(answer.ownerDocument.activeElement, answer,
      "unmounting the focused ordinary composer must not leave document.body owning keystrokes");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("StrictMode retains deferred automatic Answer Mode entry", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    strictMode: true,
    sessionPatch: {
      pendingApproval: {
        requestId: "ask-strict-arrival",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    },
  });
  try {
    await resolveDraft(draft, "");
    await act(async () => { flushFrames(); });
    assert.ok(fixture.container.querySelector(".composer-answer-input"),
      "StrictMode's effect cleanup cannot consume the only arrival decision");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("R focuses the answer field when automatic Answer Mode is already active", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-active-r",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{
          id: "target",
          question: "Choose a target",
          options: [{ label: "Staging" }, { label: "Production" }],
        }],
      },
    });
    await act(async () => { flushFrames(); });

    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll");
    assert.ok(answer);
    assert.ok(reader);
    await act(async () => { reader.focus(); });
    assert.notEqual(answer.ownerDocument.activeElement, answer);

    await act(async () => {
      reader.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "r", bubbles: true }) as never);
      flushFrames();
    });
    assert.equal(answer.ownerDocument.activeElement, answer,
      "R must disarm bare reading shortcuts even when Answer Mode does not need a state transition");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("R focuses a read-only answer field for an unsupported question", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-unsupported-r",
        title: "Legacy question",
        options: [],
        kind: "question",
        questions: [{
          id: "legacy",
          question: "Legacy question without a response schema",
          options: [],
        }],
      },
    });
    await act(async () => { flushFrames(); });

    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll");
    assert.ok(answer);
    assert.ok(reader);
    assert.equal(answer.readOnly, true);
    assert.equal(answer.getAttribute("aria-disabled"), "true");
    await act(async () => { reader.focus(); });

    await act(async () => {
      reader.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "r", bubbles: true }) as never);
      flushFrames();
    });
    assert.equal(answer.ownerDocument.activeElement, answer,
      "the defensive unsupported state must own the keyboard instead of leaking bare shortcuts");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("external question resolution returns Answer Mode focus to ordinary composition", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    await act(async () => { fixture.composer.focus(); });
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-external-resolution",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    await act(async () => { flushFrames(); });
    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(answer);
    await act(async () => { answer.focus(); });

    await fixture.pushSession({ pendingApproval: null });
    await act(async () => { flushFrames(); });
    const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.ok(ordinary);
    assert.equal(ordinary.ownerDocument.activeElement, ordinary,
      "external resolution must not leave Session Reading shortcuts armed on document.body");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("external question resolution returns focus from every Answer Mode control", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    const focusSelectors = [".answer-options input", ".answer-head .answer-context-toggle", ".answer-head .icon-btn"];
    for (const [index, selector] of focusSelectors.entries()) {
      await fixture.pushSession({
        pendingApproval: {
          requestId: `ask-external-control-${index}`,
          title: "Choose a target",
          options: [],
          kind: "question",
          questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
        },
      });
      await act(async () => { flushFrames(); });
      const control = fixture.container.querySelector<HTMLElement>(selector);
      assert.ok(control);
      await act(async () => { control.focus(); });

      await fixture.pushSession({ pendingApproval: null });
      await act(async () => { flushFrames(); });
      const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
      assert.ok(ordinary);
      assert.equal(ordinary.ownerDocument.activeElement, ordinary,
        `${selector} focus must return to ordinary composition when the request resolves`);
    }
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("external question resolution does not steal focus moved outside Answer Mode", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-external-unowned",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    await act(async () => { flushFrames(); });
    const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll");
    assert.ok(reader);
    await act(async () => { reader.focus(); });

    await fixture.pushSession({ pendingApproval: null });
    await act(async () => { flushFrames(); });
    assert.equal(reader.ownerDocument.activeElement, reader);
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("a delayed answer completion cannot arm focus theft after external resolution", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const answerResult = deferred<SessionView>();
  const fixture = await mountFixture(draft, {
    client: {
      answerQuestion: async () => answerResult.promise,
    },
  });
  try {
    await resolveDraft(draft, "");
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-delayed-completion",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    await act(async () => { flushFrames(); });
    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(answer);
    await act(async () => {
      answer.value = "1";
      fireDomEvent.change(answer);
      answer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as never);
    });

    await fixture.pushSession({ pendingApproval: null });
    await act(async () => { flushFrames(); });
    const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll");
    assert.ok(reader);
    await act(async () => {
      reader.dispatchEvent(new domWindow.PointerEvent("pointerdown", { bubbles: true }) as never);
      reader.focus();
      answerResult.resolve(session(fixture.sessionId));
      await answerResult.promise;
      await Promise.resolve();
      flushFrames();
    });

    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-after-delayed-completion",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Production" }] }],
      },
    });
    await act(async () => { flushFrames(); });

    assert.ok(reader.ownerDocument.activeElement === reader,
      "a stale answer completion must not leave a focus request for the next question");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("a superseded explicit entry cannot focus a later question", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveDraft(draft, "");
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-superseded-entry",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    await act(async () => { flushFrames(); });
    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(answer);
    await act(async () => {
      answer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
      flushFrames();
    });
    const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll");
    assert.ok(reader);
    await act(async () => {
      reader.dispatchEvent(new domWindow.PointerEvent("pointerdown", { bubbles: true }) as never);
      reader.focus();
      reader.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "r", bubbles: true }) as never);
      fixture.pushSessionSync({ pendingApproval: null });
    });

    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-after-superseded-entry",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Production" }] }],
      },
    });
    await act(async () => { flushFrames(); });

    const laterAnswer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(laterAnswer, "the later empty-draft question still enters Answer Mode");
    assert.ok(reader.ownerDocument.activeElement === reader,
      "a focus request for a superseded question must not target a later question");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("explicit Answer Mode entry wins over delayed ordinary-draft hydration", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-explicit-before-hydration",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll");
    assert.ok(reader);
    await act(async () => {
      reader.focus();
      reader.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "r", bubbles: true }) as never);
    });
    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(answer);
    assert.equal(answer.ownerDocument.activeElement, answer);

    await resolveDraft(draft, "persisted ordinary draft");
    await act(async () => { flushFrames(); });

    const retainedAnswer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(retainedAnswer, "hydration cannot override explicit Answer Mode entry");
    assert.equal(retainedAnswer.ownerDocument.activeElement, retainedAnswer);
    await act(async () => {
      retainedAnswer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
      flushFrames();
    });
    const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.equal(ordinary?.value, "persisted ordinary draft");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("editing a queued message exits Answer Mode before loading the editor", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    runnerProtocolVersion: 99,
    sessionPatch: {
      queued: [{
        id: "queue-answer-mode",
        text: "Queued projection",
        liveQueueObserved: true,
        editable: true,
        editRevision: "qer_answer_mode",
      }],
    },
    client: {
      readQueuedPrompt: async (_sessionId, promptId) => ({
        prompt: { promptId, text: "Exact queued content", images: [], editRevision: "qer_answer_mode" },
      }),
    },
  });
  try {
    await resolveDraft(draft, "");
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-queue-edit",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    await act(async () => { flushFrames(); });
    assert.ok(fixture.container.querySelector(".composer-answer-input"));

    const edit = fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Edit Queued Message"]');
    assert.ok(edit);
    await act(async () => { edit.click(); });
    await flushAsyncWork();

    assertNoDomNode(fixture.container.querySelector(".composer-answer-input"));
    const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.equal(ordinary?.value, "Exact queued content");
    assert.match(fixture.container.querySelector(".composer-mode")?.textContent ?? "", /Editing Queued Message/);
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("the /respond app command enters Answer Mode and submits without sending an ordinary prompt", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("interactive", domWindow as never);
  const draft = deferred<ComposerDraft | null>();
  const answers: Array<Parameters<ApiClient["answerQuestion"]>[1]> = [];
  const prompts: unknown[] = [];
  const fixture = await mountFixture(draft, {
    client: {
      answerQuestion: async (sessionId, body) => {
        answers.push(structuredClone(body));
        return session(sessionId);
      },
      prompt: async (...args: unknown[]) => {
        prompts.push(args);
        return session("unexpected-prompt");
      },
    },
  });
  try {
    await resolveDraft(draft, "");
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-command",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{
          id: "target",
          question: "Choose a target",
          options: [{ label: "Staging" }, { label: "Production" }],
        }],
      },
    });
    const ordinary = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input");
    assert.ok(ordinary);
    await act(async () => {
      ordinary.value = "/respond 2";
      fireDomEvent.change(ordinary);
      ordinary.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as never);
    });
    assert.equal(ordinary.value, "/respond 2", "an unsupported direct answer remains available to edit");
    // The question holds the notice slot on its dock (#2205), so the composer's error waits behind
    // its "+1 More" (§13.2).
    const more = [...fixture.container.querySelectorAll<HTMLButtonElement>(".request-dock .session-notice-more")]
      .find((button) => button.textContent === "+1 More");
    assert.ok(more);
    await act(async () => { more.click(); });
    const noticeItem = [...fixture.container.ownerDocument.querySelectorAll<HTMLElement>("[role=menuitem]")]
      .find((item) => item.textContent?.includes("Command"));
    assert.ok(noticeItem, "the composer's error is listed behind the dock");
    await act(async () => { noticeItem.click(); });
    assert.match(fixture.container.textContent ?? "", /\/respond doesn't take an answer\. Send \/respond on its own to answer in Answer Mode\./);
    assert.equal(prompts.length, 0);
    await act(async () => {
      ordinary.value = "/respond";
      fireDomEvent.change(ordinary);
      ordinary.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as never);
      flushFrames();
    });
    await act(async () => {
      ordinary.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as never);
    });
    const answer = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(answer);
    assert.equal(prompts.length, 0);
    await act(async () => {
      answer.value = "2";
      fireDomEvent.change(answer);
      answer.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as never);
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });
    assert.deepEqual(answers, [{
      requestId: "ask-command",
      answers: { target: "Production" },
      action: "submit",
    }]);
    assert.equal(prompts.length, 0);
  } finally {
    await unmountFixture(fixture);
  }
});

const PAUSED_LOOK_CAPABILITIES = {
  models: [{ id: "gpt-5.5", displayName: "GPT-5.5", efforts: ["low", "high"] }],
  effortLevels: ["low", "high"],
  permissionModes: ["default", "acceptEdits", "bypassPermissions"],
  slashCommands: [],
  supportsImages: true,
  supportsApprovals: true,
  supportsSteering: true,
} as unknown as SessionView["agentCapabilities"];

for (const [status, reason] of [
  ["failed", "This session failed and can't take new messages."],
  ["stopped", "This session is stopped. Restart it to send a message."],
] as const) {
  test(`a ${status} session's composer reads as paused: controls stay, disabled with the reason (#2154)`, async () => {
    const voice = new TestMicrophone().install(domWindow.navigator);
    const draft = deferred<ComposerDraft | null>();
    const fixture = await mountFixture(draft, {
      client: voice.client,
      sessionCapabilities: PAUSED_LOOK_CAPABILITIES,
      sessionPatch: { status, model: "gpt-5.5", effort: "high", permissionMode: "default" },
    });
    try {
      const box = fixture.composer.closest(".composer-box");
      assert.ok(box?.classList.contains("is-disabled"), "the card takes the disabled fill");
      assert.equal(fixture.composer.disabled, true);
      assert.equal(fixture.composer.placeholder, reason);
      const described = (control: HTMLButtonElement | null | undefined, name: string) => {
        assert.ok(control, `${name} stays rendered`);
        assert.equal(control.disabled, true, `${name} is disabled`);
        const ids = control.getAttribute("aria-describedby")?.split(/\s+/u) ?? [];
        const text = ids.map((id: string) => domWindow.document.getElementById(id)?.textContent ?? "").join(" ");
        assert.ok(text.includes(reason), `${name} says why: ${text}`);
      };
      described(box?.querySelector<HTMLButtonElement>(".permission-mode-menu > .cbar-trigger"), "the permission control");
      described(box?.querySelector<HTMLButtonElement>(".model-settings-menu > .cbar-trigger"), "the model control");
      described(box?.querySelector<HTMLButtonElement>('button[aria-label="Dictate"]'), "the mic");
      // + stays openable while paused (#2175), so Guardrails can be read and changed; the rows
      // that would act on the composer refuse with the same reason.
      const plus = box?.querySelector<HTMLButtonElement>(".plus-btn");
      assert.ok(plus);
      assert.equal(plus.disabled, false, "+ opens while the composer is paused");
      await act(async () => fireDomEvent.click(plus));
      const menu = domWindow.document.querySelector('.menu[aria-label="Attach and Settings"]');
      assert.ok(menu, "+ opens its menu on a paused composer");
      const row = (label: string) => ([...menu.querySelectorAll("button.menu-item")] as unknown as HTMLButtonElement[])
        .find((item) => item.querySelector(".menu-text")?.textContent === label);
      const attach = row("Attach Image…");
      assert.equal(attach?.disabled, true, "Attach Image refuses on a paused composer");
      assert.equal(attach?.querySelector(".menu-desc")?.textContent, reason, "Attach Image says why");
      const guardrails = row("Guardrails…");
      assert.equal(guardrails?.disabled, false, "Guardrails… stays available on a paused composer");
    } finally {
      await unmountFixture(fixture);
      voice.remove();
    }
  });
}

test("every composer bar control is a ComposerButton that keeps the composer focused on pointerdown (#2174)", async () => {
  const voice = new TestMicrophone().install(domWindow.navigator);
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    client: voice.client,
    runnerProtocolVersion: 99,
    sessionCapabilities: {
      ...PAUSED_LOOK_CAPABILITIES,
      permissionModes: ["default", "acceptEdits", "plan", "bypassPermissions"],
    } as unknown as SessionView["agentCapabilities"],
    sessionPatch: { model: "gpt-5.5", effort: "high", permissionMode: "plan" },
  });
  try {
    await resolveComposerDraft(draft, { text: "", images: [], updatedAt: 1 });
    // A control that declared its own `onPointerDown` instead would either lose the
    // `preventDefault` (a first tap that only blurs the composer, #1797) or not be a ComposerButton.
    const expectComposerButtons = (state: string, expected: string[]) => {
      const bar = fixture.container.querySelector(".composer-bar");
      assert.ok(bar, `${state}: the bar renders`);
      const buttons = [...bar.querySelectorAll<HTMLButtonElement>("button")];
      const nameOf = (button: HTMLButtonElement) => button.getAttribute("aria-label") ?? button.textContent ?? "";
      for (const name of expected) {
        assert.ok(buttons.some((button) => nameOf(button) === name), `${state}: ${name} renders in the bar`);
      }
      for (const button of buttons) {
        assert.ok(button.hasAttribute("data-composer-button"), `${state}: ${nameOf(button)} is a ComposerButton`);
        if (button.disabled) continue;
        const pointerDown = new domWindow.PointerEvent("pointerdown", { bubbles: true, cancelable: true }) as never;
        assert.equal(button.dispatchEvent(pointerDown), false, `${state}: ${nameOf(button)} keeps the composer focused`);
      }
    };

    expectComposerButtons("idle with Plan on", ["Attach and Settings", "Plan", "Dictate", "Send"]);
    const plan = fixture.container.querySelector<HTMLButtonElement>(".plan-toggle");
    assert.equal(plan?.getAttribute("aria-pressed"), "true", "Plan is a pressed toggle");
    assert.equal(plan?.textContent, "Plan", "Plan has an icon and a word, not a text glyph");
    const chip = fixture.container.querySelector(".model-chip");
    assert.equal(chip?.closest(".cbar-menu")?.nextElementSibling, plan, "Plan follows the model chip, which never moves");

    await fixture.pushSession({ status: "running", activeTurnId: "turn-1" });
    expectComposerButtons("during a turn", ["Stop Turn"]);
    const stop = fixture.container.querySelector<HTMLButtonElement>(".stop-turn-btn");
    assert.ok(stop?.classList.contains("composer-btn") && !stop.classList.contains("primary"),
      "Stop Turn is the neutral recipe, not an accent or a red fill");
  } finally {
    await unmountFixture(fixture);
    voice.remove();
  }
});

test("a composer that can send keeps its controls enabled and its card undimmed (#2154)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    sessionCapabilities: PAUSED_LOOK_CAPABILITIES,
    sessionPatch: { model: "gpt-5.5", effort: "high", permissionMode: "default" },
  });
  try {
    const box = fixture.composer.closest(".composer-box");
    assert.equal(box?.classList.contains("is-disabled"), false);
    // The fixture runner predates workspace references, so @ is not offered.
    assert.equal(fixture.composer.placeholder, "Message Codex. Type / for commands.");
    assert.equal(fixture.composer.getAttribute("rows"), "1", "the idle composer starts at one line");
    for (const selector of [".permission-mode-menu > .cbar-trigger", ".model-settings-menu > .cbar-trigger"]) {
      const control: HTMLButtonElement | null | undefined = box?.querySelector<HTMLButtonElement>(selector);
      assert.equal(control?.disabled, false, `${selector} is enabled`);
    }
    await fixture.pushSession({ status: "running", activeTurnId: "turn-1" });
    assert.equal(fixture.composer.placeholder, "Add a message. It sends when this turn ends; Ctrl+Enter steers now.");
    await fixture.pushSession({
      status: "input_required",
      pendingApproval: { requestId: "approval-1", kind: "permission", title: "Run a Command", options: [] },
    } as Partial<SessionView>);
    assert.equal(fixture.composer.placeholder, "Messages you send now wait until you answer the request above.");
  } finally {
    await unmountFixture(fixture);
  }
});

test("an attached image that can't be shown is an image-off tile and a notice until it is removed (#2177)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    await resolveComposerDraft(draft, { text: "", images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }], updatedAt: 1 });
    await flushAsyncWork();
    const img = fixture.container.querySelector(".composer-attachments .attach-thumb img");
    assert.ok(img, "the tray tries the image first");
    await act(async () => { img.dispatchEvent(new domWindow.Event("error") as unknown as Event); });

    // No browser broken-image icon or alt text: an image-off tile, named for assistive technology.
    assertNoDomNode(fixture.container.querySelector(".attach-thumb img"));
    const tile = fixture.container.querySelector(".attach-thumb .image-broken");
    assert.ok(tile?.querySelector("svg"));
    assert.equal(tile?.getAttribute("aria-label"), "Attached image 1");
    assert.equal(tile?.textContent, "");
    // A draft restored from storage carries no file name, so the notice numbers the image instead.
    const notice = fixture.container.querySelector('.session-notice-slot [aria-label="Image Couldn\'t Be Shown"]');
    assert.ok(notice, "the slot holds the broken-image entry");
    assert.match(notice.textContent ?? "", /Attached image 1 couldn't be shown\. Remove it and attach it again\./);
    assert.ok(notice.matches(".t-warning") || notice.closest(".t-warning"), "a warning");

    // The image is still sent until it is removed; removing it clears the entry.
    const remove = fixture.container.querySelector('button[aria-label="Remove Attached Image 1"]') as HTMLButtonElement;
    assert.ok(remove);
    await act(async () => { remove.click(); });
    await flushAsyncWork();
    assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 0);
    assertNoDomNode(fixture.container.querySelector('[aria-label="Image Couldn\'t Be Shown"]'));
  } finally {
    await unmountFixture(fixture);
  }
});

/** Runs with a microphone the test speaks into, and a server that transcribes it. */
async function withMicrophone(body: (voice: TestMicrophone) => Promise<void>) {
  const voice = new TestMicrophone().install(domWindow.navigator);
  try {
    await body(voice);
  } finally {
    voice.remove();
  }
}

/** A session, on screen with its draft, that can be dictated into. */
async function dictationFixture(voice: TestMicrophone, text = "", options: FixtureOptions = {}): Promise<Fixture> {
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    sessionCapabilities: PAUSED_LOOK_CAPABILITIES,
    ...options,
    client: { ...voice.client, ...options.client },
  });
  await resolveComposerDraft(draft, { text, images: [], updatedAt: 1 });
  return fixture;
}

function micButton(fixture: Fixture): HTMLButtonElement {
  const mic = fixture.container.querySelector<HTMLButtonElement>(".composer-bar .dictation-mic");
  assert.ok(mic, "the mic is in the composer bar");
  return mic;
}

const micName = (fixture: Fixture) => micButton(fixture).getAttribute("aria-label");

async function pointer(button: HTMLButtonElement, type: "pointerdown" | "pointerup" | "pointercancel") {
  await act(async () => {
    button.dispatchEvent(new domWindow.PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      button: 0,
      pointerId: 1,
      pointerType: "touch",
    }) as never);
  });
}

/** A short press, and the microphone's own answer to it. */
async function tapMic(fixture: Fixture) {
  await pointer(micButton(fixture), "pointerdown");
  await pointer(micButton(fixture), "pointerup");
  await flushAsyncWork();
}

const dictationSettled = (fixture: Fixture) =>
  waitForSettled(() => micName(fixture) === "Dictate", "the dictation did not finish");

test("the mic toggles on a tap and stops a hold on release, showing a strip in place of the left group (#2193)", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice, "Draft:");
    try {
      const mic = micButton(fixture);
      assert.equal(micName(fixture), "Dictate");
      assert.equal(mic.getAttribute("aria-pressed"), "false");
      assert.equal(mic.title, "Tap to dictate, or hold and release");
      assert.ok(fixture.container.querySelector(".cbar-left"), "the left group shows while idle");
      assertNoDomNode(fixture.container.querySelector(".dictation-strip"));

      // A tap: down and straight up, from a focused composer.
      await act(async () => fixture.composer.focus());
      await tapMic(fixture);
      assert.equal(mic.getAttribute("aria-pressed"), "true", "a short tap leaves it listening");
      assert.equal(micName(fixture), "Stop Dictating");
      assert.equal(fixture.container.querySelector(".composer-bar .dictation-label")?.textContent, "Listening…");
      assertNoDomNode(fixture.container.querySelector(".cbar-left"), "the strip replaces the left group");
      assert.ok(fixture.composer.ownerDocument.activeElement === fixture.composer, "the composer keeps focus");

      // The next tap stops, and the words join the draft.
      voice.speak("fix the sidebar");
      await tapMic(fixture);
      assert.equal(micName(fixture), "Cleaning Up Dictation");
      assert.equal(fixture.container.querySelector(".dictation-label")?.textContent, "Cleaning Up…");
      assert.equal(fixture.composer.value, "Draft:", "nothing is added until it is clean");
      await dictationSettled(fixture);
      assert.equal(fixture.composer.value, "Draft: fix the sidebar");
      assert.deepEqual(voice.log, ["open", "close", "transcribe", "clean up"]);
      assertNoDomNode(fixture.container.querySelector(".dictation-strip"));
      assert.ok(fixture.container.querySelector(".cbar-left"), "the left group returns");

      // A hold: past the threshold the strip says to release, and the release stops.
      await pointer(mic, "pointerdown");
      await flushAsyncWork(450);
      assert.equal(fixture.container.querySelector(".dictation-hint")?.textContent, "Release to stop");
      await pointer(mic, "pointerup");
      assert.equal(mic.getAttribute("aria-pressed"), "false");
      await dictationSettled(fixture);
      assert.equal(voice.live, 0);
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("Enter or Space on the focused mic toggles dictation and leaves focus on the mic (#2193)", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice);
    try {
      const mic = micButton(fixture);
      // A button's keyboard (and assistive technology) activation is a click with no pointer
      // behind it: detail 0. A pointer's click has already been handled by its press.
      const click = async (detail: number) => {
        await act(async () => {
          mic.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true, cancelable: true, detail }) as never);
        });
        await flushAsyncWork();
      };
      await act(async () => mic.focus());
      await click(0);
      assert.equal(micName(fixture), "Stop Dictating");
      assert.ok(mic.ownerDocument.activeElement === mic, "focus stays on the mic");
      await click(0);
      assert.equal(mic.getAttribute("aria-pressed"), "false");
      assert.ok(mic.ownerDocument.activeElement === mic, "focus stays on the mic");
      await dictationSettled(fixture);

      // A pointer's own click never toggles a second time.
      await tapMic(fixture);
      await click(1);
      assert.equal(mic.getAttribute("aria-pressed"), "true");

      // Escape on the focused mic stops too.
      await act(async () => { fireDomEvent.keyDown(mic, { key: "Escape" }); });
      assert.equal(mic.getAttribute("aria-pressed"), "false");
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("Escape in the composer ends dictation, and is left alone when nothing listens (#2193)", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice);
    try {
      const escape = async () => {
        const event = new domWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        await act(async () => { fixture.composer.dispatchEvent(event as never); });
        return event.defaultPrevented;
      };
      await tapMic(fixture);
      voice.speak("still wanted");
      assert.equal(await escape(), true, "Escape is consumed by the dictation layer");
      assert.equal(micButton(fixture).getAttribute("aria-pressed"), "false");
      await dictationSettled(fixture);
      assert.equal(fixture.composer.value, "still wanted", "Escape ends the recording, not the words");
      assert.equal(await escape(), false);
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("Send while dictating ends the recording and sends nothing; the next Send sends the words", async () => {
  await withMicrophone(async (voice) => {
    const prompts: string[] = [];
    const fixture = await dictationFixture(voice, "", {
      client: { prompt: async (_sessionId, text) => { prompts.push(text); return undefined as never; } },
    });
    try {
      assert.equal(sendButton(fixture).disabled, true, "nothing to send");
      await tapMic(fixture);
      voice.speak("ship it");
      assert.equal(sendButton(fixture).disabled, false, "Send can end the recording before there is a message");
      await act(async () => { sendButton(fixture).click(); });
      await act(async () => { fireDomEvent.keyDown(fixture.composer, { key: "Enter" }); });
      await dictationSettled(fixture);
      assert.equal(fixture.composer.value, "ship it");
      assert.deepEqual(prompts, [], "the words are shown before they go");
      await act(async () => { sendButton(fixture).click(); });
      await waitForSettled(() => prompts.length > 0, "the message was not sent");
      assert.deepEqual(prompts, ["ship it"]);
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("Discard Dictation returns the bar and leaves the draft as it was", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice, "Draft");
    try {
      await tapMic(fixture);
      voice.speak("never mind");
      const discard = fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Discard Dictation"]');
      assert.ok(discard);
      await act(async () => { discard.click(); });
      assert.equal(micName(fixture), "Dictate");
      assert.ok(fixture.container.querySelector(".cbar-left"));
      await flushAsyncWork(200);
      assert.equal(fixture.composer.value, "Draft");
      assert.equal(voice.live, 0);
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("dictated words keep the place of someone typing further up", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice, "first line");
    try {
      await act(async () => fixture.composer.focus());
      await tapMic(fixture);
      voice.speak("and more");
      await tapMic(fixture);
      await act(async () => { fixture.composer.setSelectionRange(2, 5); });
      await dictationSettled(fixture);
      await act(async () => { flushFrames(); });
      assert.equal(fixture.composer.value, "first line and more");
      assert.deepEqual([fixture.composer.selectionStart, fixture.composer.selectionEnd], [2, 5]);
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("dictated words wait for an IME composition to end", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice);
    try {
      await tapMic(fixture);
      voice.speak("spoken");
      await act(async () => { fixture.composer.dispatchEvent(new domWindow.Event("compositionstart", { bubbles: true }) as never); });
      await tapMic(fixture);
      await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
      await flushAsyncWork(20);
      assert.equal(fixture.composer.value, "");
      await act(async () => { fixture.composer.dispatchEvent(new domWindow.Event("compositionend", { bubbles: true }) as never); });
      await dictationSettled(fixture);
      assert.equal(fixture.composer.value, "spoken");
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("a composer that becomes blocked while listening stops dictation, disables the mic and keeps the words (#2193)", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice);
    try {
      await tapMic(fixture);
      voice.speak("before it stopped");
      await fixture.pushSession({ status: "stopped" });
      assert.equal(micButton(fixture).disabled, true);
      assert.equal(micButton(fixture).getAttribute("aria-pressed"), "false");
      await dictationSettled(fixture);
      assert.equal(voice.live, 0);
      assert.equal(fixture.composer.value, "before it stopped");
      assertNoDomNode(fixture.container.querySelector(".dictation-strip"));
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("entering Answer Mode ends dictation, and its words join the message, not the answer (#2193)", { timeout: 10_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  try {
    await withMicrophone(async (voice) => {
      const fixture = await dictationFixture(voice, "ordinary message draft");
      try {
        await tapMic(fixture);
        voice.speak("and its end");
        await fixture.pushSession({
          pendingApproval: {
            requestId: "ask-dictation",
            title: "Choose a target",
            options: [],
            kind: "question",
            questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }, { label: "Production" }] }],
          },
        } as Partial<SessionView>);
        await act(async () => { flushFrames(); });
        const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll");
        assert.ok(reader);
        reader.focus();
        await act(async () => {
          reader.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "r", bubbles: true }) as never);
          flushFrames();
        });
        assert.ok(fixture.container.querySelector(".composer-answer-input"), "Answer Mode replaced the bar");
        await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
        await flushAsyncWork(20);
        assert.equal(voice.live, 0, "nothing listens unseen");
        assertNoDomNode(fixture.container.querySelector(".composer-input"), "Answer Mode stays open");
        assert.equal(fixture.container.querySelector<HTMLInputElement>(".composer-answer-input")?.value, "");

        await fixture.pushSession({ pendingApproval: null } as Partial<SessionView>);
        await act(async () => { flushFrames(); });
        assert.equal(fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value,
          "ordinary message draft and its end");
      } finally {
        await unmountFixture(fixture);
      }
    });
  } finally {
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("collapsing to the Inbox preview ends dictation, and its words are in the message on return (#2193)", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice, "hidden draft");
    try {
      await tapMic(fixture);
      voice.speak("and more");
      // The same keyed SessionDetail, now the Inbox's preview: no composer, no mic, no strip.
      await fixture.setMode("preview");
      assertNoDomNode(fixture.container.querySelector(".composer-bar"), "the preview has no composer bar");
      await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
      await flushAsyncWork(20);
      assert.equal(voice.live, 0);

      await fixture.setMode("expanded");
      assert.equal(micName(fixture), "Dictate", "expanding again does not resume listening");
      assert.equal(fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value, "hidden draft and more");
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("dictation left behind by a session switch goes to that session's draft, not the one now open", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice, "first session");
    try {
      await tapMic(fixture);
      voice.speak("for the first session");
      await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, async () => ({
        text: "second session", images: [], updatedAt: 1,
      }));
      assert.equal(micName(fixture), "Dictate", "the second session can be dictated into at once");
      let stored: ComposerDraft | null = null;
      for (let turn = 0; turn < 100 && !stored?.text.includes("for the first"); turn++) {
        await flushAsyncWork(20);
        stored = await loadComposerDraft(fixture.sessionId, fixture.instanceScope);
      }
      assert.ok(stored?.text.endsWith("for the first session"), `stored: ${stored?.text}`);
      assert.equal(voice.live, 0);
      assert.equal(fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value, "second session");
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("dictation finished before its draft has loaded waits for it", async () => {
  await withMicrophone(async (voice) => {
    const draft = deferred<ComposerDraft | null>();
    const fixture = await mountFixture(draft, { sessionCapabilities: PAUSED_LOOK_CAPABILITIES, client: voice.client });
    try {
      await tapMic(fixture);
      voice.speak("spoken early");
      await tapMic(fixture);
      await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
      await flushAsyncWork(20);
      assert.equal(fixture.composer.value, "");
      await resolveComposerDraft(draft, { text: "Stored words,", images: [], updatedAt: 1 });
      await dictationSettled(fixture);
      assert.equal(fixture.composer.value, "Stored words, spoken early");
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("each draft keeps its own dictation: the message behind a queued edit, and the edit (#2193)", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice, "Unsent local draft", {
      runnerProtocolVersion: 99,
      sessionPatch: { queued: [{
        id: "queue-1", text: "Queued projection", liveQueueObserved: true,
        editable: true, editRevision: "qer_exact",
      }] },
      client: {
        readQueuedPrompt: async (_sessionId, promptId) => ({ prompt: {
          promptId, text: "Queued exact content", images: [], editRevision: "qer_exact",
        } }),
      },
    });
    const openEdit = async () => {
      const edit = fixture.container.querySelector('button[aria-label="Edit Queued Message"]') as HTMLButtonElement;
      await act(async () => { edit.click(); });
      await flushAsyncWork();
      assert.equal(fixture.composer.value, "Queued exact content");
    };
    const cancelEdit = async () => {
      const cancel = [...fixture.container.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "Cancel Edit");
      assert.ok(cancel);
      await act(async () => { cancel.click(); });
      await flushAsyncWork();
      assertNoDomNode(fixture.container.querySelector(".composer-mode"));
    };
    try {
      // Opening an edit ends the message's dictation, whose words wait with the message.
      await tapMic(fixture);
      voice.speak("for the message");
      await openEdit();
      assert.equal(micName(fixture), "Dictate");
      await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
      await flushAsyncWork(20);
      assert.equal(fixture.composer.value, "Queued exact content");

      // Escape stops dictation first and leaves the edit open; a second Escape would cancel it.
      await tapMic(fixture);
      voice.speak("for the edit");
      await act(async () => { fireDomEvent.keyDown(fixture.composer, { key: "Escape" }); });
      assert.ok(fixture.container.querySelector(".composer-mode"), "the first Escape leaves the edit open");
      await dictationSettled(fixture);
      assert.equal(fixture.composer.value, "Queued exact content for the edit");

      // Cancel Edit restores the message; words for the edit never reach it.
      await tapMic(fixture);
      voice.speak("half a sentence");
      await cancelEdit();
      assert.equal(fixture.composer.value, "Unsent local draft for the message");
      await waitForSettled(() => (domWindow.document.body.textContent ?? "").includes("half a sentence") ||
        voice.log.filter((entry) => entry === "clean up").length === 3, "cleanup never ran");
      await flushAsyncWork(20);
      assert.equal(fixture.composer.value, "Unsent local draft for the message");
    } finally {
      await unmountFixture(fixture);
    }
  });
});

/** One queued message, whose content `read` holds back. */
const oneQueuedMessage = (read: () => Promise<void> = async () => {}): FixtureOptions => ({
  runnerProtocolVersion: 99,
  sessionPatch: { queued: [{
    id: "queue-1", text: "Queued projection", liveQueueObserved: true, editable: true, editRevision: "qer_exact",
  }] },
  client: {
    readQueuedPrompt: async (_sessionId, promptId) => {
      await read();
      return { prompt: { promptId, text: "Queued exact content", images: [], editRevision: "qer_exact" } };
    },
  },
});
async function clickQueuedEdit(fixture: Fixture, name: "Edit Queued Message" | "Cancel Edit") {
  const button = [...fixture.container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name);
  assert.ok(button, name);
  await act(async () => { button.click(); });
  await flushAsyncWork();
}

test("words for a canceled queued edit never reach a new edit of the same message", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice, "", oneQueuedMessage());
    const offered: string[] = [];
    const leave = dictationStore.onNotice((notice) => { if (notice.kind === "ready") offered.push(notice.text); });
    // Notices of earlier tests, which nothing showed.
    offered.length = 0;
    let clean = () => {};
    voice.cleanup = new Promise((resolve) => { clean = resolve; });
    try {
      await clickQueuedEdit(fixture, "Edit Queued Message");
      await tapMic(fixture);
      voice.speak("for the first edit");
      await tapMic(fixture);
      await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
      await clickQueuedEdit(fixture, "Cancel Edit");
      await clickQueuedEdit(fixture, "Edit Queued Message");
      clean();
      await waitForSettled(() => offered.length > 0, "the words were never offered");
      assert.deepEqual(offered, ["for the first edit"]);
      assert.equal(fixture.composer.value, "Queued exact content");
    } finally {
      leave();
      await unmountFixture(fixture);
    }
  });
});

/** A queued edit nobody saved, and what the composer shows. Any send or Save is recorded. */
async function unsavedEditFixture(voice: TestMicrophone) {
  const sent: string[] = [];
  const saved: Array<Parameters<ApiClient["editQueuedPrompt"]>[2]> = [];
  const options = oneQueuedMessage();
  const fixture = await dictationFixture(voice, "Unsent", {
    ...options,
    client: {
      ...options.client,
      prompt: async (_sessionId, text) => { sent.push(text); return {} as never; },
      editQueuedPrompt: async (_sessionId, promptId, request) => {
        saved.push(request);
        return { prompt: { promptId, text: request.text, images: request.images, editRevision: "qer_2" } };
      },
    },
  });
  const scope = {
    instanceScope: fixture.instanceScope,
    accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
    sessionId: fixture.sessionId,
  };
  return {
    fixture, scope, sent, saved,
    /** Every tab's recovery stored for the session, oldest first. */
    stored: () => Object.keys(localStorage).filter((key) => key.includes("queued-edit-recovery.v2.entry."))
      .map((key) => JSON.parse(localStorage.getItem(key)!) as {
        sessionId: string; startedAt: number; recovery: QueuedPromptEditRecovery;
      }).filter(({ sessionId }) => sessionId === fixture.sessionId)
      .sort((left, right) => left.startedAt - right.startedAt).map(({ recovery }) => recovery),
    composer: () => fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value,
    strip: () => fixture.container.querySelector(".composer-mode-title")?.textContent,
    type: async (value: string) => {
      const input = fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")!;
      await act(async () => { input.value = value; fireDomEvent.change(input); });
    },
    press: async (name: string) => {
      const button = [...fixture.container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name);
      assert.ok(button, name);
      await act(async () => { button.click(); });
      await flushAsyncWork(20);
    },
    leave: async () => {
      await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, loadComposerDraft);
      await flushAsyncWork(20);
    },
    comeBack: async () => {
      await fixture.setMode("expanded");
      await fixture.remountWithDraftLoader(loadComposerDraft);
      await flushAsyncWork(20);
    },
  };
}

for (const how of ["typed into", "dictated into"]) for (const route of ["left directly", "left from the Inbox preview"]) test(`an unsaved queued edit ${how} and ${route} is there on return, and is never sent (#5423)`, async () => {
  await withMicrophone(async (voice) => {
    const edit = await unsavedEditFixture(voice);
    const { fixture } = edit;
    try {
      await clickQueuedEdit(fixture, "Edit Queued Message");
      if (how === "typed into") {
        await edit.type("Queued exact content and more");
        if (route !== "left directly") await fixture.setMode("preview");
      } else {
        await tapMic(fixture);
        voice.speak("and more");
        if (route === "left directly") {
          await tapMic(fixture);
          await dictationSettled(fixture);
        } else {
          // Its words arrive while the edit is hidden.
          await fixture.setMode("preview");
          await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
          await flushAsyncWork(20);
        }
      }
      await edit.leave();
      assert.equal(edit.strip(), undefined, "the edit stays with its own session");
      assert.equal((await loadComposerDraft(fixture.sessionId, fixture.instanceScope))?.text, "Unsent");

      await edit.comeBack();
      assert.equal(edit.composer(), "Queued exact content and more");
      assert.equal(edit.strip(), "Recovered Queued Message");
      assert.equal(fixture.container.querySelector(".composer-mode-reason")?.textContent, "This edit hasn't been saved yet.");
      assertNoDomNode(fixture.container.querySelector(".notice.t-danger[role=\"alert\"]"), "nothing failed");
      assert.deepEqual([edit.sent, edit.saved], [[], []]);

      await edit.press("Dismiss Recovery");
      assert.equal(edit.composer(), "Unsent");
      await edit.leave();
      await edit.comeBack();
      assert.equal(edit.composer(), "Unsent", "a dismissed edit does not come back");
      assert.equal(edit.strip(), undefined);
      assert.deepEqual([edit.sent, edit.saved], [[], []]);
    } finally {
      clearDurableQueuedEditRecovery(edit.scope);
      await unmountFixture(fixture);
    }
  });
});

test("an unsaved queued edit left behind takes more words on return, survives a reload and saves over the message it read (#5423)", async () => {
  await withMicrophone(async (voice) => {
    const edit = await unsavedEditFixture(voice);
    const { fixture } = edit;
    try {
      await clickQueuedEdit(fixture, "Edit Queued Message");
      await edit.type("Changed");
      await edit.leave();
      await fixture.fullReloadWithDraftLoader(loadComposerDraft);
      await flushAsyncWork(20);
      assert.equal(edit.composer(), "Changed");
      await tapMic(fixture);
      voice.speak("and more");
      await tapMic(fixture);
      await dictationSettled(fixture);
      assert.equal(edit.composer(), "Changed and more");
      await edit.press("Save Queued Message");
      assert.deepEqual(edit.saved.map(({ text, expectedRevision }) => [text, expectedRevision]), [["Changed and more", "qer_exact"]]);
      assert.equal(edit.composer(), "Unsent");
      assert.equal(loadDurableQueuedEditRecovery(edit.scope), undefined);
      assert.deepEqual(edit.sent, []);
    } finally {
      clearDurableQueuedEditRecovery(edit.scope);
      await unmountFixture(fixture);
    }
  });
});

for (const end of ["left unchanged", "canceled"]) test(`a queued edit ${end} is not kept when its session is left (#5423)`, async () => {
  await withMicrophone(async (voice) => {
    const edit = await unsavedEditFixture(voice);
    const { fixture } = edit;
    try {
      // The message itself was typed into, so there is something to save.
      await edit.type("Unsent and longer");
      await clickQueuedEdit(fixture, "Edit Queued Message");
      if (end === "canceled") {
        await edit.type("Changed");
        await clickQueuedEdit(fixture, "Cancel Edit");
      }
      await edit.leave();
      assert.equal(loadDurableQueuedEditRecovery(edit.scope), undefined);
      await edit.comeBack();
      assert.equal(edit.composer(), "Unsent and longer");
      assert.equal(edit.strip(), undefined);
    } finally {
      clearDurableQueuedEditRecovery(edit.scope);
      await unmountFixture(fixture);
    }
  });
});

for (const same of [false, true]) for (const when of ["before", "after"]) for (const next of ["typed into", "dismissed"]) test(`an unsaved queued edit that is ${next} on return leaves ${same ? "the same edit" : "a recovery"} another tab stored ${when} it was left (#5423)`, async () => {
  await withMicrophone(async (voice) => {
    const edit = await unsavedEditFixture(voice);
    const { fixture } = edit;
    const other: QueuedPromptEditRecovery = same ? {
      edit: {
        promptId: "queue-1", text: "Queued exact content", images: [], editRevision: "qer_exact",
        displacedDraft: { text: "The other tab's draft", images: [] },
      },
      draft: { text: "Changed here", images: [] },
      error: "This queued message edit was not saved.",
    } : {
      edit: {
        promptId: "queue-2", submissionId: "save-1", text: "Another message", images: [], editRevision: "qer_other",
        displacedDraft: { text: "The other tab's draft", images: [] },
      },
      draft: { text: "Changed in another tab", images: [] },
      error: "Not confirmed",
    };
    const otherTab = `other tab ${fixture.sessionId}`;
    const store = () => assert.equal(storeOwnQueuedEditRecovery(otherTab, edit.scope, other), true);
    /** The other tab's recovery is stored as it was, beside this tab's. */
    const assertStored = (own?: string) => {
      const isOther = (recovery: QueuedPromptEditRecovery) => recovery.edit.displacedDraft.text === "The other tab's draft";
      assert.deepEqual(edit.stored().filter(isOther), [other]);
      assert.deepEqual(edit.stored().filter((recovery) => !isOther(recovery)).map(({ draft }) => draft.text),
        own === undefined ? [] : [own]);
    };
    try {
      await clickQueuedEdit(fixture, "Edit Queued Message");
      await edit.type("Changed here");
      if (when === "before") store();
      await edit.leave();
      if (when === "after") store();
      assertStored("Changed here");
      await edit.comeBack();
      assert.equal(edit.composer(), "Changed here");
      assert.equal(edit.strip(), "Recovered Queued Message");
      if (next === "typed into") {
        await edit.type("Changed here and more");
        await edit.leave();
        assertStored("Changed here and more");
        await edit.comeBack();
        assert.equal(edit.composer(), "Changed here and more");
      } else {
        await edit.press("Dismiss Recovery");
        assertStored();
        assert.equal(edit.composer(), "Unsent");
        assert.equal(edit.strip(), undefined);
        // The other one is offered on the next visit, where it can be used or dismissed.
        await edit.leave();
        await edit.comeBack();
        assert.equal(edit.composer(), other.draft.text);
        assert.equal(edit.strip(), "Recovered Queued Message");
        await edit.press("Dismiss Recovery");
        assert.deepEqual(edit.stored(), []);
      }
      assert.deepEqual([edit.sent, edit.saved], [[], []]);
    } finally {
      clearDurableQueuedEditRecovery(edit.scope);
      await unmountFixture(fixture);
    }
  });
});

test("a recovery another tab stores while an unsaved queued edit is dismissed waits for the next visit, with what it set aside (#5423)", async () => {
  await withMicrophone(async (voice) => {
    const edit = await unsavedEditFixture(voice);
    const { fixture } = edit;
    const compact: QueuedPromptEditRecovery = {
      edit: {
        promptId: "queue-2", text: "Another message", images: [], editRevision: "qer_other",
        displacedDraft: { text: "The other tab's draft", images: [] }, displacedDraftStoredSeparately: true,
      },
      draft: { text: "Changed in another tab", images: [] },
      error: "Not confirmed",
    };
    const storage = localStorage;
    const useStorage = (value: Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">) =>
      Object.defineProperty(globalThis, "localStorage", { value, configurable: true, writable: true });
    try {
      await clickQueuedEdit(fixture, "Edit Queued Message");
      await edit.type("Changed here");
      await edit.leave();
      await edit.comeBack();
      // The other tab's attachment is in the message draft it stored.
      await saveComposerDraft(fixture.sessionId, "The other tab's draft", [submittedImage], fixture.instanceScope);
      let published = false;
      useStorage({
        get length() { return storage.length; },
        key: (index) => storage.key(index),
        getItem: (key) => storage.getItem(key),
        removeItem: (key) => storage.removeItem(key),
        setItem: (key, value) => {
          if (!published && value.includes('"kind":"tombstone"')) {
            published = true;
            saveDurableQueuedEditRecovery(edit.scope, compact);
          }
          storage.setItem(key, value);
        },
      });
      await edit.press("Dismiss Recovery");
      useStorage(storage);
      assert.equal(published, true);
      assert.equal(edit.composer(), "Unsent");
      assert.equal(edit.strip(), undefined);
      assert.deepEqual(loadDurableQueuedEditRecovery(edit.scope), compact);

      await edit.leave();
      await edit.comeBack();
      assert.equal(edit.composer(), "Changed in another tab");
      await edit.press("Dismiss Recovery");
      assert.equal(edit.composer(), "The other tab's draft");
      assert.equal(fixture.container.querySelectorAll(".attach-thumb").length, 1);
    } finally {
      useStorage(storage);
      clearDurableQueuedEditRecovery(edit.scope);
      await unmountFixture(fixture);
    }
  });
});

/** A recovered edit open here and in another tab, which can save or dismiss its own copy. */
async function sharedRecoveryFixture(voice: TestMicrophone) {
  const edit = await unsavedEditFixture(voice);
  await saveComposerDraft(edit.fixture.sessionId, "Unsent", [], edit.fixture.instanceScope);
  const recovered: QueuedPromptEditRecovery = {
    edit: {
      promptId: "queue-1", submissionId: "save-1", text: "Queued exact content", images: [], editRevision: "qer_exact",
      displacedDraft: { text: "Unsent", images: [] },
    },
    draft: { text: "Changed", images: [] },
    error: "Not confirmed",
  };
  assert.equal(saveDurableQueuedEditRecovery(edit.scope, recovered), true);
  const otherTab = `other tab ${edit.fixture.sessionId}`;
  ownStoredQueuedEditRecovery(otherTab, storedQueuedEditRecovery(edit.scope)!);
  const reload = async () => {
    await edit.fixture.fullReloadWithDraftLoader(loadComposerDraft);
    await flushAsyncWork(20);
  };
  await reload();
  assert.equal(edit.composer(), "Changed");
  const { error: _error, ...unconfirmed } = recovered;
  return {
    ...edit, reload,
    startSave: () => assert.equal(storeOwnQueuedEditRecovery(otherTab, edit.scope, unconfirmed), true),
    endSave: (outcome: string) => {
      if (outcome === "succeeds") clearQueuedEditRecovery(otherTab, edit.scope);
      else assert.equal(storeOwnQueuedEditRecovery(otherTab, edit.scope, { ...recovered, error: "Failed again" }), true);
    },
    dismiss: () => { clearQueuedEditRecovery(otherTab, edit.scope); },
  };
}

for (const how of ["typed", "dictated"]) for (const outcome of ["succeeds", "fails"]) for (const left of ["before the Save starts", "while it is pending", "after it ends"]) test(`text ${how} into a recovered edit survives a reload when another tab's Save of it ${outcome} and this tab was left ${left} (#5424)`, async () => {
  await withMicrophone(async (voice) => {
    const edit = await sharedRecoveryFixture(voice);
    const { fixture } = edit;
    try {
      if (how === "typed") await edit.type("Changed and more");
      else {
        await tapMic(fixture);
        voice.speak("and more");
        await tapMic(fixture);
        await dictationSettled(fixture);
      }
      assert.equal(edit.composer(), "Changed and more");
      if (left === "before the Save starts") await edit.leave();
      edit.startSave();
      if (left === "while it is pending") {
        await edit.leave();
        assert.deepEqual(edit.stored().map(({ draft, error }) => [draft.text, error]),
          [["Changed", undefined], ["Changed and more", "Not confirmed"]], "the tab that is saving keeps its own copy");
      }
      edit.endSave(outcome);
      if (left === "after it ends") await edit.leave();

      await edit.reload();
      const offered: Array<string | undefined> = [];
      while (edit.strip() === "Recovered Queued Message" && offered.length < 5) {
        offered.push(edit.composer());
        await edit.press("Dismiss Recovery");
        await edit.leave();
        await edit.comeBack();
      }
      assert.deepEqual(offered.sort(), outcome === "succeeds" ? ["Changed and more"] : ["Changed", "Changed and more"]);
      assert.equal(edit.composer(), "Unsent");
      assert.deepEqual([edit.sent, edit.saved], [[], []]);
    } finally {
      clearDurableQueuedEditRecovery(edit.scope);
      await unmountFixture(fixture);
    }
  });
});

for (const ended of ["saves", "dismisses"]) test(`a recovered edit another tab ${ended} does not come back from this tab's unchanged copy (#5424)`, async () => {
  await withMicrophone(async (voice) => {
    const edit = await sharedRecoveryFixture(voice);
    try {
      // Typed and taken back, so this copy says nothing the other tab's did not.
      await edit.type("Changed and more");
      await edit.type("Changed");
      if (ended === "saves") {
        edit.startSave();
        edit.endSave("succeeds");
      } else edit.dismiss();
      await edit.leave();
      await edit.reload();
      assert.equal(edit.strip(), undefined);
      assert.equal(edit.composer(), "Unsent");
      assert.deepEqual([edit.sent, edit.saved], [[], []]);
    } finally {
      clearDurableQueuedEditRecovery(edit.scope);
      await unmountFixture(edit.fixture);
    }
  });
});

test("a recovery still loading does not reopen over an edit canceled meanwhile (#5423)", async () => {
  await withMicrophone(async (voice) => {
    const edit = await unsavedEditFixture(voice);
    const { fixture } = edit;
    const compact = (text: string): QueuedPromptEditRecovery => ({
      edit: {
        promptId: "queue-2", text: "Another message", images: [], editRevision: "qer_other",
        displacedDraft: { text: "The other tab's draft", images: [] }, displacedDraftStoredSeparately: true,
      },
      draft: { text, images: [] },
      error: "Not confirmed",
    });
    const loading = deferred<ComposerDraft | null>();
    try {
      saveDurableQueuedEditRecovery(edit.scope, compact("Older"));
      await fixture.fullReloadWithDraftLoader(() => loading.promise);
      await flushAsyncWork(20);
      await clickQueuedEdit(fixture, "Edit Queued Message");
      assert.equal(edit.strip(), "Editing Queued Message");
      saveDurableQueuedEditRecovery(edit.scope, compact("Newer"));
      await clickQueuedEdit(fixture, "Cancel Edit");
      const message = edit.composer();
      loading.resolve({ text: "Unsent", images: [], updatedAt: 1 });
      await flushAsyncWork(20);
      assert.equal(edit.strip(), undefined);
      assert.equal(edit.composer(), message);
      assert.deepEqual(loadDurableQueuedEditRecovery(edit.scope), compact("Newer"));
      await edit.leave();
      await edit.comeBack();
      assert.equal(edit.composer(), "Newer");
    } finally {
      clearDurableQueuedEditRecovery(edit.scope);
      await unmountFixture(fixture);
    }
  });
});

test("words that arrive while a queued edit opens wait with the message it sets aside", async () => {
  await withMicrophone(async (voice) => {
    const reading = deferred<void>();
    const fixture = await dictationFixture(voice, "Unsent", oneQueuedMessage(() => reading.promise));
    let clean = () => {};
    voice.cleanup = new Promise((resolve) => { clean = resolve; });
    try {
      await tapMic(fixture);
      voice.speak("for the message");
      await tapMic(fixture);
      await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
      await clickQueuedEdit(fixture, "Edit Queued Message");
      clean();
      await flushAsyncWork(20);
      reading.resolve();
      await flushAsyncWork(20);
      assert.equal(fixture.composer.value, "Queued exact content");
      await clickQueuedEdit(fixture, "Cancel Edit");
      assert.equal(fixture.composer.value, "Unsent for the message");
      assert.equal((await loadComposerDraft(fixture.sessionId, fixture.instanceScope))?.text, "Unsent for the message");
    } finally {
      await unmountFixture(fixture);
    }
  });
});

for (const saved of [true, false]) test(`words for the message behind a queued edit whose Save is pending ${saved ? "join it once the Save succeeds" : "are offered if the Save fails"}`, async () => {
  await withMicrophone(async (voice) => {
    const saving = deferred<Awaited<ReturnType<ApiClient["editQueuedPrompt"]>>>();
    const options = oneQueuedMessage();
    const fixture = await dictationFixture(voice, "Unsent", { ...options, client: { ...options.client, editQueuedPrompt: () => saving.promise } });
    const offered: string[] = [];
    const leave = dictationStore.onNotice((notice) => { if (notice.kind === "ready") offered.push(notice.text); });
    offered.length = 0;
    let clean = () => {};
    voice.cleanup = new Promise((resolve) => { clean = resolve; });
    const cancelRecovery = async () => {
      const button = [...fixture.container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.textContent === "Dismiss Recovery");
      assert.ok(button);
      await act(async () => { button.click(); });
      await flushAsyncWork();
    };
    try {
      await tapMic(fixture);
      voice.speak("for the message");
      await clickQueuedEdit(fixture, "Edit Queued Message");
      await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
      await act(async () => { fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Save Queued Message"]')!.click(); });
      await flushAsyncWork();
      clean();
      await flushAsyncWork(20);
      if (saved) saving.resolve({ prompt: { promptId: "queue-1", text: "Queued exact content", images: [], editRevision: "qer_2" } } as never);
      else saving.reject(new Error("The request timed out."));
      await flushAsyncWork(20);
      if (!saved) await cancelRecovery();
      const message = saved ? "Unsent for the message" : "Unsent";
      await waitForSettled(() => fixture.composer.value === message, "the message never came back");
      assert.deepEqual(offered, saved ? [] : ["for the message"]);
    } finally {
      leave();
      clean();
      await unmountFixture(fixture);
    }
  });
});

for (const known of [true, false]) test(`words for a message that left the screen are offered when a recovered queued edit has set it aside${known ? "" : ", even before the account is known"}`, async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice, "Unsent", known ? {} : { client: { getIdentity: () => new Promise(() => {}) } });
    const scope = {
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.sessionId,
    };
    const offered: string[] = [];
    const leave = dictationStore.onNotice((notice) => { if (notice.kind === "ready") offered.push(notice.text); });
    offered.length = 0;
    let clean = () => {};
    voice.cleanup = new Promise((resolve) => { clean = resolve; });
    try {
      await tapMic(fixture);
      voice.speak("for the message");
      await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, async () => null);
      await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
      assert.equal(saveDurableQueuedEditRecovery(scope, {
        edit: {
          promptId: "queue-1", submissionId: "save-1", text: "Original", images: [], editRevision: "qer_1",
          displacedDraft: { text: "Unsent", images: [] },
        },
        draft: { text: "Recovered edit", images: [] },
        error: "Not confirmed",
      }), true);
      clean();
      await waitForSettled(() => offered.length > 0, "the words were never offered");
      assert.deepEqual(offered, ["for the message"]);
      assert.equal((await loadComposerDraft(fixture.sessionId, fixture.instanceScope))?.text.includes("for the message") ?? false, false);
    } finally {
      leave();
      clean();
      clearDurableQueuedEditRecovery(scope);
      await unmountFixture(fixture);
    }
  });
});

/** What another tab does to the recovered edit while its words are on their way. */
const recoveredEditFates = {
  "left alone": "are offered, and its stored copy stays",
  "left alone, while this tab's own copy is reopened here": "join it",
  "dismissed": "are offered, and it stays dismissed",
  "saved again": "are offered, not lost with it",
  "replaced by a later edit of the message": "are offered, not added to the later edit",
  "replaced by a later edit of the message, then reopened here": "are offered, not added to the later edit",
  "replaced by a later edit of the message, while this tab's own copy is reopened here": "are offered, and the later edit stays",
  "dismissed, while this tab's own copy is reopened here": "are offered, and it stays dismissed",
  "saved again, while this tab's own copy is reopened here": "are offered, and it stays saved",
  "saved again and restored in a third tab, while this tab's own copy is reopened here": "are offered, and it stays saved",
};
for (const [fate, outcome] of Object.entries(recoveredEditFates)) test(`words for a recovered queued edit that left the screen and is ${fate} ${outcome}`, async () => {
  await withMicrophone(async (voice) => {
    const offered: string[] = [];
    const leave = dictationStore.onNotice((notice) => { if (notice.kind === "ready") offered.push(notice.text); });
    offered.length = 0;
    const fixture = await dictationFixture(voice);
    const scope = {
      instanceScope: fixture.instanceScope,
      accountKey: queuedEditRecoveryAccountKey("org-1", "user-1"),
      sessionId: fixture.alternateSessionId,
    };
    let clean = () => {};
    const recovery = (submissionId: string, text: string) => ({
      edit: { promptId: "queue-1", submissionId, text: "Original", images: [], editRevision: "qer_1", displacedDraft: { text: "", images: [] } },
      draft: { text, images: [] },
    });
    try {
      assert.equal(saveDurableQueuedEditRecovery(scope, { ...recovery("save-1", "Recovered edit"), error: "Not confirmed" }), true);
      await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, async () => null);
      await flushAsyncWork();
      assert.equal(fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value, "Recovered edit");
      voice.cleanup = new Promise((resolve) => { clean = resolve; });
      await tapMic(fixture);
      voice.speak("and more");
      await fixture.rerenderSessionWithDraftLoader(fixture.sessionId, async () => null);
      await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
      // This tab's own copy stays, as it does when another tab changes the stored one.
      const joins = outcome === "join it";
      let expected: string | undefined = "Recovered edit";
      if (fate.startsWith("saved again")) {
        assert.equal(saveDurableQueuedEditRecovery(scope, {
          ...recovery("save-1", expected),
          // A tab that restores the edit during the Save can store this with it.
          ...(fate.includes("third tab")
            ? { error: "The prior queued message edit outcome was not recorded. Check the current queue before retrying." } : {}),
        }), true);
      } else if (!fate.startsWith("left alone")) {
        expected = undefined;
        assert.equal(clearDurableQueuedEditRecovery(scope), true);
      }
      if (fate.startsWith("replaced")) {
        expected = "Later edit";
        assert.equal(saveDurableQueuedEditRecovery(scope, { ...recovery("save-2", expected), error: "Not confirmed" }), true);
      }
      const composer = () => fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value;
      let shown: string | undefined;
      if (fate.endsWith("reopened here")) {
        const own = fate.includes("own copy");
        // This tab keeps only so many copies of its own.
        if (!own) clearRuntimeQueuedEditRecoveriesForInstance(fixture.instanceScope);
        await fixture.rerenderSessionWithDraftLoader(fixture.alternateSessionId, async () => null);
        await flushAsyncWork();
        shown = own ? "Recovered edit" : expected;
        assert.equal(composer(), shown);
      }
      clean();
      await waitForSettled(() => offered.length > 0 || composer() === "Recovered edit and more", "the words never arrived");
      if (joins) shown = expected = "Recovered edit and more";
      if (fate.endsWith("reopened here")) {
        assert.equal(composer(), shown);
        // The other tab's Save succeeds.
        if (fate.startsWith("saved again")) {
          expected = undefined;
          clearDurableQueuedEditRecovery(scope);
        }
        // Leaving stores what the composer changed.
        await fixture.rerenderSessionWithDraftLoader(fixture.sessionId, async () => null);
        await flushAsyncWork();
      }
      assert.equal(loadDurableQueuedEditRecovery(scope)?.draft.text, expected);
      assert.deepEqual(offered, joins ? [] : ["and more"]);
    } finally {
      leave();
      clean();
      await unmountFixture(fixture);
    }
  });
});

test("Edit as a New Turn ends the dictation that was writing the draft it replaces (#2193)", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice, "", { mainEventPayloads: EDITABLE_TURN });
    try {
      await flushAsyncWork(25);
      await tapMic(fixture);
      voice.speak("for the old draft");
      await clickEdit(fixture);
      assert.equal(fixture.composer.value, "original prompt");
      assert.equal(micName(fixture), "Dictate");
      await waitForSettled(() => voice.log.at(-1) === "clean up", "cleanup never ran");
      await flushAsyncWork(20);
      assert.equal(fixture.composer.value, "original prompt", "the copied message is left alone");
      assert.equal(voice.live, 0);
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("a tap that starts dictation from a focused left-group control moves focus to the mic, where Escape still stops it (#2193)", async () => {
  await withMicrophone(async (voice) => {
    const fixture = await dictationFixture(voice, "", {
      sessionPatch: { model: "gpt-5.5", effort: "high", permissionMode: "default" },
    });
    try {
      // Closing Model Settings returns focus to its chip, which the strip is about to replace.
      const chip = fixture.container.querySelector<HTMLButtonElement>(".model-settings-menu > .cbar-trigger");
      assert.ok(chip);
      await act(async () => chip.focus());
      assert.ok(chip.ownerDocument.activeElement === chip);
      await tapMic(fixture);
      const mic = micButton(fixture);
      assert.equal(mic.getAttribute("aria-pressed"), "true");
      assertNoDomNode(fixture.container.querySelector(".cbar-left"), "the strip replaced the left group");
      assert.ok(mic.ownerDocument.activeElement === mic, "focus moved to the mic, which stays");

      await act(async () => { fireDomEvent.keyDown(mic, { key: "Escape" }); });
      assert.equal(mic.getAttribute("aria-pressed"), "false", "Escape still reaches dictation");
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("a draft that changed under a phone's side panel sheet is grown to fit when the sheet closes (#2843)", { timeout: 5_000 }, async () => {
  // The sheet hides the composer rather than unmounting it, so a hidden textarea has no width to
  // measure, in browsers without `field-sizing: content`; revealing it has to grow it again.
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px"), media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const prototype = domWindow.HTMLTextAreaElement.prototype;
  const descriptors = ["clientWidth", "scrollHeight"].map((name) =>
    [name, Object.getOwnPropertyDescriptor(prototype, name)] as const);
  Object.defineProperty(prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLTextAreaElement) { return this.closest<HTMLElement>(".composer")?.hidden ? 0 : 800; },
  });
  Object.defineProperty(prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLTextAreaElement) { return this.value.split("\n").length * 40; },
  });
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, { rightPanelMode: "launcher" });
  try {
    const composer = () => fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")!;
    assert.equal(composer().closest<HTMLElement>(".composer")?.hidden, true, "the sheet hides the composer");
    await resolveDraft(draft, "line one\nline two\nline three\nline four");
    await act(async () => { flushFrames(); });
    assert.equal(composer().value, "line one\nline two\nline three\nline four");
    assert.notEqual(composer().style.height, "160px", "a hidden composer cannot be measured");

    await fixture.setRightPanelOpen(false);
    await act(async () => { flushFrames(); });
    assert.equal(composer().closest<HTMLElement>(".composer")?.hidden, false);
    assert.equal(composer().style.height, "160px", "revealed, the draft is shown at its full height");
  } finally {
    await unmountFixture(fixture);
    domWindow.matchMedia = priorMatchMedia;
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(prototype, name, descriptor);
      else delete (prototype as unknown as Record<string, unknown>)[name];
    }
  }
});

test("a phone's terminal sheet takes the composer's place and hands it back with its draft (#2866)", { timeout: 5_000 }, async () => {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px"), media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  try {
    const composer = () => fixture.container.querySelector<HTMLElement>(".composer")!;
    const input = () => fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")!;
    await resolveDraft(draft, "check the failing total");
    assert.equal(composer().hidden, false);

    await fixture.setTerminalOpen(true);
    assert.equal(composer().hidden, true, "the open terminal hides every composer control");
    assert.equal(input().value, "check the failing total", "the composer stays mounted with its draft");

    await fixture.setTerminalOpen(false);
    assert.equal(composer().hidden, false, "hiding the terminal brings the composer back");
    assert.equal(input().value, "check the failing total");

  } finally {
    await unmountFixture(fixture);
    domWindow.matchMedia = priorMatchMedia;
  }
  // Wider than a phone, the dock sits under the composer and hides nothing.
  const desktop = await mountFixture(deferred<ComposerDraft | null>());
  try {
    await desktop.setTerminalOpen(true);
    assert.equal(desktop.container.querySelector<HTMLElement>(".composer")?.hidden, false);
  } finally {
    await unmountFixture(desktop);
  }
});

test("inserting a side-chat response restores an expanded side panel so the draft shows (#2845)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const child = session("side-chat-expanded-child");
  const relation: SideChatView = { parentSessionId: "unused-by-panel", session: child, createdAt: 1 };
  const response: SessionEvent = {
    id: 1,
    sessionId: child.id,
    seq: 1,
    ts: 2,
    payload: { kind: "agent_message", text: "side-chat answer", final: true },
  };
  const expanded = { calls: [] as boolean[] };
  const fixture = await mountFixture(draft, {
    rightPanelMode: "sidechat",
    rightPanelExpanded: expanded,
    client: {
      sideChat: async () => ({ sideChat: relation }),
      session: async (id: string) => ({ session: id === child.id ? child : session(id) }),
      getSessionEventPage: async () => ({ events: [response], eventEpoch: 0, nextAfter: 1, cacheComplete: true }),
    },
  });
  try {
    await resolveDraft(draft, "");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    assert.equal(fixture.container.querySelector<HTMLElement>("#right-panel")?.dataset.presentation, "expanded");
    const insert = fixture.container.querySelector('button[aria-label="Insert into Draft"]') as HTMLButtonElement;
    assert.ok(insert);
    await act(async () => insert.click());
    assert.deepEqual(expanded.calls, [false], "Insert restores the panel beside the chat");
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "side-chat answer");
  } finally {
    await unmountFixture(fixture);
  }
});

test("inserting a side-chat response on a phone hides the terminal that took the composer's place (#2866)", async () => {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px"), media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const draft = deferred<ComposerDraft | null>();
  const child = session("side-chat-phone-terminal-child");
  const relation: SideChatView = { parentSessionId: "unused-by-panel", session: child, createdAt: 1 };
  const response: SessionEvent = {
    id: 1,
    sessionId: child.id,
    seq: 1,
    ts: 2,
    payload: { kind: "agent_message", text: "side-chat answer", final: true },
  };
  const hideTerminalCalls: number[] = [];
  const fixture = await mountFixture(draft, {
    rightPanelMode: "sidechat",
    hideTerminalCalls,
    client: {
      sideChat: async () => ({ sideChat: relation }),
      session: async (id: string) => ({ session: id === child.id ? child : session(id) }),
      getSessionEventPage: async () => ({ events: [response], eventEpoch: 0, nextAfter: 1, cacheComplete: true }),
    },
  });
  try {
    await resolveDraft(draft, "");
    await fixture.setTerminalOpen(true);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const insert = fixture.container.querySelector('button[aria-label="Insert into Draft"]') as HTMLButtonElement;
    assert.ok(insert);
    await act(async () => insert.click());
    assert.equal(hideTerminalCalls.length, 1, "Insert hides the terminal so the draft can show");
    await act(async () => { flushFrames(); });
    assert.equal(fixture.composer.value, "side-chat answer");
  } finally {
    await unmountFixture(fixture);
    domWindow.matchMedia = priorMatchMedia;
  }
});

/** Each composer-directed action on a phone with the terminal open (#2866). */
async function withPhoneTerminal(
  options: FixtureOptions,
  run: (fixture: Fixture, hideTerminalCalls: number[]) => Promise<void>,
) {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px"), media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const hideTerminalCalls: number[] = [];
  const draft = deferred<ComposerDraft | null>();
  // No focus intent: only the action under test may ask for the composer.
  const fixture = await mountFixture(draft, { composerFocusIntent: null, ...options, hideTerminalCalls });
  try {
    await resolveDraft(draft, "");
    await fixture.setTerminalOpen(true);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    assert.equal(fixture.container.querySelector<HTMLElement>(".composer")?.hidden, true);
    await run(fixture, hideTerminalCalls);
  } finally {
    await unmountFixture(fixture);
    domWindow.matchMedia = priorMatchMedia;
  }
}

test("a question answered in the composer stays on the dock under a phone's terminal, and Answer hides the terminal (#2866)", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  await withPhoneTerminal({}, async (fixture, hideTerminalCalls) => {
    await fixture.pushSession({
      pendingApproval: {
        requestId: "ask-under-terminal",
        title: "Choose a target",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Choose a target", options: [{ label: "Staging" }] }],
      },
    });
    await act(async () => { flushFrames(); });
    const answer = [...fixture.container.querySelectorAll<HTMLButtonElement>(".request-dock button")]
      .find((button) => button.textContent?.trim() === "Answer");
    assert.ok(answer, "the question keeps its card, with Answer, while the composer is hidden");

    await act(async () => { answer.click(); });
    await act(async () => { flushFrames(); });
    assert.equal(hideTerminalCalls.length, 1, "Answer hides the terminal");
    assert.equal(fixture.container.querySelector<HTMLElement>(".composer")?.hidden, false);
    const field = fixture.container.querySelector<HTMLInputElement>(".composer-answer-input");
    assert.ok(field, "the answer field shows in the composer");
    assert.equal(field.ownerDocument.activeElement, field, "and takes focus");
  });
});

test("Jump to Question reaches the dock, not the hidden answer, when a phone session opens under its terminal (#2866)", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  try {
    await withPhoneTerminal({ terminalOpen: true, sessionPatch: { pendingApproval: answerModeQuestion("ask-jump") } },
      async (fixture) => {
        await act(async () => { flushFrames(); });
        let revealed = false;
        await act(async () => { revealed = focusSessionRequest(fixture.sessionId, "ask-jump"); });
        await act(async () => { flushFrames(); });
        assert.equal(revealed, true);
        const focused = fixture.container.ownerDocument.activeElement as HTMLElement | null;
        assert.ok(focused?.closest(".request-dock"), "focus lands on the question's dock card");
        assertNoDomNode(focused?.closest(".composer") ?? null, "not in the hidden composer");
      });
  } finally {
    setQuestionResponseStyle("interactive", domWindow as never);
  }
});

test("Edit as a New Turn on a phone hides the terminal and shows the copy in the composer (#2866)", { timeout: 5_000 }, async () => {
  await withPhoneTerminal({ mainEventPayloads: EDITABLE_TURN }, async (fixture, hideTerminalCalls) => {
    const edit = fixture.container.querySelector('button[aria-label="Edit as a New Turn"]') as HTMLButtonElement | null;
    assert.ok(edit);
    await act(async () => { edit.click(); });
    await act(async () => {
      flushFrames();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });
    assert.equal(hideTerminalCalls.length, 1, "editing a message hides the terminal");
    assert.equal(fixture.container.querySelector<HTMLElement>(".composer")?.hidden, false);
    assert.equal(fixture.composer.value, "original prompt");
  });
});

test("the reader's keys are off while an expanded side panel hides the reader (#2845)", { timeout: 5_000 }, async () => {
  for (const expanded of [false, true]) {
    const draft = deferred<ComposerDraft | null>();
    const fixture = await mountFixture(draft, {
      rightPanelMode: "launcher",
      ...(expanded ? { rightPanelExpanded: { calls: [] } } : {}),
    });
    try {
      await resolveDraft(draft, "");
      await act(async () => { flushFrames(); });
      const reader = fixture.container.querySelector<HTMLElement>(".detail-scroll")!;
      let scrolled = 0;
      reader.scrollBy = (() => { scrolled += 1; }) as typeof reader.scrollBy;
      await act(async () => { reader.focus(); });
      await act(async () => {
        reader.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "j", bubbles: true }) as never);
        flushFrames();
      });
      assert.equal(scrolled, expanded ? 0 : 1, expanded ? "J reads nothing it cannot show" : "J scrolls beside a docked panel");
    } finally {
      await unmountFixture(fixture);
    }
  }
});

test("expanding the side panel over the composer ends dictation (#2845)", async () => {
  await withMicrophone(async (voice) => {
    const expanded = { calls: [] as boolean[], value: false };
    const fixture = await dictationFixture(voice, "", {
      rightPanelMode: "launcher",
      rightPanelExpanded: expanded,
    });
    try {
      await act(async () => fixture.composer.focus());
      await tapMic(fixture);
      assert.equal(voice.live, 1);

      expanded.value = true;
      await fixture.setMode("expanded");
      assert.equal(micButton(fixture).getAttribute("aria-pressed"), "false", "dictation ends when the panel hides the composer");
      await dictationSettled(fixture);
      assert.equal(voice.live, 0);
    } finally {
      await unmountFixture(fixture);
    }
  });
});

test("Session Tools loads the job inventory a compact session leaves out, and counts it once it lands (#2844)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const requests: Array<Deferred<{ session: SessionView }>> = [];
  const fixture = await mountFixture(draft, {
    rightPanelMode: "launcher",
    runnerProtocolVersion: 99,
    sessionPatch: { backgroundWorkTracking: "managed", backgroundJobsAvailable: true },
    client: {
      session: async () => {
        const request = deferred<{ session: SessionView }>();
        requests.push(request);
        return request.promise;
      },
    },
  });
  const fact = () => fixture.container.querySelector('.session-tools [data-tool="background"] .row-sub')?.textContent;
  try {
    await flushAsyncWork();
    assert.ok(requests.length >= 1, "the list asks for the omitted inventory");
    assert.equal(fact(), "Checking background jobs…", "known history is never reported as empty");
    await act(async () => {
      for (const request of requests) request.resolve({ session: detailedBackgroundSession(fixture.sessionId) });
      await Promise.all(requests.map((request) => request.promise));
    });
    await flushAsyncWork();
    assert.equal(fact(), "0 of 1 job running");
  } finally {
    await unmountFixture(fixture);
  }
});

test("choosing Background Work from Session Tools while the inventory loads keeps that load and shows it (#2844)", async () => {
  const draft = deferred<ComposerDraft | null>();
  const requests: Array<Deferred<{ session: SessionView }>> = [];
  const fixture = await mountFixture(draft, {
    rightPanelMode: "launcher",
    rightPanelFollowsSetMode: true,
    runnerProtocolVersion: 99,
    sessionPatch: { backgroundWorkTracking: "managed", backgroundJobsAvailable: true },
    client: {
      session: async () => {
        const request = deferred<{ session: SessionView }>();
        requests.push(request);
        return request.promise;
      },
    },
  });
  try {
    await flushAsyncWork();
    assert.equal(requests.length, 1, "Session Tools asks for the inventory once");
    const row = fixture.container.querySelector<HTMLButtonElement>('.session-tools [data-tool="background"]');
    assert.ok(row, "the list offers Background Work");
    await act(async () => row.click());
    // The fixture's panel state takes the mode when the session view next renders; a title change
    // renders it (#2872 leaves streaming-only changes such as updatedAt quiet).
    await fixture.pushSession({ title: "Composer Focus Fixture, Renamed" });
    await flushAsyncWork();
    // Loading shows nothing new for 300ms, then skeleton rows; never the empty state (#2858).
    assert.ok(fixture.container.querySelector(".background-work-panel"), "Background Work is shown");
    assert.doesNotMatch(fixture.container.textContent ?? "", /No Background Work/);
    assert.equal(requests.length, 1, "moving to Background Work keeps the load in flight rather than starting another");
    await act(async () => {
      requests[0]!.resolve({ session: detailedBackgroundSession(fixture.sessionId) });
      await requests[0]!.promise;
    });
    await flushAsyncWork();
    assert.match(fixture.container.textContent ?? "", /Agent Job 04d2e1/, "the answer that was in flight lands");
    assertNoDomNode(fixture.container.querySelector(".background-work-skeleton"));
  } finally {
    await unmountFixture(fixture);
  }
});

for (const leave of ["closing and reopening the panel", "remounting the session"] as const) {
  test(`an inventory answer cancelled by ${leave} never replaces fresher session data (#2844)`, async () => {
    const draft = deferred<ComposerDraft | null>();
    const requests: Array<Deferred<{ session: SessionView }>> = [];
    const fixture = await mountFixture(draft, {
      rightPanelMode: "launcher",
      runnerProtocolVersion: 99,
      sessionPatch: { backgroundWorkTracking: "managed", backgroundJobsAvailable: true },
      client: {
        session: async () => {
          const request = deferred<{ session: SessionView }>();
          requests.push(request);
          return request.promise;
        },
      },
    });
    try {
      await flushAsyncWork();
      assert.equal(requests.length, 1);
      if (leave === "closing and reopening the panel") {
        await fixture.setRightPanelOpen(false);
        await fixture.setRightPanelOpen(true);
      } else {
        await fixture.remountWithDraftLoader(() => Promise.resolve(null));
      }
      await flushAsyncWork();
      assert.equal(requests.length, 2, "coming back asks again");
      await fixture.pushSession({ title: "Fresh Title" });
      await act(async () => {
        requests[0]!.resolve({ session: { ...detailedBackgroundSession(fixture.sessionId), title: "Stale Title" } });
        await requests[0]!.promise;
      });
      await flushAsyncWork();
      assert.doesNotMatch(fixture.container.textContent ?? "", /Stale Title/, "the cancelled answer is dropped");
      assert.match(fixture.container.textContent ?? "", /Fresh Title/);
    } finally {
      await unmountFixture(fixture);
    }
  });
}

test("on a touch phone the form's Something Else opens Answer Mode on a growing field, and leaving it brings the card back (#4714)", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("interactive", domWindow as never);
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query === TOUCH_PHONE_MEDIA,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  const questions = [{
    id: "next",
    question: "The child hasn't started yet. What should I do?",
    options: [{ label: "Check the runner" }, { label: "Keep waiting" }],
    allowOther: true,
  }];
  const questionCount = () => ({
    cards: fixture.container.querySelectorAll(".request-dock .question-card").length,
    answers: fixture.container.querySelectorAll(".composer-answer").length,
  });
  try {
    await resolveDraft(draft, "kept message draft");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });
    await fixture.pushEvent({ kind: "question_request", requestId: "ask-own", questions });
    await fixture.pushSession({
      pendingApproval: { requestId: "ask-own", title: questions[0]!.question, options: [], kind: "question", questions },
    });
    await act(async () => { flushFrames(); });
    assert.deepEqual(questionCount(), { cards: 1, answers: 0 }, "the form waits on its card");
    assert.ok(fixture.container.querySelector(".request-dock .question-style-interactive"));

    const somethingElse = [...fixture.container.querySelectorAll<HTMLElement>(".request-dock .choice-row")]
      .find((row) => row.querySelector(".choice-row-title")?.textContent === "Something Else…")
      ?.querySelector<HTMLInputElement>("input");
    assert.ok(somethingElse);
    await act(async () => {
      somethingElse.click();
      flushFrames();
    });
    assert.deepEqual(questionCount(), { cards: 0, answers: 1 }, "Something Else is typed in the composer alone");
    const field = fixture.container.querySelector<HTMLTextAreaElement>(".composer-answer-input");
    assert.ok(field);
    assert.equal(field.tagName, "TEXTAREA", "the growing field, chosen in the same press");
    assert.equal(field.ownerDocument.activeElement, field, "the field takes the focus, so the keyboard opens for it");
    assert.equal(fixture.container.querySelector(".composer-answer .answer-own")?.textContent, "Something Else");
    assertNoDomNode(fixture.container.querySelector(".composer-input"), "the message draft waits behind Answer Mode");

    await act(async () => {
      field.value = "I restarted it. Check again first.";
      fireDomEvent.change(field, { target: { value: field.value } } as never);
    });
    await act(async () => {
      fixture.container.querySelector<HTMLButtonElement>('.answer-head .icon-btn[aria-label="Exit Answer Mode"]')!.click();
      flushFrames();
    });
    assert.deepEqual(questionCount(), { cards: 1, answers: 0 }, "leaving Answer Mode brings the card back");
    assert.equal(fixture.container.querySelector(".request-dock .question-handoff")?.textContent,
      "I restarted it. Check again first.", "with Something Else's answer so far");
    assert.equal(fixture.container.querySelector<HTMLTextAreaElement>(".composer-input")?.value, "kept message draft",
      "and the message draft is untouched");
  } finally {
    await unmountFixture(fixture);
    domWindow.matchMedia = priorMatchMedia;
  }
});

test("on a touch phone resolving a dock request or Answer Mode question focuses the transcript without expanding the composer (#5083)", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("interactive", domWindow as never);
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query === TOUCH_PHONE_MEDIA || query === "(max-width: 760px)",
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  const transcript = () => fixture.container.querySelector<HTMLElement>(".detail-scroll")!;
  const box = () => fixture.container.querySelector<HTMLElement>(".composer-box")!;
  try {
    await resolveDraft(draft, "");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });

    // 1. Dock request resolution moves focus to Session Activity and leaves the composer collapsed.
    await fixture.pushSession({
      status: "input_required",
      pendingApproval: {
        requestId: "perm-touch-1",
        title: "Run tests",
        kind: "permission",
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    });
    await act(async () => { flushFrames(); });
    const allow = fixture.container.querySelector<HTMLButtonElement>(".request-dock .request-card-foot button");
    assert.ok(allow);
    await act(async () => { allow.focus(); });
    await fixture.pushSession({ status: "running", pendingApproval: null });
    await act(async () => { flushFrames(); });
    assert.equal(domWindow.document.activeElement, transcript(), "touch dock resolution focuses Session Activity");
    assert.equal(box().classList.contains("idle-collapsed"), true, "idle composer stays collapsed on touch phones");

    // 2. Answer Mode question resolution (including touch-phone Something Else handoff) focuses Session Activity.
    const questions = [{
      id: "next",
      question: "How should we proceed?",
      options: [{ label: "Continue" }, { label: "Pause" }],
      allowOther: true,
    }];
    await fixture.pushEvent({ kind: "question_request", requestId: "ask-touch-1", questions });
    await fixture.pushSession({
      status: "input_required",
      pendingApproval: { requestId: "ask-touch-1", title: questions[0]!.question, options: [], kind: "question", questions },
    });
    await act(async () => { flushFrames(); });
    const expandStrip = fixture.container.querySelector<HTMLButtonElement>(".request-dock .dock-strip-expand");
    if (expandStrip) await act(async () => { expandStrip.click(); flushFrames(); });
    const somethingElse = [...fixture.container.querySelectorAll<HTMLElement>(".request-dock .choice-row")]
      .find((row) => row.querySelector(".choice-row-title")?.textContent === "Something Else…")
      ?.querySelector<HTMLInputElement>("input");
    assert.ok(somethingElse);
    await act(async () => { somethingElse.click(); flushFrames(); });
    const answerField = fixture.container.querySelector<HTMLTextAreaElement>(".composer-answer-input");
    assert.ok(answerField);
    assert.equal(domWindow.document.activeElement, answerField);

    await fixture.pushSession({ status: "running", pendingApproval: null });
    await act(async () => { flushFrames(); });
    assert.equal(domWindow.document.activeElement, transcript(), "touch Answer Mode resolution focuses Session Activity");
    assert.equal(box().classList.contains("idle-collapsed"), true, "composer returns to collapsed capsule on touch phones");
  } finally {
    await unmountFixture(fixture);
    domWindow.matchMedia = priorMatchMedia;
  }
});

test("on a touch phone deferred Answer Mode submit and dismiss focus the transcript while preserving explicit exit and deliberate outside focus (#5083)", { timeout: 5_000 }, async () => {
  setQuestionResponseStyle("composer", domWindow as never);
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query === TOUCH_PHONE_MEDIA || query === "(max-width: 760px)",
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  let answerDeferred = deferred<SessionView>();
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft, {
    client: {
      answerQuestion: async () => answerDeferred.promise,
    },
  });
  const transcript = () => fixture.container.querySelector<HTMLElement>(".detail-scroll")!;
  const box = () => fixture.container.querySelector<HTMLElement>(".composer-box")!;
  const questions = [{
    id: "next",
    question: "How should we proceed?",
    options: [{ label: "Continue" }, { label: "Pause" }],
    allowOther: true,
  }];
  const openQuestion = async (requestId: string) => {
    await fixture.pushSession({
      status: "input_required",
      pendingApproval: { requestId, title: questions[0]!.question, options: [], kind: "question", questions },
    });
    await act(async () => { flushFrames(); });
  };
  try {
    await resolveDraft(draft, "");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });

    // 1. Deferred Submit Answers via Something Else + Enter while busy disables the focused answer field.
    answerDeferred = deferred<SessionView>();
    await openQuestion("ask-touch-submit-1");
    const somethingElse = [...fixture.container.querySelectorAll<HTMLElement>(".composer-answer .choice-row")]
      .find((row) => row.querySelector(".choice-row-title")?.textContent === "Something Else…")
      ?.querySelector<HTMLInputElement>("input");
    assert.ok(somethingElse);
    await act(async () => {
      somethingElse.click();
      flushFrames();
    });
    const submitField = fixture.container.querySelector<HTMLTextAreaElement>(".composer-answer-input")!;
    assert.equal(submitField.tagName, "TEXTAREA");
    await act(async () => {
      submitField.focus();
      fireDomEvent.change(submitField, { target: { value: "Use the staging build" } });
      flushFrames();
    });
    await act(async () => {
      submitField.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as never);
      flushFrames();
    });
    assert.equal(fixture.container.querySelector(".composer-answer")?.getAttribute("aria-busy"), "true");
    assert.equal(submitField.disabled, true);
    await act(async () => {
      answerDeferred.resolve({ ...session(fixture.sessionId), status: "running", pendingApproval: null });
      await answerDeferred.promise;
      await Promise.resolve();
      flushFrames();
    });
    assert.equal(domWindow.document.activeElement, transcript(), "deferred Submit focuses Session Activity");
    assert.equal(box().classList.contains("idle-collapsed"), true, "composer collapses after deferred Submit");

    // 2. Deferred Dismiss while the answer field holds focus.
    answerDeferred = deferred<SessionView>();
    await openQuestion("ask-touch-dismiss-1");
    const dismissField = fixture.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(".composer-answer-input")!;
    const dismissButton = [...fixture.container.querySelectorAll<HTMLButtonElement>(".composer-answer button")]
      .find((button) => button.textContent?.trim() === "Dismiss");
    assert.ok(dismissButton);
    await act(async () => {
      dismissField.focus();
      dismissButton.click();
      flushFrames();
    });
    assert.equal(fixture.container.querySelector(".composer-answer")?.getAttribute("aria-busy"), "true");
    assert.equal(dismissField.disabled, true);
    await act(async () => {
      answerDeferred.resolve({ ...session(fixture.sessionId), status: "running", pendingApproval: null });
      await answerDeferred.promise;
      await Promise.resolve();
      flushFrames();
    });
    assert.equal(domWindow.document.activeElement, transcript(), "deferred Dismiss focuses Session Activity");
    assert.equal(box().classList.contains("idle-collapsed"), true, "composer collapses after deferred Dismiss");

    // 3. Explicit Exit Answer Mode still focuses the ordinary composer textarea.
    await openQuestion("ask-touch-exit-1");
    const exitButton = fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Exit Answer Mode"]');
    assert.ok(exitButton);
    await act(async () => {
      exitButton.click();
      flushFrames();
    });
    assert.equal(domWindow.document.activeElement, fixture.container.querySelector(".composer-input"),
      "explicit Exit Answer Mode still focuses the ordinary composer");
    await fixture.pushSession({ status: "running", pendingApproval: null });
    await act(async () => { flushFrames(); });

    // 4. Focus deliberately moved outside Answer Mode while the response is in flight is preserved.
    answerDeferred = deferred<SessionView>();
    await openQuestion("ask-touch-outside-1");
    const outsideField = fixture.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(".composer-answer-input")!;
    await act(async () => {
      outsideField.focus();
      fireDomEvent.change(outsideField, { target: { value: "Continue" } });
      flushFrames();
    });
    await act(async () => {
      outsideField.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as never);
      flushFrames();
    });
    assert.equal(fixture.container.querySelector(".composer-answer")?.getAttribute("aria-busy"), "true");
    const headerButton = fixture.container.querySelector<HTMLButtonElement>("header.session-bar button");
    assert.ok(headerButton);
    await act(async () => {
      headerButton.focus();
      answerDeferred.resolve({ ...session(fixture.sessionId), status: "running", pendingApproval: null });
      await answerDeferred.promise;
      await Promise.resolve();
      flushFrames();
    });
    assert.equal(domWindow.document.activeElement, headerButton,
      "deliberate focus moved outside Answer Mode while in flight is preserved");
  } finally {
    await unmountFixture(fixture);
    setQuestionResponseStyle("interactive", domWindow as never);
    domWindow.matchMedia = priorMatchMedia;
  }
});

test("on a landscape touch phone resolving a request focuses Session Activity and collapses the idle composer (#5083)", { timeout: 5_000 }, async () => {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: query === "(hover: none) and (pointer: coarse)" ||
      query === "(max-width: 1099px) and (max-height: 760px) and (pointer: coarse)",
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as never;
  const draft = deferred<ComposerDraft | null>();
  const fixture = await mountFixture(draft);
  const transcript = () => fixture.container.querySelector<HTMLElement>(".detail-scroll")!;
  const box = () => fixture.container.querySelector<HTMLElement>(".composer-box")!;
  try {
    await resolveDraft(draft, "");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushFrames();
    });
    await fixture.pushSession({
      status: "input_required",
      pendingApproval: {
        requestId: "perm-landscape-1",
        title: "Run tests",
        kind: "permission",
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    });
    await act(async () => { flushFrames(); });
    const allow = fixture.container.querySelector<HTMLButtonElement>(".request-dock .request-card-foot button");
    assert.ok(allow);
    await act(async () => { allow.focus(); });
    await fixture.pushSession({ status: "running", pendingApproval: null });
    await act(async () => { flushFrames(); });
    assert.equal(domWindow.document.activeElement, transcript(), "landscape touch resolution focuses Session Activity");
    assert.equal(box().classList.contains("idle-collapsed"), true, "landscape touch composer collapses to the idle capsule");
  } finally {
    await unmountFixture(fixture);
    domWindow.matchMedia = priorMatchMedia;
  }
});
