import { fireDomEvent } from "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { ControlPlaneToUi, PendingApproval, PromptImageInput, RunnerView, SessionEvent, SessionView } from "@wollipog/protocol";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { loadComposerDraft, saveComposerDraft, type ComposerDraft } from "../composer-drafts.js";
import { TestMicrophone } from "../dictation-test-microphone.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { LOCAL_INSTANCE_SCOPE } from "../instance-storage.js";
import type { ViewNavigation } from "../navigation.js";
import { StoreProvider, useStoreActions, useStoreSelector } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { FeedbackProvider } from "./FeedbackProvider.js";
import { staticPinnedSummary, type PinnedSummaryState } from "./pinned-summary-state.js";
import { SessionDetail } from "./SessionDetail.js";

const domWindow = new Window({ url: "http://localhost/" });
const { cleanup } = installDomTestCleanup(domWindow);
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

const PLACEHOLDER = "Message Codex. Type / for commands.";
const SUGGESTION = { id: "turn-1", text: "Fix the dash" };
const SENTENCE = "Suggested follow-up: Fix the dash Press Right Arrow to use it.";

const runner = {
  runnerId: "runner-1", hostname: "runner-host", os: "linux", version: "1", status: "online",
  agents: [{
    id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex-app-server", available: true,
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true, supportsSteering: true,
    },
  }],
  workspaces: [], connectedAt: 1, lastSeen: 1, protocolVersion: 99,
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

/** Shows earlier messages of the person's, for history recall. */
function History({ sessionId, messages }: { sessionId: string; messages: string[] }) {
  const ready = useStoreSelector((state) => state.sessions.has(sessionId));
  const { dispatch } = useStoreActions();
  React.useEffect(() => {
    if (!ready) return;
    messages.forEach((text, index) => dispatch({ type: "msg", msg: { type: "session_event", event: {
      id: index + 1, sessionId, seq: index + 1, ts: index + 1, payload: { kind: "user_message", text },
    } as SessionEvent } }));
  }, [dispatch, messages, ready, sessionId]);
  return null;
}

const wait = (ms = 0) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
/** Past the pause before a suggestion is read out. */
const settleAnnouncement = () => wait(350);

let sequence = 0;
const NO_MESSAGES: string[] = [];

async function mount({ patch = {}, client = {}, messages = NO_MESSAGES, draftImages, loadDraft, media, summary, panel }: {
  patch?: Partial<SessionView>;
  client?: Partial<ApiClient>;
  messages?: string[];
  /** Attachments the stored draft holds, with no text. */
  draftImages?: PromptImageInput[];
  /** Reads the stored draft, in place of `draftImages`. */
  loadDraft?: () => Promise<ComposerDraft | null>;
  /** The Pinned Summary's state, and the side panel's. */
  summary?: Partial<PinnedSummaryState>;
  panel?: { open: boolean; mode: "requests" };
  /** Whether a media query matches; the default is a desktop with a mouse. */
  media?: (query: string) => boolean;
} = {}) {
  const priorMatchMedia = domWindow.matchMedia;
  domWindow.matchMedia = ((query: string) => ({
    matches: media?.(query) ?? false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as unknown as typeof domWindow.matchMedia;
  const session = {
    id: `prompt-suggestion-${++sequence}`, runnerId: runner.runnerId, workspaceId: null, workspaceName: null, projectId: null,
    agentId: "codex", agentName: "Codex", title: "Suggestion Fixture", status: "idle", column: "review",
    useWorktree: false, worktreePath: null, archived: false, createdAt: 1, updatedAt: 1, lastEventAt: null,
    messageCount: messages.length, eventEpoch: 0, preview: null, pendingApproval: null, driver: "codex-app-server",
    model: null, effort: null, permissionMode: null, tokensIn: 0, tokensOut: 0, costUsd: 0, adopted: false,
    promptSuggestion: SUGGESTION, ...patch,
  } as SessionView;
  const sent: string[] = [];
  const steered: string[] = [];
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: session.id, runtimeKey: `${session.id}:1`, createSocket: () => socket, close() {},
  };
  const navigation: ViewNavigation = {
    current: () => ({ name: "session", id: session.id }), push() {}, listen: () => () => {},
  };
  const apiClient = {
    ...api,
    session: () => new Promise<never>(() => {}),
    getIdentity: () => new Promise<never>(() => {}),
    preparePromptImages: async (_id: string, images: unknown) => images,
    prompt: async (_id: string, text: string) => { sent.push(text); return { ...session, status: "running" }; },
    steer: async (_id: string, input: { text?: string; submissionId: string; turnId: string }) => {
      steered.push(input.text ?? "");
      return { ...input, source: "direct", state: "accepted", reason: "accepted", createdAt: 1, updatedAt: 1 };
    },
    ...client,
  } as unknown as ApiClient;
  const rightPanel = {
    open: false, mode: "launcher" as const, width: 360, dragging: false, subagentTarget: null, expanded: false,
    toggle() {}, openMode() {}, show() {}, setMode() {}, setWidth() {}, setExpanded() {}, setDragging() {}, close() {},
    selectSubagent() {}, showSubagent() {}, consumeSubagentFocusRequest() {}, ...panel,
  };
  const mountPoint = document.createElement("div");
  document.body.append(mountPoint);
  const root = createRoot(mountPoint);
  cleanup(async () => {
    await act(async () => root.unmount());
    domWindow.matchMedia = priorMatchMedia;
  });
  const render = () => act(async () => root.render(
    <ApiProvider client={apiClient}>
      <StoreProvider connection={connection} navigation={navigation}>
        <FeedbackProvider>
          <History sessionId={session.id} messages={messages} />
          <SessionDetail
            sessionId={session.id}
            mode="expanded"
            rightPanel={rightPanel}
            pinnedSummary={{ ...staticPinnedSummary(false), ...summary }}
            onOpenTerminal={() => {}}
            terminalOpen={false}
            onHideTerminal={() => {}}
            composerDraftLoader={loadDraft ?? (async () => draftImages ? { text: "", images: draftImages, updatedAt: 1 } : null)}
          />
        </FeedbackProvider>
      </StoreProvider>
    </ApiProvider>,
  ));
  await render();
  await act(async () => socket.push({
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false, projects: true },
    runners: [runner], boxes: [], projects: [], sessions: [session],
  }));
  await wait();
  const composer = mountPoint.querySelector<HTMLTextAreaElement>(".composer-input")!;
  assert.ok(composer, "the composer is mounted");
  return {
    composer, session, sent, steered, render,
    find: <T extends HTMLElement>(selector: string) => mountPoint.querySelector<T>(selector),
    button: (name: string) => mountPoint.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`),
    announcement: () => mountPoint.querySelector("[data-suggestion-announcement]")?.textContent,
    storedDraft: () => loadComposerDraft(session.id, LOCAL_INSTANCE_SCOPE),
    push: (next: Partial<SessionView>) => {
      Object.assign(session, next);
      return act(async () => socket.push({ type: "session_upsert", session: { ...session } }));
    },
    /** The server records the person's message, as it does when the message's turn starts. */
    echo: (text: string, images?: PromptImageInput[]) => act(async () => socket.push({ type: "session_event", event: {
      id: 1, sessionId: session.id, seq: 1, ts: 1, payload: { kind: "user_message", text, ...(images ? { images } : {}) },
    } as SessionEvent })),
    /** Presses a key in the composer and returns the event, to read whether it was taken. */
    press: async (key: string, init: Record<string, unknown> = {}) => {
      const event = new domWindow.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      await act(async () => { composer.dispatchEvent(event as never); });
      return event;
    },
    type: (text: string) => act(async () => { fireDomEvent.change(composer, { target: { value: text } }); }),
  };
}

function assertOffered(view: Awaited<ReturnType<typeof mount>>, text = SUGGESTION.text) {
  assert.equal(view.composer.placeholder, text);
  assert.equal(view.composer.value, "", "a suggestion is never the draft");
}

function assertNotOffered(view: Awaited<ReturnType<typeof mount>>) {
  assert.notEqual(view.composer.placeholder, SUGGESTION.text);
  assert.equal(view.composer.getAttribute("aria-label"), null);
}

test("the empty composer shows the suggestion and keeps its own name", async () => {
  const view = await mount();
  assertOffered(view);
  assert.equal(view.composer.getAttribute("aria-label"), PLACEHOLDER);
  assert.equal(view.find(".composer-reply-hint > kbd")?.textContent, "→");
  assertNoDomNode(view.button("Use Suggestion"), "a mouse has Right Arrow and Tab");
  await view.push({ promptSuggestion: undefined });
  assert.equal(view.composer.placeholder, PLACEHOLDER);
  assertNotOffered(view);
});

for (const key of ["ArrowRight", "Tab"]) {
  test(`${key} makes the suggestion the draft with the caret at its end, unsent`, async () => {
    const view = await mount();
    const event = await view.press(key);
    assert.equal(event.defaultPrevented, true);
    assert.equal(view.composer.value, SUGGESTION.text);
    assert.equal(view.composer.selectionStart, SUGGESTION.text.length);
    assert.equal(view.composer.selectionEnd, SUGGESTION.text.length);
    assert.equal(document.activeElement, view.composer);
    assert.deepEqual(view.sent, []);
    // With text in the box both keys are the browser's again.
    assert.equal((await view.press(key)).defaultPrevented, false);
  });
}

test("without a suggestion Tab and Right Arrow are the browser's", async () => {
  const view = await mount({ patch: { promptSuggestion: undefined } });
  for (const key of ["Tab", "ArrowRight", "Escape"]) assert.equal((await view.press(key)).defaultPrevented, false, key);
  assert.equal(view.composer.value, "");
});

test("a modified key, Enter and a composing key leave the suggestion alone", async () => {
  const view = await mount();
  assert.equal((await view.press("Tab", { shiftKey: true })).defaultPrevented, false);
  assert.equal((await view.press("ArrowRight", { altKey: true })).defaultPrevented, false);
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["ArrowRight", "Tab", "Escape"]) {
      assert.equal((await view.press(key, init)).defaultPrevented, false, `composing ${key}`);
    }
  }
  await view.press("Enter");
  assert.deepEqual(view.sent, [], "Enter in an empty box sends nothing");
  assert.equal(view.button("Send")?.disabled, true);
  assertOffered(view);
});

test("Escape hides one turn's suggestion, and the next turn's shows", async () => {
  const view = await mount();
  assert.equal((await view.press("Escape")).defaultPrevented, true);
  assert.equal(view.composer.placeholder, PLACEHOLDER);
  await view.render();
  await view.push({ updatedAt: 2 });
  assertNotOffered(view);
  await view.push({ promptSuggestion: { id: "turn-2", text: "Add a test" } });
  assertOffered(view, "Add a test");
});

for (const [layer, options] of [
  ["the Pinned Summary drawer", { summary: { presentation: "drawer", open: true } }],
  ["the Requests panel", { panel: { open: true, mode: "requests" } }],
] as const) {
  test(`Escape is left to ${layer} before it dismisses a suggestion`, async () => {
    const view = await mount(options);
    assertOffered(view);
    // The drawer and the panel close from listeners on the window, which pass over a handled event.
    let handled: boolean | undefined;
    const outer = (event: { defaultPrevented: boolean }) => { handled = event.defaultPrevented; };
    domWindow.document.body.addEventListener("keydown", outer as never);
    try { await view.press("Escape"); } finally { domWindow.document.body.removeEventListener("keydown", outer as never); }
    assert.equal(handled, false);
    assertOffered(view);
    assert.equal((await view.press("Tab")).defaultPrevented, true, "its other keys still work");
  });
}

test("nothing is offered until the stored draft has loaded, so accepting cannot replace the draft", async () => {
  const stored = { text: "My saved words", images: [], updatedAt: 1 };
  let load!: (draft: ComposerDraft | null) => void;
  const view = await mount({ loadDraft: () => new Promise((resolve) => { load = resolve; }) });
  await saveComposerDraft(view.session.id, stored.text, [], LOCAL_INSTANCE_SCOPE);
  assertNotOffered(view);
  for (const key of ["Tab", "ArrowRight", "Escape"]) assert.equal((await view.press(key)).defaultPrevented, false, key);
  await act(async () => load(stored));
  await wait(500);
  assert.equal(view.composer.value, stored.text);
  assert.equal((await view.storedDraft())?.text, stored.text);
  await view.type("");
  assertOffered(view);
});

test("Up Arrow recalls an earlier message past a suggestion", async () => {
  const view = await mount({ messages: ["Earlier message"] });
  assertOffered(view);
  await view.press("ArrowUp");
  assert.equal(view.composer.value, "Earlier message");
  await view.press("ArrowDown");
  assertOffered(view);
});

test("typing leaves only the person's text, and clearing it brings the suggestion back", async () => {
  const view = await mount();
  await view.type("x");
  assert.equal(view.composer.value, "x");
  assertNotOffered(view);
  assertNoDomNode(view.find(".is-suggesting"));
  await view.type("");
  assertOffered(view);
});

test("the stored draft stays empty until the suggestion is accepted", async () => {
  const view = await mount();
  await wait(500);
  assert.equal(await view.storedDraft(), null);
  await view.press("Tab");
  await wait(500);
  assert.equal((await view.storedDraft())?.text, SUGGESTION.text);
});

test("an accepted suggestion sends as an ordinary message", async () => {
  const view = await mount();
  await view.press("Tab");
  await view.press("Enter");
  await wait();
  assert.deepEqual(view.sent, [SUGGESTION.text]);
  assert.equal(view.composer.value, "");
  assertNotOffered(view);
});

test("a sent message's suggestion never returns, nor one that arrives while it is on its way", async () => {
  let accept!: () => void;
  const view = await mount({ client: {
    prompt: () => new Promise((resolve) => { accept = () => resolve({ ...view.session } as SessionView); }),
  } });
  await view.type("My own message");
  await view.press("Enter");
  // The turn before the message can still suggest until the server has taken the message.
  await view.push({ promptSuggestion: { id: "turn-1b", text: "Too late" } });
  await act(async () => accept());
  await wait();
  assert.equal(view.composer.value, "");
  assert.equal(view.composer.placeholder, PLACEHOLDER, "before the server withdraws the suggestion");
});

test("a slow send keeps the suggestion of the turn it started", async () => {
  let accept!: () => void;
  const view = await mount({ client: {
    prompt: () => new Promise((resolve) => { accept = () => resolve({ ...view.session } as SessionView); }),
  } });
  await view.type("My own message");
  await view.press("Enter");
  // The whole turn passes before the browser hears that the message was taken. A busy connection sends
  // only a session's newest state, so Running may never be seen.
  await view.echo("My own message");
  await view.push({ status: "idle", promptSuggestion: { id: "turn-2", text: "Add a test" } });
  await act(async () => accept());
  await wait();
  assertOffered(view, "Add a test");
});

test("a message of images alone also makes way for the next suggestion", async () => {
  const images = [{ mimeType: "image/png", data: "iVBORw0KGgo=" }];
  const view = await mount({ draftImages: images });
  await act(async () => view.button("Send")!.click());
  await wait();
  assert.deepEqual(view.sent, [""]);
  assertNotOffered(view);
  await view.echo("", images);
  await view.push({ status: "idle", promptSuggestion: { id: "turn-2", text: "Add a test" } });
  assertOffered(view, "Add a test");
});

test("a slow steer keeps the suggestion of the turn it joined", async () => {
  let accept!: () => void;
  const view = await mount({ patch: { status: "running", activeTurnId: "active", promptSuggestion: undefined }, client: {
    steer: (_id, input) => new Promise((resolve) => {
      accept = () => resolve({ ...input, source: "direct", state: "accepted", reason: "accepted", createdAt: 1, updatedAt: 1 } as never);
    }),
  } });
  await view.type("Look at this too");
  await view.press("Enter", { ctrlKey: true });
  await view.push({ status: "idle", activeTurnId: undefined, promptSuggestion: { id: "active", text: "Add a test" } });
  await act(async () => accept());
  await wait();
  assertOffered(view, "Add a test");
});

test("steering and an app command also leave no suggestion behind", async () => {
  const steering = await mount({ patch: { status: "running", activeTurnId: "active" } });
  await steering.type("Look at this too");
  await steering.press("Enter", { ctrlKey: true });
  await wait();
  assert.deepEqual(steering.steered, ["Look at this too"]);
  assert.equal(steering.composer.value, "");
  assertNotOffered(steering);
  const command = await mount({ client: { retitleSession: async () => ({}) as never } });
  await command.type("/rename-session ");
  await command.press("Enter");
  await wait();
  assert.equal(command.composer.value, "", "the command ran");
  assertNotOffered(command);
});

test("the suggestion is announced once, whatever happens to the box afterwards", async () => {
  const view = await mount();
  assert.equal(view.announcement(), "");
  await settleAnnouncement();
  assert.equal(view.announcement(), SENTENCE);
  await view.push({ updatedAt: 3 });
  assert.equal(view.announcement(), SENTENCE, "a rerender changes nothing to announce");
  await view.type("x");
  assert.equal(view.announcement(), "");
  await view.type("");
  await settleAnnouncement();
  assert.equal(view.announcement(), "", "the same suggestion is not read out again");
  await view.push({ promptSuggestion: { id: "turn-2", text: "Add a test" } });
  await settleAnnouncement();
  assert.equal(view.announcement(), "Suggested follow-up: Add a test Press Right Arrow to use it.");
  assert.notEqual(document.activeElement, view.composer, "focus did not move");
});

test("Shift+Escape still stops a running turn, and Escape is not taken from it", async () => {
  let stops = 0;
  const view = await mount({
    patch: { status: "running", activeTurnId: "active" },
    client: { cancelTurn: async () => { stops += 1; return {} as never; } },
  });
  await view.press("Escape", { shiftKey: true });
  assert.equal(stops, 1);
  assertOffered(view);
});

test("dictation has the composer: its Escape stops the recording and dismisses nothing", async () => {
  const voice = new TestMicrophone().install(domWindow.navigator);
  try {
    const view = await mount({ client: voice.client });
    const mic = view.find<HTMLButtonElement>(".composer-bar .dictation-mic")!;
    for (const type of ["pointerdown", "pointerup"]) {
      await act(async () => { mic.dispatchEvent(new domWindow.PointerEvent(type, {
        bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, pointerType: "touch",
      }) as never); });
    }
    await wait(20);
    assert.notEqual(mic.getAttribute("aria-label"), "Dictate", "the recording started");
    assertNotOffered(view);
    assert.equal((await view.press("Tab")).defaultPrevented, false);
    assert.equal((await view.press("Escape")).defaultPrevented, true);
    for (let i = 0; i < 40 && view.composer.placeholder !== SUGGESTION.text; i++) await wait(25);
    assertOffered(view);
  } finally { voice.remove(); }
});

test("a queued message being edited has the composer, and Escape cancels the edit", async () => {
  const view = await mount({
    patch: { queued: [{ id: "queue-1", text: "Queued", liveQueueObserved: true, editable: true, editRevision: "r1" }] as SessionView["queued"] },
    client: { readQueuedPrompt: async (_id, promptId) =>
      ({ prompt: { promptId, text: "Queued", images: [], editRevision: "r1" } }) },
  });
  await act(async () => view.button("Edit Queued Message")!.click());
  await wait(20);
  assert.equal(view.composer.value, "Queued");
  await view.type("");
  assertNotOffered(view);
  assert.equal((await view.press("Tab")).defaultPrevented, false);
  await view.press("Escape");
  assertNoDomNode(view.find(".composer-mode"), "Escape canceled the edit");
  assertOffered(view);
});

test("a composer that cannot send, or that holds an attachment, offers nothing", async () => {
  const attached = await mount({ draftImages: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }] });
  assertNotOffered(attached);
  assert.equal((await attached.press("Tab")).defaultPrevented, false);
  const view = await mount();
  await view.push({ status: "stopped" });
  assertNotOffered(view);
  await view.push({ status: "idle", pendingApproval: {
    requestId: "p", kind: "cost_checkpoint", title: "Paused", options: [],
  } as unknown as PendingApproval });
  assert.equal(view.composer.disabled, true);
  assertNotOffered(view);
  await view.push({ pendingApproval: null });
  assertOffered(view);
});

const phone = (query: string) => query.includes("max-width: 760px") || query.includes("pointer: coarse");

test("the idle phone composer shows it whole beside Use, which fills the draft and opens the composer", async () => {
  const view = await mount({ media: phone });
  const box = view.find(".composer-box")!;
  assert.match(box.className, /idle-collapsed is-suggesting/);
  const preview = view.find<HTMLButtonElement>(".composer-idle-preview")!;
  assert.equal(preview.textContent, SUGGESTION.text);
  assert.equal(preview.getAttribute("aria-label"), "Message Codex");
  assert.equal(preview.getAttribute("aria-description"), SUGGESTION.text);
  await settleAnnouncement();
  assert.equal(view.announcement(), "Suggested follow-up: Fix the dash", "no key to name");
  const use = view.button("Use Suggestion")!;
  assert.equal(use.textContent, "Use");
  await act(async () => use.click());
  assert.equal(view.composer.value, SUGGESTION.text);
  assert.equal(view.composer.selectionStart, SUGGESTION.text.length);
  assert.equal(document.activeElement, view.composer);
  assert.doesNotMatch(box.className, /idle-collapsed|is-suggesting/);
  assertNoDomNode(view.button("Use Suggestion"));
  assert.deepEqual(view.sent, []);
});

test("tapping the idle suggestion opens the composer with it still offered beside Use", async () => {
  const view = await mount({ media: phone });
  await act(async () => view.find<HTMLButtonElement>(".composer-idle-preview")!.click());
  assert.doesNotMatch(view.find(".composer-box")!.className, /idle-collapsed/);
  assertOffered(view);
  assertNoDomNode(view.find(".composer-reply-hint"), "touch has no keycap");
  // The stylesheet shows one of these: beside the text, or in the bar for text at full width.
  assert.ok(view.find(".composer-suggestion-action > .composer-use-suggestion"));
  assert.ok(view.find(".cbar-left > .composer-use-suggestion"));
  assert.equal(view.find(".composer-box")!.querySelectorAll(".composer-use-suggestion").length, 2);
  await act(async () => view.button("Use Suggestion")!.click());
  assert.equal(view.composer.value, SUGGESTION.text);
});
